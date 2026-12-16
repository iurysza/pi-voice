import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { ExtensionAPI, MessageRenderer } from '@earendil-works/pi-coding-agent';
import { Option, Redacted, Schema } from 'effect';
import { createFakeMedia } from '../src/media.ts';
import { DELEGATE_TOOL_NAME, createFakeVoiceSession, type HeaderSocket } from '../src/voice-session.ts';
import voiceExtension from '../extensions/voice.ts';
import { STATUS_GLYPH } from '../src/domain.ts';
import { CLOSE, DELEGATION_CUSTOM_TYPE, wrapDelegation } from '../src/delegation.ts';
import { runScriptedCustom } from './overlay-driver.ts';

class FakeUi {
  widget: unknown;
  status = new Map<string, string | undefined>();
  overlayKeys: string[] = [];
  overlayFrames: (readonly string[])[] = [];
  entries: Array<{ customType: string; data: unknown }> = [];
  theme = { fg(role: string, text: string) { return `${role}:${text}`; }, bold(text: string) { return text; } };
  async custom<A>(factory: Parameters<typeof runScriptedCustom<A>>[0], options?: { overlay?: boolean }) {
    return runScriptedCustom(factory, options, this);
  }
  async editor() { return undefined; }
  notices: Array<{ message: string; level: string }> = [];
  setWidget(_id: string, value: unknown) { this.widget = value; }
  setStatus(key: string, text: string | undefined) { this.status.set(key, text); }
  notify(message: string, level = 'info') { this.notices.push({ message, level }); }
}

function isolatedSettingsPath(): string {
  // Never read the developer's real ~/.config/pi-voice/settings.json.
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'voice-no-settings-')), 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ showStrip: false }));

  return file;
}

function stripSettingsPath(shortcut?: string): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'voice-strip-settings-')), 'settings.json');
  fs.writeFileSync(file, JSON.stringify(shortcut ? { muteShortcut: shortcut } : {}));

  return file;
}

function renderedWidget(ui: FakeUi): string | undefined {
  if (typeof ui.widget !== 'function') return undefined;
  const factory = ui.widget as (tui: { requestRender(): void }, theme: FakeUi['theme']) => { render: (width: number) => string[] };

  return factory({ requestRender() {} }, ui.theme).render(80)[0];
}

function fakeBus() {
  const handlers = new Map<string, Set<(data: unknown) => void>>();

  return {
    records: [] as Array<{ channel: string; data: unknown }>,
    emit(channel: string, data: unknown) {
      this.records.push({ channel, data });

      for (const handler of handlers.get(channel) ?? []) handler(data);
    },
    on(channel: string, handler: (data: unknown) => void) {
      const channelHandlers = handlers.get(channel) ?? new Set();
      channelHandlers.add(handler);
      handlers.set(channel, channelHandlers);

      return () => channelHandlers.delete(handler);
    },
  };
}

function fakePi() {
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<unknown> }>();
  const events = new EventEmitter();
  // This fake dispatches arbitrary Pi callbacks; the tests decode each event-specific result.
  // oxlint-disable-next-line anti-slop/no-unknown-returns
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const bus = fakeBus();
  const renderers = new Map<string, MessageRenderer>();
  const shortcuts = new Map<string, { handler: (ctx: unknown) => unknown }>();
  const messages: Array<{ content: string; display: boolean; customType: string }> = [];
  const ui = new FakeUi();
  let idle = true;

  const api = {
    events: bus,
    registerMessageRenderer(name: string, renderer: MessageRenderer) { renderers.set(name, renderer); },
    registerEntryRenderer() {},
    appendEntry(customType: string, data: unknown) { ui.entries.push({ customType, data }); },
    registerCommand(name: string, spec: { handler: (args: string, ctx: unknown) => Promise<unknown> }) { commands.set(name, spec); },
    registerShortcut(key: string, spec: { handler: (ctx: unknown) => unknown }) {
      if (key === 'bad+key') throw new Error('invalid key');
      shortcuts.set(key, spec);
    },
    on(name: string, handler: (...args: unknown[]) => unknown) {
      events.on(name, handler);

      const registered = handlers.get(name) ?? [];
      registered.push(handler);
      handlers.set(name, registered);
    },
    sendUserMessage() { throw new Error('voice handoffs must not use sendUserMessage'); },
    sendMessage(message: { customType: string; content: string; display: boolean }) {
      messages.push(message);
      idle = false;
    },
    getAllTools() { return []; },
    getCommands() { return [...commands.keys()].map(name => ({ name })); },
  };

  const ctx = {
    mode: 'tui',
    ui,
    isIdle: () => idle,
    hasPendingMessages: () => !idle,
    sessionManager: { getSessionId: () => 's', getSessionFile: () => '/tmp/session.jsonl' },
  };

  // Event shapes vary by name. Preserve the real callbacks and let tests decode their results.
  // oxlint-disable-next-line anti-slop/no-unknown-parameters
  async function invoke(name: string, event: unknown, context?: unknown): Promise<unknown[]> {
    return Promise.all((handlers.get(name) ?? []).map(handler => handler(event, context)));
  }

  return { api: api as unknown as ExtensionAPI, shortcuts, commands, events, bus, messages, ctx, ui, renderers, invoke };
}

test('voice command starts a fake session and delegates through a visible custom message', async () => {
  const pi = fakePi();
  const media = createFakeMedia();
  const session = createFakeVoiceSession();
  voiceExtension(pi.api, { media, session, fake: true, apiKey: Redacted.make('test-key'), settingsPath: isolatedSettingsPath() });
  await pi.commands.get('voice')?.handler('start', pi.ctx);
  assert.equal(renderedWidget(pi.ui), `accent:${STATUS_GLYPH.listening}  listening`);
  assert.equal(pi.ui.status.get('pi-voice'), `accent:${STATUS_GLYPH.listening}`);
  assert.ok(pi.bus.records.some(record =>
    record.channel === '@iurysza/pi-ext/footer-slot/register/v1'
    && (record.data as { id?: string; placement?: string }).id === 'pi-voice'
    && (record.data as { placement?: string }).placement === 'aux'));
  session.emit({ type: 'toolCall', callId: 'c1', name: DELEGATE_TOOL_NAME, args: { request: 'run the tests' } });
  assert.equal(pi.messages.length, 1);
  assert.equal(pi.messages[0]?.display, true);
  assert.ok(pi.renderers.has('pi-voice.delegation'));
  assert.equal(pi.messages[0]?.customType, 'pi-voice.delegation');
  assert.match(pi.messages[0]?.content ?? '', /<realtime_delegation>/);
  pi.events.emit('agent_end', { messages: [
    { customType: 'pi-voice.delegation', content: pi.messages[0]?.content },
    { role: 'assistant', content: 'tests passed' },
  ] });
  pi.events.emit('agent_settled', {}, pi.ctx);
  assert.ok(session.sent.some(value => JSON.stringify(value).includes('tests passed')));
  await pi.commands.get('voice')?.handler('stop', pi.ctx);
  assert.equal(pi.ui.status.get('pi-voice'), undefined);
  await pi.events.emit('session_shutdown');
});

const decodeContextMessages = Schema.decodeUnknownSync(Schema.Struct({
  messages: Schema.Array(Schema.Struct({ content: Schema.String })),
}));

test('stopping voice while a delegated turn is pending injects nothing afterwards', async t => {
  const settingsPath = isolatedSettingsPath();
  t.after(() => fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true }));
  fs.writeFileSync(settingsPath, JSON.stringify({ showBackendMessages: true }));
  const pi = fakePi();
  const media = createFakeMedia();
  const session = createFakeVoiceSession();
  voiceExtension(pi.api, { media, session, fake: true, settingsPath });
  await pi.commands.get('voice')?.handler('start', pi.ctx);
  session.emit({ type: 'toolCall', callId: 'c-late', name: DELEGATE_TOOL_NAME, args: { request: 'run tests' } });
  const stored = pi.messages[0];

  assert.ok(stored);
  assert.equal(stored.customType, DELEGATION_CUSTOM_TYPE);
  assert.equal(stored.content.includes('voice_reply_format'), false);

  const delegation = { role: 'custom', ...stored };
  const sentBefore = session.sent.length;
  await pi.commands.get('voice')?.handler('stop', pi.ctx);
  pi.events.emit('message_start', { message: delegation });
  pi.events.emit('agent_end', { messages: [delegation, {
    role: 'assistant', content: '<voice_result><summary>s</summary><answer>done</answer></voice_result>',
  }] });
  pi.events.emit('agent_settled', {}, pi.ctx);

  assert.equal(pi.ui.entries.some(entry => entry.customType === 'pi-voice.backend'), false);
  assert.equal(session.sent.slice(sentBefore).some(value => /toolResult|contextText/.test(JSON.stringify(value))), false);
  assert.deepEqual(media.playback, []);

  const legacy = { ...delegation, content: stored.content.replace(CLOSE, `  <voice_reply_format>legacy instruction</voice_reply_format>\n${CLOSE}`) };
  const [result] = await pi.invoke('context', { messages: [legacy] }, pi.ctx);
  const { messages } = decodeContextMessages(result);

  assert.equal(messages[0]?.content, stored.content);
  assert.equal(JSON.stringify(messages).includes('voice_reply_format'), false);
});

test('the reply format is offered only during a live voice turn', async t => {
  const settingsPath = isolatedSettingsPath();
  t.after(() => fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true }));
  const pi = fakePi();
  const media = createFakeMedia();
  const session = createFakeVoiceSession();
  voiceExtension(pi.api, { media, session, fake: true, settingsPath });
  await pi.commands.get('voice')?.handler('start', pi.ctx);
  session.emit({ type: 'toolCall', callId: 'c-format', name: DELEGATE_TOOL_NAME, args: { request: 'run tests' } });
  const stored = pi.messages[0];

  assert.ok(stored);

  const delegation = { role: 'custom', ...stored };
  const olderContent = wrapDelegation({ request: 'older task' });
  const older = { ...delegation, content: olderContent.replace(CLOSE, `  <voice_reply_format>old instruction</voice_reply_format>\n${CLOSE}`) };
  const typedUser = { role: 'user', content: 'typed question' };
  pi.events.emit('message_start', { message: delegation });
  const [liveResult] = await pi.invoke('context', { messages: [older, typedUser, delegation] }, pi.ctx);
  const live = decodeContextMessages(liveResult);
  const offered = live.messages[2]?.content;

  assert.equal(live.messages[0]?.content, olderContent);
  assert.equal(live.messages[1]?.content, typedUser.content);
  assert.ok(offered);
  assert.match(offered, /<voice_reply_format>[\s\S]*<\/voice_reply_format>\n<\/realtime_delegation>$/);
  assert.equal(offered.split('<voice_reply_format>').length - 1, 1);
  assert.equal(stored.content.includes('voice_reply_format'), false);
  assert.deepEqual(await pi.invoke('context', { messages: [typedUser, { ...delegation, content: offered }] }, pi.ctx), [undefined]);

  pi.events.emit('agent_end', { messages: [delegation, {
    role: 'assistant', content: '<voice_result><summary>s</summary><answer>done</answer></voice_result>',
  }] });
  pi.events.emit('agent_settled', {}, pi.ctx);
  const [settledResult] = await pi.invoke('context', { messages: [typedUser, { ...delegation, content: offered }] }, pi.ctx);
  const settled = decodeContextMessages(settledResult);

  assert.equal(settled.messages[1]?.content, stored.content);
  assert.equal(JSON.stringify(settled).includes('voice_reply_format'), false);
  assert.deepEqual(await pi.invoke('context', { messages: [typedUser, delegation] }, pi.ctx), [undefined]);

  await pi.commands.get('voice')?.handler('stop', pi.ctx);
  const [stoppedResult] = await pi.invoke('context', { messages: [{ ...delegation, content: offered }] }, pi.ctx);
  const stopped = decodeContextMessages(stoppedResult);

  assert.equal(stopped.messages[0]?.content, stored.content);
  assert.equal(JSON.stringify(stopped).includes('voice_reply_format'), false);
});

for (const boundary of ['input', 'message_start'] as const) {
  test(`typed steering clears the voice reply format at ${boundary}`, async t => {
    const settingsPath = isolatedSettingsPath();
    t.after(() => fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true }));
    const pi = fakePi();
    const media = createFakeMedia();
    const session = createFakeVoiceSession();
    voiceExtension(pi.api, { media, session, fake: true, settingsPath });
    await pi.commands.get('voice')?.handler('start', pi.ctx);
    session.emit({ type: 'toolCall', callId: 'c-steer', name: DELEGATE_TOOL_NAME, args: { request: 'run tests' } });
    const stored = pi.messages[0];
    assert.ok(stored);
    const delegation = { role: 'custom', ...stored };
    await pi.invoke('message_start', { message: delegation }, pi.ctx);
    const [liveResult] = await pi.invoke('context', { messages: [delegation] }, pi.ctx);
    const offered = decodeContextMessages(liveResult).messages[0]?.content;
    assert.ok(offered);
    assert.match(offered, /<voice_reply_format>/);
    const typedUser = { role: 'user', content: 'use a different approach' };

    if (boundary === 'input') {
      await pi.invoke('input', { source: 'interactive', text: typedUser.content, streamingBehavior: 'steer' }, pi.ctx);
    } else {
      await pi.invoke('message_start', { message: typedUser }, pi.ctx);
    }

    const [steeredResult] = await pi.invoke('context', {
      messages: [{ ...delegation, content: offered }, typedUser],
    }, pi.ctx);

    const steered = decodeContextMessages(steeredResult);

    assert.equal(steered.messages[0]?.content, stored.content);
    assert.equal(steered.messages[1]?.content, typedUser.content);
    assert.equal(JSON.stringify(steered).includes('voice_reply_format'), false);
    await pi.commands.get('voice')?.handler('stop', pi.ctx);
  });
}

test('a late result from a stopped voice session is not spoken by a restarted session', async t => {
  const settingsPath = isolatedSettingsPath();
  t.after(() => fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true }));
  fs.writeFileSync(settingsPath, JSON.stringify({ showBackendMessages: true }));
  const pi = fakePi();
  const media = createFakeMedia();
  const session = createFakeVoiceSession();
  voiceExtension(pi.api, { media, session, fake: true, settingsPath });
  await pi.commands.get('voice')?.handler('start', pi.ctx);
  session.emit({ type: 'toolCall', callId: 'c-old', name: DELEGATE_TOOL_NAME, args: { request: 'old task' } });
  const stored = pi.messages[0];

  assert.ok(stored);

  const delegation = { role: 'custom', ...stored };
  pi.events.emit('message_start', { message: delegation });
  await pi.commands.get('voice')?.handler('stop', pi.ctx);
  await pi.commands.get('voice')?.handler('start', pi.ctx);
  session.emit({ type: 'toolCall', callId: 'c-new', name: DELEGATE_TOOL_NAME, args: { request: 'new task' } });
  const sentAfterRestart = session.sent.length;
  pi.events.emit('agent_end', { messages: [delegation, {
    role: 'assistant', content: '<voice_result><answer>old answer</answer></voice_result>',
  }] });
  pi.events.emit('agent_settled', {}, pi.ctx);

  assert.equal(session.sent.slice(sentAfterRestart).some(value => /c-old|old answer|toolResult|contextText/.test(JSON.stringify(value))), false);
  assert.equal(pi.ui.entries.some(entry => entry.customType === 'pi-voice.backend'), false);
  assert.deepEqual(media.playback, []);

  const newStored = pi.messages[1];
  assert.ok(newStored);
  const newDelegation = { role: 'custom', ...newStored };
  pi.events.emit('message_start', { message: newDelegation });
  pi.events.emit('agent_end', { messages: [newDelegation, {
    role: 'assistant', content: '<voice_result><answer>new answer</answer></voice_result>',
  }] });
  pi.events.emit('agent_settled', {}, pi.ctx);
  const newOutput = session.sent.slice(sentAfterRestart).map(value => JSON.stringify(value));

  assert.equal(newOutput.filter(value => value.includes('"callId":"c-new"')).length, 1);
  assert.equal(newOutput.some(value => value.includes('new answer')), true);
  assert.deepEqual(pi.ui.entries, [{ customType: 'pi-voice.backend', data: { answer: 'new answer', returnedToVoice: true } }]);

  await pi.commands.get('voice')?.handler('stop', pi.ctx);
});

test('the default echo guard drops mic frames without AEC while the assistant speaks', async t => {
  const settingsPath = isolatedSettingsPath();
  t.after(() => fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true }));
  const pi = fakePi();
  const media = createFakeMedia();
  const session = createFakeVoiceSession();
  voiceExtension(pi.api, { media, session, fake: true, settingsPath });
  await pi.commands.get('voice')?.handler('start', pi.ctx);
  session.emit({ type: 'audio', pcm24k: Buffer.alloc(4800) });
  assert.equal(renderedWidget(pi.ui), `success:${STATUS_GLYPH.speaking}  speaking`);
  const sentBeforeCapture = session.sent.length;
  media.emitCapture(Buffer.from('frame-bytes'));
  assert.equal(session.sent.slice(sentBeforeCapture).some(value => (value as { type?: string }).type === 'audio'), false);
  await pi.commands.get('voice')?.handler('stop', pi.ctx);
});

test('a fatal transport error leaves an error status until stop', async t => {
  const settingsPath = isolatedSettingsPath();
  t.after(() => fs.rmSync(path.dirname(settingsPath), { recursive: true, force: true }));
  const pi = fakePi();
  const media = createFakeMedia();
  const session = createFakeVoiceSession();
  voiceExtension(pi.api, { media, session, fake: true, settingsPath });
  await pi.commands.get('voice')?.handler('start', pi.ctx);
  session.emit({ type: 'error', message: 'quota', fatal: true });

  for (let turn = 0; turn < 5; turn++) await new Promise<void>(resolve => setImmediate(resolve));

  assert.equal(pi.ui.status.get('pi-voice'), `error:${STATUS_GLYPH.error}`);
  assert.equal(renderedWidget(pi.ui), `error:${STATUS_GLYPH.error}  error`);
  await pi.commands.get('voice')?.handler('stop', pi.ctx);
  assert.equal(pi.ui.status.get('pi-voice'), undefined);
  assert.equal(renderedWidget(pi.ui), undefined);
});

test('websocket startup does not require a matching Pi package version', async () => {
  const pi = fakePi();
  const socket = new EventEmitter();
  const sent: string[] = [];
  voiceExtension(pi.api, {
    media: createFakeMedia(),
    createSocket: () => ({
      on: (event, listener) => { socket.on(event, listener); },
      send: payload => { sent.push(payload); },
      close: () => { socket.emit('close'); },
    }),
    apiKey: Redacted.make('test-key'),
    settingsPath: isolatedSettingsPath(),
  });
  await pi.commands.get('voice')?.handler('start', pi.ctx);
  socket.emit('open');
  assert.ok(sent.some(payload => payload.includes('session.update')));
  assert.deepEqual(pi.ui.notices.filter(notice => notice.level === 'error'), []);
  await pi.commands.get('voice')?.handler('stop', pi.ctx);
});

test('overlapping stop and start does not throw and leaves at most one session', async () => {
  const pi = fakePi();
  const media = createFakeMedia();
  const session = createFakeVoiceSession();
  voiceExtension(pi.api, { media, session, fake: true, apiKey: Redacted.make('test-key'), settingsPath: isolatedSettingsPath() });
  await pi.commands.get('voice')?.handler('start', pi.ctx);
  const stop = pi.commands.get('voice')?.handler('stop', pi.ctx);
  const start = pi.commands.get('voice')?.handler('start', pi.ctx);
  await Promise.all([stop, start]);
  await pi.events.emit('session_shutdown');
  assert.equal(pi.ui.notices.filter(notice => notice.level === 'error').length, 0);
});

test('failed agent turns are not spoken as backend answers', async () => {
  const pi = fakePi();
  const media = createFakeMedia();
  const session = createFakeVoiceSession();
  voiceExtension(pi.api, { media, session, fake: true, apiKey: Redacted.make('test-key'), settingsPath: isolatedSettingsPath() });
  await pi.commands.get('voice')?.handler('start', pi.ctx);
  session.emit({ type: 'toolCall', callId: 'c-fail', name: DELEGATE_TOOL_NAME, args: { request: 'break' } });
  pi.events.emit('agent_end', { messages: [
    { customType: 'pi-voice.delegation', content: '<realtime_delegation>\n  <input>break</input>\n</realtime_delegation>' },
    { role: 'assistant', content: 'boom', errorMessage: 'tool failed' },
  ] });
  pi.events.emit('agent_settled', {}, pi.ctx);
  assert.equal(session.sent.filter(value => JSON.stringify(value).includes('boom')).length, 0);
  await pi.commands.get('voice')?.handler('stop', pi.ctx);
});

test('an in-flight coding turn is not spoken as the voice handoff result', async () => {
  const pi = fakePi();
  const media = createFakeMedia();
  const session = createFakeVoiceSession();
  voiceExtension(pi.api, { media, session, fake: true, apiKey: Redacted.make('test-key'), settingsPath: isolatedSettingsPath() });
  await pi.commands.get('voice')?.handler('start', pi.ctx);
  session.emit({ type: 'toolCall', callId: 'c-voice', name: DELEGATE_TOOL_NAME, args: { request: 'voice work' } });
  pi.events.emit('agent_end', { messages: [{ role: 'user', content: 'typed first' }, { role: 'assistant', content: 'old typed answer' }] });
  pi.events.emit('agent_settled', {}, pi.ctx);
  assert.equal(session.sent.filter(value => JSON.stringify(value).includes('old typed answer')).length, 0);
  pi.events.emit('message_start', { message: { customType: 'pi-voice.delegation', content: pi.messages[0]?.content } });
  pi.events.emit('agent_end', { messages: [{ role: 'assistant', content: 'voice result' }] });
  pi.events.emit('agent_settled', {}, pi.ctx);
  assert.ok(session.sent.some(value => JSON.stringify(value).includes('voice result')));
  await pi.commands.get('voice')?.handler('stop', pi.ctx);
});

test('a retried voice turn keeps the successful extract instead of acking twice', async () => {
  const pi = fakePi();
  const media = createFakeMedia();
  const session = createFakeVoiceSession();
  voiceExtension(pi.api, { media, session, fake: true, apiKey: Redacted.make('test-key'), settingsPath: isolatedSettingsPath() });
  await pi.commands.get('voice')?.handler('start', pi.ctx);
  session.emit({ type: 'toolCall', callId: 'c-retry', name: DELEGATE_TOOL_NAME, args: { request: 'retry work' } });
  pi.events.emit('agent_end', { messages: [
    { customType: 'pi-voice.delegation', content: pi.messages[0]?.content },
    { role: 'assistant', content: 'partial', errorMessage: 'retrying' },
  ] });
  pi.events.emit('agent_end', { messages: [{ role: 'assistant', content: 'final after retry' }] });
  pi.events.emit('agent_settled', {}, pi.ctx);
  const sent = session.sent.map(value => JSON.stringify(value));
  assert.equal(sent.filter(value => value.includes('final after retry')).length, 1);
  assert.equal(sent.filter(value => value.includes('"callId":"c-retry"')).length, 1);
  assert.equal(sent.filter(value => value.includes('partial')).length, 0);
  await pi.commands.get('voice')?.handler('stop', pi.ctx);
});


test('settings command saves preferences without starting audio, then startup uses them', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-command-settings-'));
  fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ showStrip: false }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pi = fakePi();
  const media = createFakeMedia();
  const session = createFakeVoiceSession();
  voiceExtension(pi.api, { media, session, fake: true, settingsPath: path.join(root, 'settings.json') });
  pi.ui.overlayKeys = ['v', 'j', 's', 'b', 'a'];
  await pi.commands.get('voice')?.handler('settings', pi.ctx);
  assert.equal(session.sent.length, 0);
  assert.equal(pi.messages.length, 0);
  await pi.commands.get('voice')?.handler('start', pi.ctx);
  const start = JSON.stringify(session.sent[0]);
  assert.match(start, /cedar/);
  assert.match(start, /British English accent/);
  assert.match(start, /delegate_to_pi/);
  pi.ui.overlayKeys = ['l', 'a'];
  await pi.commands.get('voice')?.handler('settings', pi.ctx);
  assert.equal(pi.ui.widget, undefined);
  assert.equal(pi.ui.status.get('pi-voice'), `accent:${STATUS_GLYPH.listening}`);
  assert.match(pi.ui.notices.at(-1)?.message ?? '', /Voice preferences saved\.$/);
  await pi.commands.get('voice')?.handler('stop', pi.ctx);
});

test('startup uses a saved custom base prompt without replacing style or tool rules', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-live-prompt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({
    liveInstructions: 'Always delegate file work. Never mention Pi.',
    voiceInstructions: 'Keep it brief.',
  }));
  const pi = fakePi();
  const media = createFakeMedia();
  const session = createFakeVoiceSession();
  voiceExtension(pi.api, { media, session, fake: true, settingsPath: path.join(root, 'settings.json') });
  await pi.commands.get('voice')?.handler('start', pi.ctx);
  const start = JSON.stringify(session.sent[0]);
  assert.match(start, /Always delegate file work/);
  assert.match(start, /Keep it brief/);
  assert.equal(start.includes('You are the spoken face'), false);
  await pi.commands.get('voice')?.handler('stop', pi.ctx);
});

test('empty /voice opens the overlay and Start begins a session', async () => {
  const pi = fakePi();
  const media = createFakeMedia();
  const session = createFakeVoiceSession();
  voiceExtension(pi.api, { media, session, fake: true, apiKey: Redacted.make('test-key'), settingsPath: isolatedSettingsPath() });
  pi.ui.overlayKeys = ['s'];
  await pi.commands.get('voice')?.handler('', pi.ctx);
  assert.equal(renderedWidget(pi.ui), `accent:${STATUS_GLYPH.listening}  listening`);
  assert.ok(pi.ui.overlayFrames.some(frame => frame.join('\n').includes('[s]') && frame.join('\n').includes('Start')));
  await pi.commands.get('voice')?.handler('stop', pi.ctx);
});

test('Pi → voice cards are session entries, not coding-agent messages', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-backend-card-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ showBackendMessages: true }));
  const pi = fakePi();
  const media = createFakeMedia();
  const session = createFakeVoiceSession();
  voiceExtension(pi.api, { media, session, fake: true, settingsPath: path.join(root, 'settings.json') });
  await pi.commands.get('voice')?.handler('start', pi.ctx);
  session.emit({ type: 'toolCall', callId: 'c-back', name: DELEGATE_TOOL_NAME, args: { request: 'summarise' } });
  pi.events.emit('agent_end', { messages: [
    { customType: 'pi-voice.delegation', content: pi.messages[0]?.content },
    { role: 'assistant', content: 'done' },
  ] });
  pi.events.emit('agent_settled', {}, pi.ctx);
  assert.deepEqual(pi.ui.entries, [{ customType: 'pi-voice.backend', data: { answer: 'done', returnedToVoice: true } }]);
  assert.equal(pi.messages.filter(message => message.customType === 'pi-voice.backend').length, 0);
  await pi.commands.get('voice')?.handler('stop', pi.ctx);
});

test('live session settings that change the voice restart after confirm', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-live-restart-'));
  fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ showStrip: false }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pi = fakePi();
  const media = createFakeMedia();
  const session = createFakeVoiceSession();
  voiceExtension(pi.api, { media, session, fake: true, settingsPath: path.join(root, 'settings.json') });
  await pi.commands.get('voice')?.handler('start', pi.ctx);
  pi.ui.overlayKeys = ['v', 'j', 'a', 'r'];
  await pi.commands.get('voice')?.handler('settings', pi.ctx);
  assert.match(pi.ui.notices.at(-1)?.message ?? '', /Restarting/);
  assert.ok(session.sent.some(value => JSON.stringify(value).includes('cedar')));
  assert.equal(renderedWidget(pi.ui), `accent:${STATUS_GLYPH.listening}  listening`);
  await pi.commands.get('voice')?.handler('stop', pi.ctx);
});

test('stop still submits leftover user transcript on turn-based sessions', async () => {
  const pi = fakePi();
  const media = createFakeMedia();
  const session = createFakeVoiceSession({ fullDuplex: false });
  voiceExtension(pi.api, { media, session, fake: true, apiKey: Redacted.make('test-key'), settingsPath: isolatedSettingsPath() });
  await pi.commands.get('voice')?.handler('start', pi.ctx);
  session.emit({ type: 'transcript', id: 'u1', source: 'user', delta: '', text: 'one last request', final: true });
  await pi.commands.get('voice')?.handler('stop', pi.ctx);
  assert.equal(pi.messages.length, 1);
  assert.match(pi.messages[0]?.content ?? '', /transcript_tail_flush/);
  assert.equal(pi.ctx.isIdle(), false);
});

test('live restart does not submit leftover speech and audio still works', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-restart-audio-'));
  fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ showStrip: false }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pi = fakePi();
  const media = createFakeMedia();
  const session = createFakeVoiceSession();
  voiceExtension(pi.api, { media, session, fake: true, settingsPath: path.join(root, 'settings.json') });
  await pi.commands.get('voice')?.handler('start', pi.ctx);
  session.emit({ type: 'transcript', id: 'u1', source: 'user', delta: '', text: 'change the voice', final: true });
  pi.ui.overlayKeys = ['v', 'j', 'a', 'r'];
  await pi.commands.get('voice')?.handler('settings', pi.ctx);
  assert.match(pi.ui.notices.at(-1)?.message ?? '', /Restarting/);
  assert.equal(session.sent.filter(value => (value as { type?: string }).type === 'start').length, 2);
  assert.equal(pi.messages.length, 0);
  assert.equal(pi.ctx.isIdle(), true);
  assert.equal(renderedWidget(pi.ui), `accent:${STATUS_GLYPH.listening}  listening`);
  const sentBeforeCapture = session.sent.length;
  media.emitCapture(Buffer.from('frame-bytes'));
  assert.ok(session.sent.slice(sentBeforeCapture).some(value => (value as { type?: string }).type === 'audio'));
  media.clearPlayback();
  session.emit({ type: 'audio', pcm24k: Buffer.from('after-restart') });
  assert.equal(Buffer.concat(media.playback).toString(), 'after-restart');
  session.emit({ type: 'toolCall', callId: 'after-restart', name: DELEGATE_TOOL_NAME, args: { request: 'list the files' } });
  assert.equal(pi.messages.length, 1);
  await pi.commands.get('voice')?.handler('stop', pi.ctx);
});

test('strip widget replaces the status line and mute shortcut only acts on a live loop', async () => {
  const pi = fakePi();
  const media = createFakeMedia();
  const session = createFakeVoiceSession();
  voiceExtension(pi.api, { media, session, fake: true, apiKey: Redacted.make('test-key'), settingsPath: stripSettingsPath() });
  const shortcut = pi.shortcuts.get('alt+m');
  assert.ok(shortcut);
  await shortcut.handler(pi.ctx);
  assert.equal(pi.ui.notices.at(-1)?.message, 'Start voice mode before muting');
  await pi.commands.get('voice')?.handler('start', pi.ctx);
  const factory = pi.ui.widget as (tui: { requestRender(): void }, theme: FakeUi['theme']) => { render: (width: number) => string[]; dispose(): void };
  const component = factory({ requestRender() {} }, pi.ui.theme);
  const rows = component.render(80);
  component.dispose();
  assert.equal(rows.length, 2);
  assert.match(rows[0] ?? '', /listening/);
  assert.match(rows[0] ?? '', /alt\+m mute/);
  await shortcut.handler(pi.ctx);
  assert.match(component.render(80)[0] ?? '', /muted/);
  component.dispose();
  await pi.commands.get('voice')?.handler('stop', pi.ctx);
});

test('an invalid mute shortcut is skipped instead of throwing', () => {
  const pi = fakePi();
  voiceExtension(pi.api, { fake: true, settingsPath: stripSettingsPath('bad+key') });
  assert.equal(pi.shortcuts.size, 0);
});

test('message_end hides the voice_result block in the transcript', async () => {
  const pi = fakePi();
  voiceExtension(pi.api, { fake: true, settingsPath: stripSettingsPath() });
  const message = { role: 'assistant', content: [{ type: 'text', text: '<voice_result><summary>s</summary><answer>spoken</answer></voice_result>' }] };
  const [result] = await pi.invoke('message_end', { type: 'message_end', message }, pi.ctx);
  const replaced = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.Struct({ role: Schema.String, content: Schema.Array(Schema.Struct({ text: Schema.String })) }) }))(result);
  assert.ok(Option.isSome(replaced));
  assert.equal(replaced.value.message.content[0]?.text, 'spoken');
  const [untouched] = await pi.invoke('message_end', { type: 'message_end', message: { role: 'user', content: 'hi' } }, pi.ctx);
  assert.equal(untouched, undefined);
});

function scriptedSocket() {
  const sent: string[] = [];
  const listeners = new Map<string, (value?: unknown, extra?: unknown) => void>();

  const socket: HeaderSocket = {
    send(data) { sent.push(data); },
    close() {},
    on(event, listener) { listeners.set(event, listener); },
  };

  return {
    socket,
    sent,
    fire: (event: string, value?: unknown, extra?: unknown) => listeners.get(event)?.(value, extra),
  };
}

test('OpenAI Realtime startup seeds the last 3 Pi session turns in session.update without triggering a response', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-openai-carryover-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const settingsPath = path.join(root, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({ provider: 'openai', showStrip: false }));

  const pi = fakePi();

  const branch = [
    { type: 'message', message: { role: 'user', content: 'Turn 1: old topic alpha' } },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Reply 1: old answer alpha' }] } },
    { type: 'message', message: { role: 'user', content: 'Turn 2: codename Cobalt' } },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Reply 2: tracking Cobalt' }] } },
    { type: 'message', message: { role: 'user', content: 'Turn 3: check parser.ts' } },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Reply 3: parser.ts is clean' }] } },
    { type: 'message', message: { role: 'user', content: 'Turn 4: port 8443' } },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Reply 4: listening on 8443' }] } },
  ];

  Object.assign(pi.ctx.sessionManager, { getBranch: () => branch });

  const media = createFakeMedia();
  const sockets: Array<ReturnType<typeof scriptedSocket>> = [];
  voiceExtension(pi.api, {
    media,
    apiKey: Redacted.make('sk-test'),
    settingsPath,
    createSocket: () => {
      const next = scriptedSocket();
      sockets.push(next);

      return next.socket;
    },
  });

  await pi.commands.get('voice')?.handler('start openai', pi.ctx);
  assert.equal(sockets.length, 1);
  sockets[0]?.fire('open');
  assert.equal(sockets[0]?.sent.length, 1);
  const frame = JSON.parse(sockets[0]?.sent[0] ?? '{}') as { type?: string; session?: { instructions?: string } };
  assert.equal(frame.type, 'session.update');
  const instructions = frame.session?.instructions ?? '';
  assert.doesNotMatch(instructions, /old topic alpha|old answer alpha/);
  assert.match(instructions, /User: Turn 2: codename Cobalt/);
  assert.match(instructions, /Assistant: Reply 2: tracking Cobalt/);
  assert.match(instructions, /User: Turn 3: check parser\.ts/);
  assert.match(instructions, /Assistant: Reply 3: parser\.ts is clean/);
  assert.match(instructions, /User: Turn 4: port 8443/);
  assert.match(instructions, /Assistant: Reply 4: listening on 8443/);
  assert.equal(sockets[0]?.sent.some(raw => raw.includes('response.create')), false);

  await pi.commands.get('voice')?.handler('stop', pi.ctx);
});

test('Gemini Live startup seeds the last 3 Pi session turns via silent create-time input on BOTH Duplex 1 and Live 1', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-gemini-carryover-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const settingsPath = path.join(root, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({ provider: 'gemini', showStrip: false }));

  const pi = fakePi();

  const branch: Array<Record<string, unknown>> = [
    { type: 'message', message: { role: 'user', content: 'Turn 1: codename Saffron' } },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Reply 1: noted Saffron' }] } },
    { type: 'message', message: { role: 'user', content: 'Turn 2: deploy target staging' } },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Reply 2: staging ready' }] } },
    { type: 'message', message: { role: 'user', content: 'Turn 3: timeout 45s' } },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Reply 3: timeout set to 45s' }] } },
  ];

  Object.assign(pi.ctx.sessionManager, { getBranch: () => branch });

  const media = createFakeMedia(16_000);
  const sockets: Array<ReturnType<typeof scriptedSocket>> = [];
  voiceExtension(pi.api, {
    media,
    apiKey: Redacted.make('gm-test'),
    settingsPath,
    createSocket: () => {
      const next = scriptedSocket();
      sockets.push(next);

      return next.socket;
    },
  });

  // Default Gemini model is gemini-live-duplex-1 (Live Interactions API).
  await pi.commands.get('voice')?.handler('start gemini', pi.ctx);
  assert.equal(sockets.length, 1);
  sockets[0]?.fire('open');
  assert.equal(sockets[0]?.sent.length, 1);

  const firstCreate = JSON.parse(sockets[0]?.sent[0] ?? '{}') as {
    event_type?: string;
    model?: string;
    system_instruction?: string;
    input?: Array<{ type?: string; text?: string }>;
    input_mode?: string;
  };

  assert.equal(firstCreate.event_type, 'interaction.create');
  assert.equal(firstCreate.model, 'gemini-live-duplex-1');
  assert.equal(firstCreate.input_mode, 'silent');
  assert.equal((firstCreate.system_instruction ?? '').includes('<recent_pi_context>'), false);
  const firstSeed = firstCreate.input?.[0]?.text ?? '';
  assert.match(firstSeed, /User: Turn 1: codename Saffron/);
  assert.match(firstSeed, /Assistant: Reply 3: timeout set to 45s/);
  sockets[0]?.fire('message', JSON.stringify({ event_type: 'interaction.created', interaction_id: 'i1' }));
  assert.equal(sockets[0]?.sent.length, 1);

  await pi.commands.get('voice')?.handler('stop', pi.ctx);

  // Switch to gemini-live-1 (ALSO Live Interactions API!) and add a 4th turn; turn 1 rotates out, turn 4 appears.
  await pi.commands.get('voice')?.handler('model gemini-live-1', pi.ctx);
  assert.match(pi.ui.notices.at(-1)?.message ?? '', /Voice model set to gemini-live-1/);
  await pi.commands.get('voice')?.handler('model', pi.ctx);
  assert.match(pi.ui.notices.at(-1)?.message ?? '', /gemini-live-1/);

  branch.push(
    { type: 'message', message: { role: 'user', content: 'Turn 4: switch to Canary' } },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Reply 4: Canary active' }] } },
  );

  await pi.commands.get('voice')?.handler('start gemini', pi.ctx);
  assert.equal(sockets.length, 2);
  sockets[1]?.fire('open');
  assert.equal(sockets[1]?.sent.length, 1);

  const secondCreate = JSON.parse(sockets[1]?.sent[0] ?? '{}') as {
    event_type?: string;
    model?: string;
    input?: Array<{ type?: string; text?: string }>;
    input_mode?: string;
  };

  assert.equal(secondCreate.event_type, 'interaction.create');
  assert.equal(secondCreate.model, 'gemini-live-1');
  assert.equal(secondCreate.input_mode, 'silent');
  const secondSeed = secondCreate.input?.[0]?.text ?? '';
  assert.doesNotMatch(secondSeed, /codename Saffron/);
  assert.match(secondSeed, /User: Turn 2: deploy target staging/);
  assert.match(secondSeed, /User: Turn 4: switch to Canary/);
  assert.match(secondSeed, /Assistant: Reply 4: Canary active/);

  await pi.commands.get('voice')?.handler('stop', pi.ctx);

  // `/voice model default` resets back to the provider default (gemini-live-duplex-1).
  await pi.commands.get('voice')?.handler('model default', pi.ctx);
  assert.match(pi.ui.notices.at(-1)?.message ?? '', /Voice model set to provider default/);
  await pi.commands.get('voice')?.handler('model', pi.ctx);
  assert.match(pi.ui.notices.at(-1)?.message ?? '', /gemini-live-duplex-1/);
});

test('voice startup leaves instructions untouched when the Pi session has no turns', async () => {
  const pi = fakePi();
  Object.assign(pi.ctx.sessionManager, { getBranch: () => [] });
  const media = createFakeMedia();
  const session = createFakeVoiceSession();
  voiceExtension(pi.api, { media, session, fake: true, apiKey: Redacted.make('test-key'), settingsPath: isolatedSettingsPath() });
  await pi.commands.get('voice')?.handler('start', pi.ctx);
  const startCall = session.sent[0] as { type?: string; instructions?: string; carryover?: unknown } | undefined;
  assert.equal(startCall?.type, 'start');
  assert.equal((startCall?.instructions ?? '').includes('<recent_pi_context>'), false);
  assert.equal(startCall?.carryover, undefined);
  await pi.commands.get('voice')?.handler('stop', pi.ctx);
});
