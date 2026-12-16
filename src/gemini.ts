import { Buffer } from 'node:buffer';
import { Option, Predicate, Schema } from 'effect';
import { DELEGATE_TOOL, DELEGATE_TOOL_NAME, type Inbound, type TurnDetectionSettings } from './protocol.ts';
import { isGeminiDuplexModel } from './providers.ts';
import { DEFAULT_SETTINGS } from './settings.ts';

export const GEMINI_INPUT_RATE = 16_000;

export const GEMINI_OUTPUT_RATE = 24_000;

/** 100 ms of 16 kHz, 16-bit mono PCM silence for Live Interactions keepalive. */
export const GEMINI_INTERACTIONS_SILENCE_BYTES = 3_200;

export const GEMINI_INTERACTIONS_KEEPALIVE_MS = 100;

/** Peak int16 amplitude below which a Duplex 1 40 ms output chunk is digital silence (~ -66 dBFS). */
export const DUPLEX_SILENCE_PEAK = 16;

/** Hang tail (6 × 40 ms = 240 ms) so short inter-word pauses stay continuous before emitting audio_done. */
export const DUPLEX_SILENCE_HANG_CHUNKS = 6;

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

/** Gemini sessions expect a full model resource name. */
export function geminiModelName(model: string): string {
  const trimmed = model.trim();

  return trimmed.startsWith('models/') ? trimmed : `models/${trimmed}`;
}

/**
 * First frame of a Gemini Live session.
 * delegate_to_pi is NON_BLOCKING: Pi work takes seconds to minutes, and Gemini 4 Live re-calls BLOCKING tools on their result.
 */
export function geminiSetup(input: { readonly model: string; readonly voice: string; readonly instructions: string; readonly turnDetection?: TurnDetectionSettings }): Json {
  const detection = input.turnDetection ?? DEFAULT_SETTINGS;

  return {
    setup: {
      model: geminiModelName(input.model),
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: input.voice } } },
      },
      systemInstruction: { parts: [{ text: input.instructions }] },
      tools: [{
        functionDeclarations: [{
          name: DELEGATE_TOOL_NAME,
          description: DELEGATE_TOOL.description,
          behavior: 'NON_BLOCKING',
          parametersJsonSchema: DELEGATE_TOOL.parameters,
        }],
      }],
      realtimeInputConfig: {
        automaticActivityDetection: {
          // Gemini exposes two sensitivity steps. Map the 0..1 threshold onto them.
          startOfSpeechSensitivity: detection.vadThreshold >= 0.5 ? 'START_SENSITIVITY_LOW' : 'START_SENSITIVITY_HIGH',
          endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
          prefixPaddingMs: 300,
          silenceDurationMs: detection.vadSilenceDurationMs,
        },
        activityHandling: detection.interruptResponse ? 'START_OF_ACTIVITY_INTERRUPTS' : 'NO_INTERRUPTION',
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    },
  };
}

export function geminiAudio(pcm16k: Uint8Array): Json {
  return { realtimeInput: { audio: { mimeType: `audio/pcm;rate=${GEMINI_INPUT_RATE}`, data: Buffer.from(pcm16k).toString('base64') } } };
}

export function geminiText(text: string): Json {
  return { realtimeInput: { text } };
}

export function geminiToolResponse(input: { readonly callId: string; readonly output?: string }): Json {
  const response = input.output
    ? { status: 'ok', retryable: false, result: `[BACKEND] ${input.output}` }
    : { status: 'ok', retryable: false, message: 'Background agent finished. Nothing new to say.' };

  return { toolResponse: { functionResponses: [{ id: input.callId, name: DELEGATE_TOOL_NAME, response }] } };
}

export function isGeminiAudio(payload: string): boolean {
  return payload.startsWith('{"realtimeInput":{"audio"');
}

/** 24 kHz PCM16 mono to 16 kHz by linear interpolation. Keeps a carry so frame edges stay continuous. */
export class Downsampler {
  private position = 0;
  private previous: number | undefined;
  private readonly from: number;
  private readonly to: number;
  constructor(from: number, to: number) {
    this.from = from;
    this.to = to;
  }
  push(input: Uint8Array): Uint8Array {
    const samples = Math.floor(input.byteLength / 2);
    const view = new DataView(input.buffer, input.byteOffset, samples * 2);
    const step = this.from / this.to;
    const out: number[] = [];
    // Source index -1 is the last sample of the previous frame.
    const at = (index: number) => index < 0 ? (this.previous ?? view.getInt16(0, true)) : view.getInt16(index * 2, true);

    while (this.position <= samples - 1) {
      const base = Math.floor(this.position);
      const fraction = this.position - base;
      const a = at(base);
      const b = base + 1 <= samples - 1 ? at(base + 1) : a;
      out.push(Math.round(a + (b - a) * fraction));
      this.position += step;
    }

    this.position -= samples;

    if (samples > 0) this.previous = view.getInt16((samples - 1) * 2, true);
    const bytes = Buffer.alloc(out.length * 2);
    out.forEach((value, index) => bytes.writeInt16LE(Math.max(-32768, Math.min(32767, value)), index * 2));

    return bytes;
  }
}

const Transcription = Schema.Struct({ text: Schema.optionalKey(Schema.String), finished: Schema.optionalKey(Schema.Boolean) });

const Part = Schema.Struct({
  text: Schema.optionalKey(Schema.String),
  thought: Schema.optionalKey(Schema.Boolean),
  inlineData: Schema.optionalKey(Schema.Struct({ mimeType: Schema.optionalKey(Schema.String), data: Schema.optionalKey(Schema.String) })),
});

const ServerMessage = Schema.Struct({
  setupComplete: Schema.optionalKey(Schema.Struct({ sessionId: Schema.optionalKey(Schema.String) })),
  serverContent: Schema.optionalKey(Schema.Struct({
    modelTurn: Schema.optionalKey(Schema.Struct({ parts: Schema.optionalKey(Schema.Array(Part)) })),
    interrupted: Schema.optionalKey(Schema.Boolean),
    turnComplete: Schema.optionalKey(Schema.Boolean),
    generationComplete: Schema.optionalKey(Schema.Boolean),
    inputTranscription: Schema.optionalKey(Transcription),
    outputTranscription: Schema.optionalKey(Transcription),
  })),
  toolCall: Schema.optionalKey(Schema.Struct({
    functionCalls: Schema.optionalKey(Schema.Array(Schema.Struct({
      id: Schema.optionalKey(Schema.String),
      name: Schema.String,
      args: Schema.optionalKey(Schema.Unknown),
    }))),
  })),
  voiceActivity: Schema.optionalKey(Schema.Struct({ type: Schema.optionalKey(Schema.String), voiceActivityType: Schema.optionalKey(Schema.String) })),
  goAway: Schema.optionalKey(Schema.Struct({ timeLeft: Schema.optionalKey(Schema.String) })),
  error: Schema.optionalKey(Schema.Unknown),
});

const DelegateArgs = Schema.Struct({ summary: Schema.optionalKey(Schema.String), request: Schema.optionalKey(Schema.String) });

function rateOf(mimeType: string | undefined): number {
  const match = /rate=(\d+)/.exec(mimeType ?? '');

  return match ? Number(match[1]) : GEMINI_OUTPUT_RATE;
}

function messageFrom(payload: unknown): Option.Option<typeof ServerMessage.Type> {
  if (Predicate.isString(payload) || Buffer.isBuffer(payload) || Predicate.isUint8Array(payload)) {
    try { return Schema.decodeUnknownOption(ServerMessage)(JSON.parse(Buffer.from(payload).toString('utf8'))); }
    catch { return Option.none(); }
  }

  return Schema.decodeUnknownOption(ServerMessage)(payload);
}

function sanitizeTranscriptChunk(text: string): string {
  // Normalize CRLF/CR to LF and drop NUL / non-whitespace C0 controls that break terminal rendering.
  const normalized = text.replace(/\r\n?/g, '\n');
  let clean = '';

  for (let index = 0; index < normalized.length; index += 1) {
    const code = normalized.charCodeAt(index);

    if (code === 0x0a || code === 0x09 || (code > 0x1f && code !== 0x7f)) clean += normalized[index];
  }

  return clean;
}

function mergeTranscriptChunk(current: string, incoming: string, finished: boolean): { readonly next: string; readonly delta: string } {
  if (!incoming) return { next: current, delta: '' };

  if (!current) return { next: incoming, delta: incoming };

  // Some Gemini Live frames resend the accumulated transcript on `finished: true` or cumulative updates.
  if (finished && incoming.trim() === current.trim()) return { next: current, delta: '' };

  if ((finished || current.includes(' ') || current.length >= 16) && incoming.length > current.length && incoming.startsWith(current)) {
    const delta = incoming.slice(current.length);

    return { next: incoming, delta };
  }

  return { next: `${current}${incoming}`, delta: incoming };
}

/** Stateful because Gemini streams transcripts as chunks and closes them with `finished` or `turnComplete`. */
export class GeminiDecoder {
  private input = '';
  private output = '';
  decode(payload: unknown): Inbound[] {
    const parsed = messageFrom(payload);

    if (Option.isNone(parsed)) return [];
    const message = parsed.value;
    const events: Inbound[] = [];

    if (message.setupComplete) events.push({ type: 'session_ready', sessionId: message.setupComplete.sessionId ?? '' });

    const activity = message.voiceActivity?.voiceActivityType ?? message.voiceActivity?.type;

    if (activity === 'ACTIVITY_START') events.push({ type: 'speech_started', itemId: '' });

    if (activity === 'ACTIVITY_END') events.push({ type: 'speech_stopped', itemId: '' });

    const content = message.serverContent;

    if (content) {
      if (content.interrupted) {
        this.output = '';
        events.push({ type: 'interrupted' });
      }

      const heard = content.inputTranscription;

      if (heard?.text) {
        const merged = mergeTranscriptChunk(this.input, sanitizeTranscriptChunk(heard.text), heard.finished === true);
        this.input = merged.next;

        if (merged.delta) events.push({ type: 'input_transcript_delta', delta: merged.delta });
      }

      if (heard?.finished) events.push(...this.closeInput());

      for (const part of content.modelTurn?.parts ?? []) {
        if (part.thought) continue;
        const data = part.inlineData?.data;

        if (data && (part.inlineData?.mimeType ?? 'audio/pcm').startsWith('audio/')) {
          // The model's reply means the user's turn is over, even without `finished`.
          events.push(...this.closeInput());
          events.push({ type: 'audio_out', audio: data, sampleRate: rateOf(part.inlineData?.mimeType) });
        }
      }

      const said = content.outputTranscription;

      if (said?.text) {
        events.push(...this.closeInput());
        const merged = mergeTranscriptChunk(this.output, sanitizeTranscriptChunk(said.text), said.finished === true);
        this.output = merged.next;

        if (merged.delta) events.push({ type: 'output_transcript_delta', delta: merged.delta });
      }

      if (said?.finished) events.push(...this.closeOutput());

      if (content.turnComplete) {
        events.push(...this.closeInput(), ...this.closeOutput(), { type: 'audio_done' });
      }
    }

    for (const call of message.toolCall?.functionCalls ?? []) {
      if (call.name !== DELEGATE_TOOL_NAME) continue;
      const args = Schema.decodeUnknownOption(DelegateArgs)(call.args);
      const request = Option.isSome(args) ? args.value.request?.trim() ?? '' : '';

      if (!request) continue;
      events.push(...this.closeInput());
      const summary = Option.isSome(args) ? args.value.summary?.trim() : undefined;
      events.push(summary ? { type: 'handoff', callId: call.id ?? '', request, summary } : { type: 'handoff', callId: call.id ?? '', request });
    }

    if (message.goAway) events.push({ type: 'error', message: `Gemini will end this voice session in ${message.goAway.timeLeft ?? 'a moment'}.`, fatal: false });

    return events;
  }
  private closeInput(): Inbound[] {
    const text = this.input.trim();
    this.input = '';

    return text ? [{ type: 'input_transcript_done', text }] : [];
  }
  private closeOutput(): Inbound[] {
    const text = this.output.trim();
    this.output = '';

    return text ? [{ type: 'output_transcript_done', text }] : [];
  }
}

/** Gemini reports setup and auth failures through the close frame. Turn those into actionable messages. */
export function geminiCloseMessage(code: number | undefined, reason: string | undefined): string | undefined {
  const detail = reason?.trim();

  if (code === 1008 || /api key|permission|unauthori[sz]ed|forbidden/i.test(detail ?? '')) {
    return `Gemini rejected GEMINI_API_KEY${detail ? `: ${detail}` : ''}. Check the key and that it has Live API access.`;
  }

  if (code === 1007) return `Gemini refused the voice session setup${detail ? `: ${detail}` : ''}.`;

  if (detail) return `Gemini closed the voice session: ${detail}`;

  if (code !== undefined && code !== 1000) return `Gemini closed the voice session (${code}).`;

  return undefined;
}

/** Live Interactions API expects a bare model ID (without the `models/` prefix). */
export function geminiInteractionsModelId(model: string): string {
  return model.trim().replace(/^models\//, '');
}

/**
 * First frame of a Gemini Live Interactions WebSocket session (`/v1beta/interactions/live`).
 * Required by `gemini-live-duplex-1`; also works with `gemini-live-1`.
 */
export function geminiInteractionsCreate(input: { readonly model: string; readonly voice: string; readonly instructions: string; readonly turnDetection?: TurnDetectionSettings }): Json {
  const model = geminiInteractionsModelId(input.model);
  const duplex = isGeminiDuplexModel(model);
  const detection = input.turnDetection ?? DEFAULT_SETTINGS;
  const audioConfig: Record<string, Json> = { input_stream: `audio/pcm;rate=${GEMINI_INPUT_RATE}` };

  // Duplex 1 handles turn-taking natively and rejects manual/custom VAD knobs.
  if (!duplex) {
    audioConfig.vad_mode = 'auto';
    audioConfig.start_of_speech_sensitivity = detection.vadThreshold >= 0.5 ? 'low' : 'high';
    audioConfig.end_of_speech_sensitivity = 'high';
    audioConfig.prefix_padding_ms = 300;
    audioConfig.silence_duration_ms = detection.vadSilenceDurationMs;
    audioConfig.activity_handling = detection.interruptResponse ? 'start_of_activity_interrupts' : 'no_interruption';
  }

  return {
    event_type: 'interaction.create',
    model,
    store: false,
    system_instruction: input.instructions,
    tools: [{
      type: 'function',
      name: DELEGATE_TOOL_NAME,
      description: DELEGATE_TOOL.description,
      parameters: DELEGATE_TOOL.parameters,
    }],
    generation_config: {
      // Duplex 1 rejects "minimal" thinking_level; "low" gives fastest async tool turnaround.
      thinking_level: duplex ? 'low' : 'minimal',
      speech_config: [{ voice: input.voice }],
      audio_config: audioConfig,
    },
  };
}

export function geminiInteractionsAudio(pcm16k: Uint8Array): Json {
  return { event_type: 'input.audio.append', data: Buffer.from(pcm16k).toString('base64') };
}

export function geminiInteractionsText(text: string): Json {
  return { event_type: 'input', content: [{ type: 'text', text }] };
}

export function geminiInteractionsToolResponse(input: { readonly callId: string; readonly output?: string }): Json {
  const result = input.output
    ? { status: 'ok', retryable: false, result: `[BACKEND] ${input.output}` }
    : { status: 'ok', retryable: false, message: 'Background agent finished. Nothing new to say.' };

  return {
    event_type: 'function_result',
    call_id: input.callId,
    name: DELEGATE_TOOL_NAME,
    is_error: false,
    result,
  };
}

export function geminiInteractionsComplete(): Json {
  return { event_type: 'interaction.complete' };
}

export function isGeminiInteractionsAudio(payload: string): boolean {
  return payload.startsWith('{"event_type":"input.audio.append"');
}

const InteractionsError = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
});

const InteractionsServerMessage = Schema.Struct({
  event_type: Schema.String,
  interaction_id: Schema.optionalKey(Schema.String),
  mime_type: Schema.optionalKey(Schema.String),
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

function interactionsMessageFrom(payload: unknown): Option.Option<typeof InteractionsServerMessage.Type> {
  if (Predicate.isString(payload) || Buffer.isBuffer(payload) || Predicate.isUint8Array(payload)) {
    try { return Schema.decodeUnknownOption(InteractionsServerMessage)(JSON.parse(Buffer.from(payload).toString('utf8'))); }
    catch { return Option.none(); }
  }

  return Schema.decodeUnknownOption(InteractionsServerMessage)(payload);
}

function pcm16Peak(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let peak = 0;

  for (let offset = 0; offset + 1 < bytes.byteLength; offset += 2) {
    const sample = Math.abs(view.getInt16(offset, true));

    if (sample > peak) peak = sample;
  }

  return peak;
}

function interactionsErrorMessage(raw: unknown): string {
  if (Predicate.isString(raw) && raw.trim()) {
    return /api key|permission|unauthori[sz]ed|forbidden/i.test(raw)
      ? `Gemini rejected GEMINI_API_KEY: ${raw.trim()}. Check the key and that it has Live API access.`
      : `Gemini Live error: ${raw.trim()}`;
  }

  const parsed = Schema.decodeUnknownOption(InteractionsError)(raw);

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

/**
 * Decodes Gemini Live Interactions API events into Pi Voice `Inbound` events.
 * Tracks concurrent overlapping transcripts by `transcript_id`, and gates continuous
 * digital-silence output frames on Duplex 1 so `assistantSpeaking` reflects real speech.
 */
export class GeminiInteractionsDecoder {
  private sampleRate = GEMINI_OUTPUT_RATE;
  private readonly transcripts = new Map<string, { readonly source: 'user' | 'model'; text: string }>();
  private speakingAudio = false;
  private silenceHang = 0;
  private readonly gateSilence: boolean;

  constructor(options?: { readonly gateSilence?: boolean }) {
    this.gateSilence = options?.gateSilence ?? false;
  }

  decode(payload: unknown): Inbound[] {
    const parsed = interactionsMessageFrom(payload);

    if (Option.isNone(parsed)) return [];
    const message = parsed.value;
    const events: Inbound[] = [];

    switch (message.event_type) {
      case 'interaction.created':
        events.push({ type: 'session_ready', sessionId: message.interaction_id ?? '' });

        return events;
      case 'interaction.connected':
        events.push({ type: 'session_ready', sessionId: '' });

        return events;
      case 'output.audio.start':
        this.sampleRate = rateOf(message.mime_type);

        return events;
      case 'output.audio.append': {
        const data = message.data;

        if (!data) return events;

        if (!this.gateSilence) {
          events.push({ type: 'audio_out', audio: data, sampleRate: this.sampleRate });

          return events;
        }

        const peak = pcm16Peak(Buffer.from(data, 'base64'));

        if (peak > DUPLEX_SILENCE_PEAK) {
          this.speakingAudio = true;
          this.silenceHang = DUPLEX_SILENCE_HANG_CHUNKS;
          events.push({ type: 'audio_out', audio: data, sampleRate: this.sampleRate });

          return events;
        }

        if (this.speakingAudio) {
          if (this.silenceHang > 0) {
            this.silenceHang -= 1;
            events.push({ type: 'audio_out', audio: data, sampleRate: this.sampleRate });

            if (this.silenceHang === 0) {
              this.speakingAudio = false;
              events.push({ type: 'audio_done' });
            }
          } else {
            this.speakingAudio = false;
            events.push({ type: 'audio_done' });
          }
        }

        return events;
      }

      case 'output.audio.stop':
        if (this.speakingAudio || !this.gateSilence) {
          this.speakingAudio = false;
          this.silenceHang = 0;
          events.push({ type: 'audio_done' });
        }

        return events;
      case 'output.interrupted':
        for (const [id, entry] of this.transcripts) {
          if (entry.source === 'model') this.transcripts.delete(id);
        }

        this.speakingAudio = false;
        this.silenceHang = 0;
        events.push({ type: 'interrupted' });

        return events;
      case 'output.transcript.start':
        if (message.transcript_id) {
          const source = message.source === 'user' ? 'user' : 'model';
          this.transcripts.set(message.transcript_id, { source, text: '' });
        }

        return events;
      case 'output.transcript.delta': {
        if (!message.transcript_id || !message.text || message.transcription_type === 'interim') return events;
        const entry = this.transcripts.get(message.transcript_id);

        if (!entry) return events;
        const delta = sanitizeTranscriptChunk(message.text);

        if (!delta) return events;
        entry.text += delta;
        events.push(entry.source === 'user'
          ? { type: 'input_transcript_delta', delta }
          : { type: 'output_transcript_delta', delta });

        return events;
      }

      case 'output.transcript.stop': {
        if (!message.transcript_id) return events;
        const entry = this.transcripts.get(message.transcript_id);
        this.transcripts.delete(message.transcript_id);
        const text = entry?.text.trim() ?? '';

        if (entry && text) {
          events.push(entry.source === 'user'
            ? { type: 'input_transcript_done', text }
            : { type: 'output_transcript_done', text });
        }

        return events;
      }

      case 'function_call': {
        if (message.name !== DELEGATE_TOOL_NAME) return events;
        const args = Schema.decodeUnknownOption(DelegateArgs)(message.arguments);
        const request = Option.isSome(args) ? args.value.request?.trim() ?? '' : '';

        if (!request) return events;
        const summary = Option.isSome(args) ? args.value.summary?.trim() : undefined;
        events.push(summary
          ? { type: 'handoff', callId: message.call_id ?? '', request, summary }
          : { type: 'handoff', callId: message.call_id ?? '', request });

        return events;
      }

      case 'interaction.requires_reconnection':
        events.push({ type: 'error', message: 'Gemini Live session will reconnect soon.', fatal: false });

        return events;
      case 'error':
        events.push({ type: 'error', message: interactionsErrorMessage(message.error), fatal: true });

        return events;
      default:
        return events;
    }
  }
}
