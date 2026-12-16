import { sliceByColumn, stripTerminalSequences, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import type { VoiceStripView } from '../../core/view-model.ts';

export interface ThemeLike {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

type Tui = { requestRender(): void };

export type StripComponent = { render(width: number): string[]; invalidate(): void; dispose(): void };

export type WidgetFactory = (tui: Tui, theme: ThemeLike) => StripComponent;

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

const BARS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'] as const;

const FRAME_MS = 100;

const RESERVED = 14;

const MAX_METER = 6;

const RED = 'error';

const CYAN = 'accent';

const GREEN = 'success';

const YELLOW = 'warning';

const MAGENTA = 'syntaxKeyword';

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

function meter(samples: readonly number[], width: number, color: string, flat: boolean, theme: ThemeLike): string {
  const tail = width === 0 ? [] : samples.slice(-width);
  const padded = [...Array<number>(width - tail.length).fill(0), ...tail];

  return padded
    .map(intensity => {
      const clamped = Math.min(255, Math.max(0, Math.round(intensity)));
      const height = flat ? 0 : Math.ceil((clamped * 7) / 255);

      return theme.fg(height === 0 ? GREY : color, BARS[height] ?? BARS[0]);
    })
    .join('');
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

  const meterWidth = Math.min(MAX_METER, Math.floor(Math.max(0, available - RESERVED) / 2));

  let row2 = ` ${theme.fg(GREY, '  mic ')}${meter(model.micHistory, meterWidth, CYAN, model.micMuted || !model.micLive, theme)}`
    + `${theme.fg(GREY, '  pi ')}${meter(model.speakerHistory, meterWidth, MAGENTA, false, theme)}`;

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

  for (const caption of model.captions.slice(0, 2)) {
    const cleanText = inlineText(caption.text);

    if (!cleanText) continue;
    const prefix = caption.source === 'user' ? 'You: ' : 'Voice: ';
    const prefixColor = caption.source === 'user' ? CYAN : GREEN;
    const textBudget = Math.max(0, width - 3 - visibleWidth(prefix));

    if (textBudget <= 0) continue;
    const clipped = clipText(cleanText, textBudget);
    const styledText = caption.interim ? theme.fg(GREY, clipped) : clipped;
    lines.push(truncateToWidth(`   ${theme.fg(prefixColor, prefix)}${styledText}`, width, '…'));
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
