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

function isSingleWidthPlain(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);

    if ((code < 0x20 || code > 0x7e) && code !== 0x00b7) return false;
  }

  return true;
}

function plainWidth(value: string): number {
  return isSingleWidthPlain(value) ? value.length : visibleWidth(value);
}

function isUnicodeWhitespace(code: number): boolean {
  return (
    code === 0x00a0
    || code === 0x1680
    || (code >= 0x2000 && code <= 0x200a)
    || code === 0x2028
    || code === 0x2029
    || code === 0x202f
    || code === 0x205f
    || code === 0x3000
    || code === 0xfeff
  );
}

function isCleanInline(value: string): boolean {
  const len = value.length;

  if (len === 0) return true;

  if (value.charCodeAt(0) === 0x20 || value.charCodeAt(len - 1) === 0x20) return false;

  let prevSpace = false;

  for (let index = 0; index < len; index += 1) {
    const code = value.charCodeAt(index);

    if (code <= 0x1f || code === 0x7f) return false;

    if (code >= 0x80 && (code <= 0x9f || isUnicodeWhitespace(code))) return false;

    if (code === 0x20) {
      if (prevSpace) return false;
      prevSpace = true;
    } else {
      prevSpace = false;
    }
  }

  return true;
}

export function inlineText(value: string): string {
  if (isCleanInline(value)) return value;

  const withoutAnsi = stripTerminalSequences(value);
  let clean = '';

  for (let index = 0; index < withoutAnsi.length; index += 1) {
    const code = withoutAnsi.charCodeAt(index);

    // Strip 8-bit C1 CSI sequences: 0x9b + parameter bytes (0x30..0x3f) + intermediate (0x20..0x2f) + final (0x40..0x7e).
    if (code === 0x9b) {
      let cursor = index + 1;

      while (cursor < withoutAnsi.length) {
        const param = withoutAnsi.charCodeAt(cursor);

        if (param < 0x30 || param > 0x3f) break;
        cursor += 1;
      }

      while (cursor < withoutAnsi.length) {
        const inter = withoutAnsi.charCodeAt(cursor);

        if (inter < 0x20 || inter > 0x2f) break;
        cursor += 1;
      }

      if (cursor < withoutAnsi.length) {
        const finalByte = withoutAnsi.charCodeAt(cursor);

        if (finalByte >= 0x40 && finalByte <= 0x7e) {
          index = cursor;
          continue;
        }
      }

      continue;
    }

    if (code === 0x09 || code === 0x0a || code === 0x0d || code === 0x85 || isUnicodeWhitespace(code)) {
      clean += ' ';
      continue;
    }

    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      continue;
    }

    clean += withoutAnsi[index];
  }

  return clean.replace(/\s+/g, ' ').trim();
}

function clipText(plain: string, maxWidth: number): string {
  if (maxWidth <= 0 || !plain) return '';

  if (plainWidth(plain) <= maxWidth) return plain;

  if (maxWidth === 1) return '…';

  return `${sliceByColumn(plain, 0, maxWidth - 1, true).trimEnd()}…`;
}

function wrapTwoLines(plain: string, maxWidth: number): string[] {
  if (maxWidth <= 0 || !plain) return [];

  if (plainWidth(plain) <= maxWidth) return [plain];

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

function chooseWaveformLayout(maxWidth: number, micMuted: boolean): WaveformLayout {
  const budget = Math.max(0, maxWidth);

  const wideOverhead = micMuted ? 19 : 15;
  const wideCells = Math.min(MAX_WAVE_CELLS, Math.floor((budget - wideOverhead) / 2));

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
  const compactCells = Math.min(MAX_WAVE_CELLS, Math.floor((budget - compactOverhead) / 2));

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
  const bareCells = Math.min(MAX_WAVE_CELLS, Math.floor((budget - bareOverhead) / 2));

  if (bareCells >= 1) {
    return {
      indent: ' ',
      leftLabel: micMuted ? 'mute_icon' : 'none',
      rightLabel: 'none',
      bridgePad: ' ',
      cells: bareCells,
    };
  }

  const tightCells = Math.max(0, Math.min(MIN_WAVE_CELLS, Math.floor((budget - 1) / 2)));

  return {
    indent: '',
    leftLabel: 'none',
    rightLabel: 'none',
    bridgePad: '',
    cells: tightCells,
  };
}

const LEFT_LABEL_WIDTH: Readonly<Record<WaveformLayout['leftLabel'], number>> = {
  you: 4,
  muted: 8,
  mute_icon: 2,
  none: 0,
};

function waveformWidth(layout: WaveformLayout): number {
  const leftWidth = LEFT_LABEL_WIDTH[layout.leftLabel];
  const rightWidth = layout.rightLabel === 'pi' ? 3 : 0;

  return layout.indent.length + leftWidth + layout.cells + (layout.bridgePad.length * 2 + 1) + layout.cells + rightWidth;
}

function rightMetaCandidates(model: VoiceStripView): readonly string[] {
  const mode = model.modeLabel ? inlineText(model.modeLabel) : '';
  const cost = model.costReadout ? inlineText(model.costReadout) : '';
  const explicitUsd = model.usdReadout ? inlineText(model.usdReadout) : '';
  const fallbackUsd = cost ? inlineText(cost.split('·').at(-1) ?? '') : '';
  const usd = explicitUsd || fallbackUsd;

  const full = [mode, cost].filter(Boolean).join(' · ');
  const candidates: string[] = [];

  for (const candidate of [full, cost, usd]) {
    if (candidate && !candidates.includes(candidate)) candidates.push(candidate);
  }

  return candidates;
}

function chooseRow2Layout(
  targetRight: number,
  micMuted: boolean,
  candidates: readonly string[],
): { readonly layout: WaveformLayout; readonly rightMeta: string } {
  const fullLayout = chooseWaveformLayout(targetRight, micMuted);
  const fullWidth = waveformWidth(fullLayout);

  for (const candidate of candidates) {
    const metaWidth = plainWidth(candidate);

    if (fullWidth + 2 + metaWidth <= targetRight) {
      return { layout: fullLayout, rightMeta: candidate };
    }
  }

  const minimalMeta = candidates.at(-1) ?? '';

  if (minimalMeta) {
    const metaWidth = plainWidth(minimalMeta);

    for (const gap of [2, 1]) {
      const waveBudget = targetRight - metaWidth - gap;

      if (waveBudget <= 0) continue;

      const shrunk = chooseWaveformLayout(waveBudget, micMuted);
      const keepsMuteIndicator = !micMuted || shrunk.leftLabel !== 'none';

      if (shrunk.cells >= 1 && keepsMuteIndicator && waveformWidth(shrunk) + gap + metaWidth <= targetRight) {
        return { layout: shrunk, rightMeta: minimalMeta };
      }
    }
  }

  return { layout: fullLayout, rightMeta: '' };
}

function renderBrailleCells(
  cells: readonly BrailleCell[],
  activeColor: string,
  theme: ThemeLike,
): string {
  let out = '';

  for (let index = 0; index < cells.length; index += 1) {
    const cell = cells[index];

    if (cell) out += theme.fg(cell.active ? activeColor : GREY, cell.glyph);
  }

  return out;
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
    : `${cleanHint.replaceAll(' + ', '+')} ${model.micMuted ? 'unmute' : 'mute'}`;

  const canMute = !isError && (!connecting || model.micLive || model.micMuted);

  const baseWidth = 6 + 1;
  let statusWidth = baseWidth + plainWidth(activityPlain);
  const muteWidth = plainWidth(mute);
  let showActivity = activityPlain.length > 0;

  if (canMute && available < statusWidth + muteWidth + 1 && available >= baseWidth + muteWidth + 1) {
    showActivity = false;
    statusWidth = baseWidth;
  }

  const controls = canMute && available >= statusWidth + muteWidth + 1 ? mute : '';
  const controlsWidth = controls ? muteWidth : 0;
  const controlGap = controlsWidth > 0 ? 1 : 0;

  let status: string;

  if (available < statusWidth + controlsWidth + controlGap) {
    const activityBudget = available - baseWidth - controlsWidth - controlGap - 1;

    if (showActivity && isError && activityBudget >= 8) {
      const clipped = ` ${clipText(cleanActivity, activityBudget)}`;
      statusWidth = baseWidth + plainWidth(clipped);
      status = label + markerText + theme.fg(RED, clipped);
    } else if (available >= baseWidth) {
      status = label + markerText;
      statusWidth = baseWidth;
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
      const pillBudget = available - statusWidth - controlsWidth - (controlsWidth > 0 ? 4 : 3);

      if (pillBudget >= 10) {
        const clippedPill = clipText(cleanPill, pillBudget);
        const pillText = ` [${clippedPill}]`;
        status += theme.fg(YELLOW, pillText);
        statusWidth += plainWidth(pillText);
      }
    }
  }

  const padLen = controlsWidth > 0 ? Math.max(0, available - statusWidth - controlsWidth) : 0;
  const pad = padLen > 0 ? ' '.repeat(padLen) : '';
  const row1 = controlsWidth > 0 ? ` ${status}${pad}${theme.fg(GREY, controls)}` : ` ${status}`;
  const row1Width = 1 + statusWidth + padLen + controlsWidth;

  const micFlat = !model.animations || model.micMuted || !model.micLive;
  const speakerFlat = !model.animations;
  const overlap = model.animations && isDuplexOverlap(model.micHistory, model.speakerHistory, model.micLive && !model.micMuted);
  const targetRight = Math.max(0, width - 1);
  const { layout, rightMeta } = chooseRow2Layout(targetRight, model.micMuted, rightMetaCandidates(model));
  const micWave = renderBrailleCells(buildBrailleWaveform(model.micHistory, layout.cells, micFlat, 'ltr'), CYAN, theme);
  const speakerWave = renderBrailleCells(buildBrailleWaveform(model.speakerHistory, layout.cells, speakerFlat, 'rtl'), GREEN, theme);
  const rightLabel = layout.rightLabel === 'pi' ? theme.fg(GREY, ' pi') : '';

  let row2 = `${layout.indent}${renderLeftLabel(layout.leftLabel, theme)}${micWave}`
    + `${renderBridge(overlap, layout.bridgePad, theme)}${speakerWave}${rightLabel}`;

  let row2Width = waveformWidth(layout);

  if (rightMeta) {
    const metaWidth = plainWidth(rightMeta);

    if (row2Width + 1 + metaWidth <= targetRight) {
      row2 = `${row2}${' '.repeat(targetRight - row2Width - metaWidth)}${theme.fg(GREY, rightMeta)}`;
      row2Width = targetRight;
    }
  }

  const lines = [
    row1Width <= width ? row1 : truncateToWidth(row1, width, '…'),
    row2Width <= width ? row2 : truncateToWidth(row2, width, '…'),
  ];

  if (model.warning) {
    const cleanWarning = inlineText(model.warning);
    const warningPrefix = '⚠ ';
    const warningBudget = Math.max(0, width - 3 - visibleWidth(warningPrefix));

    if (cleanWarning && warningBudget > 0) {
      const clipped = clipText(cleanWarning, warningBudget);
      lines.push(truncateToWidth(`   ${theme.fg(YELLOW, `${warningPrefix}${clipped}`)}`, width, '…'));
    }
  }

  const cleanedCaptions: Array<{ readonly source: CaptionSource; readonly text: string; readonly interim: boolean }> = [];
  const captionLimit = Math.min(model.captions.length, 2);

  for (let index = 0; index < captionLimit; index += 1) {
    const caption = model.captions[index];

    if (!caption) continue;
    const text = inlineText(caption.text);

    if (text.length > 0) cleanedCaptions.push({ source: caption.source, text, interim: caption.interim });
  }

  let previousSource: CaptionSource | undefined;

  for (const caption of cleanedCaptions) {
    const prefix = caption.source === 'user' ? 'You: ' : 'Voice: ';
    const prefixColor = caption.source === 'user' ? CYAN : GREEN;
    const prefixWidth = prefix.length;
    const textBudget = Math.max(0, width - 3 - prefixWidth);

    if (textBudget <= 0) continue;

    const segments = cleanedCaptions.length === 1
      ? wrapTwoLines(caption.text, textBudget)
      : [clipText(caption.text, textBudget)];

    for (const segment of segments) {
      const isContinuation = previousSource === caption.source;
      const renderedPrefix = isContinuation ? ' '.repeat(prefixWidth) : theme.fg(prefixColor, prefix);
      const styledText = caption.interim ? theme.fg(GREY, segment) : segment;
      const line = `   ${renderedPrefix}${styledText}`;
      lines.push(3 + prefixWidth + plainWidth(segment) <= width ? line : truncateToWidth(line, width, '…'));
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
