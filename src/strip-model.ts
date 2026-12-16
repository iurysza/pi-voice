import { stripTerminalSequences } from '@earendil-works/pi-tui';
import { statusPresentation, type VoiceState } from './domain.ts';
import type { VoiceStripModel } from './voice-strip.ts';

export type StripModelOptions = {
  readonly now: number;
  readonly muteHint: string | null;
  readonly animations: boolean;
  /** True while Pi is streaming an assistant reply back to a voice delegation. */
  readonly streaming?: boolean;
  /** Optional active provider/model label shown right-aligned on the meter row. */
  readonly providerLabel?: string;
  /** Previous model, so `startedAt` only resets when the activity changes. */
  readonly previous?: VoiceStripModel | undefined;
};

function inlineText(value: string): string {
  const withoutAnsi = stripTerminalSequences(value).replace(/[\r\n\t]+/g, ' ');
  let clean = '';

  for (let index = 0; index < withoutAnsi.length; index += 1) {
    const code = withoutAnsi.charCodeAt(index);

    if (code > 0x1f && code !== 0x7f) clean += withoutAnsi[index];
  }

  return clean.replace(/\s+/g, ' ').trim();
}

/** Words shown on the strip's status row, from the same priority list as the footer glyph. */
export function stripActivity(state: VoiceState, now: number, streaming = false): string | undefined {
  const presentation = statusPresentation(state);

  if (!presentation) return undefined;

  if (state.phase === 'inactive' && state.failure !== null) return `error: ${inlineText(state.failure)}`;

  if (state.heardUntil !== null && state.heardUntil > now && state.phase === 'active') return 'heard';

  if (streaming && state.phase === 'active' && !state.microphoneMuted && !state.speakerSuppressed && !state.userSpeaking && !state.assistantSpeaking) {
    return 'replying';
  }

  return presentation.label;
}

export function stripModelFor(state: VoiceState, options: StripModelOptions): VoiceStripModel | undefined {
  const streaming = options.streaming === true && state.phase === 'active';
  const activity = stripActivity(state, options.now, streaming);

  if (activity === undefined) return undefined;
  const live = state.phase === 'active' || state.phase === 'starting';
  const startedAt = options.previous && options.previous.activity === activity ? options.previous.startedAt : options.now;

  const model: VoiceStripModel = {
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

  if (streaming && activity === 'replying') model.streaming = true;

  if (options.providerLabel) model.providerLabel = inlineText(options.providerLabel);

  return model;
}
