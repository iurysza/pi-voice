import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ExtensionAPI, MessageRenderer } from '@earendil-works/pi-coding-agent';
import { Redacted } from 'effect';
import voiceExtension from '../extensions/voice.ts';
import { CAPTURE_FRAME_BYTES } from '../src/core/live-interactions.ts';
import { DELEGATION_CUSTOM_TYPE } from '../src/core/prompt.ts';
import { DEVICE_WARNING_TTL_MS, type VoiceStripView } from '../src/core/view-model.ts';
import {
  audioHostArgs,
  createFakeAudioHost,
  maxHeldPlaybackBytes,
  resolveHostBinaryPath,
  startAudioHost,
  type AudioHostProcessLike,
  type AudioHostRequest,
  type DeviceWarning,
} from '../src/shell/audio-client.ts';
import { VoiceRuntime } from '../src/shell/runtime.ts';
import { DEFAULT_SETTINGS, type VoiceSettings } from '../src/shell/settings.ts';
import { createFakeLiveSessionPort } from '../src/shell/ws-client.ts';
import { runScriptedCustom } from './overlay-driver.ts';

test('resolveHostBinaryPath finds host binary from dist/src/shell and nested dist/.reload/<hash>/src/shell', t => {
  const prevEnv = process.env.PI_VOICE_HOST;
  delete process.env.PI_VOICE_HOST;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.PI_VOICE_HOST;
    else process.env.PI_VOICE_HOST = prevEnv;
  });

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-host-resolve-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const binaryName = process.platform === 'win32' ? 'pi-voice-host.exe' : 'pi-voice-host';
  const expectedBinary = path.join(root, 'host', 'target', 'release', binaryName);
  const normalModuleUrl = pathToFileURL(path.join(root, 'dist', 'src', 'shell', 'audio-client.js'));
  const reloadHash = 'a'.repeat(64);
  const reloadModuleUrl = pathToFileURL(path.join(root, 'dist', '.reload', reloadHash, 'src', 'shell', 'audio-client.js'));

  // Before the binary exists, falls back to the default 3-level ancestor candidate.
  assert.equal(resolveHostBinaryPath(normalModuleUrl), expectedBinary);

  // Pi loads src/ directly, one level shallower: host/Cargo.toml marks the package root.
  const sourceModuleUrl = pathToFileURL(path.join(root, 'src', 'shell', 'audio-client.ts'));
  fs.mkdirSync(path.join(root, 'host'), { recursive: true });
  fs.writeFileSync(path.join(root, 'host', 'Cargo.toml'), '');
  assert.equal(resolveHostBinaryPath(sourceModuleUrl), expectedBinary);

  fs.mkdirSync(path.dirname(expectedBinary), { recursive: true });
  fs.writeFileSync(expectedBinary, '');

  // Resolves from both normal dist/src/shell/ and hot-reloaded dist/.reload/<sha256>/src/shell/.
  assert.equal(resolveHostBinaryPath(normalModuleUrl), expectedBinary);
  assert.equal(resolveHostBinaryPath(reloadModuleUrl), expectedBinary);
  assert.equal(resolveHostBinaryPath(sourceModuleUrl), expectedBinary);

  // PI_VOICE_HOST env override still wins.
  process.env.PI_VOICE_HOST = '/custom/pi-voice-host';
  assert.equal(resolveHostBinaryPath(reloadModuleUrl), '/custom/pi-voice-host');
});

test('audio-client spawns host with 16kHz/40ms flags, passes exact 1280B frames, and sends M/U/F on fd 3', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-host-mock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const controlLog = path.join(dir, 'controls.txt');
  const argsLog = path.join(dir, 'args.json');
  const script = path.join(dir, 'mock-host.mjs');

  fs.writeFileSync(script, [
    '#!/usr/bin/env node',
    'import fs from "node:fs";',
    `fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));`,
    'const ctrl = fs.createReadStream(null, { fd: 3 });',
    `ctrl.on("data", chunk => fs.appendFileSync(${JSON.stringify(controlLog)}, chunk.toString("utf8")));`,
    'process.stderr.write(JSON.stringify({ event: "device_warning", reason: "separate_clock_domains", input: "Mac Mic", output: "AirPods" }) + "\\n");',
    'process.stderr.write(JSON.stringify({ event: "ready", inputRate: 48000, outputRate: 48000, captureRate: 16000, frameMs: 40, maxPlayoutMs: 240 }) + "\\n");',
    'const frame = Buffer.alloc(1280, 7);',
    'setTimeout(() => process.stdout.write(frame), 15);',
    'setInterval(() => {}, 1000);',
  ].join('\n'), { mode: 0o755 });

  const host = await startAudioHost({ binaryPath: script, maxPlayoutMs: 240, readyTimeoutMs: 3_000 });
  const frames: Uint8Array[] = [];
  const warnings: DeviceWarning[] = [];
  host.onFrame(f => frames.push(Buffer.from(f)));
  host.onDeviceWarning(w => warnings.push(w));

  host.setMuted(true);
  host.setMuted(false);
  host.flushPlayback();

  await new Promise(resolve => setTimeout(resolve, 120));
  await host.close();

  const spawnedArgs = JSON.parse(fs.readFileSync(argsLog, 'utf8')) as string[];
  assert.deepEqual(spawnedArgs, ['--control-fd', '3', '--capture-rate', '16000', '--frame-ms', '40', '--max-playout-ms', '240']);
  assert.equal(frames.length >= 1, true);
  assert.equal(frames[0]?.byteLength, CAPTURE_FRAME_BYTES);
  assert.equal(fs.readFileSync(controlLog, 'utf8'), 'MUF');

  // Missing binary fails loudly with clear rebuild hint (zero SoX fallback).
  await assert.rejects(
    () => startAudioHost({ binaryPath: path.join(dir, 'nonexistent'), maxPlayoutMs: 240 }),
    /npm run build:host/,
  );
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.reason, 'separate_clock_domains');
});

test('audioHostArgs passes chosen devices and omits blank ones', () => {
  const base = ['--control-fd', '3', '--capture-rate', '16000', '--frame-ms', '40', '--max-playout-ms', '240'];

  assert.deepEqual(audioHostArgs({ maxPlayoutMs: 240 }), base);
  assert.deepEqual(audioHostArgs({ maxPlayoutMs: 240, inputDevice: '', outputDevice: '  ' }), base);
  assert.deepEqual(
    audioHostArgs({ maxPlayoutMs: 240, inputDevice: ' Shure MV7 ', outputDevice: 'Studio Display Speakers' }),
    [...base, '--input-device', 'Shure MV7', '--output-device', 'Studio Display Speakers'],
  );
  assert.deepEqual(audioHostArgs({ maxPlayoutMs: 240, outputDevice: 'AirPods' }), [...base, '--output-device', 'AirPods']);
});

test('VoiceRuntime passes the saved input and output devices to the audio host', async () => {
  const requests: AudioHostRequest[] = [];

  const runtime = new VoiceRuntime({
    piBridge: { startTurn() {}, steerTurn() {}, abortTurn() {}, resetTracking() {}, dispose() {} },
    ui: { onUpdate() {}, onNotify() {} },
    startAudioHost: async request => {
      requests.push(request);

      return createFakeAudioHost();
    },
    createWsClient: () => createFakeLiveSessionPort(),
  });

  const ctx = {
    sessionManager: { getBranch: () => [] },
  } as unknown as Parameters<VoiceRuntime['start']>[0]['ctx'];

  const settings: VoiceSettings = { ...DEFAULT_SETTINGS, inputDevice: 'Shure MV7', outputDevice: 'Studio Display Speakers' };

  await runtime.start({ ctx, settings, apiKey: Redacted.make('test-key') });
  await runtime.stop();

  assert.deepEqual(requests, [{ maxPlayoutMs: 240, inputDevice: 'Shure MV7', outputDevice: 'Studio Display Speakers' }]);
});

test('voiceExtension wires commands, pi_run/steer/cancel bridge, reconnect, and keeps live audio unmuted on typed Pi turns', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-ext-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settingsPath = path.join(dir, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({ mode: 'duplex', voice: 'Aoede' }));

  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<unknown> }>();
  const shortcuts = new Map<string, { handler: (ctx: unknown) => unknown }>();
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const sentMessages: Array<{ message: { customType: string; content: string; details?: unknown }; options: unknown }> = [];
  const notices: Array<{ message: string; level: string }> = [];
  let aborted = 0;

  const ui = {
    theme: { fg: (_r: string, text: string) => text, bold: (text: string) => text },
    setWidget() {},
    setStatus() {},
    notify(message: string, level = 'info') { notices.push({ message, level }); },
    async custom() { return undefined; },
    async editor() { return undefined; },
  };

  const api = {
    events: { emit() {}, on() { return () => {}; } },
    registerMessageRenderer(_name: string, _renderer: MessageRenderer) {},
    registerCommand(name: string, spec: { handler: (args: string, ctx: unknown) => Promise<unknown> }) { commands.set(name, spec); },
    registerShortcut(key: string, spec: { handler: (ctx: unknown) => unknown }) { shortcuts.set(key, spec); },
    on(name: string, handler: (...args: unknown[]) => unknown) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);

      return () => {
        const current = handlers.get(name) ?? [];
        handlers.set(name, current.filter(fn => fn !== handler));
      };
    },
    sendMessage(message: { customType: string; content: string; details?: unknown }, options: unknown) {
      sentMessages.push({ message, options });
    },
  };

  const ctx = {
    mode: 'tui',
    ui,
    isIdle: () => true,
    hasPendingMessages: () => false,
    abort: () => { aborted += 1; },
    sessionManager: { getBranch: () => [] },
  };

  const invoke = (name: string, event: unknown) => Promise.all((handlers.get(name) ?? []).map(fn => fn(event, ctx)));

  const fakeHost = createFakeAudioHost();
  const fakeWs = createFakeLiveSessionPort();
  let fakeNow = 10_000;

  voiceExtension(api as unknown as ExtensionAPI, {
    startAudioHost: async () => fakeHost,
    createWsClient: () => fakeWs,
    apiKey: Redacted.make('test-key'),
    settingsPath,
    now: () => fakeNow,
  });

  assert.ok(commands.has('voice'));
  assert.ok(shortcuts.has('alt+m'));

  await commands.get('voice')!.handler('start duplex', ctx);
  await new Promise(resolve => setImmediate(resolve));
  fakeWs.emitEvent({ tag: 'created', interactionId: 'ix_ext_1' });

  // Soft-mute via shortcut emits M and U to host without closing it.
  shortcuts.get('alt+m')!.handler(ctx);
  shortcuts.get('alt+m')!.handler(ctx);
  assert.deepEqual(fakeHost.controls, ['M', 'U']);

  // Typing a normal user turn in Pi NEVER mutes live voice playback!
  await invoke('message_start', { message: { role: 'user', content: 'git status' } });
  const loudChunk = new Uint8Array([0x00, 0x20, 0x00, 0x20]);
  fakeWs.emitEvent({ tag: 'audio_chunk', pcm24k: loudChunk, peak: 8192 });
  assert.equal(fakeHost.playback.length, 1);

  // pi_run -> Pi tool step -> pi_steer -> agent_end + agent_settled returns clean JSON (no <voice_result> XML).
  fakeWs.emitEvent({
    tag: 'function_call',
    callId: 'c_run',
    name: 'pi_run',
    args: { summary: 'Check build', request: 'Run npm run build' },
  });

  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0]?.message.customType, DELEGATION_CUSTOM_TYPE);
  assert.equal(sentMessages[0]?.message.content, 'Run npm run build');
  assert.equal(sentMessages[0]?.message.content.includes('<voice_result'), false);

  await invoke('message_start', { message: { role: 'custom', customType: DELEGATION_CUSTOM_TYPE } });
  await invoke('tool_execution_start', { toolCallId: 'tc1', toolName: 'bash', args: { command: 'npm run build' } });
  await invoke('tool_execution_end', { toolCallId: 'tc1', toolName: 'bash', result: {}, isError: false });

  fakeWs.emitEvent({
    tag: 'function_call',
    callId: 'c_steer',
    name: 'pi_steer',
    args: { task_id: 't1', instruction: 'Skip host build' },
  });

  assert.equal(sentMessages.length, 2);
  assert.deepEqual(sentMessages[1]?.options, { deliverAs: 'steer', triggerTurn: true });

  await invoke('agent_end', {
    messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Build succeeded with zero errors.' }] }],
  });
  await invoke('agent_settled', { aborted: false });

  const runResult = fakeWs.sent.find(frame => (frame as Record<string, unknown>).call_id === 'c_run') as Record<string, unknown>;
  assert.ok(runResult);
  assert.equal((runResult.result as Record<string, unknown>).status, 'done');
  assert.equal((runResult.result as Record<string, unknown>).answer, 'Build succeeded with zero errors.');

  // pi_cancel calls ctx.abort() and ignores any late agent_settled.
  fakeWs.emitEvent({ tag: 'function_call', callId: 'c_run2', name: 'pi_run', args: { summary: 'Long run', request: 'Run slow job' } });
  fakeWs.emitEvent({ tag: 'function_call', callId: 'c_cancel', name: 'pi_cancel', args: { task_id: 't2' } });
  assert.equal(aborted, 1);

  const sentBeforeLate = fakeWs.sent.length;
  await invoke('agent_settled', { aborted: true });
  assert.equal(fakeWs.sent.length, sentBeforeLate);

  // Reconnect leg works cleanly without stopping AudioHost.
  fakeWs.emitEvent({ tag: 'requires_reconnection', reason: 'drain' });
  fakeWs.emitClose({ code: 1000 });
  assert.ok(fakeWs.sent.some(frame => (frame as Record<string, unknown>).event_type === 'interaction.connect'));
  fakeWs.emitEvent({ tag: 'connected', interactionId: 'ix_ext_1' });

  // /voice status reports live session info.
  fakeNow += 60_000;
  await commands.get('voice')!.handler('status', ctx);
  assert.ok(notices.some(n => n.message.includes('Voice live')));

  // /voice mode live saves mode cleanly.
  await commands.get('voice')!.handler('mode live', ctx);
  const savedAfterMode = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
  assert.equal(savedAfterMode.mode, 'live');

  await commands.get('voice')!.handler('stop', ctx);
});

test('/voice menu 1-key Start Duplex and live Switch to Live / Duplex preserves silent 3-turn carryover', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-switch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settingsPath = path.join(dir, 'settings.json');

  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<unknown> }>();
  const wsClients: Array<ReturnType<typeof createFakeLiveSessionPort>> = [];

  const overlayState = { overlayKeys: ['s'], overlayFrames: [] as string[][] };

  const ui = {
    theme: { fg: (_r: string, text: string) => text, bold: (text: string) => text },
    setWidget() {},
    setStatus() {},
    notify() {},
    async custom<A>(factory: Parameters<typeof runScriptedCustom<A>>[0], options?: { overlay?: boolean }) {
      return runScriptedCustom(factory, options, overlayState);
    },
    async editor() { return undefined; },
  };

  const api = {
    events: { emit() {}, on() { return () => {}; } },
    registerMessageRenderer(_name: string, _renderer: MessageRenderer) {},
    registerCommand(name: string, spec: { handler: (args: string, ctx: unknown) => Promise<unknown> }) { commands.set(name, spec); },
    registerShortcut() {},
    on() { return () => {}; },
    sendMessage() {},
  };

  const ctx = {
    mode: 'tui',
    ui,
    isIdle: () => true,
    hasPendingMessages: () => false,
    abort: () => {},
    sessionManager: {
      getBranch: () => [
        { type: 'message', message: { role: 'user', content: 'Check auth tests' } },
        { type: 'message', message: { role: 'assistant', content: 'All 12 auth tests passed.' } },
      ],
    },
  };

  voiceExtension(api as unknown as ExtensionAPI, {
    startAudioHost: async () => createFakeAudioHost(),
    createWsClient: () => {
      const client = createFakeLiveSessionPort();
      wsClients.push(client);

      return client;
    },
    apiKey: Redacted.make('test-key'),
    settingsPath,
  });

  // 1) Idle -> /voice -> [s] Start Duplex.
  await commands.get('voice')!.handler('', ctx);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(wsClients.length, 1);
  const firstOpen = wsClients[0]!.sent[0] as Record<string, unknown>;
  assert.equal(firstOpen.model, 'gemini-live-duplex-1');
  assert.equal((firstOpen.generation_config as Record<string, unknown>).thinking_level, 'low');
  wsClients[0]!.emitEvent({ tag: 'created', interactionId: 'ix_dup_1' });

  // 2) Active Duplex -> /voice -> [w] Switch to Live (carries over last 3 turns silently).
  overlayState.overlayKeys.push('w');
  await commands.get('voice')!.handler('', ctx);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(wsClients.length, 2);
  const liveOpen = wsClients[1]!.sent[0] as Record<string, unknown>;
  assert.equal(liveOpen.model, 'gemini-live-1');
  assert.equal(liveOpen.input_mode, 'silent');
  assert.match(JSON.stringify(liveOpen.input), /Check auth tests/);
  wsClients[1]!.emitEvent({ tag: 'created', interactionId: 'ix_live_1' });

  // 3) Active Live -> /voice -> [w] Switch back to Duplex.
  overlayState.overlayKeys.push('w');
  await commands.get('voice')!.handler('', ctx);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(wsClients.length, 3);
  const duplexAgain = wsClients[2]!.sent[0] as Record<string, unknown>;
  assert.equal(duplexAgain.model, 'gemini-live-duplex-1');
  assert.equal(duplexAgain.input_mode, 'silent');
  assert.match(JSON.stringify(duplexAgain.input), /All 12 auth tests passed/);

  await commands.get('voice')!.handler('stop', ctx);
});

test('separate-clock device_warning shows once in strip, auto-expires after 5s, deduplicates across reconnects, and never pins chat warnings', async () => {
  const fakeHost = createFakeAudioHost();
  const fakeWs = createFakeLiveSessionPort();
  let fakeNow = 10_000;
  let latestStrip: VoiceStripView | undefined;
  const notices: Array<{ message: string; level: string }> = [];

  const runtime = new VoiceRuntime({
    piBridge: {
      startTurn() {},
      steerTurn() {},
      abortTurn() {},
      resetTracking() {},
      dispose() {},
    },
    ui: {
      onUpdate: ({ strip }) => {
        latestStrip = strip;
      },
      onNotify: (message, level) => {
        notices.push({ message, level });
      },
    },
    startAudioHost: async () => fakeHost,
    createWsClient: () => fakeWs,
    now: () => fakeNow,
  });

  const ctx = {
    sessionManager: { getBranch: () => [] },
  } as unknown as Parameters<VoiceRuntime['start']>[0]['ctx'];

  await runtime.start({
    ctx,
    settings: DEFAULT_SETTINGS,
    apiKey: Redacted.make('test-key'),
  });
  await new Promise(resolve => setImmediate(resolve));
  fakeWs.emitEvent({ tag: 'created', interactionId: 'ix_warn_1' });

  // First separate-clock warning appears transiently in the strip, never via permanent chat notify.
  fakeHost.emitDeviceWarning({ reason: 'separate_clock_domains', input: 'Mac Mic', output: 'AirPods' });
  assert.equal(notices.length, 0);
  assert.match(latestStrip?.warning ?? '', /Separate audio clocks \(Mac Mic → AirPods\)/);

  // Still visible just before TTL expiry.
  fakeNow = 10_000 + DEVICE_WARNING_TTL_MS - 100;
  runtime.tickNow();
  assert.match(latestStrip?.warning ?? '', /Separate audio clocks/);

  // Auto-expires cleanly at TTL.
  fakeNow = 10_000 + DEVICE_WARNING_TTL_MS;
  runtime.tickNow();
  assert.equal(latestStrip?.warning, undefined);

  // Repeated warning in the same session is deduplicated and does not reappear.
  fakeHost.emitDeviceWarning({ reason: 'separate_clock_domains', input: 'Mac Mic', output: 'AirPods' });
  assert.equal(latestStrip?.warning, undefined);
  assert.equal(notices.length, 0);

  // Reconnect leg in the same session also keeps the warning suppressed.
  fakeWs.emitEvent({ tag: 'requires_reconnection', reason: 'drain' });
  fakeWs.emitClose({ code: 1000 });
  fakeWs.emitEvent({ tag: 'connected', interactionId: 'ix_warn_1' });
  fakeHost.emitDeviceWarning({ reason: 'separate_clock_domains', input: 'Mac Mic', output: 'AirPods' });
  assert.equal(latestStrip?.warning, undefined);
  assert.equal(notices.length, 0);

  await runtime.stop();
});

test('voiceExtension never sets a status bar audio glyph across session states while keeping the main voice strip intact', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-no-statusbar-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settingsPath = path.join(dir, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({ mode: 'duplex', voice: 'Aoede' }));

  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<unknown> }>();
  const shortcuts = new Map<string, { handler: (ctx: unknown) => unknown }>();
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const emittedChannels: string[] = [];
  const statusCalls: Array<{ key: string; value: string | undefined }> = [];
  let activeWidget: { render(width: number): string[]; dispose?(): void } | undefined;

  const ui = {
    theme: { fg: (_r: string, text: string) => text, bold: (text: string) => text },
    setWidget(_key: string, factory: ((tui: { requestRender(): void }, theme: unknown) => { render(width: number): string[]; dispose?(): void }) | undefined) {
      activeWidget?.dispose?.();
      activeWidget = factory ? factory({ requestRender() {} }, ui.theme) : undefined;
    },
    setStatus(key: string, value: string | undefined) {
      statusCalls.push({ key, value });
    },
    notify() {},
    async custom() { return undefined; },
    async editor() { return undefined; },
  };

  const api = {
    events: {
      emit(channel: string) { emittedChannels.push(channel); },
      on() { return () => {}; },
    },
    registerMessageRenderer(_name: string, _renderer: MessageRenderer) {},
    registerCommand(name: string, spec: { handler: (args: string, ctx: unknown) => Promise<unknown> }) { commands.set(name, spec); },
    registerShortcut(key: string, spec: { handler: (ctx: unknown) => unknown }) { shortcuts.set(key, spec); },
    on(name: string, handler: (...args: unknown[]) => unknown) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);

      return () => {
        const current = handlers.get(name) ?? [];
        handlers.set(name, current.filter(fn => fn !== handler));
      };
    },
    sendMessage() {},
  };

  const ctx = {
    mode: 'tui',
    ui,
    isIdle: () => true,
    hasPendingMessages: () => false,
    abort: () => {},
    sessionManager: { getBranch: () => [] },
  };

  const invoke = (name: string, event: unknown) => Promise.all((handlers.get(name) ?? []).map(fn => fn(event, ctx)));

  const fakeHost = createFakeAudioHost();
  const fakeWs = createFakeLiveSessionPort();
  let fakeNow = 20_000;

  voiceExtension(api as unknown as ExtensionAPI, {
    startAudioHost: async () => fakeHost,
    createWsClient: () => fakeWs,
    apiKey: Redacted.make('test-key'),
    settingsPath,
    now: () => fakeNow,
  });

  // Session start clears any stale status slot and never registers a footer-slot icon.
  await invoke('session_start', {});
  assert.equal(emittedChannels.some(channel => channel.includes('footer-slot')), false);

  // Connecting -> live/listening -> speaking -> working (with tool steps) -> muted -> unmuted -> stop.
  await commands.get('voice')!.handler('start duplex', ctx);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(activeWidget);
  assert.match((activeWidget.render(96)[0] ?? ''), /connecting/);

  fakeWs.emitEvent({ tag: 'created', interactionId: 'ix_clean_1' });
  assert.match((activeWidget.render(96)[0] ?? ''), /listening/);

  const chunk = new Uint8Array([0x00, 0x20, 0x00, 0x20]);
  fakeWs.emitEvent({ tag: 'audio_chunk', pcm24k: chunk, peak: 8192 });
  assert.match((activeWidget.render(96)[0] ?? ''), /speaking/);
  fakeWs.emitEvent({ tag: 'audio_stop' });

  fakeWs.emitEvent({
    tag: 'function_call',
    callId: 'c_work',
    name: 'pi_run',
    args: { summary: 'Audit build config', request: 'Inspect tsconfig and run build' },
  });
  await invoke('message_start', { message: { role: 'custom', customType: DELEGATION_CUSTOM_TYPE } });
  await invoke('tool_execution_start', { toolCallId: 'tc_read', toolName: 'read', args: { path: 'tsconfig.json' } });
  await invoke('tool_execution_end', { toolCallId: 'tc_read', toolName: 'read', result: {}, isError: false });
  fakeNow += 5_000;
  await invoke('tool_execution_start', { toolCallId: 'tc_bash', toolName: 'bash', args: { command: 'npm run build' } });

  const workingLines = activeWidget.render(100);
  assert.match(workingLines[0] ?? '', /\[Audit build config · 5s\]/);
  assert.equal((workingLines[0] ?? '').includes('reading tsconfig.json'), false);
  assert.equal((workingLines[0] ?? '').includes('running npm run build'), false);

  shortcuts.get('alt+m')!.handler(ctx);
  assert.match((activeWidget.render(96)[0] ?? ''), /muted/);
  shortcuts.get('alt+m')!.handler(ctx);

  await commands.get('voice')!.handler('stop', ctx);
  assert.equal(activeWidget, undefined);

  await invoke('session_shutdown', {});

  // Every setStatus call must only clear (undefined), never populate a sound/audio indicator.
  assert.equal(statusCalls.every(call => call.value === undefined), true);
});

test('voiceExtension writes session-correlated JSONL debug logs, links bidirectionally via pi.appendEntry, omits secrets/audio, and surfaces /voice log + /voice status', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-ext-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settingsPath = path.join(dir, 'settings.json');
  const logDir = path.join(dir, 'voice-logs');
  fs.writeFileSync(settingsPath, JSON.stringify({ mode: 'duplex', voice: 'Aoede' }));

  const commands = new Map<string, {
    handler: (args: string, ctx: unknown) => Promise<unknown>;
    getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null;
  }>();

  const shortcuts = new Map<string, { handler: (ctx: unknown) => unknown }>();
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const appendedEntries: Array<{ customType: string; data: unknown }> = [];
  const notices: Array<{ message: string; level: string }> = [];

  const ui = {
    theme: { fg: (_r: string, text: string) => text, bold: (text: string) => text },
    setWidget() {},
    setStatus() {},
    notify(message: string, level = 'info') { notices.push({ message, level }); },
    async custom() { return undefined; },
    async editor() { return undefined; },
  };

  let throwAppendEntry = false;

  const api = {
    events: { emit() {}, on() { return () => {}; } },
    registerMessageRenderer(_name: string, _renderer: MessageRenderer) {},
    registerCommand(name: string, spec: {
      handler: (args: string, ctx: unknown) => Promise<unknown>;
      getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null;
    }) { commands.set(name, spec); },
    registerShortcut(key: string, spec: { handler: (ctx: unknown) => unknown }) { shortcuts.set(key, spec); },
    on(name: string, handler: (...args: unknown[]) => unknown) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);

      return () => {
        const current = handlers.get(name) ?? [];
        handlers.set(name, current.filter(fn => fn !== handler));
      };
    },
    sendMessage() {},
    appendEntry(customType: string, data?: unknown) {
      if (throwAppendEntry) throw new Error('session entry failed');
      appendedEntries.push({ customType, data });
    },
  };

  const piSessionId = 'pi-sess-9876';
  const piSessionFile = path.join(dir, 'pi-sessions', `${piSessionId}.jsonl`);
  const workspaceCwd = '/Users/test/project';

  const ctx = {
    mode: 'tui',
    cwd: workspaceCwd,
    ui,
    isIdle: () => true,
    hasPendingMessages: () => false,
    abort: () => {},
    sessionManager: {
      getSessionId: () => piSessionId,
      getSessionFile: () => piSessionFile,
      getCwd: () => workspaceCwd,
      getBranch: () => [
        { type: 'message', message: { role: 'user', content: 'Review the session logger' } },
        { type: 'message', message: { role: 'assistant', content: 'Looks clean so far.' } },
      ],
    },
  };

  const invoke = (name: string, event: unknown) => Promise.all((handlers.get(name) ?? []).map(fn => fn(event, ctx)));

  const hosts: Array<ReturnType<typeof createFakeAudioHost>> = [];
  const wsClients: Array<ReturnType<typeof createFakeLiveSessionPort>> = [];
  let fakeNow = Date.UTC(2026, 11, 17, 11, 0, 0);
  const secretApiKey = 'AIzaSySecretVoiceKey999888777666555';

  voiceExtension(api as unknown as ExtensionAPI, {
    startAudioHost: async () => {
      const host = createFakeAudioHost();
      hosts.push(host);

      return host;
    },
    createWsClient: () => {
      const ws = createFakeLiveSessionPort();
      wsClients.push(ws);

      return ws;
    },
    apiKey: Redacted.make(secretApiKey),
    settingsPath,
    logDir,
    now: () => fakeNow,
  });

  const expectedLogPath = path.join(logDir, `${piSessionId}.jsonl`);

  // Tab completion includes `log`, and `/voice log` + idle `/voice status` surface the correlated path before voice starts.
  const completions = commands.get('voice')!.getArgumentCompletions?.('l') ?? [];
  assert.equal(completions.some(item => item.value === 'log'), true);

  await commands.get('voice')!.handler('log', ctx);
  assert.equal(notices.at(-1)?.message, `Voice log: ${expectedLogPath}`);

  await commands.get('voice')!.handler('status', ctx);
  assert.equal(notices.at(-1)?.message.includes(`log: ${expectedLogPath}`), true);

  // Run 1 (duplex): full lifecycle including transcripts, Pi delegation, reconnect, device warning, mic toggle, usage, and stop.
  await commands.get('voice')!.handler('start duplex', ctx);
  await new Promise(resolve => setImmediate(resolve));

  const host1 = hosts[0]!;
  const ws1 = wsClients[0]!;

  // Bidirectional link written to Pi session via appendEntry.
  assert.equal(appendedEntries.length, 1);
  assert.equal(appendedEntries[0]?.customType, 'pi-voice.session');
  assert.deepEqual(appendedEntries[0]?.data, {
    logPath: expectedLogPath,
    mode: 'duplex',
    model: 'gemini-live-duplex-1',
    voice: 'Aoede',
    startedAt: new Date(fakeNow).toISOString(),
  });

  fakeNow += 500;
  ws1.emitEvent({ tag: 'created', interactionId: 'ix_log_1' });

  // Raw PCM frames (capture & playback) must never appear in the log.
  const rawAudioFrame = new Uint8Array(1280).fill(0x5a);
  host1.emitFrame(rawAudioFrame);
  ws1.emitEvent({ tag: 'audio_chunk', pcm24k: rawAudioFrame, peak: 12000 });
  ws1.emitEvent({ tag: 'audio_stop' });

  // Device warning + mic toggles.
  host1.emitDeviceWarning({ reason: 'separate_clock_domains', input: 'Mac Mic', output: 'AirPods' });
  shortcuts.get('alt+m')!.handler(ctx);
  shortcuts.get('alt+m')!.handler(ctx);

  // Finalized user + model transcripts (multiple deltas collapse into one line per utterance).
  ws1.emitEvent({ tag: 'transcript_start', transcriptId: 'tu1', source: 'user' });
  ws1.emitEvent({ tag: 'transcript_delta', transcriptId: 'tu1', text: 'run', interim: true });
  ws1.emitEvent({ tag: 'transcript_delta', transcriptId: 'tu1', text: 'Run ', interim: false });
  ws1.emitEvent({ tag: 'transcript_delta', transcriptId: 'tu1', text: 'the unit tests', interim: false });
  ws1.emitEvent({ tag: 'transcript_stop', transcriptId: 'tu1' });

  ws1.emitEvent({ tag: 'transcript_start', transcriptId: 'tm1', source: 'model' });
  ws1.emitEvent({ tag: 'transcript_delta', transcriptId: 'tm1', text: 'Running them now.', interim: false });
  ws1.emitEvent({ tag: 'transcript_stop', transcriptId: 'tm1' });

  // Pi delegation: tool_call -> pi_step start/end -> pi_prompt -> pi_settled -> tool_result.
  ws1.emitEvent({
    tag: 'function_call',
    callId: 'call_run_1',
    name: 'pi_run',
    args: { summary: 'Run unit tests', request: 'Execute npm test' },
  });
  await invoke('message_start', { message: { role: 'custom', customType: DELEGATION_CUSTOM_TYPE } });
  await invoke('tool_execution_start', { toolCallId: 'tc_1', toolName: 'bash', args: { command: 'npm test' } });
  await invoke('tool_execution_end', { toolCallId: 'tc_1', toolName: 'bash', result: {}, isError: false });
  await invoke('ui_prompt_start', { title: 'Allow bash command?' });
  await invoke('ui_prompt_end', {});
  await invoke('agent_end', {
    messages: [{ role: 'assistant', content: [{ type: 'text', text: 'All 42 tests passed.' }] }],
  });
  await invoke('agent_settled', { aborted: false });

  // Reconnect flow: draining -> reconnecting -> connected + interaction_ready(reconnected=true).
  ws1.emitEvent({ tag: 'requires_reconnection', reason: 'server_drain' });
  ws1.emitClose({ code: 1000 });
  ws1.emitEvent({ tag: 'connected', interactionId: 'ix_log_1' });

  // Usage + live `/voice status` surfacing log path.
  fakeNow += 60_000;
  ws1.emitEvent({ tag: 'usage', audioSeconds: 60, thinkingInputTokens: 100, thinkingOutputTokens: 200 });
  await commands.get('voice')!.handler('status', ctx);
  assert.equal(notices.at(-1)?.message.includes(`log: ${expectedLogPath}`), true);

  await commands.get('voice')!.handler('stop', ctx);

  // Run 2 (live mode, appendEntry throwing): appends to same file, logs context_text and error cleanly.
  throwAppendEntry = true;
  fakeNow += 2_000;
  await commands.get('voice')!.handler('start live', ctx);
  await new Promise(resolve => setImmediate(resolve));

  const ws2 = wsClients[1]!;
  ws2.emitEvent({ tag: 'created', interactionId: 'ix_log_2' });

  // Trigger a pi_run whose initial ack expires so live mode sends proactive context_text on settle.
  ws2.emitEvent({
    tag: 'function_call',
    callId: 'call_live_1',
    name: 'pi_run',
    args: { summary: 'Long check', request: 'Check logs' },
  });
  await invoke('message_start', { message: { role: 'custom', customType: DELEGATION_CUSTOM_TYPE } });
  fakeNow += 11_000;
  // Wait for initial ack deadline via runtime tick on next event or force error after settle.
  ws2.emitEvent({ tag: 'function_call', callId: 'call_wait_1', name: 'pi_wait', args: { task_id: 't1' } });
  await invoke('ui_prompt_start', { title: 'Confirm edit' });
  await invoke('ui_prompt_end', {});
  await invoke('agent_end', {
    messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Logs checked and verified.' }] }],
  });
  await invoke('agent_settled', { aborted: false });

  // Wire error closes run 2 and logs error + session_end with error.
  ws2.emitEvent({ tag: 'error', message: `Upstream failed with ${secretApiKey}`, fatal: true });
  await new Promise(resolve => setImmediate(resolve));

  // Verify raw file hygiene: ZERO secrets and ZERO raw audio bytes/base64.
  const rawLog = fs.readFileSync(expectedLogPath, 'utf8');
  assert.equal(rawLog.includes(secretApiKey), false);
  assert.equal(rawLog.includes('x-goog-api-key'), false);
  assert.equal(rawLog.includes(Buffer.from(rawAudioFrame).toString('base64').slice(0, 40)), false);

  const records = rawLog.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
  const events = records.map(r => r.event);

  assert.equal(records.every(r => typeof r.ts === 'string' && r.piSessionId === piSessionId), true);
  assert.equal(events.filter(e => e === 'session_start').length, 2);
  assert.equal(events.filter(e => e === 'session_end').length, 2);
  assert.equal(events.includes('interaction_ready'), true);
  assert.equal(events.includes('transcript'), true);
  assert.equal(events.includes('tool_call'), true);
  assert.equal(events.includes('tool_result'), true);
  assert.equal(events.includes('pi_step'), true);
  assert.equal(events.includes('pi_prompt'), true);
  assert.equal(events.includes('pi_settled'), true);
  assert.equal(events.includes('context_text'), true);
  assert.equal(events.includes('reconnect'), true);
  assert.equal(events.includes('device_warning'), true);
  assert.equal(events.includes('mic_toggle'), true);
  assert.equal(events.includes('error'), true);

  // Verify session_start metadata.
  const firstStart = records.find(r => r.event === 'session_start')!;
  assert.equal(firstStart.piSessionFile, piSessionFile);
  assert.equal(firstStart.cwd, workspaceCwd);
  assert.equal(firstStart.mode, 'duplex');
  assert.equal(firstStart.carryoverTurns, 1);
  assert.equal(Number(firstStart.carryoverChars) > 0, true);

  // Verify transcripts contain finalized utterances only (2 lines, no delta spam).
  const transcripts = records.filter(r => r.event === 'transcript');
  assert.equal(transcripts.length, 2);
  assert.equal(transcripts[0]?.source, 'user');
  assert.equal(transcripts[0]?.text, 'Run the unit tests');
  assert.equal(transcripts[1]?.source, 'model');
  assert.equal(transcripts[1]?.text, 'Running them now.');

  // Verify reconnect phases and reconnected=true interaction_ready.
  const reconnects = records.filter(r => r.event === 'reconnect').map(r => r.phase);
  assert.deepEqual(reconnects, ['draining', 'reconnecting', 'connected']);
  assert.equal(
    records.some(r => r.event === 'interaction_ready' && r.reconnected === true && r.interactionId === 'ix_log_1'),
    true,
  );

  // Verify session_end carries usage and estimatedUsd.
  const firstEnd = records.find(r => r.event === 'session_end')!;
  assert.equal(firstEnd.reason, 'user');
  assert.equal(Number(firstEnd.durationSeconds) >= 60, true);
  assert.equal(Number(firstEnd.estimatedUsd) > 0, true);
  assert.equal((firstEnd.usage as Record<string, unknown>).thinkingInputTokens, 100);

  // Verify second session_end carries error reason & redacted message.
  const secondEnd = records.filter(r => r.event === 'session_end')[1]!;
  assert.equal(secondEnd.reason, 'error');
  assert.match(String(secondEnd.error), /\[redacted-api-key\]/);
});

test('muted Live 1 drops zero-PCM upstream while Duplex 1 keeps steady clock, and idle ticks skip unchanged UI renders', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-opt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const noopBridge = { startTurn() {}, steerTurn() {}, abortTurn() {}, resetTracking() {}, dispose() {} };
  const ctx = { sessionManager: { getBranch: () => [], getSessionId: () => 'opt-sess' } } as unknown as Parameters<VoiceRuntime['start']>[0]['ctx'];
  const frame = new Uint8Array(CAPTURE_FRAME_BYTES);

  // 1. Live mode muted -> 0 audio frames sent upstream.
  const liveHost = createFakeAudioHost();
  const liveWs = createFakeLiveSessionPort();
  let uiUpdates = 0;
  let fakeNow = 10_000;

  const liveRuntime = new VoiceRuntime({
    piBridge: noopBridge,
    ui: { onUpdate: () => { uiUpdates += 1; }, onNotify() {} },
    startAudioHost: async () => liveHost,
    createWsClient: () => liveWs,
    now: () => fakeNow,
    logDir: dir,
  });

  await liveRuntime.start({ ctx, settings: DEFAULT_SETTINGS, apiKey: Redacted.make('test-key'), modeOverride: 'live' });
  await new Promise(resolve => setImmediate(resolve));
  liveWs.emitEvent({ tag: 'created', interactionId: 'ix_live_opt' });
  liveRuntime.toggleMute();

  const beforeLive = liveWs.sent.length;

  for (let i = 0; i < 10; i += 1) liveHost.emitFrame(frame);
  assert.equal(liveWs.sent.length, beforeLive);

  // 9 idle ticks within the same second (100ms..900ms) emit 0 redundant UI updates; crossing to +1000ms emits 1.
  uiUpdates = 0;

  for (let i = 1; i <= 9; i += 1) {
    fakeNow = 10_000 + i * 100;
    liveRuntime.tickNow();
  }

  assert.equal(uiUpdates, 0);
  fakeNow = 11_000;
  liveRuntime.tickNow();
  assert.equal(uiUpdates, 1);

  await liveRuntime.stop();

  // 2. Duplex mode muted -> keeps sending steady clock frames upstream.
  const duplexHost = createFakeAudioHost();
  const duplexWs = createFakeLiveSessionPort();

  const duplexRuntime = new VoiceRuntime({
    piBridge: noopBridge,
    ui: { onUpdate() {}, onNotify() {} },
    startAudioHost: async () => duplexHost,
    createWsClient: () => duplexWs,
    now: () => fakeNow,
    logDir: dir,
  });

  await duplexRuntime.start({ ctx, settings: DEFAULT_SETTINGS, apiKey: Redacted.make('test-key'), modeOverride: 'duplex' });
  await new Promise(resolve => setImmediate(resolve));
  duplexWs.emitEvent({ tag: 'created', interactionId: 'ix_duplex_opt' });
  duplexRuntime.toggleMute();

  const beforeDuplex = duplexWs.sent.length;

  for (let i = 0; i < 10; i += 1) duplexHost.emitFrame(frame);
  assert.equal(duplexWs.sent.length - beforeDuplex, 10);

  await duplexRuntime.stop();
});

test('audio-client bounds heldPlayback under stdin backpressure, drops oldest chunks, drains cleanly, and clears on flushPlayback', async () => {
  const stdinEmitter = new EventEmitter();
  const stdoutEmitter = new EventEmitter();
  const stderrEmitter = new EventEmitter();
  const controlEmitter = new EventEmitter();
  const procEmitter = new EventEmitter();

  const written: Buffer[] = [];
  const controls: string[] = [];
  let blockWrites = true;

  const fakeChild: AudioHostProcessLike = {
    stdin: {
      writable: true,
      write(chunk: Uint8Array | string) {
        written.push(Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk));

        return !blockWrites;
      },
      end() {},
      on(event, listener) {
        stdinEmitter.on(event, listener);
      },
    },
    stdout: {
      on(event, listener) {
        stdoutEmitter.on(event, listener);
      },
    },
    stderr: {
      on(event, listener) {
        stderrEmitter.on(event, listener);
      },
    },
    stdio: [
      null,
      null,
      null,
      {
        writable: true,
        write(chunk: string) {
          controls.push(chunk);
        },
        destroy() {},
        on(event, listener) {
          controlEmitter.on(event, listener);
        },
      },
    ],
    kill() { return true; },
    once(event, listener) {
      procEmitter.once(event, listener);
    },
  };

  // maxPlayoutMs = 100 ms -> 100 * 48 = 4,800 bytes = exactly 5 x 960-byte (20 ms) frames.
  const maxPlayoutMs = 100;
  assert.equal(maxHeldPlaybackBytes(maxPlayoutMs), 4_800);
  assert.equal(maxHeldPlaybackBytes(1), 960);

  const hostPromise = startAudioHost({
    maxPlayoutMs,
    readyTimeoutMs: 1_000,
    spawnHost: () => fakeChild,
  });

  stderrEmitter.emit('data', Buffer.from(`${JSON.stringify({ event: 'ready', inputRate: 48_000, outputRate: 48_000 })}\n`));
  const host = await hostPromise;

  // Chunk 0 writes to stdin and returns false -> triggers backpressure (stdinBlocked = true).
  const frameSize = 960;
  const makeChunk = (tag: number, size = frameSize) => Buffer.alloc(size, tag);

  host.writePlayback(makeChunk(0));
  assert.equal(written.length, 1);
  assert.equal(written[0]?.[0], 0);

  // Push 20 more chunks (19,200 bytes >> 4,800 byte cap) while stdin is blocked.
  for (let tag = 1; tag <= 20; tag += 1) {
    host.writePlayback(makeChunk(tag));
  }

  // Nothing additional was written while blocked.
  assert.equal(written.length, 1);

  // Release backpressure and emit drain: ONLY the newest 5 chunks (16..20, 4,800 bytes) are drained in order!
  blockWrites = false;
  stdinEmitter.emit('drain');

  const drained = written.slice(1);
  assert.equal(drained.length, 5);
  assert.deepEqual(drained.map(buf => buf[0]), [16, 17, 18, 19, 20]);
  assert.equal(drained.reduce((sum, buf) => sum + buf.byteLength, 0), 4_800);

  // Single oversized chunk (> 4,800 bytes) while blocked is trimmed to newest 4,800 bytes on even sample boundary.
  written.length = 0;
  blockWrites = true;
  host.writePlayback(makeChunk(99));
  const oversized = Buffer.concat([makeChunk(1, 3_000), makeChunk(2, 4_800)]);
  host.writePlayback(oversized);
  blockWrites = false;
  stdinEmitter.emit('drain');

  assert.equal(written.length, 2);
  assert.equal(written[1]?.byteLength, 4_800);
  assert.equal(written[1]?.[0], 2);

  // flushPlayback() clears heldPlayback and sends 'F' so drain writes nothing stale.
  written.length = 0;
  blockWrites = true;
  host.writePlayback(makeChunk(50));
  host.writePlayback(makeChunk(51));
  host.writePlayback(makeChunk(52));
  host.flushPlayback();
  blockWrites = false;
  stdinEmitter.emit('drain');

  assert.equal(written.length, 1);
  assert.deepEqual(controls, ['F']);

  await host.close();
});
