import assert from 'node:assert/strict';
import { test } from 'node:test';
import { visibleWidth } from '@earendil-works/pi-tui';
import { renderVoiceStrip, stripWidget, type ThemeLike, type VoiceStripModel } from '../src/voice-strip.ts';

const ESC = String.fromCharCode(27);

const CODES = new Map([['error', 31], ['accent', 36], ['syntaxKeyword', 35], ['dim', 90]]);

const theme: ThemeLike = {
  fg: (color, text) => `${ESC}[${CODES.get(color) ?? 0}m${text}${ESC}[39m`,
  bold: (text) => `${ESC}[1m${text}${ESC}[22m`,
};

const plain = (text: string) => text.split(ESC).map((part, i) => (i === 0 ? part : part.replace(/^\[[0-9;]*m/, ''))).join('');

const red = (glyph: string) => `${ESC}[1m${ESC}[31m${glyph}`;

const fg = (code: number, glyph: string) => `${ESC}[${code}m${glyph}`;

const base: VoiceStripModel = {
  phase: 'active', activity: 'listening', micLive: true, micMuted: false,
  micHistory: [], speakerHistory: [], muteHint: 'ctrl+m', animations: true, startedAt: 0,
};

const render = (model: Partial<VoiceStripModel>, width = 60, now = 0) => renderVoiceStrip({ ...base, ...model }, width, now, theme);

const count = (text: string, char: string) => text.split(char).length - 1;

test('marker: active live is bold red dot', () => {
  assert.ok(render({})[0].includes(red('●')));
});

test('marker: active muted or not live is grey ring', () => {
  assert.ok(render({ micMuted: true })[0].includes(fg(90, '◌')));
  assert.ok(render({ micLive: false })[0].includes(fg(90, '◌')));
});

test('marker: connecting is cyan spinner, red bold when mic live', () => {
  assert.ok(render({ phase: 'connecting', micLive: false })[0].includes(fg(36, '⠋')));
  assert.ok(render({ phase: 'connecting' })[0].includes(red('⠋')));
});

test('spinner advances with now and is static without animations', () => {
  const model = { phase: 'connecting' as const, micLive: false };
  assert.ok(render(model, 60, 100)[0].includes('⠙'));
  assert.ok(render(model, 60, 950)[0].includes('⠏'));
  assert.ok(render(model, 60, 1000)[0].includes('⠋'));
  assert.ok(render({ ...model, animations: false }, 60, 100)[0].includes(fg(36, '◌')));
});

test('controls: hint with mute/unmute, fallback without hint', () => {
  assert.match(plain(render({})[0]), /ctrl\+m mute {5}\/voice stop$/);
  assert.match(plain(render({ micMuted: true })[0]), /ctrl\+m unmute {3}\/voice stop$/);
  assert.match(plain(render({ muteHint: null })[0]), /\/voice mute {3}\/voice stop$/);
});

test('mute control hidden while connecting with mic not live', () => {
  assert.doesNotMatch(plain(render({ phase: 'connecting', micLive: false })[0]), /mute/);
});

test('row 1 fills the width minus the margin', () => {
  assert.equal(visibleWidth(render({})[0]), 59);
});

test('width fallbacks: drop activity, then mute, then collapse', () => {
  assert.match(plain(render({}, 60)[0]), /listening.*ctrl\+m mute/);
  const noActivity = plain(render({}, 38)[0]);
  assert.doesNotMatch(noActivity, /listening/);
  assert.match(noActivity, /ctrl\+m mute/);
  const noMute = plain(render({}, 32)[0]);
  assert.match(noMute, /listening/);
  assert.doesNotMatch(noMute, /mute/);
  assert.match(plain(render({}, 20)[0]), /^ voice\s+\/voice stop$/);
});

test('bar heights at 0, 128, 255', () => {
  const row = plain(render({ micHistory: [0, 128, 255] })[1]);
  assert.match(row, /mic ▁▁▁▁▅█ {2}pi/);
});

test('speaker bars keep oldest left and newest kept when history is longer than width', () => {
  const row = plain(render({ speakerHistory: [255, 0, 0, 0, 0, 0, 0, 255] })[1]);
  assert.match(row, /pi ▁{5}█$/);
});

test('mute flattens mic row but not speaker', () => {
  const [, row] = render({ micMuted: true, micHistory: [255, 255], speakerHistory: [255] });
  const [micPart, speakerPart] = plain(row).split('pi');
  assert.equal(count(micPart ?? '', '█'), 0);
  assert.equal(count(speakerPart ?? '', '█'), 1);
  assert.ok(!row.includes(fg(36, '█')));
});

test('meter width caps at 6 and shrinks with width', () => {
  assert.equal(count(plain(render({}, 100)[1]), '▁'), 12);
  assert.equal(count(plain(render({}, 24)[1]), '▁'), 8);
});

test('widget renders nothing without a model and clears timer on dispose', async () => {
  let renders = 0;
  let current: VoiceStripModel | undefined;
  const component = stripWidget(() => current)({ requestRender: () => { renders += 1; } }, theme);
  assert.deepEqual(component.render(60), []);
  current = { ...base, phase: 'connecting' };
  assert.equal(component.render(60).length, 2);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.ok(renders >= 1);
  component.dispose();
  const seen = renders;
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(renders, seen);
});

test('widget does not animate when active and flat with animations off', async () => {
  let renders = 0;
  const component = stripWidget(() => ({ ...base, animations: false }))({ requestRender: () => { renders += 1; } }, theme);
  component.render(60);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(renders, 0);
  component.dispose();
});
