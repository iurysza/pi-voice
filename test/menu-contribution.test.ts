import assert from 'node:assert/strict';
import test from 'node:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { subscribeVoiceMenu, COMMAND_MENU_COLLECT } from '../src/menu-contribution.ts';

type VoiceMenuGroup = {
  id: string;
  key: string;
  label: string;
  items: readonly { key: string; label: string; command: { name: string; args: string } }[];
};

type MenuEvent = { version: number; add?: (group: VoiceMenuGroup) => void };

function bus() {
  const listeners = new Set<(value: MenuEvent) => void>();

  return {
    // SAFETY: The test sends only MenuEvent fixtures through this bus.
    events: {
      on(_channel: string, handler: (value: MenuEvent) => void) {
        listeners.add(handler);

        return () => { listeners.delete(handler); };
      },
      emit(_channel: string, value: MenuEvent) {
        for (const listener of listeners) listener(value);
      },
    } as ExtensionAPI['events'],
    listenerCount: () => listeners.size,
  };
}

test('Voice contributes the existing command actions and disposes cleanly', () => {
  const { events, listenerCount } = bus();
  const groups: VoiceMenuGroup[] = [];
  const collect = () => events.emit(COMMAND_MENU_COLLECT, { version: 1, add: (group: VoiceMenuGroup) => groups.push(group) });
  collect();
  assert.equal(groups.length, 0);

  let stop = subscribeVoiceMenu(events);
  events.emit(COMMAND_MENU_COLLECT, { version: 2, add: (group: VoiceMenuGroup) => groups.push(group) });
  events.emit(COMMAND_MENU_COLLECT, { version: 1 });
  assert.equal(groups.length, 0);
  collect();
  assert.deepEqual(groups, [{
    id: 'pi-voice', key: 'v', label: 'Voice',
    items: [
      { key: 's', label: 'Start or stop', command: { name: 'voice', args: 'start' } },
      { key: 'x', label: 'Stop', command: { name: 'voice', args: 'stop' } },
      { key: 'm', label: 'Mute or unmute', command: { name: 'voice', args: 'mute' } },
      { key: 't', label: 'Settings', command: { name: 'voice', args: 'settings' } },
    ],
  }]);
  stop();
  assert.equal(listenerCount(), 0);
  collect();
  assert.equal(groups.length, 1);
  stop = subscribeVoiceMenu(events);
  collect();
  assert.equal(groups.length, 2);
  stop();
});
