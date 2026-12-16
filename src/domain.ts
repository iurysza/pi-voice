import { Effect, Option, Predicate, Schema } from 'effect';

export class VoiceError extends Schema.TaggedError<VoiceError>()('VoiceError', { code: Schema.String, message: Schema.String }) {}

export function isError(error: unknown): error is Error {
  return Predicate.isError(error);
}

export function errorMessage(error: Error): string {
  return error.message;
}

export function errorCode(error: Error): string | undefined {
  const parsed = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.String }))(error);

  return Option.isSome(parsed) ? parsed.value.code : undefined;
}

export const boundaryError = (error: Error): VoiceError => error instanceof VoiceError ? error : new VoiceError({ code: errorCode(error) ?? 'voice-failed', message: errorMessage(error) });

export const atomic = <A>(operation: () => A): Effect.Effect<A, VoiceError> => Effect.try({
  try: operation,
  catch: error => isError(error) ? boundaryError(error) : new VoiceError({ code: 'voice-failed', message: 'Local voice operation failed' }),
});

export function requireValue<T>(condition: T, message: string, code = 'invalid-request'): asserts condition {
  if (!condition) throw new VoiceError({ code, message });
}

export type Json = typeof Schema.Json.Type;

export function decodeJson<S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, value: unknown, label = 'Invalid input'): S['Type'] {
  try { return Schema.decodeUnknownSync(schema)(value); }
  catch { throw new VoiceError({ code: 'invalid-request', message: label }); }
}

export const Phase = Schema.Literals(['inactive', 'starting', 'active', 'stopping']);

export type Phase = typeof Phase.Type;

export const StartupRetry = Schema.Literals(['available', 'used', 'waitingForStop']);

export type StartupRetry = typeof StartupRetry.Type;

export const Speech = Schema.Struct({ id: Schema.Number, text: Schema.String, generation: Schema.Number });

export type Speech = typeof Speech.Type;

export const Interleaved = Schema.Struct({ role: Schema.String, text: Schema.String });

export const VoiceUsage = Schema.Struct({
  audioSeconds: Schema.Number,
  videoSeconds: Schema.Number,
  thinkingTokens: Schema.Number,
});

export type VoiceUsage = typeof VoiceUsage.Type;

export const VoiceState = Schema.Struct({
  phase: Phase,
  attemptId: Schema.Number,
  startupRetry: StartupRetry,
  microphoneMuted: Schema.Boolean,
  speakerSuppressed: Schema.Boolean,
  userSpeaking: Schema.Boolean,
  assistantSpeaking: Schema.Boolean,
  reconnecting: Schema.Boolean,
  inputGeneration: Schema.Number,
  latestInputWasVoice: Schema.Boolean,
  pendingTypedInput: Schema.NullOr(Schema.String),
  latestVoiceFingerprint: Schema.NullOr(Schema.String),
  transcriptRole: Schema.NullOr(Schema.String),
  transcript: Schema.String,
  interleaved: Schema.NullOr(Interleaved),
  pendingSpeech: Schema.Array(Speech),
  nextSpeechId: Schema.Number,
  backendStarted: Schema.Boolean,
  transportReady: Schema.Boolean,
  agentTurnRunning: Schema.Boolean,
  awaitingDelegation: Schema.Boolean,
  failure: Schema.NullOr(Schema.String),
  micHistory: Schema.Array(Schema.Number),
  speakerHistory: Schema.Array(Schema.Number),
  heardUntil: Schema.NullOr(Schema.Number),
  usage: VoiceUsage,
});

export type VoiceState = typeof VoiceState.Type;

export const MAX_TRANSCRIPT_BYTES = 1024;

export const ECHO_TAIL_MS = 300;

export const ECHO_GUARD_MODES = ['auto', 'on', 'off'] as const;

export type EchoGuardMode = typeof ECHO_GUARD_MODES[number];

/** `auto` enables true full-duplex when the Rust AEC host is active, and half-duplex only on SoX fallback. */
export type EchoGuard = { readonly mode: EchoGuardMode; readonly tailMs: number };

export function effectiveHalfDuplex(echo: EchoGuard, hostSupportsAec: boolean): boolean {
  if (echo.mode === 'on') return true;

  if (echo.mode === 'off') return false;

  return !hostSupportsAec;
}

export const LEVEL_HISTORY_MAX = 40;

export const LEVEL_SAMPLE_MS = 100;

export const HEARD_FLASH_MS = 400;

export const METER_FLOOR = 0.02;

export const METER_FULL_SCALE = 0.5;

/** Peak of an s16le block as 0..1: max |sample| / 32767. */
export function peakOf(pcm: Uint8Array): number {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let peak = 0;

  for (let offset = 0; offset + 1 < pcm.byteLength; offset += 2) {
    const magnitude = Math.abs(view.getInt16(offset, true));

    if (magnitude > peak) peak = magnitude;
  }

  return Math.min(1, peak / 32767);
}

/** Map a 0..1 peak to a 0..255 meter value. */
export function intensity(peak: number): number {
  const scaled = (peak - METER_FLOOR) / (METER_FULL_SCALE - METER_FLOOR) * 255;

  if (!Number.isFinite(scaled)) return 0;

  return Math.min(255, Math.max(0, Math.round(scaled)));
}

function pushLevel(history: readonly number[], value: number): readonly number[] {
  return [...history, value].slice(-LEVEL_HISTORY_MAX);
}

function unchangedLevels(before: readonly number[], after: readonly number[]): boolean {
  // A silent history shifts into an identical one; an empty start counts as silent.
  if (after.at(-1) === 0 && before.every(value => value === 0)) return true;

  return before.length === after.length && before.every((value, index) => value === after[index]);
}

/** Append one 100 ms sample. Returns the same object when nothing visible changed. */
export function sampleLevels(state: VoiceState, micPeak: number, speakerPeak: number, now: number): VoiceState {
  const heardUntil = state.heardUntil !== null && now < state.heardUntil ? state.heardUntil : null;
  const micHistory = pushLevel(state.micHistory, intensity(micPeak));
  const speakerHistory = pushLevel(state.speakerHistory, intensity(speakerPeak));
  // A full, silent history shifts to an identical one, so the render is skipped.
  const micSame = unchangedLevels(state.micHistory, micHistory);
  const speakerSame = unchangedLevels(state.speakerHistory, speakerHistory);

  if (micSame && speakerSame && heardUntil === state.heardUntil) return state;

  return { ...state, micHistory, speakerHistory, heardUntil };
}

export function noteHeard(state: VoiceState, now: number): VoiceState {
  if (state.phase !== 'active' && state.phase !== 'starting') return state;

  return { ...state, heardUntil: now + HEARD_FLASH_MS };
}

export function pcmDurationMs(bytes: number, sampleRate: number): number {
  return bytes / 2 / sampleRate * 1000;
}

export function echoTailMs(paddingMs: number): number {
  return 2 * paddingMs + ECHO_TAIL_MS;
}

export function initialState(): VoiceState {
  return {
    phase: 'inactive',
    attemptId: 0,
    startupRetry: 'available',
    microphoneMuted: false,
    speakerSuppressed: false,
    userSpeaking: false,
    assistantSpeaking: false,
    reconnecting: false,
    inputGeneration: 0,
    latestInputWasVoice: false,
    pendingTypedInput: null,
    latestVoiceFingerprint: null,
    transcriptRole: null,
    transcript: '',
    interleaved: null,
    pendingSpeech: [],
    nextSpeechId: 1,
    backendStarted: false,
    transportReady: false,
    agentTurnRunning: false,
    awaitingDelegation: false,
    failure: null,
    micHistory: [],
    speakerHistory: [],
    heardUntil: null,
    usage: { audioSeconds: 0, videoSeconds: 0, thinkingTokens: 0 },
  };
}

export function boundText(text: string, limit = MAX_TRANSCRIPT_BYTES): string {
  if (Buffer.byteLength(text, 'utf8') <= limit) return text;
  let end = text.length;

  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > limit) end -= 1;

  if (end > 0) {
    const last = text.charCodeAt(end - 1);

    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  }

  return text.slice(0, end);
}

export function fingerprint(text: string): string {
  const input = text.trim();
  let hash = 0xcbf29ce484222325n;

  for (const byte of Buffer.from(input, 'utf8')) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }

  return `${input.length}:${hash.toString(16)}`;
}

function maybeActivate(state: VoiceState): VoiceState {
  if (state.phase !== 'starting' || !state.backendStarted || !state.transportReady) return state;

  return {
    ...state,
    phase: 'active',
    latestInputWasVoice: !state.agentTurnRunning || state.awaitingDelegation,
    failure: null,
  };
}

export function beginStart(state: VoiceState, input?: { readonly agentTurnRunning?: boolean; readonly startupRetry?: StartupRetry }): VoiceState {
  if (state.phase === 'stopping') return { ...state, startupRetry: 'used', failure: 'Voice conversation is still stopping.' };

  if (state.phase !== 'inactive') return beginStop(state);

  return {
    ...initialState(),
    microphoneMuted: state.microphoneMuted,
    attemptId: state.attemptId + 1,
    phase: 'starting',
    agentTurnRunning: input?.agentTurnRunning === true,
    startupRetry: input?.startupRetry ?? 'available',
  };
}

export function markBackendStarted(state: VoiceState): VoiceState {
  if (state.phase !== 'starting') return state;

  return maybeActivate({ ...state, backendStarted: true });
}

export function markTransportReady(state: VoiceState): VoiceState {
  if (state.phase === 'active' && state.reconnecting) return { ...state, reconnecting: false };

  if (state.phase !== 'starting') return state;

  return maybeActivate({ ...state, transportReady: true, reconnecting: false });
}

export function setReconnecting(state: VoiceState, reconnecting: boolean): VoiceState {
  if (state.phase !== 'active' && state.phase !== 'starting') return state;

  return { ...state, reconnecting };
}

export function noteUsage(
  state: VoiceState,
  patch: { readonly audioSeconds?: number; readonly videoSeconds?: number; readonly thinkingTokens?: number },
): VoiceState {
  if (state.phase !== 'active' && state.phase !== 'starting') return state;
  const audioSeconds = patch.audioSeconds !== undefined ? Math.max(state.usage.audioSeconds, patch.audioSeconds) : state.usage.audioSeconds;
  const videoSeconds = patch.videoSeconds !== undefined ? Math.max(state.usage.videoSeconds, patch.videoSeconds) : state.usage.videoSeconds;
  const thinkingTokens = patch.thinkingTokens !== undefined ? Math.max(state.usage.thinkingTokens, patch.thinkingTokens) : state.usage.thinkingTokens;

  if (
    audioSeconds === state.usage.audioSeconds
    && videoSeconds === state.usage.videoSeconds
    && thinkingTokens === state.usage.thinkingTokens
  ) return state;

  return { ...state, usage: { audioSeconds, videoSeconds, thinkingTokens } };
}

export function beginStop(state: VoiceState): VoiceState {
  if (state.phase === 'inactive' || state.phase === 'stopping') return state;

  return { ...state, phase: 'stopping', startupRetry: 'used', speakerSuppressed: true };
}

export function reset(state: VoiceState): VoiceState {
  return {
    ...initialState(),
    microphoneMuted: state.microphoneMuted,
    attemptId: state.attemptId,
    startupRetry: state.startupRetry === 'waitingForStop' ? 'used' : 'available',
    failure: state.phase === 'inactive' ? state.failure : null,
  };
}

export function fail(state: VoiceState, message: string): VoiceState {
  return { ...reset(state), failure: message };
}

export function requestRetry(state: VoiceState): VoiceState | undefined {
  if (state.phase !== 'starting' || state.startupRetry !== 'available') return undefined;

  return { ...state, phase: 'stopping', startupRetry: 'waitingForStop', failure: 'Voice connection timed out. Retrying once after cleanup.' };
}

export function toggleMute(state: VoiceState): VoiceState {
  if (state.phase !== 'active' && state.phase !== 'starting') return state;

  return { ...state, microphoneMuted: !state.microphoneMuted };
}

export function setSpeakerSuppressed(state: VoiceState, suppressed: boolean): VoiceState {
  if (state.phase !== 'active' && state.phase !== 'starting') return state;

  return { ...state, speakerSuppressed: suppressed };
}

export function noteUserSpeech(state: VoiceState, speaking: boolean): VoiceState {
  if (state.phase !== 'active' && state.phase !== 'starting') return state;

  return { ...state, userSpeaking: speaking };
}

export function setAssistantSpeaking(state: VoiceState, speaking: boolean): VoiceState {
  if (state.phase !== 'active' && state.phase !== 'starting') return state;

  return { ...state, assistantSpeaking: speaking };
}

export function micOpen(state: VoiceState, halfDuplex: boolean): boolean {
  return (state.phase === 'active' || state.phase === 'starting')
    && !state.microphoneMuted && !(halfDuplex && state.assistantSpeaking);
}

export function noteTypedInput(state: VoiceState, text: string): VoiceState {
  if (state.phase !== 'active') return state;

  // Suppress auto-speaking the typed Pi turn's result, but NEVER mute conversational voice playback.
  return {
    ...state,
    latestInputWasVoice: false,
    inputGeneration: state.inputGeneration + 1,
    pendingTypedInput: text,
    pendingSpeech: [],
  };
}

export function noteVoiceInput(state: VoiceState, input: string, source?: string): { state: VoiceState; maySpeak: boolean } {
  if (state.phase !== 'starting' && state.phase !== 'active') return { state, maySpeak: false };
  const tailFlush = source === 'transcript_tail_flush';
  const voiceFingerprint = fingerprint(input);
  const stale = !state.latestInputWasVoice && state.latestVoiceFingerprint === voiceFingerprint;
  const maySpeak = !tailFlush && !stale;

  if (!maySpeak) return { state, maySpeak };

  return {
    state: {
      ...state,
      inputGeneration: state.latestInputWasVoice ? state.inputGeneration : state.inputGeneration + 1,
      latestInputWasVoice: true,
      speakerSuppressed: false,
      pendingTypedInput: null,
      latestVoiceFingerprint: voiceFingerprint,
      awaitingDelegation: !tailFlush,
    },
    maySpeak,
  };
}

function normalizeTranscriptText(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

export function applyTranscriptDelta(state: VoiceState, role: string, delta: string): VoiceState {
  if (state.phase === 'inactive') return state;

  const interleaved = state.transcriptRole && state.transcriptRole !== role && state.transcript
    ? { role: state.transcriptRole, text: state.transcript }
    : state.interleaved;

  const transcript = state.transcriptRole === role ? state.transcript : '';

  return { ...state, interleaved, transcriptRole: role, transcript: boundText(`${transcript}${normalizeTranscriptText(delta)}`) };
}

export function completeTranscript(state: VoiceState, role: string, text: string): VoiceState {
  if (state.phase === 'inactive') return state;
  const next = applyTranscriptDelta(state, role, '');
  const normalized = normalizeTranscriptText(text);

  return { ...next, transcript: boundText(normalized || next.transcript), transcriptRole: role };
}

export function queueSpeech(state: VoiceState, text: string): VoiceState {
  if (state.phase !== 'active' || !state.latestInputWasVoice || !state.awaitingDelegation) return state;

  return {
    ...state,
    nextSpeechId: state.nextSpeechId + 1,
    pendingSpeech: [...state.pendingSpeech, { id: state.nextSpeechId, text, generation: state.inputGeneration }],
  };
}

export function completeDelegation(state: VoiceState): VoiceState {
  return { ...state, awaitingDelegation: false };
}

export function takeQueuedSpeech(state: VoiceState): { state: VoiceState; speech: Speech | undefined } {
  if (state.pendingSpeech.length === 0) return { state, speech: undefined };
  const speech = state.pendingSpeech[0];
  const next = { ...state, pendingSpeech: state.pendingSpeech.slice(1) };

  if (!speech || speech.generation !== next.inputGeneration || !next.latestInputWasVoice) return { state: next, speech: undefined };

  return { state: next, speech };
}

export type FooterIconRole = 'accent' | 'dim' | 'muted' | 'warning' | 'error' | 'success';

export type StatusPresentation = {
  readonly glyph: string;
  readonly label: string;
  readonly role: FooterIconRole;
};

/** Nerd Font glyphs. Connecting uses Font Awesome `fa-spinner`, not Codicon loading. New states use Font Awesome: microphone, volume-up, ellipsis-h, times. */
export const STATUS_GLYPH = {
  listening: '\u{EC1C}',
  muted: '\u{EB24}',
  connecting: '\u{F110}',
  typing: '\u{F097B}',
  hearing: '\u{F130}',
  speaking: '\u{F028}',
  thinking: '\u{F141}',
  error: '\u{F00D}',
} as const;

export function statusPresentation(state: VoiceState): StatusPresentation | undefined {
  if (state.phase === 'inactive' && state.failure !== null) return { glyph: STATUS_GLYPH.error, label: 'error', role: 'error' };

  if (state.phase === 'inactive') return undefined;

  if (state.phase === 'starting') return { glyph: STATUS_GLYPH.connecting, label: 'connecting', role: 'dim' };

  if (state.phase === 'stopping') return { glyph: STATUS_GLYPH.connecting, label: 'stopping', role: 'dim' };

  if (state.reconnecting) return { glyph: STATUS_GLYPH.connecting, label: 'reconnecting', role: 'dim' };

  if (state.microphoneMuted) return { glyph: STATUS_GLYPH.muted, label: 'muted', role: 'muted' };

  if (state.speakerSuppressed) return { glyph: STATUS_GLYPH.typing, label: 'typing', role: 'warning' };

  if (state.userSpeaking) return { glyph: STATUS_GLYPH.hearing, label: 'hearing', role: 'accent' };

  if (state.assistantSpeaking) return { glyph: STATUS_GLYPH.speaking, label: 'speaking', role: 'success' };

  if (state.awaitingDelegation) return { glyph: STATUS_GLYPH.thinking, label: 'thinking', role: 'muted' };

  return { glyph: STATUS_GLYPH.listening, label: 'listening', role: 'accent' };
}

export function statusLine(state: VoiceState): string | undefined {
  const presentation = statusPresentation(state);

  return presentation ? `${presentation.glyph}  ${presentation.label}` : undefined;
}

export const FOOTER_ICON = STATUS_GLYPH.listening;

export const FOOTER_STATUS_KEY = 'pi-voice';

export function footerIconRole(state: VoiceState): FooterIconRole | undefined {
  return statusPresentation(state)?.role;
}
