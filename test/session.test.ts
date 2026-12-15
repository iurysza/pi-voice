import test from 'node:test';
import assert from 'node:assert/strict';
import { OPEN, wrapDelegation } from '../src/delegation.ts';
import { beginStart, initialState, markBackendStarted, markTransportReady, statusLine, type EchoGuard } from '../src/domain.ts';
import { createFakeMedia } from '../src/media.ts';
import { HANDOFF_COMPLETE_ACK } from '../src/protocol.ts';
import { VoiceLoop, STARTUP_TIMEOUT_MS, type Host } from '../src/session.ts';
import { createFakeTransport } from '../src/transport.ts';
import { extractAssistantText, extractSpeakableAssistant } from '../src/text.ts';

function host(): Host & { delegations: string[]; statuses: Array<string | undefined>; notices: string[]; ends: number; retries: number } {
  const delegations: string[] = [];
  const statuses: Array<string | undefined> = [];
  const notices: string[] = [];

  return {
    delegations,
    statuses,
    notices,
    ends: 0,
    retries: 0,
    sendDelegation(text) { delegations.push(text); },
    setStatus(state) { statuses.push(statusLine(state)); },
    notify(message) { notices.push(message); },
    endSession() { this.ends += 1; },
    retryOnce() { this.retries += 1; },
  };
}

async function activeLoop(input?: { readonly agentTurnRunning?: boolean; readonly interruptResponse?: boolean; readonly echo?: EchoGuard }) {
  const media = createFakeMedia();
  const transport = createFakeTransport();
  const ui = host();
  const loop = new VoiceLoop(media, transport, ui, initialState(), input?.interruptResponse, input?.echo);
  loop.attach();
  loop.begin(input);
  loop.markBackend();
  await transport.start({ instructions: 'speak', voice: 'marin', model: 'gpt-realtime' });

  return { media, transport, ui, loop };
}

test('speech_started and speech_stopped drive the hearing status', async () => {
  const { media, transport, ui, loop } = await activeLoop();
  transport.emit({ type: 'speech_started', itemId: 'u1' });
  assert.match(ui.statuses.at(-1) ?? '', /hearing$/);
  transport.emit({ type: 'speech_stopped', itemId: 'u1' });
  assert.match(ui.statuses.at(-1) ?? '', /listening$/);
  transport.emit({ type: 'speech_started', itemId: 'u2' });
  transport.emit({ type: 'input_transcript_done', text: 'done speaking' });
  assert.equal(loop.state.userSpeaking, false);
  assert.match(ui.statuses.at(-1) ?? '', /listening$/);
  loop.detach();
  await transport.close();
  await media.close();
});

test('half-duplex drops mic frames during playback and reopens after the tail', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { media, transport, ui, loop } = await activeLoop({ echo: { halfDuplex: true, tailMs: 300 } });
  transport.emit({ type: 'audio_out', audio: Buffer.alloc(4800).toString('base64'), sampleRate: 24000 });
  assert.match(ui.statuses.at(-1) ?? '', /speaking$/);
  assert.equal(media.captureEnabled, true);
  const before = transport.sent.length;
  media.emitCapture(Buffer.alloc(16));
  assert.equal(transport.sent.length, before);
  t.mock.timers.tick(399);
  media.emitCapture(Buffer.alloc(16));
  assert.equal(transport.sent.length, before);
  t.mock.timers.tick(2);
  media.emitCapture(Buffer.alloc(16));
  assert.equal(transport.sent.filter(value => JSON.stringify(value).includes('input_audio_buffer.append')).length, 1);
  assert.match(ui.statuses.at(-1) ?? '', /listening$/);
  loop.detach();
  await transport.close();
  await media.close();
});

test('queued chunks extend speaking through the final playback tail', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { media, transport, ui, loop } = await activeLoop({ echo: { halfDuplex: true, tailMs: 300 } });
  const chunk = { type: 'audio_out', audio: Buffer.alloc(4800).toString('base64'), sampleRate: 24000 } as const;
  transport.emit(chunk);
  t.mock.timers.tick(50);
  transport.emit(chunk);
  t.mock.timers.tick(351);
  assert.match(ui.statuses.at(-1) ?? '', /speaking$/);
  const before = transport.sent.length;
  media.emitCapture(Buffer.alloc(16));
  assert.equal(transport.sent.length, before);
  t.mock.timers.tick(100);
  assert.match(ui.statuses.at(-1) ?? '', /listening$/);
  media.emitCapture(Buffer.alloc(16));
  assert.equal(transport.sent.filter(value => JSON.stringify(value).includes('input_audio_buffer.append')).length, 1);
  loop.detach();
  await transport.close();
  await media.close();
});

test('detach cancels the playback status timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { media, transport, ui, loop } = await activeLoop({ echo: { halfDuplex: true, tailMs: 300 } });
  transport.emit({ type: 'audio_out', audio: Buffer.alloc(4800).toString('base64'), sampleRate: 24000 });
  loop.detach();
  const statuses = ui.statuses.length;
  t.mock.timers.tick(401);
  assert.equal(ui.statuses.length, statuses);
  await transport.close();
  await media.close();
});

test('without half-duplex, mic frames still flow during playback', async () => {
  const { media, transport, ui, loop } = await activeLoop();
  transport.emit({ type: 'audio_out', audio: Buffer.alloc(4800).toString('base64'), sampleRate: 24000 });
  assert.match(ui.statuses.at(-1) ?? '', /speaking$/);
  media.emitCapture(Buffer.alloc(16));
  assert.equal(transport.sent.filter(value => JSON.stringify(value).includes('input_audio_buffer.append')).length, 1);
  loop.detach();
  await transport.close();
  await media.close();
});

test('barge-in ends the speaking status at once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { media, transport, ui, loop } = await activeLoop();
  transport.emit({ type: 'audio_out', audio: Buffer.alloc(4800).toString('base64'), sampleRate: 24000 });
  assert.equal(loop.state.assistantSpeaking, true);
  transport.emit({ type: 'speech_started', itemId: 'u1' });
  assert.match(ui.statuses.at(-1) ?? '', /hearing$/);
  assert.equal(loop.state.assistantSpeaking, false);
  assert.equal(media.playback.length, 0);
  const statuses = ui.statuses.length;
  t.mock.timers.tick(101);
  assert.equal(ui.statuses.length, statuses);
  loop.detach();
  await transport.close();
  await media.close();
});

test('typing interrupts buffered speech even when spoken interruption is disabled', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });

  const { media, transport, ui, loop } = await activeLoop({
    interruptResponse: false,
    echo: { halfDuplex: true, tailMs: 300 },
  });

  const chunk = { type: 'audio_out', audio: Buffer.alloc(240_000).toString('base64'), sampleRate: 24000 } as const;
  transport.emit(chunk);
  transport.emit(chunk);
  assert.equal(Buffer.concat(media.playback).byteLength, 480_000);
  const beforeCapture = transport.sent.length;
  media.emitCapture(Buffer.alloc(16));
  assert.equal(transport.sent.length, beforeCapture);

  loop.typed('stop speaking');

  assert.deepEqual(media.playback, []);
  assert.equal(loop.state.assistantSpeaking, false);
  assert.match(ui.statuses.at(-1) ?? '', /typing$/);
  media.emitCapture(Buffer.alloc(16));
  assert.equal(transport.sent.filter(value => JSON.stringify(value).includes('input_audio_buffer.append')).length, 1);
  transport.emit(chunk);
  assert.deepEqual(media.playback, []);
  const statuses = ui.statuses.length;
  t.mock.timers.tick(10_301);
  assert.equal(ui.statuses.length, statuses);
  loop.detach();
  await transport.close();
  await media.close();
});

test('a pending handoff shows thinking until settled', async () => {
  const { media, transport, ui, loop } = await activeLoop();
  transport.emit({ type: 'handoff', callId: 'c-thinking', request: 'do it' });
  assert.match(ui.statuses.at(-1) ?? '', /thinking$/);
  loop.settled('done');
  assert.match(ui.statuses.at(-1) ?? '', /listening$/);
  loop.detach();
  await transport.close();
  await media.close();
});

test('fake transport two-model loop: handoff wraps XML, final answer is spoken back as BACKEND with a tool ack', async () => {
  const { media, transport, ui, loop } = await activeLoop();
  assert.equal(loop.state.phase, 'active');
  transport.emit({ type: 'handoff', callId: 'call-1', request: 'list the files' });
  assert.equal(ui.delegations.length, 1);
  assert.ok(ui.delegations[0]?.startsWith(OPEN));
  loop.settled('src/session.ts and src/protocol.ts');
  const sent = transport.sent.map(value => JSON.stringify(value));
  assert.ok(sent.some(value => value.includes('[BACKEND] src/session.ts and src/protocol.ts')));
  assert.ok(sent.some(value => value.includes(HANDOFF_COMPLETE_ACK)));
  assert.equal(sent.filter(value => value.includes('[BACKEND] src/session.ts and src/protocol.ts')).length, 1);
  loop.detach();
  await transport.close();
  await media.close();
});

test('a handoff sends the brief without the transcript and does not flush that speech on stop', async () => {
  const { media, transport, ui, loop } = await activeLoop();
  transport.emit({ type: 'input_transcript_done', text: 'use that one' });
  transport.emit({ type: 'handoff', callId: 'call-brief', request: 'Use the filled microphone icon', summary: 'Pick the filled mic' });
  assert.equal(ui.delegations.length, 1);
  assert.match(ui.delegations[0] ?? '', /<summary>Pick the filled mic<\/summary>/);
  assert.match(ui.delegations[0] ?? '', /<request>Use the filled microphone icon<\/request>/);
  assert.equal((ui.delegations[0] ?? '').includes('use that one'), false);
  assert.equal((ui.delegations[0] ?? '').includes('transcript_delta'), false);
  loop.settled('<voice_result><summary>Icon chosen</summary><answer>The filled mic is selected.</answer></voice_result>');
  const sent = transport.sent.map(value => JSON.stringify(value));
  assert.ok(sent.some(value => value.includes('[BACKEND] The filled mic is selected.')));
  assert.equal(sent.some(value => value.includes('use that one') || value.includes('Icon chosen') || value.includes('voice_result')), false);
  loop.requestStop();
  assert.equal(ui.delegations.length, 1);
  loop.detach();
  await transport.close();
  await media.close();
});

test('duplicate public Realtime handoff events become one coding-agent turn', async () => {
  const { media, transport, ui, loop } = await activeLoop();
  const item = { type: 'handoff', callId: 'call-dup', request: 'run tests' } as const;
  transport.emit(item);
  transport.emit(item);
  transport.emit({ type: 'handoff', callId: 'call-dup', request: 'run tests' });
  assert.equal(ui.delegations.length, 1);
  loop.detach();
  await transport.close();
  await media.close();
});

test('typed input drops speaker audio and private answers are not spoken', async () => {
  const { media, transport, loop } = await activeLoop();
  loop.typed('use a different approach');
  transport.emit({ type: 'audio_out', audio: Buffer.from('abcd').toString('base64'), sampleRate: 24000 });
  assert.equal(media.playback.length, 0);
  const before = transport.sent.length;
  loop.settled('[ANALYSIS] do not read this');
  assert.equal(transport.sent.length, before);
  loop.mute();
  media.emitCapture(Buffer.alloc(16));
  assert.equal(media.captureEnabled, false);
  assert.equal(transport.sent.filter(value => JSON.stringify(value).includes('input_audio_buffer.append')).length, 0);
  loop.detach();
  await transport.close();
  await media.close();
});

test('capture frames are appended until muted; barge-in clears playback', async () => {
  const { media, transport, loop } = await activeLoop();
  media.emitCapture(Buffer.from('frame-bytes'));
  assert.ok(transport.sent.some(value => typeof value === 'object' && value !== null && (value as { type?: string }).type === 'input_audio_buffer.append'));
  transport.emit({ type: 'audio_out', audio: Buffer.from('speak').toString('base64'), sampleRate: 24000 });
  assert.equal(media.playback.length, 1);
  transport.emit({ type: 'speech_started', itemId: 'u1' });
  assert.equal(media.playback.length, 0);
  loop.detach();
  await transport.close();
  await media.close();
});

test('transport error tears the session down through the host', async () => {
  const { media, transport, ui, loop } = await activeLoop();
  transport.emit({ type: 'error', message: 'quota', fatal: true });
  assert.equal(ui.ends, 1);
  assert.ok(ui.notices.includes('quota'));
  assert.equal(loop.state.phase, 'inactive');
  loop.detach();
  await transport.close();
  await media.close();
});

test('settled answers from a typed in-flight turn are not spoken after /voice starts', async () => {
  const { media, transport, loop } = await activeLoop({ agentTurnRunning: true });
  assert.equal(loop.state.latestInputWasVoice, false);
  loop.settled('typed answer that must stay quiet');
  assert.equal(transport.sent.filter(value => JSON.stringify(value).includes('[BACKEND]')).length, 0);
  transport.emit({ type: 'handoff', callId: 'call-2', request: 'voice work' });
  loop.settled('voice result');
  assert.ok(transport.sent.some(value => JSON.stringify(value).includes('[BACKEND] voice result')));
  loop.detach();
  await transport.close();
  await media.close();
});

test('stop flushes leftover user transcript as a tail-flush delegation', async () => {
  const { media, transport, ui, loop } = await activeLoop();
  transport.emit({ type: 'input_transcript_done', text: 'one last request' });
  loop.requestStop();
  assert.equal(ui.delegations.length, 1);
  assert.match(ui.delegations[0] ?? '', /transcript_tail_flush/);
  loop.detach();
  await transport.close();
  await media.close();
});

test('abandon tears the session down without submitting leftover speech', async () => {
  const { media, transport, ui, loop } = await activeLoop();
  transport.emit({ type: 'input_transcript_done', text: 'change the voice' });
  loop.abandon();
  assert.equal(ui.delegations.length, 0);
  assert.equal(loop.state.phase, 'stopping');
  loop.detach();
  await transport.close();
  await media.close();
});

test('stop does not re-delegate a transcript that already produced a handoff', async () => {
  const { media, transport, ui, loop } = await activeLoop();
  transport.emit({ type: 'input_transcript_done', text: 'list the files' });
  transport.emit({ type: 'handoff', callId: 'call-tail', request: 'list the files' });
  assert.equal(ui.delegations.length, 1);
  loop.requestStop();
  assert.equal(ui.delegations.length, 1);
  loop.detach();
  await transport.close();
  await media.close();
});

test('assistant text extraction prefers the last assistant message and skips failures', () => {
  assert.equal(extractAssistantText({
    messages: [
      { role: 'user', content: 'ignore' },
      { role: 'assistant', content: [{ text: 'first' }] },
      { role: 'assistant', content: [{ text: 'final answer' }] },
    ],
  }), 'final answer');
  assert.equal(extractSpeakableAssistant({ messages: [{ role: 'assistant', content: 'boom', errorMessage: 'failed' }] }), undefined);
  assert.equal(extractSpeakableAssistant({ willRetry: true, messages: [{ role: 'assistant', content: 'retrying' }] }), undefined);
  assert.equal(extractSpeakableAssistant({ messages: [{ role: 'assistant', content: 'ok' }] }), 'ok');
});

test('wrapDelegation helper stays available for host assertions', () => {
  assert.match(wrapDelegation({ request: 'go' }), /<request>go<\/request>/);
});

test('beginStart while a coding turn is running does not mark the in-flight answer as voice', () => {
  const state = markTransportReady(markBackendStarted(beginStart(initialState(), { agentTurnRunning: true })));
  assert.equal(state.phase, 'active');
  assert.equal(state.latestInputWasVoice, false);
});

test('two overlapping handoffs complete in order without dropping a call id', async () => {
  const { media, transport, ui, loop } = await activeLoop();
  transport.emit({ type: 'handoff', callId: 'call-A', request: 'first' });
  transport.emit({ type: 'handoff', callId: 'call-B', request: 'second' });
  assert.equal(ui.delegations.length, 2);
  loop.settled('answer A');
  loop.settled('answer B');
  const sent = transport.sent.map(value => JSON.stringify(value));
  assert.equal(sent.filter(value => value.includes('"call_id":"call-A"')).length, 1);
  assert.equal(sent.filter(value => value.includes('"call_id":"call-B"')).length, 1);
  assert.ok(sent.some(value => value.includes('[BACKEND] answer A')));
  assert.ok(sent.some(value => value.includes('[BACKEND] answer B')));
  loop.detach();
  await transport.close();
  await media.close();
});

test('repeat requests without a call id are not swallowed', async () => {
  const { media, transport, ui, loop } = await activeLoop();
  transport.emit({ type: 'handoff', callId: '', request: 'same spoken request' });
  transport.emit({ type: 'handoff', callId: '', request: 'same spoken request' });
  assert.equal(ui.delegations.length, 2);
  loop.settled('first spoken');
  loop.settled('second spoken');
  const sent = transport.sent.map(value => JSON.stringify(value));
  assert.ok(sent.some(value => value.includes('[BACKEND] first spoken')));
  assert.ok(sent.some(value => value.includes('[BACKEND] second spoken')));
  loop.detach();
  await transport.close();
  await media.close();
});

test('a stale replay after typed input acks the tool without a second coding turn', async () => {
  const { media, transport, ui, loop } = await activeLoop();
  transport.emit({ type: 'handoff', callId: 'call-1', request: 'list the files' });
  assert.equal(ui.delegations.length, 1);
  loop.typed('use a different approach');
  transport.emit({ type: 'handoff', callId: 'call-stale', request: 'list the files' });
  assert.equal(ui.delegations.length, 1);
  const sent = transport.sent.map(value => JSON.stringify(value));
  assert.equal(sent.filter(value => value.includes('"call_id":"call-stale"')).length, 1);
  assert.equal(sent.filter(value => value.includes('"type":"response.create"')).length, 0);
  loop.detach();
  await transport.close();
  await media.close();
});

test('a private final after a real handoff acks the tool without creating a spoken response', async () => {
  const { media, transport, loop } = await activeLoop();
  transport.emit({ type: 'handoff', callId: 'call-private', request: 'work' });
  const before = transport.sent.length;
  loop.settled('[ANALYSIS] hidden');
  const added = transport.sent.slice(before).map(value => JSON.stringify(value));
  assert.equal(added.filter(value => value.includes('"type":"message"')).length, 0);
  assert.equal(added.filter(value => value.includes('function_call_output')).length, 1);
  assert.equal(added.filter(value => value.includes('"type":"response.create"')).length, 0);
  loop.detach();
  await transport.close();
  await media.close();
});

test('benign realtime errors do not tear the session down', async () => {
  const { media, transport, ui, loop } = await activeLoop();
  transport.emit({ type: 'error', message: 'conversation_already_has_an_active_response', fatal: false });
  assert.equal(ui.ends, 0);
  assert.equal(loop.state.phase, 'active');
  loop.detach();
  await transport.close();
  await media.close();
});

test('startup timer does not fire after detach', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const media = createFakeMedia();
  const transport = createFakeTransport();
  const ui = host();
  const loop = new VoiceLoop(media, transport, ui, initialState());
  loop.attach();
  loop.begin();
  loop.armStartup(STARTUP_TIMEOUT_MS);
  loop.detach();
  t.mock.timers.tick(STARTUP_TIMEOUT_MS + 1);
  assert.equal(ui.retries, 0);
  assert.equal(ui.ends, 0);
});


test('disabled spoken interruption leaves queued playback intact', async () => {
  const { media, transport, loop } = await activeLoop({ interruptResponse: false });
  transport.emit({ type: 'audio_out', audio: Buffer.from('reply').toString('base64'), sampleRate: 24000 });
  transport.emit({ type: 'speech_started', itemId: 'noise' });
  assert.equal(Buffer.concat(media.playback).toString(), 'reply');
  loop.detach();
  await media.close();
  await transport.close();
});

test('audio completion finishes playback without clearing speech', async () => {
  const { media, transport, loop } = await activeLoop();
  transport.emit({ type: 'audio_out', audio: Buffer.from('last word').toString('base64'), sampleRate: 24000 });
  transport.emit({ type: 'audio_done' });
  assert.equal(Buffer.concat(media.playback).toString(), 'last word');
  loop.detach();
  await media.close();
  await transport.close();
});

function fakeClock() {
  let now = 1000;
  let callback: (() => void) | undefined;

  return {
    clock: {
      now: () => now,
      setInterval: (cb: () => void) => { callback = cb;

 return 1; },
      clearInterval: () => { callback = undefined; },
    },
    tick(ms = 100) { now += ms; callback?.(); },
    get running() { return callback !== undefined; },
  };
}

function loud(): Buffer {
  const pcm = Buffer.alloc(960);

  for (let offset = 0; offset < pcm.length; offset += 2) pcm.writeInt16LE(16000, offset);

  return pcm;
}

async function clockedLoop(options: { readonly echo?: EchoGuard; readonly aec?: boolean }) {
  const media = createFakeMedia();
  const transport = createFakeTransport();
  const ui = host();
  const timer = fakeClock();
  const loop = new VoiceLoop(media, transport, ui, initialState(), true, options.echo, options.aec ?? false, timer.clock);
  loop.attach();
  loop.begin();
  loop.markBackend();
  await transport.start({ instructions: 'speak', voice: 'marin', model: 'gpt-realtime' });

  return { media, transport, ui, loop, timer };
}

test('level sampler records mic and speaker peaks and skips unchanged ticks', async () => {
  const { media, transport, ui, loop, timer } = await clockedLoop({});
  assert.equal(timer.running, true);
  const before = ui.statuses.length;
  timer.tick();
  assert.equal(ui.statuses.length, before);
  media.emitCapture(loud());
  transport.emit({ type: 'audio_out', audio: loud().toString('base64'), sampleRate: 24000 });
  timer.tick();
  assert.ok((loop.state.micHistory.at(-1) ?? 0) > 0);
  assert.ok((loop.state.speakerHistory.at(-1) ?? 0) > 0);
  timer.tick();
  assert.equal(loop.state.micHistory.at(-1), 0);
  loop.detach();
  assert.equal(timer.running, false);
});

test('muted mic and half-duplex drops sample as zero', async () => {
  const { media, transport, loop, timer } = await clockedLoop({ echo: { halfDuplex: true, tailMs: 300 } });
  transport.emit({ type: 'audio_out', audio: Buffer.alloc(4800).toString('base64'), sampleRate: 24000 });
  media.emitCapture(loud());
  timer.tick();
  assert.equal(loop.state.micHistory.at(-1) ?? 0, 0);
  loop.detach();
});

test('barge-in sets heardUntil to now + 400', async () => {
  const { transport, loop, timer } = await clockedLoop({});
  transport.emit({ type: 'audio_out', audio: loud().toString('base64'), sampleRate: 24000 });
  transport.emit({ type: 'speech_started', itemId: 'u1' });
  assert.equal(loop.state.heardUntil, timer.clock.now() + 400);
  loop.detach();
});

test('hostSupportsAec turns the half-duplex guard off unless explicit', async () => {
  for (const [aec, explicit, expected] of [[false, false, 0], [true, false, 1], [true, true, 0]] as const) {
    const { media, transport, ui, loop } = await clockedLoop({ echo: { halfDuplex: true, tailMs: 300, halfDuplexExplicit: explicit }, aec });
    transport.emit({ type: 'audio_out', audio: Buffer.alloc(4800).toString('base64'), sampleRate: 24000 });
    media.emitCapture(loud());
    assert.equal(transport.sent.filter(value => JSON.stringify(value).includes('input_audio_buffer.append')).length, expected, `aec=${aec} explicit=${explicit}`);
    void ui;
    loop.detach();
  }
});

test('level sampler is cleared after a fatal transport error and after detach', async () => {
  const { transport, loop, timer } = await clockedLoop({});
  assert.equal(timer.running, true);
  transport.emit({ type: 'error', message: 'boom', fatal: true });
  assert.equal(timer.running, false);
  loop.mute();
  assert.equal(timer.running, false);
});

test('late state changes after detach do not restart the sampler', async () => {
  const { loop, timer } = await clockedLoop({});
  loop.detach();
  loop.mute();
  assert.equal(timer.running, false);
});
