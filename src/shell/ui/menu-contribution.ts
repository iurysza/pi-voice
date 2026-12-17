import { Predicate } from 'effect';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export const COMMAND_MENU_COLLECT = 'command-menu:collect:v1';

export function subscribeVoiceMenu(events: ExtensionAPI['events']): () => void {
  return events.on(COMMAND_MENU_COLLECT, value => {
    if (!Predicate.isObject(value) || value.version !== 1 || !Predicate.isFunction(value.add)) return;
    value.add({
      id: 'pi-voice',
      key: 'v',
      label: 'Voice',
      items: [
        { key: 's', label: 'Start or stop', command: { name: 'voice', args: 'start' } },
        { key: 'x', label: 'Stop', command: { name: 'voice', args: 'stop' } },
        { key: 'm', label: 'Mute or unmute', command: { name: 'voice', args: 'mute' } },
        { key: 'd', label: 'Duplex mode', command: { name: 'voice', args: 'start duplex' } },
        { key: 'l', label: 'Live mode', command: { name: 'voice', args: 'start live' } },
        { key: 'g', label: 'Settings', command: { name: 'voice', args: 'settings' } },
      ],
    });
  });
}
