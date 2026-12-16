import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import { Effect, Option, Predicate, Redacted, Schema } from 'effect';
import { formatCarryover, type CarryoverMessage } from './context-carryover.ts';
import { atomic, requireValue, type Json } from './domain.ts';
import { isGeminiDuplexModel } from './providers.ts';
import { DEFAULT_SETTINGS, type ThinkingLevel } from './settings.ts';
import {
  DELEGATE_TOOL,
  MAX_PENDING_FRAMES,
  bindSocket,
  capabilitiesFor,
  defaultPacerClock,
  loadWebSocket,
  socketData,
  transportErrorMessage,
  type CreateSocket,
  type HeaderSocket,
  type PacerClock,
  type TurnDetectionSettings,
  type VoiceSession,
  type VoiceSessionEvent,
  type VoiceSessionStartOptions,
  type VoiceToolDeclaration,
} from './voice-session.ts';

export const GEMINI_INPUT_RATE = 16_000;

export const GEMINI_OUTPUT_RATE = 24_000;

/** 40 ms single-clock pacer cadence and 16 kHz s16le mono frame size (1280 B). */
export const DUPLEX_KEEPALIVE_INTERVAL_MS = 40;

/** Only emit zero-PCM silence when muted or when no live capture frame arrived for >= 120 ms. */
export const DUPLEX_KEEPALIVE_IDLE_MS = 120;

export const DUPLEX_KEEPALIVE_BYTES = 1_280;

/** Peak int16 amplitude below which a Duplex 1 40 ms output chunk is digital silence (~ -66 dBFS). */
export const DUPLEX_SILENCE_PEAK = 16;

/** Hang tail (6 × 40 ms = 240 ms) so short inter-word pauses stay continuous before emitting audioDone. */
export const DUPLEX_SILENCE_HANG_CHUNKS = 6;

const SILENCE_FRAME_40MS = Buffer.alloc(DUPLEX_KEEPALIVE_BYTES);

/** Live Interactions API expects a bare model ID (without the `models/` prefix). */
export function geminiInteractionsModelId(model: string): string {
  return model.trim().replace(/^models\//, '');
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

function pcm16Peak(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let peak = 0;

  for (let offset = 0; offset + 1 < bytes.byteLength; offset += 2) {
    const sample = Math.abs(view.getInt16(offset, true));

    if (sample > peak) peak = sample;
  }

  return peak;
}

/** Tiny fallback linear resampler used ONLY if a custom SoX capture command delivers non-16kHz PCM. */
class FallbackResampler {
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

    if (samples === 0) return new Uint8Array(0);
    const view = new DataView(input.buffer, input.byteOffset, samples * 2);
    const step = this.from / this.to;
    const out: number[] = [];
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
    this.previous = view.getInt16((samples - 1) * 2, true);
    const bytes = Buffer.alloc(out.length * 2);
    out.forEach((value, index) => bytes.writeInt16LE(Math.max(-32768, Math.min(32767, value)), index * 2));

    return bytes;
  }
}

/**
 * Single-clock outbound audio pacer for Live Interactions full-duplex sessions.
 * Forwards every live 40 ms capture frame directly, and ONLY emits zero-PCM keepalive frames
 * when muted or when no live frame has arrived for >= `idleThresholdMs` (default 120 ms).
 */
export class DuplexAudioPacer {
  private timer: unknown;
  private muted = false;
  private active = false;
  private lastLiveFrameAt = 0;
  private readonly silenceFrame: Uint8Array;
  private readonly onFrame: (pcm16k: Uint8Array, isKeepalive: boolean) => void;
  private readonly intervalMs: number;
  private readonly idleThresholdMs: number;
  private readonly clock: PacerClock;

  constructor(options: {
    readonly onFrame: (pcm16k: Uint8Array, isKeepalive: boolean) => void;
    readonly intervalMs?: number;
    readonly idleThresholdMs?: number;
    readonly clock?: PacerClock;
  }) {
    this.onFrame = options.onFrame;
    this.intervalMs = options.intervalMs ?? DUPLEX_KEEPALIVE_INTERVAL_MS;
    this.idleThresholdMs = options.idleThresholdMs ?? DUPLEX_KEEPALIVE_IDLE_MS;
    this.clock = options.clock ?? defaultPacerClock;
    this.silenceFrame = this.intervalMs === DUPLEX_KEEPALIVE_INTERVAL_MS
      ? SILENCE_FRAME_40MS
      : Buffer.alloc(Math.max(2, Math.round((GEMINI_INPUT_RATE * this.intervalMs) / 1000) * 2));
  }

  start(): void {
    if (this.active || this.intervalMs <= 0) return;
    this.active = true;
    this.lastLiveFrameAt = this.clock.now();
    this.timer = this.clock.setInterval(() => this.tick(), this.intervalMs);
  }

  stop(): void {
    this.active = false;

    if (this.timer !== undefined) this.clock.clearInterval(this.timer);
    this.timer = undefined;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  sendLive(pcm16k: Uint8Array): void {
    if (pcm16k.byteLength === 0) return;
    this.lastLiveFrameAt = this.clock.now();
    this.onFrame(pcm16k, false);
  }

  private tick(): void {
    if (!this.active) return;
    const now = this.clock.now();

    if (this.muted || now - this.lastLiveFrameAt >= this.idleThresholdMs) {
      this.onFrame(this.silenceFrame, true);
    }
  }
}

export interface GeminiInteractionsCreateInput {
  readonly model: string;
  readonly voice: string;
  readonly instructions: string;
  readonly carryover?: readonly CarryoverMessage[];
  readonly tools?: readonly VoiceToolDeclaration[];
  readonly thinkingLevel?: ThinkingLevel;
  readonly googleSearch?: boolean;
  readonly turnDetection?: TurnDetectionSettings;
}

/**
 * First frame of a Gemini Live Interactions WebSocket session (`/v1beta/interactions/live`).
 * Unified for BOTH `gemini-live-duplex-1` (full-duplex) and `gemini-live-1` (turn-based).
 */
export function geminiInteractionsCreate(input: GeminiInteractionsCreateInput): Json {
  const model = geminiInteractionsModelId(input.model);
  const duplex = isGeminiDuplexModel(model);
  const detection = input.turnDetection ?? DEFAULT_SETTINGS;
  const thinkingLevel = input.thinkingLevel ?? DEFAULT_SETTINGS.thinkingLevel;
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

  const declarations = input.tools && input.tools.length > 0 ? input.tools : [DELEGATE_TOOL];

  const tools: Json[] = declarations.map(tool => ({
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));

  if (input.googleSearch) tools.push({ type: 'google_search' });

  const frame: Record<string, Json> = {
    event_type: 'interaction.create',
    model,
    store: false,
    system_instruction: input.instructions,
    tools,
    generation_config: {
      thinking_level: thinkingLevel,
      speech_config: [{ voice: input.voice }],
      audio_config: audioConfig,
    },
  };

  if (input.carryover && input.carryover.length > 0) {
    const seeded = formatCarryover(input.carryover);

    if (seeded) {
      frame.input = [{ type: 'text', text: seeded }];
      frame.input_mode = 'silent';
    }
  }

  return frame;
}

export function geminiInteractionsConnect(interactionId: string): Json {
  return { event_type: 'interaction.connect', id: interactionId };
}

export function geminiInteractionsDisconnect(): Json {
  return { event_type: 'interaction.disconnect' };
}

export function geminiInteractionsComplete(): Json {
  return { event_type: 'interaction.complete' };
}

export function geminiInteractionsAudio(pcm16k: Uint8Array): Json {
  return { event_type: 'input.audio.append', data: Buffer.from(pcm16k).toString('base64') };
}

export function geminiInteractionsVideo(jpegBase64: string): Json {
  return { event_type: 'input.video.append', mime_type: 'image/jpeg', data: jpegBase64 };
}

export function geminiInteractionsText(text: string): Json {
  return { event_type: 'input', content: [{ type: 'text', text }] };
}

export function geminiInteractionsToolResult(callId: string, name: string, resultJson: Json, isError = false): Json {
  return {
    event_type: 'function_result',
    call_id: callId,
    name,
    is_error: isError,
    result: resultJson,
  };
}

export function isGeminiInteractionsAudio(payload: string): boolean {
  return payload.startsWith('{"event_type":"input.audio.append"');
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

const InteractionsError = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
});

const InteractionsUsage = Schema.Struct({
  total_audio_seconds: Schema.optionalKey(Schema.Number),
  total_audio_video_seconds: Schema.optionalKey(Schema.Number),
  total_thought_tokens: Schema.optionalKey(Schema.Number),
  thinking_tokens: Schema.optionalKey(Schema.Number),
});

const InteractionsServerMessage = Schema.Struct({
  event_type: Schema.String,
  interaction_id: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.String),
  usage: Schema.optionalKey(InteractionsUsage),
  total_audio_seconds: Schema.optionalKey(Schema.Number),
  total_audio_video_seconds: Schema.optionalKey(Schema.Number),
  total_thought_tokens: Schema.optionalKey(Schema.Number),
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

function recordArgs(raw: unknown): Readonly<Record<string, unknown>> {
  if (Predicate.isObject(raw) && !Array.isArray(raw)) return raw as Record<string, unknown>;

  if (Predicate.isString(raw)) {
    try {
      const parsed = JSON.parse(raw);

      if (Predicate.isObject(parsed) && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { /* fall through */ }
  }

  return {};
}

export type GeminiDecodedEvent = VoiceSessionEvent | { readonly type: 'requiresReconnection' };

/**
 * Decodes Gemini Live Interactions API events into `VoiceSessionEvent` values.
 * Tracks concurrent overlapping transcripts by `transcript_id`, parses usage counters from
 * `interaction.status_update` / `usage_update`, and gates digital-silence output frames on Duplex 1.
 */
export class GeminiLiveDecoder {
  private readonly transcripts = new Map<string, { readonly source: 'user' | 'assistant'; text: string }>();
  private speakingAudio = false;
  private silenceHang = 0;
  private interactionId = '';
  private readonly gateSilence: boolean;

  constructor(options?: { readonly gateSilence?: boolean }) {
    this.gateSilence = options?.gateSilence ?? false;
  }

  decode(payload: unknown): GeminiDecodedEvent[] {
    const parsed = interactionsMessageFrom(payload);

    if (Option.isNone(parsed)) return [];
    const message = parsed.value;
    const events: GeminiDecodedEvent[] = [];

    switch (message.event_type) {
      case 'interaction.created':
        this.interactionId = message.interaction_id ?? '';
        events.push({ type: 'ready', sessionId: this.interactionId });

        return events;
      case 'interaction.connected':
        events.push({ type: 'ready', sessionId: message.interaction_id ?? this.interactionId });

        return events;
      case 'output.audio.start':
        return events;
      case 'output.audio.append': {
        const data = message.data;

        if (!data) return events;
        const pcm24k = Buffer.from(data, 'base64');

        if (!this.gateSilence) {
          events.push({ type: 'audio', pcm24k });

          return events;
        }

        const peak = pcm16Peak(pcm24k);

        if (peak > DUPLEX_SILENCE_PEAK) {
          this.speakingAudio = true;
          this.silenceHang = DUPLEX_SILENCE_HANG_CHUNKS;
          events.push({ type: 'audio', pcm24k });

          return events;
        }

        if (this.speakingAudio) {
          if (this.silenceHang > 0) {
            this.silenceHang -= 1;
            events.push({ type: 'audio', pcm24k });

            if (this.silenceHang === 0) {
              this.speakingAudio = false;
              events.push({ type: 'audioDone' });
            }
          } else {
            this.speakingAudio = false;
            events.push({ type: 'audioDone' });
          }
        }

        return events;
      }

      case 'output.audio.stop':
        if (this.speakingAudio || !this.gateSilence) {
          this.speakingAudio = false;
          this.silenceHang = 0;
          events.push({ type: 'audioDone' });
        }

        return events;
      case 'output.interrupted':
        for (const [id, entry] of this.transcripts) {
          if (entry.source === 'assistant') this.transcripts.delete(id);
        }

        this.speakingAudio = false;
        this.silenceHang = 0;
        events.push({ type: 'interrupted' });

        return events;
      case 'output.transcript.start':
        if (message.transcript_id) {
          const source = message.source === 'user' ? 'user' : 'assistant';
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
        events.push({
          type: 'transcript',
          id: message.transcript_id,
          source: entry.source,
          delta,
          text: entry.text,
          final: false,
        });

        return events;
      }

      case 'output.transcript.stop': {
        if (!message.transcript_id) return events;
        const entry = this.transcripts.get(message.transcript_id);
        this.transcripts.delete(message.transcript_id);
        const text = entry?.text.trim() ?? '';

        if (entry && text) {
          events.push({
            type: 'transcript',
            id: message.transcript_id,
            source: entry.source,
            delta: '',
            text,
            final: true,
          });
        }

        return events;
      }

      case 'function_call': {
        if (!message.name) return events;
        events.push({
          type: 'toolCall',
          callId: message.call_id ?? '',
          name: message.name,
          args: recordArgs(message.arguments),
        });

        return events;
      }

      case 'interaction.status_update':
      case 'usage_update': {
        const audioSeconds = message.usage?.total_audio_seconds ?? message.total_audio_seconds;
        const videoSeconds = message.usage?.total_audio_video_seconds ?? message.total_audio_video_seconds;
        const thinkingTokens = message.usage?.total_thought_tokens ?? message.usage?.thinking_tokens ?? message.total_thought_tokens;

        const statusEvent: {
          type: 'status';
          state?: string;
          audioSeconds?: number;
          videoSeconds?: number;
          thinkingTokens?: number;
        } = { type: 'status' };

        if (message.status) statusEvent.state = message.status;

        if (audioSeconds !== undefined) statusEvent.audioSeconds = audioSeconds;

        if (videoSeconds !== undefined) statusEvent.videoSeconds = videoSeconds;

        if (thinkingTokens !== undefined) statusEvent.thinkingTokens = thinkingTokens;

        if (statusEvent.state !== undefined || statusEvent.audioSeconds !== undefined || statusEvent.videoSeconds !== undefined || statusEvent.thinkingTokens !== undefined) {
          events.push(statusEvent);
        }

        return events;
      }

      case 'interaction.requires_reconnection':
        events.push({ type: 'requiresReconnection' });

        return events;
      case 'error':
        events.push({ type: 'error', message: interactionsErrorMessage(message.error), fatal: true });

        return events;
      default:
        return events;
    }
  }
}

function closeDetails(code: unknown, reason: unknown): { code?: number; reason?: string } {
  if (Predicate.isObject(code) && !Buffer.isBuffer(code)) {
    const record = code as { code?: unknown; reason?: unknown };

    return closeDetails(record.code, record.reason);
  }

  const out: { code?: number; reason?: string } = {};

  if (Predicate.isNumber(code)) out.code = code;

  if (Buffer.isBuffer(reason) || Predicate.isString(reason)) out.reason = reason.toString();

  return out;
}

export interface GeminiLiveSessionOptions {
  readonly apiKey: Redacted.Redacted<string>;
  readonly model: string;
  readonly voice: string;
  readonly instructions: string;
  readonly wsUrl: string;
  readonly thinkingLevel?: ThinkingLevel;
  readonly googleSearch?: boolean;
  readonly turnDetection?: TurnDetectionSettings;
  readonly inputSampleRate?: number;
  readonly createSocket: CreateSocket;
  /** Override Duplex 1 pacer interval (ms). 0 disables keepalive. */
  readonly keepaliveIntervalMs?: number;
  /** Override idle threshold before silence keepalive fires (ms). */
  readonly keepaliveIdleMs?: number;
  readonly clock?: PacerClock;
}

/**
 * Unified Gemini Live Interactions WebSocket session serving BOTH
 * `gemini-live-duplex-1` (full-duplex) and `gemini-live-1` (turn-based).
 */
export function createGeminiLiveSession(options: GeminiLiveSessionOptions): VoiceSession {
  const capabilities = capabilitiesFor('gemini', options.model);
  const duplex = capabilities.fullDuplex;
  const events = new EventEmitter();
  const decoder = new GeminiLiveDecoder({ gateSilence: duplex });
  const inputSampleRate = options.inputSampleRate ?? GEMINI_INPUT_RATE;
  const fallbackResampler = inputSampleRate !== GEMINI_INPUT_RATE ? new FallbackResampler(inputSampleRate, GEMINI_INPUT_RATE) : undefined;
  const pending: string[] = [];
  let socket: HeaderSocket | undefined;
  let opened = false;
  let ready = false;
  let closed = false;
  let reconnecting = false;
  let interactionId = '';
  let handshakePayload: string | undefined;

  function writeTo(target: HeaderSocket | undefined, payload: string): void {
    if (!target) return;

    try { target.send(payload); } catch { /* socket closing; close handler reports it */ }
  }

  function enqueueOrSend(message: Json): void {
    if (closed) return;
    const payload = JSON.stringify(message);

    if (ready && socket) {
      writeTo(socket, payload);

      return;
    }

    if (isGeminiInteractionsAudio(payload) && pending.filter(isGeminiInteractionsAudio).length >= MAX_PENDING_FRAMES) {
      const index = pending.findIndex(isGeminiInteractionsAudio);

      if (index >= 0) pending.splice(index, 1);
    }

    pending.push(payload);
  }

  const pacerOptions: {
    onFrame: (pcm16k: Uint8Array, isKeepalive: boolean) => void;
    intervalMs?: number;
    idleThresholdMs?: number;
    clock?: PacerClock;
  } = {
    onFrame: pcm16k => { enqueueOrSend(geminiInteractionsAudio(pcm16k)); },
  };

  if (options.keepaliveIntervalMs !== undefined) pacerOptions.intervalMs = options.keepaliveIntervalMs;

  if (options.keepaliveIdleMs !== undefined) pacerOptions.idleThresholdMs = options.keepaliveIdleMs;

  if (options.clock) pacerOptions.clock = options.clock;
  const pacer = new DuplexAudioPacer(pacerOptions);

  function sendHandshake(): void {
    if (!opened || !handshakePayload || !socket) return;
    writeTo(socket, handshakePayload);
    handshakePayload = undefined;
  }

  function attachSocket(next: HeaderSocket): void {
    socket = next;
    opened = false;

    bindSocket(next, 'open', () => {
      if (socket !== next || closed) return;
      opened = true;
      sendHandshake();
    });

    bindSocket(next, 'message', value => {
      if (socket !== next || closed) return;

      for (const decoded of decoder.decode(socketData(value))) {
        if (decoded.type === 'requiresReconnection') {
          initiateReconnect();
          continue;
        }

        if (decoded.type === 'ready') {
          if (decoded.sessionId) interactionId = decoded.sessionId;
          const wasReady = ready;
          ready = true;
          reconnecting = false;

          for (const payload of pending.splice(0)) writeTo(next, payload);

          if (duplex) pacer.start();

          if (!wasReady) events.emit('event', decoded);
          continue;
        }

        events.emit('event', decoded);
      }
    });

    bindSocket(next, 'close', (code, reason) => {
      if (socket !== next || closed) return;
      pacer.stop();
      const details = closeDetails(code, reason);
      const message = geminiCloseMessage(details.code, details.reason);

      if (message && !ready) events.emit('event', { type: 'error', message, fatal: true } satisfies VoiceSessionEvent);
      events.emit('event', message && ready ? { type: 'closed', reason: message } satisfies VoiceSessionEvent : { type: 'closed' } satisfies VoiceSessionEvent);
    });

    bindSocket(next, 'error', value => {
      if (socket !== next || closed) return;
      pacer.stop();
      const raw = transportErrorMessage(value);
      const message = /401|403/.test(raw) ? `Gemini rejected GEMINI_API_KEY (${raw}).` : raw;
      events.emit('event', { type: 'error', message, fatal: true } satisfies VoiceSessionEvent);
    });
  }

  function openSocket(): HeaderSocket {
    return options.createSocket(options.wsUrl, {
      headers: { 'x-goog-api-key': Redacted.value(options.apiKey) },
    });
  }

  function initiateReconnect(): void {
    if (closed || reconnecting || !interactionId) return;
    reconnecting = true;
    ready = false;
    pacer.stop();
    events.emit('event', { type: 'reconnecting', sessionId: interactionId } satisfies VoiceSessionEvent);

    const previous = socket;
    // Detach previous socket before closing so its close event does not terminate the voice session.
    socket = undefined;

    if (previous) {
      if (opened) writeTo(previous, JSON.stringify(geminiInteractionsDisconnect()));

      try { previous.close(); } catch { /* already closed */ }
    }

    handshakePayload = JSON.stringify(geminiInteractionsConnect(interactionId));
    attachSocket(openSocket());
  }

  attachSocket(openSocket());

  async function shutdown(sendComplete: boolean): Promise<void> {
    if (closed) return;
    closed = true;
    pacer.stop();
    const current = socket;
    socket = undefined;

    if (current && opened && ready) {
      writeTo(current, JSON.stringify(sendComplete ? geminiInteractionsComplete() : geminiInteractionsDisconnect()));
    }

    try { current?.close(); } catch { /* already closed */ }

    events.removeAllListeners();
  }

  const session: {
    kind: 'gemini-live';
    capabilities: VoiceSession['capabilities'];
    start: VoiceSession['start'];
    sendAudio: VoiceSession['sendAudio'];
    sendToolResult: VoiceSession['sendToolResult'];
    sendContextText?: (text: string) => void;
    sendVideoFrame?: (jpegBase64: string) => void;
    setMuted: (muted: boolean) => void;
    onEvent: VoiceSession['onEvent'];
    complete: VoiceSession['complete'];
    disconnect: VoiceSession['disconnect'];
  } = {
    kind: 'gemini-live',
    capabilities,
    async start(startOptions: VoiceSessionStartOptions) {
      const createInput: {
        model: string;
        voice: string;
        instructions: string;
        carryover?: readonly CarryoverMessage[];
        tools?: readonly VoiceToolDeclaration[];
        thinkingLevel?: ThinkingLevel;
        googleSearch?: boolean;
        turnDetection?: TurnDetectionSettings;
      } = {
        model: startOptions.model || options.model,
        voice: startOptions.voice || options.voice,
        instructions: startOptions.instructions || options.instructions,
      };

      if (startOptions.carryover && startOptions.carryover.length > 0) createInput.carryover = startOptions.carryover;

      if (startOptions.tools && startOptions.tools.length > 0) createInput.tools = startOptions.tools;

      if (options.thinkingLevel) createInput.thinkingLevel = options.thinkingLevel;

      if (options.googleSearch !== undefined) createInput.googleSearch = options.googleSearch;

      if (options.turnDetection) createInput.turnDetection = options.turnDetection;

      handshakePayload = JSON.stringify(geminiInteractionsCreate(createInput));
      sendHandshake();
    },
    sendAudio(pcm) {
      if (closed) return;
      const pcm16k = fallbackResampler ? fallbackResampler.push(pcm) : pcm;

      if (pcm16k.byteLength === 0) return;

      if (duplex) {
        pacer.sendLive(pcm16k);

        return;
      }

      enqueueOrSend(geminiInteractionsAudio(pcm16k));
    },
    sendToolResult(callId, name, resultJson, isError = false) {
      enqueueOrSend(geminiInteractionsToolResult(callId, name, resultJson, isError));
    },
    setMuted(muted) {
      pacer.setMuted(muted);
    },
    onEvent(listener) {
      events.on('event', listener);

      return () => { events.off('event', listener); };
    },
    complete: () => shutdown(true),
    disconnect: () => shutdown(false),
  };

  if (capabilities.midSessionText) {
    session.sendContextText = (text: string) => { enqueueOrSend(geminiInteractionsText(text)); };
  }

  if (duplex) {
    session.sendVideoFrame = (jpegBase64: string) => { enqueueOrSend(geminiInteractionsVideo(jpegBase64)); };
  }

  return session;
}

export const acquireGeminiLiveSession = Effect.fn('acquireGeminiLiveSession')(function*(
  options: Omit<GeminiLiveSessionOptions, 'createSocket'> & { readonly createSocket?: CreateSocket },
) {
  yield* atomic(() => {
    requireValue(Redacted.value(options.apiKey).trim(), 'Gemini voice needs GEMINI_API_KEY in the environment.', 'missing-key');
  });
  const createSocket = options.createSocket ?? (yield* loadWebSocket());
  const session = createGeminiLiveSession({ ...options, createSocket });
  yield* Effect.acquireRelease(Effect.succeed(session), resource => Effect.promise(() => resource.complete()));

  return session;
});
