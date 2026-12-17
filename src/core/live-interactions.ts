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

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);

  for (let index = 0; index < BASE64_ALPHABET.length; index += 1) {
    table[BASE64_ALPHABET.charCodeAt(index)] = index;
  }

  return table;
})();

export function encodeBase64(bytes: Uint8Array): string {
  const length = bytes.length;

  if (length === 0) return '';

  const chunks: string[] = [];

  for (let index = 0; index < length; index += 3) {
    const a = bytes[index] ?? 0;
    const b = index + 1 < length ? (bytes[index + 1] ?? 0) : 0;
    const c = index + 2 < length ? (bytes[index + 2] ?? 0) : 0;
    const triple = (a << 16) | (b << 8) | c;

    chunks.push(
      BASE64_ALPHABET[(triple >> 18) & 63] ?? 'A',
      BASE64_ALPHABET[(triple >> 12) & 63] ?? 'A',
      index + 1 < length ? (BASE64_ALPHABET[(triple >> 6) & 63] ?? 'A') : '=',
      index + 2 < length ? (BASE64_ALPHABET[triple & 63] ?? 'A') : '=',
    );
  }

  return chunks.join('');
}

export function decodeBase64(encoded: string): Uint8Array {
  const cleaned = encoded.replace(/[\r\n\s]+/g, '');

  if (cleaned.length === 0) return new Uint8Array(0);

  let padding = 0;

  if (cleaned.endsWith('==')) padding = 2;
  else if (cleaned.endsWith('=')) padding = 1;

  const outputLength = Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
  const output = new Uint8Array(outputLength);
  let outIndex = 0;

  for (let index = 0; index < cleaned.length; index += 4) {
    const c0 = cleaned.charCodeAt(index);
    const c1 = cleaned.charCodeAt(index + 1);
    const c2 = cleaned.charCodeAt(index + 2);
    const c3 = cleaned.charCodeAt(index + 3);

    const v0 = c0 < 128 ? (BASE64_LOOKUP[c0] ?? 0) : 0;
    const v1 = c1 < 128 ? (BASE64_LOOKUP[c1] ?? 0) : 0;
    const v2 = c2 < 128 ? (BASE64_LOOKUP[c2] ?? 0) : 0;
    const v3 = c3 < 128 ? (BASE64_LOOKUP[c3] ?? 0) : 0;

    const triple = ((v0 < 0 ? 0 : v0) << 18)
      | ((v1 < 0 ? 0 : v1) << 12)
      | ((v2 < 0 ? 0 : v2) << 6)
      | (v3 < 0 ? 0 : v3);

    if (outIndex < outputLength) output[outIndex++] = (triple >> 16) & 0xff;

    if (outIndex < outputLength) output[outIndex++] = (triple >> 8) & 0xff;

    if (outIndex < outputLength) output[outIndex++] = triple & 0xff;
  }

  return output;
}

export function pcm16Peak(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let peak = 0;

  for (let offset = 0; offset + 1 < bytes.byteLength; offset += 2) {
    const sample = Math.abs(view.getInt16(offset, true));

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

function sanitizeTranscriptChunk(text: string): string {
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
  let raw: unknown;

  try {
    raw = JSON.parse(rawJsonText);
  } catch {
    return [];
  }

  const parsed = decodeServerStruct(raw);

  if (Option.isNone(parsed)) return [];
  const message = parsed.value;

  if (message.event_type.startsWith('step.')) return [];

  switch (message.event_type) {
    case 'interaction.created':
      return [{ tag: 'created', interactionId: message.interaction_id ?? message.id ?? '' }];
    case 'interaction.connected':
      return [{ tag: 'connected', interactionId: message.interaction_id ?? message.id ?? '' }];
    case 'output.audio.start':
      return [{ tag: 'audio_start' }];
    case 'output.audio.append': {
      if (!message.data) return [];
      const pcm24k = decodeBase64(message.data);

      return pcm24k.byteLength > 0 ? [{ tag: 'audio_chunk', pcm24k, peak: pcm16Peak(pcm24k) }] : [];
    }

    case 'output.audio.stop':
      return [{ tag: 'audio_stop' }];
    case 'output.interrupted':
      return [{ tag: 'interrupted' }];
    case 'output.transcript.start': {
      if (!message.transcript_id) return [];

      return [{
        tag: 'transcript_start',
        transcriptId: message.transcript_id,
        source: message.source === 'user' ? 'user' : 'model',
      }];
    }

    case 'output.transcript.delta': {
      if (!message.transcript_id || !message.text) return [];
      const clean = sanitizeTranscriptChunk(message.text);

      if (!clean) return [];

      return [{
        tag: 'transcript_delta',
        transcriptId: message.transcript_id,
        text: clean,
        interim: message.transcription_type === 'interim',
      }];
    }

    case 'output.transcript.stop':
      return message.transcript_id ? [{ tag: 'transcript_stop', transcriptId: message.transcript_id }] : [];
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
