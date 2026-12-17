import { Schema } from 'effect';
import {
  DUPLEX_SILENCE_HANG_CHUNKS,
  DUPLEX_SILENCE_PEAK,
  classifyCloseMessage,
  normalizeModelId,
} from './live-interactions.ts';

export class VoiceError extends Schema.TaggedError<VoiceError>()('VoiceError', {
  code: Schema.String,
  message: Schema.String,
}) {}

export const VOICE_MODES = ['duplex', 'live'] as const;

export type VoiceMode = typeof VOICE_MODES[number];

export const GEMINI_DUPLEX_MODEL = 'gemini-live-duplex-1';

export const GEMINI_LIVE_MODEL = 'gemini-live-1';

export const DEFAULT_GEMINI_VOICE = 'Aoede';

export const GEMINI_VOICES = ['Puck', 'Charon', 'Kore', 'Fenrir', 'Aoede', 'Zephyr', 'Fola'] as const;

export const GEMINI_ALL_VOICES = [
  'Zephyr', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Leda', 'Orus', 'Aoede', 'Fola', 'Callirrhoe', 'Autonoe', 'Enceladus', 'Iapetus', 'Umbriel', 'Algieba', 'Despina',
  'Erinome', 'Algenib', 'Rasalgethi', 'Laomedeia', 'Achernar', 'Alnilam', 'Schedar', 'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi', 'Vindemiatrix',
  'Sadachbia', 'Sadaltager', 'Sulafat',
] as const;

const GEMINI_VOICE_SET: ReadonlySet<string> = new Set(GEMINI_ALL_VOICES);

export function isKnownGeminiVoice(voice: string): boolean {
  return GEMINI_VOICE_SET.has(voice);
}

export interface ModeCapabilities {
  readonly mode: VoiceMode;
  readonly model: string;
  readonly fullDuplex: boolean;
  readonly midSessionText: boolean;
  readonly serverInterrupts: boolean;
  readonly customVad: boolean;
  readonly billingUnit: 'duration' | 'tokens';
  readonly playoutCeilingMs: number;
}

export function capabilitiesForMode(mode: VoiceMode, modelOverride?: string): ModeCapabilities {
  const custom = modelOverride ? normalizeModelId(modelOverride) : '';

  return mode === 'duplex'
    ? { mode: 'duplex', model: custom || GEMINI_DUPLEX_MODEL, fullDuplex: true, midSessionText: false, serverInterrupts: false, customVad: false, billingUnit: 'duration', playoutCeilingMs: 240 }
    : { mode: 'live', model: custom || GEMINI_LIVE_MODEL, fullDuplex: false, midSessionText: true, serverInterrupts: true, customVad: true, billingUnit: 'tokens', playoutCeilingMs: 500 };
}

export const DUPLEX_AUDIO_USD_PER_MIN = 0.09;

export const DUPLEX_AUDIO_VIDEO_USD_PER_MIN = 0.105;

export const DUPLEX_THINKING_INPUT_USD_PER_TOKEN = 1.50 / 1_000_000;

export const DUPLEX_THINKING_OUTPUT_USD_PER_TOKEN = 7.50 / 1_000_000;

export const LIVE_ESTIMATED_USD_PER_ACTIVE_MIN = 0.023;

export const LIVE_INPUT_USD_PER_TOKEN = 0.0000005;

export const LIVE_OUTPUT_USD_PER_TOKEN = 0.000003;

export interface SessionUsage {
  readonly audioSeconds: number;
  readonly videoSeconds: number;
  readonly thinkingInputTokens: number;
  readonly thinkingOutputTokens: number;
  readonly estimatedUsd: number;
}

export function emptyUsage(): SessionUsage {
  return { audioSeconds: 0, videoSeconds: 0, thinkingInputTokens: 0, thinkingOutputTokens: 0, estimatedUsd: 0 };
}

export function estimateSessionUsd(caps: ModeCapabilities, usage: Omit<SessionUsage, 'estimatedUsd'>): number {
  if (caps.billingUnit === 'duration') {
    return (Math.max(0, usage.audioSeconds) / 60) * DUPLEX_AUDIO_USD_PER_MIN
      + (Math.max(0, usage.videoSeconds) / 60) * DUPLEX_AUDIO_VIDEO_USD_PER_MIN
      + (Math.max(0, usage.thinkingInputTokens) * DUPLEX_THINKING_INPUT_USD_PER_TOKEN)
      + (Math.max(0, usage.thinkingOutputTokens) * DUPLEX_THINKING_OUTPUT_USD_PER_TOKEN);
  }

  if (usage.thinkingInputTokens > 0 || usage.thinkingOutputTokens > 0) {
    return (Math.max(0, usage.thinkingInputTokens) * LIVE_INPUT_USD_PER_TOKEN)
      + (Math.max(0, usage.thinkingOutputTokens) * LIVE_OUTPUT_USD_PER_TOKEN);
  }

  return (Math.max(0, usage.audioSeconds) / 60) * LIVE_ESTIMATED_USD_PER_ACTIVE_MIN;
}

export type ConnectionLeg =
  | { readonly tag: 'connected' }
  | { readonly tag: 'draining'; readonly reason: string }
  | { readonly tag: 'reconnecting'; readonly attempt: number };

export type SessionState =
  | { readonly tag: 'idle'; readonly lastError?: string }
  | {
      readonly tag: 'connecting';
      readonly attemptId: number;
      readonly caps: ModeCapabilities;
      readonly hostReady: boolean;
      readonly wsReady: { readonly interactionId: string } | null;
      readonly retryAvailable: boolean;
      readonly startedAtMs: number;
    }
  | {
      readonly tag: 'live';
      readonly interactionId: string;
      readonly caps: ModeCapabilities;
      readonly leg: ConnectionLeg;
      readonly mic: 'open' | 'muted';
      readonly speaker: 'idle' | 'playing';
      readonly startedAtMs: number;
      readonly lastActivityAtMs: number;
      readonly usage: SessionUsage;
      readonly silenceTailChunks: number;
    }
  | {
      readonly tag: 'stopping';
      readonly reason: 'user' | 'idle_timeout' | 'error';
      readonly errorMessage?: string;
    };

export interface SessionConfig {
  readonly duplexIdleTimeoutMs: number;
  readonly startupTimeoutMs: number;
  readonly maxReconnectAttempts: number;
}

export const DEFAULT_SESSION_CONFIG: SessionConfig = {
  duplexIdleTimeoutMs: 2 * 60 * 1000,
  startupTimeoutMs: 15_000,
  maxReconnectAttempts: 3,
};

export type SessionEvent =
  | { readonly tag: 'start_requested'; readonly mode: VoiceMode; readonly modelOverride?: string }
  | { readonly tag: 'host_ready' }
  | { readonly tag: 'interaction_created'; readonly interactionId: string }
  | { readonly tag: 'interaction_connected'; readonly interactionId: string }
  | { readonly tag: 'requires_reconnection'; readonly reason: string }
  | { readonly tag: 'leg_closed'; readonly code?: number; readonly reason?: string }
  | { readonly tag: 'toggle_mute' }
  | { readonly tag: 'audio_out'; readonly pcm24k: Uint8Array; readonly peak: number }
  | { readonly tag: 'audio_out_stop' }
  | { readonly tag: 'server_interrupted' }
  | { readonly tag: 'user_activity' }
  | { readonly tag: 'pi_activity' }
  | {
      readonly tag: 'usage_updated';
      readonly audioSeconds?: number;
      readonly videoSeconds?: number;
      readonly thinkingInputTokens?: number;
      readonly thinkingOutputTokens?: number;
    }
  | { readonly tag: 'tick'; readonly taskActive: boolean }
  | { readonly tag: 'stop_requested' }
  | { readonly tag: 'fatal_error'; readonly message: string }
  | { readonly tag: 'resources_closed' };

export type SessionEffect =
  | { readonly tag: 'start_host'; readonly caps: ModeCapabilities }
  | { readonly tag: 'open_leg'; readonly caps: ModeCapabilities }
  | { readonly tag: 'reconnect_leg'; readonly interactionId: string; readonly attempt: number }
  | { readonly tag: 'close_leg'; readonly complete: boolean }
  | { readonly tag: 'stop_host' }
  | { readonly tag: 'set_host_mute'; readonly muted: boolean }
  | { readonly tag: 'write_playback'; readonly pcm24k: Uint8Array }
  | { readonly tag: 'flush_playback' }
  | { readonly tag: 'notify'; readonly message: string; readonly level: 'info' | 'warning' | 'error' };

export interface SessionTransition {
  readonly state: SessionState;
  readonly effects: readonly SessionEffect[];
}

export function initialSessionState(): SessionState {
  return { tag: 'idle' };
}

function keep(state: SessionState): SessionTransition {
  return { state, effects: [] };
}

function maybePromoteToLive(state: Extract<SessionState, { readonly tag: 'connecting' }>, nowMs: number): SessionState {
  if (!state.hostReady || state.wsReady === null) return state;

  return {
    tag: 'live',
    interactionId: state.wsReady.interactionId,
    caps: state.caps,
    leg: { tag: 'connected' },
    mic: 'open',
    speaker: 'idle',
    startedAtMs: nowMs,
    lastActivityAtMs: nowMs,
    usage: emptyUsage(),
    silenceTailChunks: 0,
  };
}

function stopWithError(message: string, complete: boolean): SessionTransition {
  return {
    state: { tag: 'stopping', reason: 'error', errorMessage: message },
    effects: [{ tag: 'close_leg', complete }, { tag: 'stop_host' }, { tag: 'notify', message, level: 'error' }],
  };
}

export function reduceSession(
  state: SessionState,
  event: SessionEvent,
  nowMs: number,
  config: SessionConfig = DEFAULT_SESSION_CONFIG,
): SessionTransition {
  switch (event.tag) {
    case 'start_requested': {
      if (state.tag !== 'idle') return keep(state);
      const caps = capabilitiesForMode(event.mode, event.modelOverride);

      return {
        state: { tag: 'connecting', attemptId: 1, caps, hostReady: false, wsReady: null, retryAvailable: true, startedAtMs: nowMs },
        effects: [{ tag: 'start_host', caps }, { tag: 'open_leg', caps }],
      };
    }

    case 'host_ready':
      return state.tag === 'connecting' ? keep(maybePromoteToLive({ ...state, hostReady: true }, nowMs)) : keep(state);

    case 'interaction_created':
    case 'interaction_connected': {
      if (state.tag === 'connecting') {
        return keep(maybePromoteToLive({ ...state, wsReady: { interactionId: event.interactionId } }, nowMs));
      }

      if (state.tag === 'live' && state.leg.tag === 'reconnecting') {
        return keep({ ...state, interactionId: event.interactionId || state.interactionId, leg: { tag: 'connected' }, lastActivityAtMs: nowMs });
      }

      return keep(state);
    }

    case 'requires_reconnection':
      if (state.tag !== 'live' || state.leg.tag !== 'connected' || !state.interactionId) return keep(state);

      return { state: { ...state, leg: { tag: 'draining', reason: event.reason } }, effects: [{ tag: 'close_leg', complete: false }] };

    case 'leg_closed': {
      if (state.tag === 'idle' || state.tag === 'stopping') return keep(state);

      if (state.tag === 'live' && state.leg.tag === 'draining') {
        return {
          state: { ...state, leg: { tag: 'reconnecting', attempt: 1 } },
          effects: [{ tag: 'reconnect_leg', interactionId: state.interactionId, attempt: 1 }],
        };
      }

      if (state.tag === 'live' && state.leg.tag === 'reconnecting') {
        const nextAttempt = state.leg.attempt + 1;

        if (nextAttempt <= config.maxReconnectAttempts) {
          return {
            state: { ...state, leg: { tag: 'reconnecting', attempt: nextAttempt } },
            effects: [{ tag: 'reconnect_leg', interactionId: state.interactionId, attempt: nextAttempt }],
          };
        }

        return stopWithError('Voice reconnection failed after multiple attempts.', false);
      }

      const reason = classifyCloseMessage(event.code, event.reason);

      return reason ? stopWithError(reason, false) : { state: { tag: 'stopping', reason: 'user' }, effects: [{ tag: 'stop_host' }] };
    }

    case 'toggle_mute': {
      if (state.tag !== 'live') return keep(state);
      const nextMic = state.mic === 'open' ? 'muted' : 'open';

      return {
        state: { ...state, mic: nextMic, lastActivityAtMs: nextMic === 'open' ? nowMs : state.lastActivityAtMs },
        effects: [{ tag: 'set_host_mute', muted: nextMic === 'muted' }],
      };
    }

    case 'audio_out': {
      if (state.tag !== 'live') return keep(state);

      if (!state.caps.fullDuplex) {
        return { state: { ...state, speaker: 'playing', lastActivityAtMs: nowMs }, effects: [{ tag: 'write_playback', pcm24k: event.pcm24k }] };
      }

      if (event.peak > DUPLEX_SILENCE_PEAK) {
        return {
          state: { ...state, speaker: 'playing', silenceTailChunks: DUPLEX_SILENCE_HANG_CHUNKS, lastActivityAtMs: nowMs },
          effects: [{ tag: 'write_playback', pcm24k: event.pcm24k }],
        };
      }

      if (state.speaker === 'playing') {
        if (state.silenceTailChunks > 0) {
          const remaining = state.silenceTailChunks - 1;

          return { state: { ...state, speaker: remaining === 0 ? 'idle' : 'playing', silenceTailChunks: remaining }, effects: [{ tag: 'write_playback', pcm24k: event.pcm24k }] };
        }

        return keep({ ...state, speaker: 'idle', silenceTailChunks: 0 });
      }

      return keep(state);
    }

    case 'audio_out_stop':
      return state.tag === 'live' && (state.speaker !== 'idle' || state.silenceTailChunks !== 0)
        ? keep({ ...state, speaker: 'idle', silenceTailChunks: 0 })
        : keep(state);

    case 'server_interrupted':
      if (state.tag !== 'live' || !state.caps.serverInterrupts) return keep(state);

      return { state: { ...state, speaker: 'idle', silenceTailChunks: 0, lastActivityAtMs: nowMs }, effects: [{ tag: 'flush_playback' }] };

    case 'user_activity':
    case 'pi_activity':
      return state.tag === 'live' ? keep({ ...state, lastActivityAtMs: nowMs }) : keep(state);

    case 'usage_updated': {
      if (state.tag !== 'live') return keep(state);

      const safeMax = (current: number, incoming: number | undefined): number => (
        incoming !== undefined && Number.isFinite(incoming) ? Math.max(current, Math.max(0, incoming)) : current
      );

      const audioSeconds = safeMax(state.usage.audioSeconds, event.audioSeconds);
      const videoSeconds = safeMax(state.usage.videoSeconds, event.videoSeconds);
      const thinkingInputTokens = safeMax(state.usage.thinkingInputTokens, event.thinkingInputTokens);
      const thinkingOutputTokens = safeMax(state.usage.thinkingOutputTokens, event.thinkingOutputTokens);
      const estimatedUsd = estimateSessionUsd(state.caps, { audioSeconds, videoSeconds, thinkingInputTokens, thinkingOutputTokens });

      return keep({ ...state, usage: { audioSeconds, videoSeconds, thinkingInputTokens, thinkingOutputTokens, estimatedUsd } });
    }

    case 'tick': {
      if (state.tag === 'connecting' && nowMs - state.startedAtMs >= config.startupTimeoutMs) {
        return stopWithError('Voice connection timed out. Check your network and GEMINI_API_KEY.', false);
      }

      if (
        state.tag === 'live'
        && state.caps.billingUnit === 'duration'
        && config.duplexIdleTimeoutMs > 0
        && !event.taskActive
        && state.speaker === 'idle'
        && nowMs - state.lastActivityAtMs >= config.duplexIdleTimeoutMs
      ) {
        const mins = Math.round(config.duplexIdleTimeoutMs / 60_000);

        return {
          state: { tag: 'stopping', reason: 'idle_timeout' },
          effects: [
            { tag: 'close_leg', complete: true },
            { tag: 'stop_host' },
            { tag: 'notify', message: `Duplex voice paused after ${mins}m idle to avoid continuous charges.`, level: 'info' },
          ],
        };
      }

      return keep(state);
    }

    case 'stop_requested':
      return state.tag === 'idle' || state.tag === 'stopping'
        ? keep(state)
        : { state: { tag: 'stopping', reason: 'user' }, effects: [{ tag: 'close_leg', complete: true }, { tag: 'stop_host' }] };

    case 'fatal_error':
      if (state.tag === 'idle') {
        return { state: { tag: 'idle', lastError: event.message }, effects: [{ tag: 'notify', message: event.message, level: 'error' }] };
      }

      return state.tag === 'stopping' ? keep(state) : stopWithError(event.message, false);

    case 'resources_closed':
      return keep(state.tag === 'stopping' && state.errorMessage ? { tag: 'idle', lastError: state.errorMessage } : { tag: 'idle' });
  }
}
