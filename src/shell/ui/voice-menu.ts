import type { VoiceMode } from '../../core/session.ts';
import { ActionMenu } from './action-menu.ts';
import { OVERLAY_FOOTER, presentOverlay, type OverlayUi } from './overlay.ts';

export type VoiceCommand = 'start' | 'start duplex' | 'start live' | 'stop' | 'mute' | 'settings' | 'status';

export type VoiceMenuState = {
  readonly active: boolean;
  readonly muted: boolean;
  readonly mode: VoiceMode;
  readonly status?: string;
};

export async function showVoiceMenu(ui: OverlayUi, state: VoiceMenuState): Promise<VoiceCommand | undefined> {
  const otherMode: VoiceMode = state.mode === 'duplex' ? 'live' : 'duplex';
  const otherLabel = otherMode === 'duplex' ? 'Switch to Duplex' : 'Switch to Live';

  const startDuplexItem = {
    key: 's',
    label: state.mode === 'duplex' ? 'Start Duplex (default)' : 'Start Duplex',
    description: 'gemini-live-duplex-1 · full-duplex',
    value: 'start duplex' as const,
  };

  const startLiveItem = {
    key: 'l',
    label: state.mode === 'live' ? 'Start Live (default)' : 'Start Live',
    description: 'gemini-live-1 · low-cost / multilingual',
    value: 'start live' as const,
  };

  const settingsItem = {
    key: 'g',
    label: 'Settings',
    description: 'mode, voice, persona, devices',
    value: 'settings' as const,
  };

  const items = state.active
    ? [
        {
          key: 'm',
          label: state.muted ? 'Unmute' : 'Mute',
          description: state.muted ? 'microphone muted' : 'microphone open',
          value: 'mute' as const,
        },
        {
          key: 'w',
          label: otherLabel,
          description: otherMode === 'duplex'
            ? 'full-duplex · gemini-live-duplex-1'
            : 'low-cost / multilingual · gemini-live-1',
          value: `start ${otherMode}` as VoiceCommand,
        },
        settingsItem,
        {
          key: 'x',
          label: 'Stop',
          description: state.status ?? 'listening',
          value: 'stop' as const,
        },
      ]
    : state.mode === 'live'
      ? [startLiveItem, startDuplexItem, settingsItem]
      : [startDuplexItem, startLiveItem, settingsItem];

  return presentOverlay(ui, (theme, done) => new ActionMenu('Voice', items, theme, done, {
    subtitle: state.status ?? `Inactive · default mode: ${state.mode}`,
    footer: OVERLAY_FOOTER,
  }));
}
