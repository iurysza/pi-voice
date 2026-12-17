import { visibleCaptionLines, type CaptionState, type DisplayCaptionLine } from './captions.ts';
import type { SessionState } from './session.ts';
import type { TaskLedgerState } from './task-ledger.ts';

export const FOOTER_STATUS_KEY = 'pi-voice';

export const LEVEL_HISTORY_MAX = 40;

export const LEVEL_SAMPLE_MS = 100;

export const DEVICE_WARNING_TTL_MS = 5_000;

export interface TransientWarning {
  readonly message: string;
  readonly expiresAtMs: number;
}

export function formatDeviceWarning(warning: {
  readonly reason: string;
  readonly input: string;
  readonly output: string;
}): string {
  const pair = warning.input && warning.output ? ` (${warning.input} → ${warning.output})` : '';

  if (warning.reason === 'separate_clock_domains') {
    return `Separate audio clocks${pair}; echo cancellation may degrade.`;
  }

  return `Audio device warning${pair}: ${warning.reason}`;
}

export const METER_FLOOR = 0.02;

export const METER_FULL_SCALE = 0.5;

export type WaveformLevel = 0 | 1 | 2 | 3;

export type WaveformDirection = 'ltr' | 'rtl';

export interface BrailleCell {
  readonly glyph: string;
  readonly active: boolean;
}

export const BRAILLE_QUIET_GLYPH = '\u2824';

export const DUPLEX_BRIDGE_IDLE = '·';

export const DUPLEX_BRIDGE_ACTIVE = '⇄';

const BRAILLE_BASE = 0x2800;

// Mirrored center-axis Braille column masks (left: dots 1,2,3,7; right: dots 4,5,6,8):
// level 0 -> row 2 (⠤), level 1 -> rows 1..2 (⠶), level 2 -> rows 1..3 (⣶), level 3 -> rows 0..3 (⣿).
const BRAILLE_LEFT_MASK: readonly [number, number, number, number] = [0x04, 0x06, 0x46, 0x47];

const BRAILLE_RIGHT_MASK: readonly [number, number, number, number] = [0x20, 0x30, 0xb0, 0xb8];

export function quantizeWaveformLevel(value: number): WaveformLevel {
  const clamped = Number.isFinite(value) ? Math.min(255, Math.max(0, Math.round(value))) : 0;

  if (clamped === 0) return 0;

  if (clamped <= 85) return 1;

  if (clamped <= 170) return 2;

  return 3;
}

export function brailleWaveformGlyph(left: WaveformLevel, right: WaveformLevel): string {
  return String.fromCodePoint(BRAILLE_BASE | BRAILLE_LEFT_MASK[left] | BRAILLE_RIGHT_MASK[right]);
}

export function buildBrailleWaveform(
  samples: readonly number[],
  cellCount: number,
  flat = false,
  direction: WaveformDirection = 'ltr',
): readonly BrailleCell[] {
  const count = Math.max(0, Math.floor(cellCount));

  if (count === 0) return [];

  if (flat) {
    return Array.from({ length: count }, () => ({ glyph: BRAILLE_QUIET_GLYPH, active: false }));
  }

  const sampleCount = count * 2;
  const tail = samples.slice(-sampleCount);
  const padded = [...Array<number>(sampleCount - tail.length).fill(0), ...tail];
  const ordered = direction === 'rtl' ? [...padded].reverse() : padded;
  const cells: BrailleCell[] = [];

  for (let index = 0; index < count; index += 1) {
    const left = quantizeWaveformLevel(ordered[index * 2] ?? 0);
    const right = quantizeWaveformLevel(ordered[index * 2 + 1] ?? 0);

    cells.push({
      glyph: brailleWaveformGlyph(left, right),
      active: left > 0 || right > 0,
    });
  }

  return cells;
}

export function isDuplexOverlap(
  micHistory: readonly number[],
  speakerHistory: readonly number[],
  micActive: boolean,
): boolean {
  if (!micActive) return false;

  const latestMic = micHistory.at(-1) ?? 0;
  const latestSpeaker = speakerHistory.at(-1) ?? 0;

  return quantizeWaveformLevel(latestMic) > 0 && quantizeWaveformLevel(latestSpeaker) > 0;
}

export interface AudioLevels {
  readonly micHistory: readonly number[];
  readonly speakerHistory: readonly number[];
}

export function emptyAudioLevels(): AudioLevels {
  return { micHistory: [], speakerHistory: [] };
}

export function peakOf(pcm: Uint8Array): number {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let peak = 0;

  for (let offset = 0; offset + 1 < pcm.byteLength; offset += 2) {
    const magnitude = Math.abs(view.getInt16(offset, true));

    if (magnitude > peak) peak = magnitude;
  }

  return Math.min(1, peak / 32767);
}

export function intensity(peak: number): number {
  const scaled = ((peak - METER_FLOOR) / (METER_FULL_SCALE - METER_FLOOR)) * 255;

  if (!Number.isFinite(scaled)) return 0;

  return Math.min(255, Math.max(0, Math.round(scaled)));
}

function pushLevel(history: readonly number[], value: number): readonly number[] {
  return [...history, value].slice(-LEVEL_HISTORY_MAX);
}

function unchangedLevels(before: readonly number[], after: readonly number[]): boolean {
  if (after.at(-1) === 0 && before.every(value => value === 0)) return true;

  return before.length === after.length && before.every((value, index) => value === after[index]);
}

export function sampleAudioLevels(levels: AudioLevels, micPeak: number, speakerPeak: number): AudioLevels {
  const micHistory = pushLevel(levels.micHistory, intensity(micPeak));
  const speakerHistory = pushLevel(levels.speakerHistory, intensity(speakerPeak));

  if (unchangedLevels(levels.micHistory, micHistory) && unchangedLevels(levels.speakerHistory, speakerHistory)) {
    return levels;
  }

  return { micHistory, speakerHistory };
}

export type FooterIconRole = 'accent' | 'dim' | 'muted' | 'warning' | 'error' | 'success';

export interface StatusPresentation {
  readonly glyph: string;
  readonly label: string;
  readonly role: FooterIconRole;
}

export const STATUS_GLYPH = {
  listening: '\u{EC1C}',
  muted: '\u{EB24}',
  connecting: '\u{F110}',
  speaking: '\u{F028}',
  thinking: '\u{F141}',
  error: '\u{F00D}',
} as const;

export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;

  if (hours > 0) return `${hours}h ${String(mins).padStart(2, '0')}m`;

  if (mins > 0) return `${mins}m ${String(secs).padStart(2, '0')}s`;

  return `${secs}s`;
}

export function formatUsd(usd: number): string {
  const clamped = Number.isFinite(usd) && usd > 0 ? usd : 0;

  return `$${clamped.toFixed(2)}`;
}

export function statusPresentation(session: SessionState, ledger: TaskLedgerState): StatusPresentation | undefined {
  switch (session.tag) {
    case 'idle':
      return session.lastError ? { glyph: STATUS_GLYPH.error, label: 'error', role: 'error' } : undefined;
    case 'connecting':
      return { glyph: STATUS_GLYPH.connecting, label: 'connecting', role: 'dim' };
    case 'stopping':
      return { glyph: STATUS_GLYPH.connecting, label: 'stopping', role: 'dim' };
    case 'live': {
      if (session.leg.tag === 'draining' || session.leg.tag === 'reconnecting') {
        return { glyph: STATUS_GLYPH.connecting, label: 'reconnecting', role: 'dim' };
      }

      if (session.mic === 'muted') return { glyph: STATUS_GLYPH.muted, label: 'muted', role: 'muted' };

      if (session.speaker === 'playing') return { glyph: STATUS_GLYPH.speaking, label: 'speaking', role: 'success' };

      if (ledger.tag === 'running') return { glyph: STATUS_GLYPH.thinking, label: 'working', role: 'warning' };

      return { glyph: STATUS_GLYPH.listening, label: 'listening', role: 'accent' };
    }
  }
}

export function formatTaskPill(ledger: TaskLedgerState, nowMs: number): string | undefined {
  if (ledger.tag === 'running') {
    if (ledger.blockingPrompt) return 'needs terminal input';

    let activeStep = ledger.summary;

    for (let index = ledger.steps.length - 1; index >= 0; index -= 1) {
      const step = ledger.steps[index];

      if (step && step.finishedAtMs === undefined) {
        activeStep = step.label;
        break;
      }
    }

    if (activeStep === ledger.summary && ledger.steps.length > 0) {
      activeStep = ledger.steps.at(-1)?.label ?? ledger.summary;
    }

    const elapsed = Math.max(0, Math.floor((nowMs - ledger.startedAtMs) / 1000));

    return `${activeStep} · ${formatDuration(elapsed)}`;
  }

  if (ledger.tag === 'finished_unreported') return `result ready · ${ledger.summary}`;

  return undefined;
}

export interface VoiceStripView {
  readonly phase: 'connecting' | 'live' | 'error';
  readonly activity: string;
  readonly modeLabel: string;
  readonly micLive: boolean;
  readonly micMuted: boolean;
  readonly micHistory: readonly number[];
  readonly speakerHistory: readonly number[];
  readonly muteHint: string | null;
  readonly animations: boolean;
  readonly startedAtMs: number;
  readonly taskPill?: string;
  readonly costReadout?: string;
  readonly warning?: string;
  readonly captions: readonly DisplayCaptionLine[];
}

export interface ViewModelOptions {
  readonly nowMs: number;
  readonly muteHint: string | null;
  readonly animations: boolean;
  readonly deviceWarning?: TransientWarning;
}

export function projectVoiceStrip(
  session: SessionState,
  ledger: TaskLedgerState,
  captions: CaptionState,
  levels: AudioLevels,
  options: ViewModelOptions,
): VoiceStripView | undefined {
  if (session.tag === 'idle') {
    if (!session.lastError) return undefined;

    return {
      phase: 'error',
      activity: `error: ${session.lastError}`,
      modeLabel: '',
      micLive: false,
      micMuted: false,
      micHistory: [],
      speakerHistory: [],
      muteHint: options.muteHint,
      animations: options.animations,
      startedAtMs: options.nowMs,
      captions: [],
    };
  }

  const activeWarning = options.deviceWarning && options.nowMs < options.deviceWarning.expiresAtMs
    ? options.deviceWarning.message
    : undefined;

  if (session.tag === 'connecting') {
    const connectingView: VoiceStripView = {
      phase: 'connecting',
      activity: 'connecting',
      modeLabel: session.caps.mode,
      micLive: session.hostReady,
      micMuted: false,
      micHistory: levels.micHistory,
      speakerHistory: levels.speakerHistory,
      muteHint: options.muteHint,
      animations: options.animations,
      startedAtMs: session.startedAtMs,
      captions: [],
    };

    return activeWarning ? { ...connectingView, warning: activeWarning } : connectingView;
  }

  if (session.tag === 'stopping') {
    return {
      phase: 'connecting',
      activity: 'stopping',
      modeLabel: '',
      micLive: false,
      micMuted: true,
      micHistory: [],
      speakerHistory: [],
      muteHint: options.muteHint,
      animations: options.animations,
      startedAtMs: options.nowMs,
      captions: [],
    };
  }

  const presentation = statusPresentation(session, ledger);
  const elapsedSeconds = Math.max(0, Math.floor((options.nowMs - session.startedAtMs) / 1000));

  const trackedSeconds = Math.max(session.usage.audioSeconds, elapsedSeconds);

  const estimatedUsd = session.caps.billingUnit === 'duration'
    ? Math.max(session.usage.estimatedUsd, (trackedSeconds / 60) * 0.09)
    : session.usage.estimatedUsd;

  const costPrefix = session.caps.billingUnit === 'duration' ? '' : '~';
  const costReadout = `${formatDuration(trackedSeconds)} · ${costPrefix}${formatUsd(estimatedUsd)}`;
  const taskPill = formatTaskPill(ledger, options.nowMs);

  const baseView: VoiceStripView = {
    phase: 'live',
    activity: presentation?.label ?? 'listening',
    modeLabel: session.caps.mode,
    micLive: session.mic === 'open',
    micMuted: session.mic === 'muted',
    micHistory: levels.micHistory,
    speakerHistory: levels.speakerHistory,
    muteHint: options.muteHint,
    animations: options.animations,
    startedAtMs: session.startedAtMs,
    costReadout,
    captions: visibleCaptionLines(captions, 2),
  };

  if (taskPill && activeWarning) return { ...baseView, taskPill, warning: activeWarning };

  if (taskPill) return { ...baseView, taskPill };

  if (activeWarning) return { ...baseView, warning: activeWarning };

  return baseView;
}
