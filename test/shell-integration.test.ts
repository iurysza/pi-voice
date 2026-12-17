import test from 'node:test';
import assert from 'node:assert/strict';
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
  createFakeAudioHost,
  resolveHostBinaryPath,
  startAudioHost,
  type DeviceWarning,
} from '../src/shell/audio-client.ts';
import { VoiceRuntime } from '../src/shell/runtime.ts';
import { DEFAULT_SETTINGS } from '../src/shell/settings.ts';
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

  fs.mkdirSync(path.dirname(expectedBinary), { recursive: true });
  fs.writeFileSync(expectedBinary, '');

  // Resolves from both normal dist/src/shell/ and hot-reloaded dist/.reload/<sha256>/src/shell/.
  assert.equal(resolveHostBinaryPath(normalModuleUrl), expectedBinary);
  assert.equal(resolveHostBinaryPath(reloadModuleUrl), expectedBinary);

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
