import { visibleCaptionLines, type CaptionState, type DisplayCaptionLine } from './captions.ts';
import { pcm16Peak } from './live-interactions.ts';
import { estimateSessionUsd, type SessionState } from './session.ts';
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

  if (warning.reason === 'device_not_found') {
    const missing: string[] = [];

    if (warning.input) missing.push(`input device "${warning.input}"`);

    if (warning.output) missing.push(`output device "${warning.output}"`);

    return `Using the system default; not found: ${missing.join(', ') || 'audio device'}.`;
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

const BRAILLE_GLYPHS: readonly string[] = (() => {
  const table: string[] = [];

  for (let left = 0; left < 4; left += 1) {
    for (let right = 0; right < 4; right += 1) {
      table.push(String.fromCodePoint(BRAILLE_BASE | (BRAILLE_LEFT_MASK[left] ?? 0x04) | (BRAILLE_RIGHT_MASK[right] ?? 0x20)));
    }
  }

  return table;
})();

const QUIET_BRAILLE_CELL: BrailleCell = Object.freeze({ glyph: BRAILLE_QUIET_GLYPH, active: false });

const EMPTY_BRAILLE_CELLS: readonly BrailleCell[] = Object.freeze([]);

const EMPTY_HISTORY: readonly number[] = Object.freeze([]);

const EMPTY_LEVELS: AudioLevels = Object.freeze({ micHistory: EMPTY_HISTORY, speakerHistory: EMPTY_HISTORY });

export function quantizeWaveformLevel(value: number): WaveformLevel {
  if (!Number.isFinite(value) || value <= 0) return 0;

  const rounded = value >= 255 ? 255 : Math.round(value);

  if (rounded === 0) return 0;

  if (rounded <= 85) return 1;

  if (rounded <= 170) return 2;

  return 3;
}

export function brailleWaveformGlyph(left: WaveformLevel, right: WaveformLevel): string {
  return BRAILLE_GLYPHS[(left << 2) | right] ?? BRAILLE_QUIET_GLYPH;
}

export function buildBrailleWaveform(
  samples: readonly number[],
  cellCount: number,
  flat = false,
  direction: WaveformDirection = 'ltr',
): readonly BrailleCell[] {
  const count = Math.max(0, Math.floor(cellCount));

  if (count === 0) return EMPTY_BRAILLE_CELLS;

  const cells: BrailleCell[] = [];

  if (flat) {
    for (let index = 0; index < count; index += 1) cells.push(QUIET_BRAILLE_CELL);

    return cells;
  }

  const sampleCount = count * 2;
  const len = samples.length;
  const tailLen = Math.min(len, sampleCount);
  const tailStart = len - tailLen;
  const padLen = sampleCount - tailLen;

  for (let index = 0; index < count; index += 1) {
    const pos0 = index * 2;
    const pos1 = pos0 + 1;
    const p0 = direction === 'rtl' ? sampleCount - 1 - pos0 : pos0;
    const p1 = direction === 'rtl' ? sampleCount - 1 - pos1 : pos1;
    const s0 = p0 < padLen ? 0 : (samples[tailStart + p0 - padLen] ?? 0);
    const s1 = p1 < padLen ? 0 : (samples[tailStart + p1 - padLen] ?? 0);
    const left = quantizeWaveformLevel(s0);
    const right = quantizeWaveformLevel(s1);

    cells.push(
      left === 0 && right === 0
        ? QUIET_BRAILLE_CELL
        : { glyph: BRAILLE_GLYPHS[(left << 2) | right] ?? BRAILLE_QUIET_GLYPH, active: true },
    );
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
  return EMPTY_LEVELS;
}

export function peakOf(pcm: Uint8Array): number {
  return Math.min(1, pcm16Peak(pcm) / 32767);
}

export function intensity(peak: number): number {
  const scaled = ((peak - METER_FLOOR) / (METER_FULL_SCALE - METER_FLOOR)) * 255;

  if (!Number.isFinite(scaled) || scaled <= 0) return 0;

  return scaled >= 255 ? 255 : Math.round(scaled);
}

function isAllZero(history: readonly number[]): boolean {
  for (let index = 0; index < history.length; index += 1) {
    if (history[index] !== 0) return false;
  }

  return true;
}

function pushLevel(history: readonly number[], value: number): readonly number[] {
  if (value === 0 && isAllZero(history)) return history;

  const len = history.length;

  if (len === LEVEL_HISTORY_MAX && history[0] === value) {
    let constant = true;

    for (let index = 1; index < len; index += 1) {
      if (history[index] !== value) {
        constant = false;
        break;
      }
    }

    if (constant) return history;
  }

  if (len < LEVEL_HISTORY_MAX) {
    const next: number[] = [];

    for (let index = 0; index < len; index += 1) next.push(history[index] ?? 0);
    next.push(value);

    return next;
  }

  const next: number[] = [];

  for (let index = 1; index < LEVEL_HISTORY_MAX; index += 1) next.push(history[index] ?? 0);
  next.push(value);

  return next;
}

export function sampleAudioLevels(levels: AudioLevels, micPeak: number, speakerPeak: number): AudioLevels {
  const micVal = intensity(micPeak);
  const speakerVal = intensity(speakerPeak);
  const micHistory = pushLevel(levels.micHistory, micVal);
  const speakerHistory = pushLevel(levels.speakerHistory, speakerVal);

  if (micHistory === levels.micHistory && speakerHistory === levels.speakerHistory) {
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

    const elapsed = Math.max(0, Math.floor((nowMs - ledger.startedAtMs) / 1000));

    return `${ledger.summary} · ${formatDuration(elapsed)}`;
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
  readonly usdReadout?: string;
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
    ? estimateSessionUsd(session.caps, { ...session.usage, audioSeconds: trackedSeconds })
    : session.usage.estimatedUsd;

  const costPrefix = session.caps.billingUnit === 'duration' ? '' : '~';
  const usdReadout = `${costPrefix}${formatUsd(estimatedUsd)}`;
  const costReadout = `${formatDuration(trackedSeconds)} · ${usdReadout}`;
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
    usdReadout,
    captions: visibleCaptionLines(captions, 2),
  };

  if (taskPill && activeWarning) return { ...baseView, taskPill, warning: activeWarning };

  if (taskPill) return { ...baseView, taskPill };

  if (activeWarning) return { ...baseView, warning: activeWarning };

  return baseView;
}
