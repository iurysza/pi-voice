import { Buffer } from 'node:buffer';
import { Option, Predicate, Schema } from 'effect';

export const GEMINI_INTERACTIONS_WS_URL = 'wss://generativelanguage.googleapis.com/v1beta/interactions/live';

export const GEMINI_INPUT_RATE = 16_000;

export const GEMINI_OUTPUT_RATE = 24_000;

export const CAPTURE_FRAME_MS = 40;

export const CAPTURE_FRAME_BYTES = (GEMINI_INPUT_RATE * CAPTURE_FRAME_MS / 1000) * 2;

export const DUPLEX_SILENCE_PEAK = 16;

export const DUPLEX_SILENCE_HANG_CHUNKS = 6;

export type Json = typeof Schema.Json.Type;

export const THINKING_LEVELS = ['low', 'medium', 'high'] as const;

export type ThinkingLevel = typeof THINKING_LEVELS[number];

export interface ToolDeclaration {
  readonly name: string;
  readonly description: string;
  readonly parameters: Json;
}

export interface LiveCreateInput {
  readonly model: string;
  readonly voice: string;
  readonly instructions: string;
  readonly tools: readonly ToolDeclaration[];
  readonly thinkingLevel: ThinkingLevel;
  readonly googleSearch: boolean;
  readonly fullDuplex: boolean;
  readonly carryoverText?: string;
}

export type WireEvent =
  | { readonly tag: 'created'; readonly interactionId: string }
  | { readonly tag: 'connected'; readonly interactionId: string }
  | { readonly tag: 'audio_start' }
  | { readonly tag: 'audio_chunk'; readonly pcm24k: Uint8Array; readonly peak: number }
  | { readonly tag: 'audio_stop' }
  | { readonly tag: 'interrupted' }
  | { readonly tag: 'transcript_start'; readonly transcriptId: string; readonly source: 'user' | 'model' }
  | { readonly tag: 'transcript_delta'; readonly transcriptId: string; readonly text: string; readonly interim: boolean }
  | { readonly tag: 'transcript_stop'; readonly transcriptId: string }
  | { readonly tag: 'function_call'; readonly callId: string; readonly name: string; readonly args: Readonly<Record<string, Json>> }
  | {
      readonly tag: 'usage';
      readonly status?: string;
      readonly audioSeconds?: number;
      readonly videoSeconds?: number;
      readonly thinkingInputTokens?: number;
      readonly thinkingOutputTokens?: number;
    }
  | { readonly tag: 'requires_reconnection'; readonly reason: string }
  | { readonly tag: 'error'; readonly message: string; readonly fatal: boolean };

const AUDIO_APPEND_PREFIX = '{"event_type":"input.audio.append","data":"';

const AUDIO_APPEND_SUFFIX = '"}';

const OUTPUT_AUDIO_JSON_PREFIX = '{"event_type":"output.audio.append","data":"';

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

const EMPTY_EVENTS: readonly WireEvent[] = Object.freeze([]);

const AUDIO_START_EVENTS: readonly WireEvent[] = Object.freeze([{ tag: 'audio_start' }]);

const AUDIO_STOP_EVENTS: readonly WireEvent[] = Object.freeze([{ tag: 'audio_stop' }]);

const INTERRUPTED_EVENTS: readonly WireEvent[] = Object.freeze([{ tag: 'interrupted' }]);

export function encodeBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return '';

  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

export function decodeBase64(encoded: string): Uint8Array {
  if (encoded.length === 0) return new Uint8Array(0);

  const buf = Buffer.from(encoded, 'base64');

  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export function pcm16Peak(bytes: Uint8Array): number {
  const sampleCount = bytes.byteLength >>> 1;

  if (sampleCount === 0) return 0;

  if (IS_LITTLE_ENDIAN && (bytes.byteOffset & 1) === 0) {
    const samples = new Int16Array(bytes.buffer, bytes.byteOffset, sampleCount);
    let min = 0;
    let max = 0;

    for (let index = 0; index < sampleCount; index += 1) {
      const value = samples[index]!;

      if (value > max) max = value;
      else if (value < min) min = value;
    }

    return -min > max ? -min : max;
  }

  const end = sampleCount * 2;
  let peak = 0;

  for (let offset = 0; offset < end; offset += 2) {
    const raw = (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
    const sample = raw >= 0x8000 ? 0x10000 - raw : raw;

    if (sample > peak) peak = sample;
  }

  return peak;
}

export function normalizeModelId(model: string): string {
  return model.trim().replace(/^models\//, '');
}

function encodeToolDeclarations(tools: readonly ToolDeclaration[]): Json[] {
  return tools.map(tool => ({
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));
}

export function encodeInteractionCreate(input: LiveCreateInput): Json {
  const model = normalizeModelId(input.model);

  const audioConfig: Record<string, Json> = {
    input_stream: `audio/pcm;rate=${GEMINI_INPUT_RATE}`,
  };

  // Duplex 1 handles turn-taking natively and rejects manual/custom VAD knobs.
  if (!input.fullDuplex) {
    audioConfig.vad_mode = 'auto';
    audioConfig.start_of_speech_sensitivity = 'low';
    audioConfig.end_of_speech_sensitivity = 'high';
    audioConfig.prefix_padding_ms = 300;
    audioConfig.silence_duration_ms = 700;
    audioConfig.activity_handling = 'start_of_activity_interrupts';
  }

  const tools = encodeToolDeclarations(input.tools);

  if (input.googleSearch) tools.push({ type: 'google_search' });

  const frame: Record<string, Json> = {
    event_type: 'interaction.create',
    model,
    store: false,
    system_instruction: input.instructions,
    tools,
    generation_config: {
      thinking_level: input.thinkingLevel,
      speech_config: [{ voice: input.voice }],
      audio_config: audioConfig,
    },
  };

  const carryover = input.carryoverText?.trim() ?? '';

  if (carryover) {
    frame.input = [{ type: 'text', text: carryover }];
    frame.input_mode = 'silent';
  }

  return frame;
}

export function encodeInteractionConnect(interactionId: string): Json {
  return { event_type: 'interaction.connect', id: interactionId };
}

export function encodeInteractionUpdateTools(tools: readonly ToolDeclaration[]): Json {
  return { event_type: 'interaction.update', tools: encodeToolDeclarations(tools) };
}

export function encodeInteractionDisconnect(): Json {
  return { event_type: 'interaction.disconnect' };
}

export function encodeInteractionComplete(): Json {
  return { event_type: 'interaction.complete' };
}

export function encodeAudioAppend(pcm16k: Uint8Array): Json {
  return { event_type: 'input.audio.append', data: encodeBase64(pcm16k) };
}

export function encodeAudioAppendJson(pcm16k: Uint8Array): string {
  return `${AUDIO_APPEND_PREFIX}${encodeBase64(pcm16k)}${AUDIO_APPEND_SUFFIX}`;
}

export function encodeContextText(text: string): Json {
  return { event_type: 'input', content: [{ type: 'text', text }] };
}

export function encodeFunctionResult(callId: string, name: string, result: Json, isError = false): Json {
  return {
    event_type: 'function_result',
    call_id: callId,
    name,
    is_error: isError,
    result,
  };
}

export function classifyCloseMessage(code: number | undefined, reason: string | undefined): string | undefined {
  const detail = reason?.trim();

  if (code === 1008 || /api key|permission|unauthori[sz]ed|forbidden/i.test(detail ?? '')) {
    return `Gemini rejected GEMINI_API_KEY${detail ? `: ${detail}` : ''}. Check the key and that it has Live API access.`;
  }

  if (code === 1007) return `Gemini refused the voice session setup${detail ? `: ${detail}` : ''}.`;

  if (detail) return `Gemini closed the voice session: ${detail}`;

  if (code !== undefined && code !== 1000) return `Gemini closed the voice session (${code}).`;

  return undefined;
}

function hasTranscriptControlChars(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);

    if (code === 0x0d || code === 0x7f || (code <= 0x1f && code !== 0x0a && code !== 0x09)) {
      return true;
    }
  }

  return false;
}

function sanitizeTranscriptChunk(text: string): string {
  if (!hasTranscriptControlChars(text)) return text;

  const normalized = text.replace(/\r\n?/g, '\n');
  let clean = '';

  for (let index = 0; index < normalized.length; index += 1) {
    const code = normalized.charCodeAt(index);

    if (code === 0x0a || code === 0x09 || (code > 0x1f && code !== 0x7f)) clean += normalized[index];
  }

  return clean;
}

const InteractionsError = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
});

const InteractionsUsage = Schema.Struct({
  total_audio_seconds: Schema.optionalKey(Schema.Number),
  total_audio_video_seconds: Schema.optionalKey(Schema.Number),
  total_thought_tokens: Schema.optionalKey(Schema.Number),
  thinking_tokens: Schema.optionalKey(Schema.Number),
  total_input_tokens: Schema.optionalKey(Schema.Number),
  total_output_tokens: Schema.optionalKey(Schema.Number),
  input_tokens: Schema.optionalKey(Schema.Number),
  output_tokens: Schema.optionalKey(Schema.Number),
});

const InteractionsServerMessage = Schema.Struct({
  event_type: Schema.String,
  interaction_id: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  usage: Schema.optionalKey(InteractionsUsage),
  total_audio_seconds: Schema.optionalKey(Schema.Number),
  total_audio_video_seconds: Schema.optionalKey(Schema.Number),
  total_thought_tokens: Schema.optionalKey(Schema.Number),
  total_input_tokens: Schema.optionalKey(Schema.Number),
  total_output_tokens: Schema.optionalKey(Schema.Number),
  data: Schema.optionalKey(Schema.String),
  transcript_id: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(Schema.String),
  transcription_type: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
  call_id: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  arguments: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Unknown),
});

const JsonRecord = Schema.Record(Schema.String, Schema.Json);

const decodeServerStruct = Schema.decodeUnknownOption(InteractionsServerMessage);

const decodeErrorStruct = Schema.decodeUnknownOption(InteractionsError);

const decodeJsonRecord = Schema.decodeUnknownOption(JsonRecord);

function parseErrorMessage(raw: unknown): string {
  if (Predicate.isString(raw) && raw.trim()) {
    return /api key|permission|unauthori[sz]ed|forbidden/i.test(raw)
      ? `Gemini rejected GEMINI_API_KEY: ${raw.trim()}. Check the key and that it has Live API access.`
      : `Gemini Live error: ${raw.trim()}`;
  }

  const parsed = decodeErrorStruct(raw);

  if (Option.isSome(parsed)) {
    const code = parsed.value.code?.trim() ?? '';
    const detail = parsed.value.message?.trim() ?? '';
    const combined = [code, detail].filter(Boolean).join(': ');

    if (/api key|permission|unauthori[sz]ed|forbidden|unauthenticated/i.test(combined)) {
      return `Gemini rejected GEMINI_API_KEY${combined ? `: ${combined}` : ''}. Check the key and that it has Live API access.`;
    }

    if (combined) return `Gemini Live error: ${combined}`;
  }

  return 'Gemini Live reported an error.';
}

function parseFunctionArgs(raw: unknown): Readonly<Record<string, Json>> {
  const direct = decodeJsonRecord(raw);

  if (Option.isSome(direct)) return direct.value;

  if (Predicate.isString(raw)) {
    try {
      const parsed = decodeJsonRecord(JSON.parse(raw));

      if (Option.isSome(parsed)) return parsed.value;
    } catch {
      return {};
    }
  }

  return {};
}

export function decodeServerMessage(rawJsonText: string): readonly WireEvent[] {
  // Zero-parse fast path for canonical 40 ms audio append frames.
  if (
    rawJsonText.startsWith(OUTPUT_AUDIO_JSON_PREFIX)
    && rawJsonText.endsWith('"}')
    && rawJsonText.indexOf('"', OUTPUT_AUDIO_JSON_PREFIX.length) === rawJsonText.length - 2
    && rawJsonText.indexOf('\\', OUTPUT_AUDIO_JSON_PREFIX.length) === -1
  ) {
    const b64 = rawJsonText.slice(OUTPUT_AUDIO_JSON_PREFIX.length, -2);

    if (b64.length === 0) return EMPTY_EVENTS;
    const pcm24k = decodeBase64(b64);

    return pcm24k.byteLength > 0 ? [{ tag: 'audio_chunk', pcm24k, peak: pcm16Peak(pcm24k) }] : EMPTY_EVENTS;
  }

  let raw: unknown;

  try {
    raw = JSON.parse(rawJsonText);
  } catch {
    return EMPTY_EVENTS;
  }

  if (typeof raw !== 'object' || raw === null) return EMPTY_EVENTS;

  const fast = raw as {
    readonly event_type?: unknown;
    readonly data?: unknown;
    readonly transcript_id?: unknown;
    readonly text?: unknown;
    readonly transcription_type?: unknown;
  };

  if (typeof fast.event_type !== 'string') return EMPTY_EVENTS;

  // Hot-path audio, interruption, step, and streaming transcript deltas bypass Effect Schema validation.
  switch (fast.event_type) {
    case 'output.audio.append': {
      if (typeof fast.data !== 'string' || fast.data.length === 0) return EMPTY_EVENTS;
      const pcm24k = decodeBase64(fast.data);

      return pcm24k.byteLength > 0 ? [{ tag: 'audio_chunk', pcm24k, peak: pcm16Peak(pcm24k) }] : EMPTY_EVENTS;
    }

    case 'output.audio.start':
      return AUDIO_START_EVENTS;
    case 'output.audio.stop':
      return AUDIO_STOP_EVENTS;
    case 'output.interrupted':
      return INTERRUPTED_EVENTS;
    case 'output.transcript.delta': {
      if (typeof fast.transcript_id !== 'string' || !fast.transcript_id || typeof fast.text !== 'string' || !fast.text) {
        return EMPTY_EVENTS;
      }

      const clean = sanitizeTranscriptChunk(fast.text);

      if (!clean) return EMPTY_EVENTS;

      return [{
        tag: 'transcript_delta',
        transcriptId: fast.transcript_id,
        text: clean,
        interim: fast.transcription_type === 'interim',
      }];
    }

    default:
      if (fast.event_type.startsWith('step.')) return EMPTY_EVENTS;
      break;
  }

  const parsed = decodeServerStruct(raw);

  if (Option.isNone(parsed)) return EMPTY_EVENTS;
  const message = parsed.value;

  switch (message.event_type) {
    case 'interaction.created':
      return [{ tag: 'created', interactionId: message.interaction_id ?? message.id ?? '' }];
    case 'interaction.connected':
      return [{ tag: 'connected', interactionId: message.interaction_id ?? message.id ?? '' }];
    case 'output.transcript.start': {
      if (!message.transcript_id) return EMPTY_EVENTS;

      return [{
        tag: 'transcript_start',
        transcriptId: message.transcript_id,
        source: message.source === 'user' ? 'user' : 'model',
      }];
    }

    case 'output.transcript.stop':
      return message.transcript_id ? [{ tag: 'transcript_stop', transcriptId: message.transcript_id }] : EMPTY_EVENTS;
    case 'function_call': {
      if (!message.name) return [];

      return [{
        tag: 'function_call',
        callId: message.call_id ?? '',
        name: message.name,
        args: parseFunctionArgs(message.arguments),
      }];
    }

    case 'interaction.status_update':
    case 'usage_update': {
      const audioSeconds = message.usage?.total_audio_seconds ?? message.total_audio_seconds;
      const videoSeconds = message.usage?.total_audio_video_seconds ?? message.total_audio_video_seconds;
      const thinkingInputTokens = message.usage?.total_input_tokens ?? message.usage?.input_tokens ?? message.total_input_tokens;

      const thoughtTokens = message.usage?.total_thought_tokens
        ?? message.usage?.thinking_tokens
        ?? message.total_thought_tokens;

      const outputTokens = message.usage?.total_output_tokens
        ?? message.usage?.output_tokens
        ?? message.total_output_tokens;

      const thinkingOutputTokens = thoughtTokens !== undefined && outputTokens !== undefined
        ? thoughtTokens + outputTokens
        : thoughtTokens ?? outputTokens;

      const event: {
        tag: 'usage';
        status?: string;
        audioSeconds?: number;
        videoSeconds?: number;
        thinkingInputTokens?: number;
        thinkingOutputTokens?: number;
      } = { tag: 'usage' };

      if (message.status !== undefined) event.status = message.status;

      if (audioSeconds !== undefined) event.audioSeconds = audioSeconds;

      if (videoSeconds !== undefined) event.videoSeconds = videoSeconds;

      if (thinkingInputTokens !== undefined) event.thinkingInputTokens = thinkingInputTokens;

      if (thinkingOutputTokens !== undefined) event.thinkingOutputTokens = thinkingOutputTokens;

      if (
        event.status !== undefined
        || event.audioSeconds !== undefined
        || event.videoSeconds !== undefined
        || event.thinkingInputTokens !== undefined
        || event.thinkingOutputTokens !== undefined
      ) {
        return [event];
      }

      return [];
    }

    case 'interaction.requires_reconnection':
      return [{ tag: 'requires_reconnection', reason: message.reason?.trim() || 'server_drain' }];
    case 'error':
      return [{ tag: 'error', message: parseErrorMessage(message.error), fatal: true }];
    default:
      return [];
  }
}
