import { sliceByColumn, stripTerminalSequences, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';

export type VoiceStripModel = {
  phase: 'connecting' | 'active';
  activity: string;
  micLive: boolean;
  micMuted: boolean;
  micHistory: readonly number[];
  speakerHistory: readonly number[];
  muteHint: string | null;
  animations: boolean;
  startedAt: number;
  /** True while Pi is actively streaming/sending a voice reply. */
  streaming?: boolean;
  /** Optional provider/model label rendered subtly on row 2 when space permits. */
  providerLabel?: string;
};

/** Minimal slice of Pi's Theme. Palette roles map to Pi theme tokens below. */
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

// Pi themes have no raw ANSI colours, so pick the closest semantic tokens.
const RED = 'error';

const CYAN = 'accent';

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

function spinnerFrame(model: VoiceStripModel, now: number): string {
  if (!model.animations) return '◌';
  const frame = Math.max(0, Math.floor((now - model.startedAt) / FRAME_MS));

  return SPINNER[frame % SPINNER.length] ?? '◌';
}

function marker(model: VoiceStripModel, now: number, theme: ThemeLike): string {
  const live = model.micLive && !model.micMuted;

  if (model.phase === 'connecting') {
    const glyph = spinnerFrame(model, now);

    return live ? theme.bold(theme.fg(RED, glyph)) : theme.fg(CYAN, glyph);
  }

  return live ? theme.bold(theme.fg(RED, '●')) : theme.fg(GREY, '◌');
}

function meter(samples: readonly number[], width: number, color: string, flat: boolean, theme: ThemeLike): string {
  const tail = width === 0 ? [] : samples.slice(-width);
  const padded = [...Array<number>(width - tail.length).fill(0), ...tail];

  return padded
    .map((intensity) => {
      const clamped = Math.min(255, Math.max(0, Math.round(intensity)));
      const height = flat ? 0 : Math.ceil((clamped * 7) / 255);

      return theme.fg(height === 0 ? GREY : color, BARS[height] ?? BARS[0]);
    })
    .join('');
}

export function renderVoiceStrip(model: VoiceStripModel, width: number, now: number, theme: ThemeLike): [string, string] {
  if (width <= 0) return ['', ''];

  const available = Math.max(0, width - 2);
  const connecting = model.phase === 'connecting';
  const cleanActivity = inlineText(model.activity);
  const streamingSpin = model.streaming && model.phase === 'active' && model.animations ? ` ${spinnerFrame(model, now)}` : '';
  const activityPlain = cleanActivity ? ` ${cleanActivity}${streamingSpin}` : '';
  const markerText = marker(model, now, theme);
  const label = theme.fg(GREY, 'voice ');
  const cleanHint = model.muteHint === null ? null : inlineText(model.muteHint);

  const mute = cleanHint === null
    ? '/voice mute'
    : `${cleanHint.replaceAll(' + ', '+')} ${model.micMuted ? 'unmute' : 'mute  '}`;

  const fullControls = `${mute}   /voice stop`;
  const isError = cleanActivity.startsWith('error:');
  const canMute = !isError && (!connecting || model.micLive || model.micMuted);

  let showActivity = activityPlain.length > 0;
  let activityToShow = activityPlain;
  const baseWidth = 6 + 1;
  let statusWidth = baseWidth + visibleWidth(activityToShow);
  const fullWidth = visibleWidth(fullControls);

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
      activityToShow = ` ${clipText(cleanActivity, activityBudget)}`;
      statusWidth = baseWidth + visibleWidth(activityToShow);
      status = label + markerText + theme.fg(RED, activityToShow);
    } else {
      status = theme.fg(GREY, 'voice');
      statusWidth = 5;
    }
  } else {
    const styledActivity = showActivity
      ? (isError ? theme.fg(RED, activityToShow) : activityToShow)
      : '';

    status = label + markerText + styledActivity;
  }

  const pad = ' '.repeat(Math.max(0, available - statusWidth - controlsWidth));
  const row1 = ` ${status}${pad}${theme.fg(GREY, controls)}`;

  const meterWidth = Math.min(MAX_METER, Math.floor(Math.max(0, available - RESERVED) / 2));

  let row2 = ` ${theme.fg(GREY, '  mic ')}${meter(model.micHistory, meterWidth, CYAN, model.micMuted || !model.micLive, theme)}`
    + `${theme.fg(GREY, '  pi ')}${meter(model.speakerHistory, meterWidth, MAGENTA, false, theme)}`;

  const providerClean = model.providerLabel ? inlineText(model.providerLabel) : '';

  if (providerClean) {
    const leftWidth = visibleWidth(row2);
    const providerWidth = visibleWidth(providerClean);
    const targetRight = Math.max(0, width - 1);

    if (leftWidth + 2 + providerWidth <= targetRight) {
      row2 = `${row2}${' '.repeat(targetRight - leftWidth - providerWidth)}${theme.fg(GREY, providerClean)}`;
    }
  }

  return [truncateToWidth(row1, width, '…'), truncateToWidth(row2, width, '…')];
}

function needsAnimation(model: VoiceStripModel): boolean {
  if (!model.animations) return false;

  // VoiceLoop already pushes meter updates every 100 ms; only animate locally for spinners.
  return model.phase === 'connecting' || model.streaming === true;
}

export function stripWidget(model: () => VoiceStripModel | undefined): WidgetFactory {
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

    const ensure = (current: VoiceStripModel) => {
      if (disposed || timer !== undefined || !needsAnimation(current)) return;
      timer = setInterval(tick, FRAME_MS);
      timer.unref?.();
    };

    return {
      render(width) {
        const current = model();

        if (!current) return [];
        ensure(current);

        return [...renderVoiceStrip(current, width, Date.now(), theme)];
      },
      invalidate() {},
      dispose() {
        disposed = true;
        stop();
      },
    };
  };
}
