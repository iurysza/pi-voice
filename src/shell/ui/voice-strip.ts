import { sliceByColumn, stripTerminalSequences, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import type { CaptionSource } from '../../core/captions.ts';
import {
  DUPLEX_BRIDGE_ACTIVE,
  DUPLEX_BRIDGE_IDLE,
  buildBrailleWaveform,
  isDuplexOverlap,
  type BrailleCell,
  type VoiceStripView,
} from '../../core/view-model.ts';

export interface ThemeLike {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

type Tui = { requestRender(): void };

export type StripComponent = { render(width: number): string[]; invalidate(): void; dispose(): void };

export type WidgetFactory = (tui: Tui, theme: ThemeLike) => StripComponent;

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

const FRAME_MS = 100;

const MAX_WAVE_CELLS = 6;

const MIN_WAVE_CELLS = 2;

const RED = 'error';

const CYAN = 'accent';

const GREEN = 'success';

const YELLOW = 'warning';

const GREY = 'dim';

function inlineText(value: string): string {
  const withoutAnsi = stripTerminalSequences(value).replace(/[\r\n\t]+/g, ' ');
  let clean = '';

  for (let index = 0; index < withoutAnsi.length; index += 1) {
    const code = withoutAnsi.charCodeAt(index);

    if (code > 0x1f && code !== 0x7f) clean += withoutAnsi[index];
  }

  return clean.replace(/\s+/g, ' ').trim();
}

function clipText(plain: string, maxWidth: number): string {
  if (maxWidth <= 0 || !plain) return '';

  if (visibleWidth(plain) <= maxWidth) return plain;

  if (maxWidth === 1) return '…';

  return `${sliceByColumn(plain, 0, maxWidth - 1, true).trimEnd()}…`;
}

function wrapTwoLines(plain: string, maxWidth: number): string[] {
  if (maxWidth <= 0 || !plain) return [];

  if (visibleWidth(plain) <= maxWidth) return [plain];

  const headRaw = sliceByColumn(plain, 0, maxWidth, true);

  if (!headRaw) return [clipText(plain, maxWidth)];

  const afterHead = plain.slice(headRaw.length);
  let firstLine: string;
  let rest: string;

  if (!afterHead || /^\s/.test(afterHead)) {
    firstLine = headRaw.trimEnd();
    rest = afterHead.trimStart();
  } else {
    const lastSpace = headRaw.lastIndexOf(' ');

    if (lastSpace > 0) {
      firstLine = headRaw.slice(0, lastSpace).trimEnd();
      rest = plain.slice(lastSpace + 1).trimStart();
    } else {
      firstLine = headRaw;
      rest = afterHead;
    }
  }

  if (!firstLine) return [clipText(plain, maxWidth)];

  if (!rest) return [firstLine];

  const secondLine = clipText(rest, maxWidth);

  return secondLine ? [firstLine, secondLine] : [firstLine];
}

function spinnerFrame(model: VoiceStripView, nowMs: number): string {
  if (!model.animations) return '◌';
  const frame = Math.max(0, Math.floor((nowMs - model.startedAtMs) / FRAME_MS));

  return SPINNER[frame % SPINNER.length] ?? '◌';
}

function marker(model: VoiceStripView, nowMs: number, theme: ThemeLike): string {
  const live = model.micLive && !model.micMuted;

  if (model.phase === 'connecting') {
    const glyph = spinnerFrame(model, nowMs);

    return live ? theme.bold(theme.fg(RED, glyph)) : theme.fg(CYAN, glyph);
  }

  if (model.phase === 'error') return theme.bold(theme.fg(RED, '✕'));

  return live ? theme.bold(theme.fg(RED, '●')) : theme.fg(GREY, '◌');
}

interface WaveformLayout {
  readonly indent: string;
  readonly leftLabel: 'you' | 'muted' | 'mute_icon' | 'none';
  readonly rightLabel: 'pi' | 'none';
  readonly bridgePad: string;
  readonly cells: number;
}

function chooseWaveformLayout(width: number, micMuted: boolean): WaveformLayout {
  const maxWidth = Math.max(0, width - 1);

  const wideOverhead = micMuted ? 19 : 15;
  const wideCells = Math.min(MAX_WAVE_CELLS, Math.floor((maxWidth - wideOverhead) / 2));

  if (wideCells >= 3) {
    return {
      indent: '   ',
      leftLabel: micMuted ? 'muted' : 'you',
      rightLabel: 'pi',
      bridgePad: '  ',
      cells: wideCells,
    };
  }

  const compactOverhead = micMuted ? 9 : 11;
  const compactCells = Math.min(MAX_WAVE_CELLS, Math.floor((maxWidth - compactOverhead) / 2));

  if (compactCells >= MIN_WAVE_CELLS) {
    return {
      indent: ' ',
      leftLabel: micMuted ? 'mute_icon' : 'you',
      rightLabel: 'pi',
      bridgePad: ' ',
      cells: compactCells,
    };
  }

  const bareOverhead = micMuted ? 6 : 4;
  const bareCells = Math.min(MAX_WAVE_CELLS, Math.floor((maxWidth - bareOverhead) / 2));

  if (bareCells >= 1) {
    return {
      indent: ' ',
      leftLabel: micMuted ? 'mute_icon' : 'none',
      rightLabel: 'none',
      bridgePad: ' ',
      cells: bareCells,
    };
  }

  const tightCells = Math.max(0, Math.min(MIN_WAVE_CELLS, Math.floor((width - 1) / 2)));

  return {
    indent: '',
    leftLabel: 'none',
    rightLabel: 'none',
    bridgePad: '',
    cells: tightCells,
  };
}

function renderBrailleCells(
  cells: readonly BrailleCell[],
  activeColor: string,
  theme: ThemeLike,
): string {
  return cells
    .map(cell => theme.fg(cell.active ? activeColor : GREY, cell.glyph))
    .join('');
}

function renderLeftLabel(kind: WaveformLayout['leftLabel'], theme: ThemeLike): string {
  switch (kind) {
    case 'you':
      return theme.fg(GREY, 'you ');
    case 'muted':
      return `${theme.fg(YELLOW, '⊘')}${theme.fg(GREY, ' muted ')}`;
    case 'mute_icon':
      return `${theme.fg(YELLOW, '⊘')} `;
    case 'none':
      return '';
  }
}

function renderBridge(overlap: boolean, pad: string, theme: ThemeLike): string {
  const glyph = overlap
    ? theme.bold(theme.fg(CYAN, DUPLEX_BRIDGE_ACTIVE))
    : theme.fg(GREY, DUPLEX_BRIDGE_IDLE);

  return `${pad}${glyph}${pad}`;
}

export function renderVoiceStrip(model: VoiceStripView, width: number, nowMs: number, theme: ThemeLike): string[] {
  if (width <= 0) return [];

  const available = Math.max(0, width - 2);
  const connecting = model.phase === 'connecting';
  const isError = model.phase === 'error' || model.activity.startsWith('error:');
  const cleanActivity = inlineText(model.activity);
  const cleanPill = model.taskPill ? inlineText(model.taskPill) : '';
  const activityPlain = cleanActivity ? ` ${cleanActivity}` : '';
  const markerText = marker(model, nowMs, theme);
  const label = theme.fg(GREY, 'voice ');
  const cleanHint = model.muteHint === null ? null : inlineText(model.muteHint);

  const mute = cleanHint === null
    ? '/voice mute'
    : `${cleanHint.replaceAll(' + ', '+')} ${model.micMuted ? 'unmute' : 'mute  '}`;

  const fullControls = `${mute}   /voice stop`;
  const canMute = !isError && (!connecting || model.micLive || model.micMuted);

  const baseWidth = 6 + 1;
  let statusWidth = baseWidth + visibleWidth(activityPlain);
  const fullWidth = visibleWidth(fullControls);
  let showActivity = activityPlain.length > 0;

  if (canMute && available < statusWidth + fullWidth + 1 && available >= 6 + fullWidth + 2) {
    showActivity = false;
    statusWidth = baseWidth;
  }

  const controls = canMute && available > statusWidth + fullWidth ? fullControls : '/voice stop';
  const controlsWidth = visibleWidth(controls);

  let status: string;

  if (available < statusWidth + controlsWidth + 1) {
    const activityBudget = available - baseWidth - controlsWidth - 2;

    if (showActivity && isError && activityBudget >= 8) {
      const clipped = ` ${clipText(cleanActivity, activityBudget)}`;
      statusWidth = baseWidth + visibleWidth(clipped);
      status = label + markerText + theme.fg(RED, clipped);
    } else {
      status = theme.fg(GREY, 'voice');
      statusWidth = 5;
    }
  } else {
    const styledActivity = showActivity
      ? (isError ? theme.fg(RED, activityPlain) : activityPlain)
      : '';

    status = label + markerText + styledActivity;

    if (cleanPill) {
      const pillBudget = available - statusWidth - controlsWidth - 4;

      if (pillBudget >= 10) {
        const clippedPill = clipText(cleanPill, pillBudget);
        const pillText = ` [${clippedPill}]`;
        status += theme.fg(YELLOW, pillText);
        statusWidth += visibleWidth(pillText);
      }
    }
  }

  const pad = ' '.repeat(Math.max(0, available - statusWidth - controlsWidth));
  const row1 = ` ${status}${pad}${theme.fg(GREY, controls)}`;

  const micFlat = !model.animations || model.micMuted || !model.micLive;
  const speakerFlat = !model.animations;
  const overlap = model.animations && isDuplexOverlap(model.micHistory, model.speakerHistory, model.micLive && !model.micMuted);
  const layout = chooseWaveformLayout(width, model.micMuted);
  const micWave = renderBrailleCells(buildBrailleWaveform(model.micHistory, layout.cells, micFlat, 'ltr'), CYAN, theme);
  const speakerWave = renderBrailleCells(buildBrailleWaveform(model.speakerHistory, layout.cells, speakerFlat, 'rtl'), GREEN, theme);
  const rightLabel = layout.rightLabel === 'pi' ? theme.fg(GREY, ' pi') : '';

  let row2 = `${layout.indent}${renderLeftLabel(layout.leftLabel, theme)}${micWave}`
    + `${renderBridge(overlap, layout.bridgePad, theme)}${speakerWave}${rightLabel}`;

  const rightMeta = [model.modeLabel, model.costReadout].flatMap(value => value ? [inlineText(value)] : []).join(' · ');

  if (rightMeta) {
    const leftWidth = visibleWidth(row2);
    const metaWidth = visibleWidth(rightMeta);
    const targetRight = Math.max(0, width - 1);

    if (leftWidth + 2 + metaWidth <= targetRight) {
      row2 = `${row2}${' '.repeat(targetRight - leftWidth - metaWidth)}${theme.fg(GREY, rightMeta)}`;
    }
  }

  const lines = [truncateToWidth(row1, width, '…'), truncateToWidth(row2, width, '…')];

  if (model.warning) {
    const cleanWarning = inlineText(model.warning);
    const warningPrefix = '⚠ ';
    const warningBudget = Math.max(0, width - 3 - visibleWidth(warningPrefix));

    if (cleanWarning && warningBudget > 0) {
      const clipped = clipText(cleanWarning, warningBudget);
      lines.push(truncateToWidth(`   ${theme.fg(YELLOW, `${warningPrefix}${clipped}`)}`, width, '…'));
    }
  }

  const cleanedCaptions = model.captions
    .slice(0, 2)
    .map(caption => ({ source: caption.source, text: inlineText(caption.text), interim: caption.interim }))
    .filter(caption => caption.text.length > 0);

  let previousSource: CaptionSource | undefined;

  for (const caption of cleanedCaptions) {
    const prefix = caption.source === 'user' ? 'You: ' : 'Voice: ';
    const prefixColor = caption.source === 'user' ? CYAN : GREEN;
    const prefixWidth = visibleWidth(prefix);
    const textBudget = Math.max(0, width - 3 - prefixWidth);

    if (textBudget <= 0) continue;

    const segments = cleanedCaptions.length === 1
      ? wrapTwoLines(caption.text, textBudget)
      : [clipText(caption.text, textBudget)];

    for (const segment of segments) {
      const isContinuation = previousSource === caption.source;
      const renderedPrefix = isContinuation ? ' '.repeat(prefixWidth) : theme.fg(prefixColor, prefix);
      const styledText = caption.interim ? theme.fg(GREY, segment) : segment;
      lines.push(truncateToWidth(`   ${renderedPrefix}${styledText}`, width, '…'));
      previousSource = caption.source;
    }
  }

  return lines;
}

function needsAnimation(model: VoiceStripView): boolean {
  if (!model.animations) return false;

  return model.phase === 'connecting';
}

export function stripWidget(model: () => VoiceStripView | undefined): WidgetFactory {
  return (tui, theme) => {
    let timer: ReturnType<typeof setInterval> | undefined;
    let disposed = false;

    const stop = () => {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    };

    const tick = () => {
      const current = model();

      if (!current || !needsAnimation(current)) {
        stop();

        return;
      }

      tui.requestRender();
    };

    const ensure = (current: VoiceStripView) => {
      if (disposed || timer !== undefined || !needsAnimation(current)) return;
      timer = setInterval(tick, FRAME_MS);
      timer.unref?.();
    };

    return {
      render(width) {
        const current = model();

        if (!current) return [];
        ensure(current);

        return renderVoiceStrip(current, width, Date.now(), theme);
      },
      invalidate() {},
      dispose() {
        disposed = true;
        stop();
      },
    };
  };
}
