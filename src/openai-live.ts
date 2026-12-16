import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import { Effect, Option, Predicate, Redacted, Schema } from 'effect';
import { formatCarryover, withCarryover } from './context-carryover.ts';
import { atomic, decodeJson, requireValue, type Json } from './domain.ts';
import { SAMPLE_RATE } from './media.ts';
import { DEFAULT_SETTINGS } from './settings.ts';
import {
  DELEGATE_TOOL,
  DELEGATE_TOOL_NAME,
  MAX_PENDING_FRAMES,
  bindSocket,
  capabilitiesFor,
  loadWebSocket,
  socketData,
  transportErrorMessage,
  type CreateSocket,
  type TurnDetectionSettings,
  type VoiceSession,
  type VoiceSessionEvent,
  type VoiceSessionStartOptions,
  type VoiceToolDeclaration,
} from './voice-session.ts';

// OpenAI's recommended live transcription model. gpt-4o-transcribe is deprecated (shutdown 2027-02-26).
export const OPENAI_TRANSCRIPTION_MODEL = 'gpt-live-transcribe';

const Envelope = Schema.Struct({
  type: Schema.String,
  session: Schema.optionalKey(Schema.Struct({ id: Schema.optionalKey(Schema.String) })),
  realtime_session_id: Schema.optionalKey(Schema.String),
  item_id: Schema.optionalKey(Schema.String),
  delta: Schema.optionalKey(Schema.String),
  transcript: Schema.optionalKey(Schema.String),
  audio: Schema.optionalKey(Schema.String),
  data: Schema.optionalKey(Schema.String),
  input_transcript: Schema.optionalKey(Schema.String),
  handoff_id: Schema.optionalKey(Schema.String),
  call_id: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  arguments: Schema.optionalKey(Schema.Unknown),
  item: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Unknown),
});

const FunctionCallItem = Schema.Struct({
  type: Schema.Literal('function_call'),
  name: Schema.String,
  arguments: Schema.optionalKey(Schema.Unknown),
  input: Schema.optionalKey(Schema.Unknown),
  call_id: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.String),
});

const DelegationItem = Schema.Struct({
  type: Schema.Literal('delegation'),
  target: Schema.String,
  content: Schema.optionalKey(Schema.Unknown),
  input_transcript: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.String),
});

const ContentPart = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
});

function parseArgs(raw: unknown): Readonly<Record<string, unknown>> {
  if (Predicate.isObject(raw) && !Array.isArray(raw)) return raw as Record<string, unknown>;

  if (Predicate.isString(raw)) {
    try {
      const parsed = JSON.parse(raw);

      if (Predicate.isObject(parsed) && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      return raw.trim() ? { request: raw.trim() } : {};
    }
  }

  return {};
}

function textParts(content: unknown): string {
  const parts = Schema.decodeUnknownOption(Schema.Array(ContentPart))(content);

  if (Option.isNone(parts)) return '';

  return parts.value.filter(part => part.type === 'input_text').map(part => part.text ?? '').join('');
}

export function isFatalOpenAiError(message: string): boolean {
  return !/already_has_an_active_response|already has an active response/i.test(message);
}

export function openaiSessionUpdate(input: {
  readonly instructions: string;
  readonly voice: string;
  readonly model?: string;
  readonly tools?: readonly VoiceToolDeclaration[];
  readonly turnDetection?: TurnDetectionSettings;
}): Json {
  const detection = input.turnDetection ?? DEFAULT_SETTINGS;
  const pcm = { type: 'audio/pcm', rate: SAMPLE_RATE };
  const declarations = input.tools && input.tools.length > 0 ? input.tools : [DELEGATE_TOOL];

  const session: Record<string, Json> = {
    type: 'realtime',
    instructions: input.instructions,
    output_modalities: ['audio'],
    audio: {
      input: {
        format: pcm,
        transcription: { model: OPENAI_TRANSCRIPTION_MODEL },
        turn_detection: {
          type: 'server_vad',
          threshold: detection.vadThreshold,
          prefix_padding_ms: 300,
          silence_duration_ms: detection.vadSilenceDurationMs,
          interrupt_response: detection.interruptResponse,
        },
      },
      output: {
        format: pcm,
        voice: input.voice,
      },
    },
    tools: declarations.map(tool => ({
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    })),
    tool_choice: 'auto',
  };

  if (input.model) session.model = input.model;

  return { type: 'session.update', session };
}

function envelopeFrom(payload: unknown): Option.Option<typeof Envelope.Type> {
  if (Predicate.isString(payload) || Predicate.isUint8Array(payload) || Buffer.isBuffer(payload)) {
    try { return Schema.decodeUnknownOption(Envelope)(decodeJson(Schema.Json, JSON.parse(payload.toString()), 'Malformed realtime JSON')); }
    catch { return Option.none(); }
  }

  return Schema.decodeUnknownOption(Envelope)(payload);
}

function delegationFromItem(item: unknown): Option.Option<VoiceSessionEvent> {
  const call = Schema.decodeUnknownOption(FunctionCallItem)(item);

  if (Option.isSome(call)) {
    return Option.some({
      type: 'toolCall',
      callId: call.value.call_id ?? call.value.id ?? '',
      name: call.value.name,
      args: parseArgs(call.value.arguments ?? call.value.input),
    });
  }

  const delegation = Schema.decodeUnknownOption(DelegationItem)(item);

  if (Option.isNone(delegation) || delegation.value.target !== 'client') return Option.none();
  const request = textParts(delegation.value.content) || delegation.value.input_transcript || '';

  if (!request) return Option.none();

  return Option.some({
    type: 'toolCall',
    callId: delegation.value.id ?? '',
    name: DELEGATE_TOOL_NAME,
    args: { request },
  });
}

export function parseOpenAiEvent(payload: unknown): Option.Option<VoiceSessionEvent> {
  const message = envelopeFrom(payload);

  if (Option.isNone(message)) return Option.none();
  const value = message.value;
  const type = value.type;

  if (type === 'session.created' || type === 'session.updated' || type === 'session.started') {
    return Option.some({ type: 'ready', sessionId: value.session?.id ?? value.realtime_session_id ?? '' });
  }

  if (type === 'input_audio_buffer.speech_started') {
    return Option.some(value.item_id ? { type: 'speechStarted', itemId: value.item_id } : { type: 'speechStarted' });
  }

  if (type === 'input_audio_buffer.speech_stopped') {
    return Option.some(value.item_id ? { type: 'speechStopped', itemId: value.item_id } : { type: 'speechStopped' });
  }

  if (type === 'conversation.item.input_audio_transcription.delta' || type === 'conversation.input_transcript.delta' || type === 'input_transcript.added') {
    const delta = value.delta ?? '';

    return delta ? Option.some({ type: 'transcript', id: value.item_id ?? 'user', source: 'user', delta, text: delta, final: false }) : Option.none();
  }

  if (type === 'conversation.item.input_audio_transcription.completed' || type === 'conversation.input_transcript.turn_marked') {
    const text = value.transcript ?? '';

    return text ? Option.some({ type: 'transcript', id: value.item_id ?? 'user', source: 'user', delta: '', text, final: true }) : Option.none();
  }

  if (type === 'response.output_audio_transcript.delta' || type === 'response.audio_transcript.delta' || type === 'conversation.output_transcript.delta' || type === 'output_transcript.added') {
    const delta = value.delta ?? '';

    return delta ? Option.some({ type: 'transcript', id: value.item_id ?? 'assistant', source: 'assistant', delta, text: delta, final: false }) : Option.none();
  }

  if (type === 'response.output_audio_transcript.done' || type === 'response.audio_transcript.done') {
    const text = value.transcript ?? '';

    return text ? Option.some({ type: 'transcript', id: value.item_id ?? 'assistant', source: 'assistant', delta: '', text, final: true }) : Option.none();
  }

  if (type === 'response.output_audio.done' || type === 'response.audio.done') return Option.some({ type: 'audioDone' });

  if (type === 'response.output_audio.delta' || type === 'response.audio.delta' || type === 'conversation.output_audio.delta') {
    const audio = value.delta ?? value.audio ?? value.data ?? '';

    return audio ? Option.some({ type: 'audio', pcm24k: Buffer.from(audio, 'base64') }) : Option.none();
  }

  if (type === 'conversation.handoff.requested') {
    const request = value.input_transcript ?? '';

    return request
      ? Option.some({ type: 'toolCall', callId: value.handoff_id ?? value.item_id ?? '', name: DELEGATE_TOOL_NAME, args: { request } })
      : Option.none();
  }

  if (type === 'response.output_item.done' || type === 'delegation.created') return delegationFromItem(value.item);

  if (type === 'error') {
    let messageText = 'realtime error';

    if (Predicate.isString(value.error)) messageText = value.error;
    else {
      const detail = Schema.decodeUnknownOption(Schema.Struct({
        message: Schema.optionalKey(Schema.String),
        code: Schema.optionalKey(Schema.String),
      }))(value.error);

      if (Option.isSome(detail)) {
        const code = detail.value.code ?? '';
        const text = detail.value.message ?? '';
        // OpenAI echoes a masked key fragment in auth errors; never pass it on.
        messageText = code === 'invalid_api_key' || /incorrect api key/i.test(text)
          ? 'OpenAI rejected OPENAI_API_KEY. Check the key in your environment.'
          : text || code || 'realtime error';

        return Option.some({ type: 'error', message: messageText, fatal: isFatalOpenAiError(`${code} ${text}`) });
      }
    }

    return Option.some({ type: 'error', message: messageText, fatal: isFatalOpenAiError(messageText) });
  }

  return Option.none();
}

function isAudioAppend(payload: string): boolean {
  return payload.includes('"input_audio_buffer.append"');
}

function closeReason(value: unknown): string | undefined {
  if (Predicate.isNumber(value) && value !== 1000) return `Voice websocket closed (${value})`;

  if (Predicate.isObject(value)) {
    const record = value as { code?: unknown; reason?: unknown };
    const code = Predicate.isNumber(record.code) ? record.code : undefined;
    const reason = Predicate.isString(record.reason) && record.reason.trim() ? record.reason : undefined;

    if (reason) return reason;

    if (code && code !== 1000) return `Voice websocket closed (${code})`;
  }

  if (Predicate.isString(value) && value.trim()) return value;

  return undefined;
}

export interface OpenAiLiveSessionOptions {
  readonly apiKey: Redacted.Redacted<string>;
  readonly model: string;
  readonly voice: string;
  readonly instructions: string;
  readonly wsUrl: string;
  readonly turnDetection?: TurnDetectionSettings;
  readonly createSocket: CreateSocket;
}

/** Thin, self-contained OpenAI Realtime adapter implementing `VoiceSession`. */
export function createOpenAiLiveSession(options: OpenAiLiveSessionOptions): VoiceSession {
  const url = new URL(options.wsUrl);

  if (options.model && !url.searchParams.has('model')) url.searchParams.set('model', options.model);

  const socket = options.createSocket(url.toString(), {
    headers: { Authorization: `Bearer ${Redacted.value(options.apiKey)}` },
  });

  const capabilities = capabilitiesFor('openai', options.model);
  const events = new EventEmitter();
  let opened = false;
  let closed = false;
  const pending: string[] = [];

  function send(message: Json): void {
    if (closed) return;
    const payload = JSON.stringify(message);

    if (!opened) {
      if (isAudioAppend(payload) && pending.filter(isAudioAppend).length >= MAX_PENDING_FRAMES) {
        const index = pending.findIndex(isAudioAppend);

        if (index >= 0) pending.splice(index, 1);
      }

      pending.push(payload);

      return;
    }

    socket.send(payload);
  }

  bindSocket(socket, 'open', () => {
    opened = true;

    for (const payload of pending.splice(0)) socket.send(payload);
  });
  bindSocket(socket, 'message', value => {
    const parsed = parseOpenAiEvent(socketData(value));

    if (Option.isSome(parsed)) events.emit('event', parsed.value);
  });
  bindSocket(socket, 'close', value => {
    if (closed) return;
    const reason = closeReason(value);
    events.emit('event', reason ? { type: 'closed', reason } satisfies VoiceSessionEvent : { type: 'closed' } satisfies VoiceSessionEvent);
  });
  bindSocket(socket, 'error', value => {
    if (closed) return;
    events.emit('event', { type: 'error', message: transportErrorMessage(value), fatal: true } satisfies VoiceSessionEvent);
  });

  async function shutdown(): Promise<void> {
    if (closed) return;
    closed = true;

    try { socket.close(); } catch { /* already closed */ }

    events.removeAllListeners();
  }

  return {
    kind: 'openai-live',
    capabilities,
    async start(startOptions: VoiceSessionStartOptions) {
      const baseInstructions = startOptions.instructions || options.instructions;

      const carryoverBlock = startOptions.carryover && startOptions.carryover.length > 0
        ? formatCarryover(startOptions.carryover)
        : '';

      const updateInput: {
        instructions: string;
        voice: string;
        model: string;
        tools?: readonly VoiceToolDeclaration[];
        turnDetection?: TurnDetectionSettings;
      } = {
        instructions: withCarryover(baseInstructions, carryoverBlock),
        voice: startOptions.voice || options.voice,
        model: startOptions.model || options.model,
      };

      if (startOptions.tools && startOptions.tools.length > 0) updateInput.tools = startOptions.tools;

      if (options.turnDetection) updateInput.turnDetection = options.turnDetection;

      send(openaiSessionUpdate(updateInput));
    },
    sendAudio(pcm) {
      if (pcm.byteLength === 0) return;
      send({ type: 'input_audio_buffer.append', audio: Buffer.from(pcm).toString('base64') });
    },
    sendToolResult(callId, _name, resultJson, _isError = false) {
      const silent = Predicate.isObject(resultJson) && (resultJson as { silent?: unknown }).silent === true;
      const output = Predicate.isString(resultJson) ? resultJson : JSON.stringify(resultJson);

      send({
        type: 'conversation.item.create',
        item: { type: 'function_call_output', call_id: callId, output },
      });

      if (!silent) send({ type: 'response.create' });
    },
    sendContextText(text) {
      send({
        type: 'conversation.item.create',
        item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
      });
      send({ type: 'response.create' });
    },
    onEvent(listener) {
      events.on('event', listener);

      return () => { events.off('event', listener); };
    },
    complete: shutdown,
    disconnect: shutdown,
  };
}

export const acquireOpenAiLiveSession = Effect.fn('acquireOpenAiLiveSession')(function*(
  options: Omit<OpenAiLiveSessionOptions, 'createSocket'> & { readonly createSocket?: CreateSocket },
) {
  yield* atomic(() => {
    requireValue(Redacted.value(options.apiKey).trim(), 'OpenAI voice needs OPENAI_API_KEY in the environment.', 'missing-key');
  });
  const createSocket = options.createSocket ?? (yield* loadWebSocket());
  const session = createOpenAiLiveSession({ ...options, createSocket });
  yield* Effect.acquireRelease(Effect.succeed(session), resource => Effect.promise(() => resource.complete()));

  return session;
});
