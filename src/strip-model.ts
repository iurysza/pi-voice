import { statusPresentation, type VoiceState } from './domain.ts';
import type { VoiceStripModel } from './voice-strip.ts';

export type StripModelOptions = {
  readonly now: number;
  readonly muteHint: string | null;
  readonly animations: boolean;
  /** Previous model, so `startedAt` only resets when the activity changes. */
  readonly previous?: VoiceStripModel | undefined;
};

/** Words shown on the strip's status row, from the same priority list as the footer glyph. */
export function stripActivity(state: VoiceState, now: number): string | undefined {
  const presentation = statusPresentation(state);

  if (!presentation) return undefined;

  if (state.phase === 'inactive' && state.failure !== null) return `error: ${state.failure}`;

  if (state.heardUntil !== null && state.heardUntil > now && state.phase === 'active') return 'heard';

  return presentation.label;
}

export function stripModelFor(state: VoiceState, options: StripModelOptions): VoiceStripModel | undefined {
  const activity = stripActivity(state, options.now);

  if (activity === undefined) return undefined;
  const live = state.phase === 'active' || state.phase === 'starting';
  const startedAt = options.previous && options.previous.activity === activity ? options.previous.startedAt : options.now;

  return {
    phase: state.phase === 'starting' ? 'connecting' : 'active',
    activity,
    micLive: live && !state.microphoneMuted,
    micMuted: state.microphoneMuted,
    micHistory: state.micHistory,
    speakerHistory: state.speakerHistory,
    muteHint: options.muteHint,
    animations: options.animations,
    startedAt,
  };
}
