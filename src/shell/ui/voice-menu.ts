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

  const items = state.active
    ? [
        { key: 'x', label: 'Stop', description: state.status ?? 'listening', value: 'stop' as const },
        { key: 'm', label: state.muted ? 'Unmute' : 'Mute', description: state.muted ? 'microphone muted' : 'microphone open', value: 'mute' as const },
        { key: 'w', label: `Switch to ${otherMode}`, description: otherMode === 'duplex' ? 'full-duplex (gemini-live-duplex-1)' : 'low-cost multilingual (gemini-live-1)', value: `start ${otherMode}` as VoiceCommand },
        { key: 'i', label: 'Status', description: 'show active session and cost', value: 'status' as const },
        { key: 't', label: 'Settings', description: 'mode, voice, style, idle guard', value: 'settings' as const },
      ]
    : [
        { key: 's', label: `Start (${state.mode})`, description: state.mode === 'duplex' ? 'full-duplex · gemini-live-duplex-1' : 'turn-based · gemini-live-1', value: 'start' as const },
        { key: 'w', label: `Start ${otherMode}`, description: otherMode === 'duplex' ? 'full-duplex · gemini-live-duplex-1' : 'low-cost multilingual · gemini-live-1', value: `start ${otherMode}` as VoiceCommand },
        { key: 't', label: 'Settings', description: 'mode, voice, style, idle guard', value: 'settings' as const },
      ];

  return presentOverlay(ui, (theme, done) => new ActionMenu('Voice', items, theme, done, {
    subtitle: state.status ?? `Inactive · default mode: ${state.mode}`,
    footer: OVERLAY_FOOTER,
  }));
}
