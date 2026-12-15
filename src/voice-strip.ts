import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';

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
  const available = Math.max(0, width - 2);
  const connecting = model.phase === 'connecting';
  const activityText = ` ${model.activity}`;
  const markerText = marker(model, now, theme);
  const label = theme.fg(GREY, 'voice ');

  const mute = model.muteHint === null
    ? '/voice mute'
    : `${model.muteHint.replaceAll(' + ', '+')} ${model.micMuted ? 'unmute' : 'mute  '}`;

  const fullControls = `${mute}   /voice stop`;
  const canMute = !connecting || model.micLive || model.micMuted;

  let showActivity = true;
  let statusWidth = 6 + 1 + visibleWidth(activityText);
  const fullWidth = visibleWidth(fullControls);

  if (canMute && available < statusWidth + fullWidth + 1 && available >= 6 + fullWidth + 2) {
    showActivity = false;
    statusWidth = 6 + 1;
  }

  const controls = canMute && available > statusWidth + fullWidth ? fullControls : '/voice stop';
  const controlsWidth = visibleWidth(controls);

  let status: string;

  if (available < statusWidth + controlsWidth + 1) {
    status = theme.fg(GREY, 'voice');
    statusWidth = 5;
  } else {
    status = label + markerText + (showActivity ? activityText : '');
  }

  const pad = ' '.repeat(Math.max(0, available - statusWidth - controlsWidth));
  const row1 = ` ${status}${pad}${theme.fg(GREY, controls)}`;

  const meterWidth = Math.min(MAX_METER, Math.floor(Math.max(0, available - RESERVED) / 2));

  const row2 = ` ${theme.fg(GREY, '  mic ')}${meter(model.micHistory, meterWidth, CYAN, model.micMuted || !model.micLive, theme)}`
    + `${theme.fg(GREY, '  pi ')}${meter(model.speakerHistory, meterWidth, MAGENTA, false, theme)}`;

  return [truncateToWidth(row1, width), truncateToWidth(row2, width)];
}

function flat(model: VoiceStripModel): boolean {
  const micFlat = model.micMuted || !model.micLive || model.micHistory.every((v) => v === 0);

  return micFlat && model.speakerHistory.every((v) => v === 0);
}

function needsAnimation(model: VoiceStripModel): boolean {
  if (!model.animations) return false;

  return model.phase === 'connecting' || !flat(model);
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
