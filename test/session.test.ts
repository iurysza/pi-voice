import test from 'node:test';
import assert from 'node:assert/strict';
import { OPEN, wrapDelegation } from '../src/delegation.ts';
import { beginStart, initialState, markBackendStarted, markTransportReady, statusLine, type EchoGuard } from '../src/domain.ts';
import { createFakeMedia } from '../src/media.ts';
import { VoiceLoop, STARTUP_TIMEOUT_MS, type Host } from '../src/session.ts';
import { extractAssistantText, extractSpeakableAssistant } from '../src/text.ts';
import {
  DELEGATE_TOOL_NAME,
  createFakeVoiceSession,
  type VoiceSessionCapabilities,
} from '../src/voice-session.ts';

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

async function activeLoop(input?: {
  readonly agentTurnRunning?: boolean;
  readonly interruptResponse?: boolean;
  readonly echo?: EchoGuard;
  readonly capabilities?: Partial<VoiceSessionCapabilities>;
  readonly aec?: boolean;
}) {
  const media = createFakeMedia(input?.capabilities?.captureSampleRate);
  const session = createFakeVoiceSession(input?.capabilities);
  const ui = host();
  const loop = new VoiceLoop(media, session, ui, initialState(), input?.interruptResponse, input?.echo, input?.aec ?? false);
  loop.attach();
  loop.begin(input);
  loop.markBackend();
  await session.start({ instructions: 'speak', voice: 'Aoede', model: 'gemini-live-1' });

  return { media, session, ui, loop };
}

function handoffEvent(callId: string, request: string, summary?: string) {
  return {
    type: 'toolCall' as const,
    callId,
    name: DELEGATE_TOOL_NAME,
    args: summary ? { request, summary } : { request },
  };
}

test('speechStarted and speechStopped drive the hearing status', async () => {
  const { media, session, ui, loop } = await activeLoop();
  session.emit({ type: 'speechStarted', itemId: 'u1' });
  assert.match(ui.statuses.at(-1) ?? '', /hearing$/);
  session.emit({ type: 'speechStopped', itemId: 'u1' });
  assert.match(ui.statuses.at(-1) ?? '', /listening$/);
  session.emit({ type: 'speechStarted', itemId: 'u2' });
  session.emit({ type: 'transcript', id: 'u2', source: 'user', delta: '', text: 'done speaking', final: true });
  assert.equal(loop.state.userSpeaking, false);
  assert.match(ui.statuses.at(-1) ?? '', /listening$/);
  loop.detach();
  await session.complete();
  await media.close();
});

test('half-duplex drops mic frames during playback and reopens after the tail', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { media, session, ui, loop } = await activeLoop({ echo: { mode: 'on', tailMs: 300 } });
  session.emit({ type: 'audio', pcm24k: Buffer.alloc(4800) });
  assert.match(ui.statuses.at(-1) ?? '', /speaking$/);
  assert.equal(media.captureEnabled, true);
  const before = session.sent.length;
  media.emitCapture(Buffer.alloc(16));
  assert.equal(session.sent.length, before);
  t.mock.timers.tick(399);
  media.emitCapture(Buffer.alloc(16));
  assert.equal(session.sent.length, before);
  t.mock.timers.tick(2);
  media.emitCapture(Buffer.alloc(16));
  assert.equal(session.sent.filter(value => (value as { type?: string }).type === 'audio').length, 1);
  assert.match(ui.statuses.at(-1) ?? '', /listening$/);
  loop.detach();
  await session.complete();
  await media.close();
});

test('queued chunks extend speaking through the final playback tail', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { media, session, ui, loop } = await activeLoop({ echo: { mode: 'on', tailMs: 300 } });
  const chunk = { type: 'audio' as const, pcm24k: Buffer.alloc(4800) };
  session.emit(chunk);
  t.mock.timers.tick(50);
  session.emit(chunk);
  t.mock.timers.tick(351);
  assert.match(ui.statuses.at(-1) ?? '', /speaking$/);
  const before = session.sent.length;
  media.emitCapture(Buffer.alloc(16));
  assert.equal(session.sent.length, before);
  t.mock.timers.tick(100);
  assert.match(ui.statuses.at(-1) ?? '', /listening$/);
  media.emitCapture(Buffer.alloc(16));
  assert.equal(session.sent.filter(value => (value as { type?: string }).type === 'audio').length, 1);
  loop.detach();
  await session.complete();
  await media.close();
});

test('detach cancels the playback status timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { media, session, ui, loop } = await activeLoop({ echo: { mode: 'on', tailMs: 300 } });
  session.emit({ type: 'audio', pcm24k: Buffer.alloc(4800) });
  loop.detach();
  const statuses = ui.statuses.length;
  t.mock.timers.tick(401);
  assert.equal(ui.statuses.length, statuses);
  await session.complete();
  await media.close();
});

test('without half-duplex, mic frames still flow during playback', async () => {
  const { media, session, ui, loop } = await activeLoop();
  session.emit({ type: 'audio', pcm24k: Buffer.alloc(4800) });
  assert.match(ui.statuses.at(-1) ?? '', /speaking$/);
  media.emitCapture(Buffer.alloc(16));
  assert.equal(session.sent.filter(value => (value as { type?: string }).type === 'audio').length, 1);
  loop.detach();
  await session.complete();
  await media.close();
});

test('barge-in clears playback on turn-based sessions but never hard-cuts Duplex 1 on local VAD', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const turnBased = await activeLoop({ capabilities: { fullDuplex: false, serverInterrupts: true } });
  turnBased.session.emit({ type: 'audio', pcm24k: Buffer.alloc(4800) });
  assert.equal(turnBased.loop.state.assistantSpeaking, true);
  turnBased.session.emit({ type: 'speechStarted', itemId: 'u1' });
  assert.match(turnBased.ui.statuses.at(-1) ?? '', /hearing$/);
  assert.equal(turnBased.loop.state.assistantSpeaking, false);
  assert.equal(turnBased.media.playback.length, 0);
  turnBased.loop.detach();
  await turnBased.session.complete();
  await turnBased.media.close();

  // Duplex 1: serverInterrupts is false, so local speechStarted must NOT clear playback.
  const duplex = await activeLoop({ capabilities: { fullDuplex: true, serverInterrupts: false } });
  duplex.session.emit({ type: 'audio', pcm24k: Buffer.alloc(4800) });
  duplex.session.emit({ type: 'speechStarted', itemId: 'u1' });
  assert.equal(duplex.media.playback.length, 1);
  duplex.loop.detach();
  await duplex.session.complete();
  await duplex.media.close();
});

test('typing in Pi suppresses auto-speaking typed Pi completions but NEVER mutes conversational voice replies', async () => {
  const { media, session, loop } = await activeLoop({ capabilities: { fullDuplex: true, serverInterrupts: false } });
  loop.typed('fix the typo in README');
  assert.equal(loop.state.latestInputWasVoice, false);
  assert.equal(loop.state.speakerSuppressed, false);

  // Conversational voice reply from Duplex 1 MUST still play!
  session.emit({ type: 'audio', pcm24k: Buffer.from('spoken-reply') });
  assert.equal(media.playback.length, 1);
  assert.equal(Buffer.concat(media.playback).toString(), 'spoken-reply');

  // Typed Pi completion MUST NOT be sent back to voice!
  const before = session.sent.length;
  loop.settled('README typo fixed.');
  assert.equal(session.sent.length, before);

  loop.detach();
  await session.complete();
  await media.close();
});

test('a pending handoff shows thinking until settled', async () => {
  const { media, session, ui, loop } = await activeLoop();
  session.emit(handoffEvent('c-thinking', 'do it'));
  assert.match(ui.statuses.at(-1) ?? '', /thinking$/);
  loop.settled('done');
  assert.match(ui.statuses.at(-1) ?? '', /listening$/);
  loop.detach();
  await session.complete();
  await media.close();
});

test('fake session two-model loop: handoff wraps XML, final answer returns via sendToolResult', async () => {
  const { media, session, ui, loop } = await activeLoop();
  assert.equal(loop.state.phase, 'active');
  session.emit(handoffEvent('call-1', 'list the files'));
  assert.equal(ui.delegations.length, 1);
  assert.ok(ui.delegations[0]?.startsWith(OPEN));
  loop.settled('src/session.ts and src/voice-session.ts');

  const toolResults = session.sent.filter(value => (value as { type?: string }).type === 'toolResult') as Array<{
    callId: string;
    name: string;
    result: { status: string; result?: string };
  }>;

  assert.equal(toolResults.length, 1);
  assert.equal(toolResults[0]?.callId, 'call-1');
  assert.equal(toolResults[0]?.name, DELEGATE_TOOL_NAME);
  assert.equal(toolResults[0]?.result.result, 'src/session.ts and src/voice-session.ts');
  loop.detach();
  await session.complete();
  await media.close();
});

test('a handoff sends the brief without the transcript and does not flush that speech on stop', async () => {
  const { media, session, ui, loop } = await activeLoop();
  session.emit({ type: 'transcript', id: 't1', source: 'user', delta: '', text: 'use that one', final: true });
  session.emit(handoffEvent('call-brief', 'Use the filled microphone icon', 'Pick the filled mic'));
  assert.equal(ui.delegations.length, 1);
  assert.match(ui.delegations[0] ?? '', /<summary>Pick the filled mic<\/summary>/);
  assert.match(ui.delegations[0] ?? '', /<request>Use the filled microphone icon<\/request>/);
  assert.equal((ui.delegations[0] ?? '').includes('use that one'), false);
  loop.settled('<voice_result><summary>Icon chosen</summary><answer>The filled mic is selected.</answer></voice_result>');
  const sent = session.sent.map(value => JSON.stringify(value));
  assert.ok(sent.some(value => value.includes('The filled mic is selected.')));
  assert.equal(sent.some(value => value.includes('use that one') || value.includes('Icon chosen') || value.includes('voice_result')), false);
  loop.requestStop();
  assert.equal(ui.delegations.length, 1);
  loop.detach();
  await session.complete();
  await media.close();
});

test('duplicate handoff events become one coding-agent turn', async () => {
  const { media, session, ui, loop } = await activeLoop();
  const item = handoffEvent('call-dup', 'run tests');
  session.emit(item);
  session.emit(item);
  session.emit(handoffEvent('call-dup', 'run tests'));
  assert.equal(ui.delegations.length, 1);
  loop.detach();
  await session.complete();
  await media.close();
});

test('capture frames are forwarded until muted; mute notifies session pacer', async () => {
  const { media, session, loop } = await activeLoop();
  media.emitCapture(Buffer.from('frame-bytes'));
  assert.equal(session.sent.filter(value => (value as { type?: string }).type === 'audio').length, 1);
  loop.mute();
  assert.equal(media.captureEnabled, false);
  assert.ok(session.sent.some(value => (value as { type?: string; muted?: boolean }).type === 'muted' && (value as { muted?: boolean }).muted === true));
  media.emitCapture(Buffer.alloc(16));
  assert.equal(session.sent.filter(value => (value as { type?: string }).type === 'audio').length, 1);
  loop.detach();
  await session.complete();
  await media.close();
});

test('transport error tears the session down through the host', async () => {
  const { media, session, ui, loop } = await activeLoop();
  session.emit({ type: 'error', message: 'quota', fatal: true });
  assert.equal(ui.ends, 1);
  assert.ok(ui.notices.includes('quota'));
  assert.equal(loop.state.phase, 'inactive');
  loop.detach();
  await session.complete();
  await media.close();
});

test('settled answers from a typed in-flight turn are not spoken, while voice replies still play', async () => {
  const { media, session, loop } = await activeLoop({ agentTurnRunning: true });
  assert.equal(loop.state.latestInputWasVoice, false);
  loop.settled('typed answer that must stay quiet');
  assert.equal(session.sent.filter(value => (value as { type?: string }).type === 'toolResult').length, 0);

  // Spoken voice audio still plays even though a Pi turn was running at startup!
  session.emit({ type: 'audio', pcm24k: Buffer.from('hello') });
  assert.equal(Buffer.concat(media.playback).toString(), 'hello');

  session.emit(handoffEvent('call-2', 'voice work'));
  loop.settled('voice result');
  assert.ok(session.sent.some(value => JSON.stringify(value).includes('voice result')));
  loop.detach();
  await session.complete();
  await media.close();
});

test('stop flushes leftover user transcript on turn-based sessions, but disables flushTail on full-duplex sessions', async () => {
  const turnBased = await activeLoop({ capabilities: { fullDuplex: false } });
  turnBased.session.emit({ type: 'transcript', id: 'u1', source: 'user', delta: '', text: 'one last request', final: true });
  turnBased.loop.requestStop();
  assert.equal(turnBased.ui.delegations.length, 1);
  assert.match(turnBased.ui.delegations[0] ?? '', /transcript_tail_flush/);
  turnBased.loop.detach();
  await turnBased.session.complete();
  await turnBased.media.close();

  // Full-duplex: casual closing remarks ("thanks, bye") must NEVER trigger a Pi coding turn.
  const duplex = await activeLoop({ capabilities: { fullDuplex: true } });
  duplex.session.emit({ type: 'transcript', id: 'u1', source: 'user', delta: '', text: 'alright thanks see you later', final: true });
  duplex.loop.requestStop();
  assert.equal(duplex.ui.delegations.length, 0);
  duplex.loop.detach();
  await duplex.session.complete();
  await duplex.media.close();
});

test('reconnecting and status events update VoiceLoop state without ending the session', async () => {
  const { media, session, ui, loop } = await activeLoop({ capabilities: { fullDuplex: true, reconnectable: true, usageTracking: true } });
  session.emit({ type: 'status', state: 'in_progress', audioSeconds: 30, thinkingTokens: 120 });
  assert.deepEqual(loop.state.usage, { audioSeconds: 30, videoSeconds: 0, thinkingTokens: 120 });

  session.emit({ type: 'reconnecting', sessionId: 'int_1' });
  assert.equal(loop.state.reconnecting, true);
  assert.equal(loop.state.phase, 'active');
  assert.equal(ui.ends, 0);
  assert.match(ui.statuses.at(-1) ?? '', /reconnecting$/);

  session.emit({ type: 'ready', sessionId: 'int_1' });
  assert.equal(loop.state.reconnecting, false);
  assert.match(ui.statuses.at(-1) ?? '', /listening$/);

  loop.detach();
  await session.complete();
  await media.close();
});

test('abandon tears the session down without submitting leftover speech', async () => {
  const { media, session, ui, loop } = await activeLoop();
  session.emit({ type: 'transcript', id: 'u1', source: 'user', delta: '', text: 'change the voice', final: true });
  loop.abandon();
  assert.equal(ui.delegations.length, 0);
  assert.equal(loop.state.phase, 'stopping');
  loop.detach();
  await session.complete();
  await media.close();
});

test('stop does not re-delegate a transcript that already produced a handoff', async () => {
  const { media, session, ui, loop } = await activeLoop();
  session.emit({ type: 'transcript', id: 'u1', source: 'user', delta: '', text: 'list the files', final: true });
  session.emit(handoffEvent('call-tail', 'list the files'));
  assert.equal(ui.delegations.length, 1);
  loop.requestStop();
  assert.equal(ui.delegations.length, 1);
  loop.detach();
  await session.complete();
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
  const { media, session, ui, loop } = await activeLoop();
  session.emit(handoffEvent('call-A', 'first'));
  session.emit(handoffEvent('call-B', 'second'));
  assert.equal(ui.delegations.length, 2);
  loop.settled('answer A');
  loop.settled('answer B');
  const sent = session.sent.map(value => JSON.stringify(value));
  assert.equal(sent.filter(value => value.includes('"callId":"call-A"')).length, 1);
  assert.equal(sent.filter(value => value.includes('"callId":"call-B"')).length, 1);
  assert.ok(sent.some(value => value.includes('answer A')));
  assert.ok(sent.some(value => value.includes('answer B')));
  loop.detach();
  await session.complete();
  await media.close();
});

test('repeat requests without a call id use sendContextText when supported', async () => {
  const { media, session, ui, loop } = await activeLoop({ capabilities: { midSessionText: true } });
  session.emit(handoffEvent('', 'same spoken request'));
  session.emit(handoffEvent('', 'same spoken request'));
  assert.equal(ui.delegations.length, 2);
  loop.settled('first spoken');
  loop.settled('second spoken');
  const sent = session.sent.map(value => JSON.stringify(value));
  assert.ok(sent.some(value => value.includes('first spoken')));
  assert.ok(sent.some(value => value.includes('second spoken')));
  loop.detach();
  await session.complete();
  await media.close();
});

test('a stale replay after typed input acks silently without a second coding turn', async () => {
  const { media, session, ui, loop } = await activeLoop();
  session.emit(handoffEvent('call-1', 'list the files'));
  assert.equal(ui.delegations.length, 1);
  loop.typed('use a different approach');
  session.emit(handoffEvent('call-stale', 'list the files'));
  assert.equal(ui.delegations.length, 1);
  const ack = session.sent.find(value => (value as { callId?: string }).callId === 'call-stale') as { result?: { silent?: boolean } } | undefined;
  assert.equal(ack?.result?.silent, true);
  loop.detach();
  await session.complete();
  await media.close();
});

test('a private final after a real handoff acks silently', async () => {
  const { media, session, loop } = await activeLoop();
  session.emit(handoffEvent('call-private', 'work'));
  loop.settled('[ANALYSIS] hidden');
  const ack = session.sent.find(value => (value as { callId?: string }).callId === 'call-private') as { result?: { silent?: boolean } } | undefined;
  assert.equal(ack?.result?.silent, true);
  loop.detach();
  await session.complete();
  await media.close();
});

test('benign realtime errors do not tear the session down', async () => {
  const { media, session, ui, loop } = await activeLoop();
  session.emit({ type: 'error', message: 'conversation_already_has_an_active_response', fatal: false });
  assert.equal(ui.ends, 0);
  assert.equal(loop.state.phase, 'active');
  loop.detach();
  await session.complete();
  await media.close();
});

test('startup timer does not fire after detach', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const media = createFakeMedia();
  const session = createFakeVoiceSession();
  const ui = host();
  const loop = new VoiceLoop(media, session, ui, initialState());
  loop.attach();
  loop.begin();
  loop.armStartup(STARTUP_TIMEOUT_MS);
  loop.detach();
  t.mock.timers.tick(STARTUP_TIMEOUT_MS + 1);
  assert.equal(ui.retries, 0);
  assert.equal(ui.ends, 0);
});

test('disabled spoken interruption leaves queued playback intact', async () => {
  const { media, session, loop } = await activeLoop({ interruptResponse: false });
  session.emit({ type: 'audio', pcm24k: Buffer.from('reply') });
  session.emit({ type: 'speechStarted', itemId: 'noise' });
  assert.equal(Buffer.concat(media.playback).toString(), 'reply');
  loop.detach();
  await media.close();
  await session.complete();
});

test('audioDone finishes playback without clearing speech', async () => {
  const { media, session, loop } = await activeLoop();
  session.emit({ type: 'audio', pcm24k: Buffer.from('last word') });
  session.emit({ type: 'audioDone' });
  assert.equal(Buffer.concat(media.playback).toString(), 'last word');
  loop.detach();
  await media.close();
  await session.complete();
});

function fakeClock() {
  let now = 1000;
  let callback: (() => void) | undefined;

  return {
    clock: {
      now: () => now,
      setInterval: (cb: () => void) => {
        callback = cb;

        return 1;
      },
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
  const session = createFakeVoiceSession();
  const ui = host();
  const timer = fakeClock();
  const loop = new VoiceLoop(media, session, ui, initialState(), true, options.echo, options.aec ?? false, timer.clock);
  loop.attach();
  loop.begin();
  loop.markBackend();
  await session.start({ instructions: 'speak', voice: 'Aoede', model: 'gemini-live-1' });

  return { media, session, ui, loop, timer };
}

test('level sampler records mic and speaker peaks and skips unchanged ticks', async () => {
  const { media, session, ui, loop, timer } = await clockedLoop({});
  assert.equal(timer.running, true);
  const before = ui.statuses.length;
  timer.tick();
  assert.equal(ui.statuses.length, before);
  media.emitCapture(loud());
  session.emit({ type: 'audio', pcm24k: loud() });
  timer.tick();
  assert.ok((loop.state.micHistory.at(-1) ?? 0) > 0);
  assert.ok((loop.state.speakerHistory.at(-1) ?? 0) > 0);
  timer.tick();
  assert.equal(loop.state.micHistory.at(-1), 0);
  loop.detach();
  assert.equal(timer.running, false);
});

test('muted mic and half-duplex drops sample as zero', async () => {
  const { media, session, loop, timer } = await clockedLoop({ echo: { mode: 'on', tailMs: 300 } });
  session.emit({ type: 'audio', pcm24k: Buffer.alloc(4800) });
  media.emitCapture(loud());
  timer.tick();
  assert.equal(loop.state.micHistory.at(-1) ?? 0, 0);
  loop.detach();
});

test('barge-in sets heardUntil to now + 400', async () => {
  const { session, loop, timer } = await clockedLoop({});
  session.emit({ type: 'audio', pcm24k: loud() });
  session.emit({ type: 'speechStarted', itemId: 'u1' });
  assert.equal(loop.state.heardUntil, timer.clock.now() + 400);
  loop.detach();
});

test('echoGuard auto runs full-duplex with Rust AEC and half-duplex on SoX fallback', async () => {
  for (const [aec, mode, expected] of [
    [false, 'auto', 0],
    [true, 'auto', 1],
    [true, 'on', 0],
    [false, 'off', 1],
  ] as const) {
    const { media, session, loop } = await clockedLoop({ echo: { mode, tailMs: 300 }, aec });
    session.emit({ type: 'audio', pcm24k: Buffer.alloc(4800) });
    media.emitCapture(loud());
    assert.equal(session.sent.filter(value => (value as { type?: string }).type === 'audio').length, expected, `aec=${aec} mode=${mode}`);
    loop.detach();
  }
});

test('level sampler is cleared after a fatal transport error and after detach', async () => {
  const { session, loop, timer } = await clockedLoop({});
  assert.equal(timer.running, true);
  session.emit({ type: 'error', message: 'boom', fatal: true });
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
