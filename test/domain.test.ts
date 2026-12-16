import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyTranscriptDelta,
  beginStart,
  beginStop,
  effectiveHalfDuplex,
  fail,
  fingerprint,
  initialState,
  echoTailMs,
  micOpen,
  markBackendStarted,
  markTransportReady,
  noteTypedInput,
  noteUsage,
  noteUserSpeech,
  pcmDurationMs,
  reset,
  setAssistantSpeaking,
  setReconnecting,
  noteVoiceInput,
  queueSpeech,
  requestRetry,
  statusLine,
  statusPresentation,
  footerIconRole,
  FOOTER_ICON,
  STATUS_GLYPH,
  takeQueuedSpeech,
  toggleMute,
} from '../src/domain.ts';

test('activation requires backend started and transport ready', () => {
  let state = beginStart(initialState());
  assert.equal(state.phase, 'starting');
  state = markBackendStarted(state);
  assert.equal(state.phase, 'starting');
  state = markTransportReady(state);
  assert.equal(state.phase, 'active');
  assert.equal(statusLine(state), `${STATUS_GLYPH.listening}  listening`);
  assert.deepEqual(statusPresentation(state), { glyph: STATUS_GLYPH.listening, label: 'listening', role: 'accent' });
  assert.equal(footerIconRole(state), 'accent');
  assert.equal(FOOTER_ICON, STATUS_GLYPH.listening);
});

test('bare start while active becomes a stop', () => {
  let state = markTransportReady(markBackendStarted(beginStart(initialState())));
  state = beginStart(state);
  assert.equal(state.phase, 'stopping');
  assert.equal(statusLine(state), `${STATUS_GLYPH.connecting}  stopping`);
  assert.equal(footerIconRole(state), 'dim');
});

test('footer icon is absent when inactive, muted when capture is off', () => {
  assert.equal(footerIconRole(initialState()), undefined);
  assert.equal(statusPresentation(beginStart(initialState()))?.glyph, STATUS_GLYPH.connecting);
  const active = markTransportReady(markBackendStarted(beginStart(initialState())));
  assert.equal(footerIconRole(toggleMute(active)), 'muted');
  assert.equal(statusLine(toggleMute(active)), `${STATUS_GLYPH.muted}  muted`);
});

test('typed input invalidates queued Pi speech without muting conversational voice', () => {
  let state = markTransportReady(markBackendStarted(beginStart(initialState())));
  state = noteVoiceInput(state, 'list the files').state;
  state = queueSpeech(state, 'do not speak this');
  assert.equal(state.pendingSpeech.length, 1);
  state = noteTypedInput(state, 'typed steer');
  assert.equal(state.latestInputWasVoice, false);
  assert.equal(state.speakerSuppressed, false);
  assert.equal(state.pendingSpeech.length, 0);
  const taken = takeQueuedSpeech(queueSpeech(state, 'still typed'));
  assert.equal(taken.speech, undefined);
});

test('a new voice handoff can supersede a typed turn', () => {
  let state = noteTypedInput(markTransportReady(markBackendStarted(beginStart(initialState()))), 'typed');
  const voiced = noteVoiceInput(state, 'list the files');
  assert.equal(voiced.maySpeak, true);
  assert.equal(voiced.state.latestInputWasVoice, true);
  assert.equal(voiced.state.speakerSuppressed, false);
});

test('duplicate voice fingerprint after typed input is stale', () => {
  const first = noteVoiceInput(markTransportReady(markBackendStarted(beginStart(initialState()))), 'same request');
  const typed = noteTypedInput(first.state, 'steer');
  const stale = noteVoiceInput(typed, 'same request');
  assert.equal(stale.maySpeak, false);
  assert.equal(fingerprint('same request'), fingerprint(' same request '));
});

test('mute, retry, and failure preserve microphone preference', () => {
  let state = toggleMute(beginStart(initialState()));
  assert.equal(state.microphoneMuted, true);
  const retry = requestRetry(state);
  assert.equal(retry?.phase, 'stopping');
  state = fail(state, 'helper lost');
  assert.equal(state.phase, 'inactive');
  assert.equal(state.microphoneMuted, true);
  assert.equal(state.failure, 'helper lost');
  assert.equal(beginStop(initialState()).phase, 'inactive');
});

test('status priority follows Codex: hearing, speaking, thinking, listening', () => {
  const active = markTransportReady(markBackendStarted(beginStart(initialState())));
  const hearing = noteUserSpeech(active, true);
  assert.equal(statusPresentation(hearing)?.label, 'hearing');
  const both = setAssistantSpeaking(hearing, true);
  assert.equal(statusPresentation(both)?.label, 'hearing');
  const speaking = setAssistantSpeaking(active, true);
  assert.deepEqual(statusPresentation(speaking), { glyph: STATUS_GLYPH.speaking, label: 'speaking', role: 'success' });
  const thinking = noteVoiceInput(active, 'do it').state;
  assert.equal(statusPresentation(thinking)?.label, 'thinking');
  assert.equal(statusPresentation(thinking)?.role, 'muted');

  for (const state of [hearing, both, speaking, thinking]) {
    assert.equal(statusPresentation(toggleMute(state))?.label, 'muted');
    assert.equal(statusPresentation(setReconnecting(state, true))?.label, 'reconnecting');
  }

  assert.deepEqual(statusPresentation(active), { glyph: STATUS_GLYPH.listening, label: 'listening', role: 'accent' });
});

test('effectiveHalfDuplex defaults to full-duplex with AEC and half-duplex on SoX', () => {
  assert.equal(effectiveHalfDuplex({ mode: 'auto', tailMs: 300 }, true), false);
  assert.equal(effectiveHalfDuplex({ mode: 'auto', tailMs: 300 }, false), true);
  assert.equal(effectiveHalfDuplex({ mode: 'on', tailMs: 300 }, true), true);
  assert.equal(effectiveHalfDuplex({ mode: 'off', tailMs: 300 }, false), false);
});

test('noteUsage tracks monotonic cumulative counters while live', () => {
  const active = markTransportReady(markBackendStarted(beginStart(initialState())));
  const updated = noteUsage(active, { audioSeconds: 15, thinkingTokens: 79 });
  assert.deepEqual(updated.usage, { audioSeconds: 15, videoSeconds: 0, thinkingTokens: 79 });
  const monotonic = noteUsage(updated, { audioSeconds: 10, videoSeconds: 3 });
  assert.deepEqual(monotonic.usage, { audioSeconds: 15, videoSeconds: 3, thinkingTokens: 79 });
});

test('a fatal failure shows an error until the next start', () => {
  const active = markTransportReady(markBackendStarted(beginStart(initialState())));
  const failed = fail(active, 'boom');
  assert.deepEqual(statusPresentation(failed), { glyph: STATUS_GLYPH.error, label: 'error', role: 'error' });
  assert.equal(statusPresentation(reset(failed))?.label, 'error');
  assert.equal(statusPresentation(beginStart(reset(failed)))?.label, 'connecting');
  assert.equal(statusPresentation(reset(beginStop(active))), undefined);
});

test('half-duplex closes the mic only while the assistant speaks', () => {
  const active = markTransportReady(markBackendStarted(beginStart(initialState())));
  assert.equal(micOpen(active, true), true);
  assert.equal(micOpen(noteUserSpeech(active, true), true), true);
  const speaking = setAssistantSpeaking(active, true);
  assert.equal(micOpen(speaking, true), false);
  assert.equal(micOpen(speaking, false), true);
  assert.equal(micOpen(toggleMute(active), true), false);
  assert.equal(micOpen(toggleMute(speaking), false), false);
  assert.equal(micOpen(initialState(), false), false);
  assert.equal(micOpen(beginStop(active), false), false);
  assert.equal(micOpen(beginStart(initialState()), true), true);
});

test('speaking flags change only while the phase is live', () => {
  const starting = beginStart(initialState());
  assert.equal(noteUserSpeech(starting, true).userSpeaking, true);
  assert.equal(setAssistantSpeaking(starting, true).assistantSpeaking, true);
  const active = markTransportReady(markBackendStarted(starting));

  for (const state of [initialState(), beginStop(active)]) {
    assert.equal(noteUserSpeech(state, true), state);
    assert.equal(setAssistantSpeaking(state, true), state);
  }
});

test('pcm duration and echo tail', () => {
  assert.equal(pcmDurationMs(48000, 24000), 1000);
  assert.equal(echoTailMs(150), 600);
});

test('transcripts stay within the 1KiB caption budget', () => {
  const state = applyTranscriptDelta(beginStart(initialState()), 'user', 'a'.repeat(5000));
  assert.ok(Buffer.byteLength(state.transcript, 'utf8') <= 1024);
});

test('peakOf, intensity and sampleLevels bound and dedupe', async () => {
  const { peakOf, intensity, sampleLevels, initialState, beginStart, LEVEL_HISTORY_MAX } = await import('../src/domain.ts');
  const pcm = Buffer.alloc(4);
  pcm.writeInt16LE(-32767, 0);
  pcm.writeInt16LE(100, 2);
  assert.equal(peakOf(pcm), 1);
  assert.equal(peakOf(new Uint8Array(0)), 0);
  assert.equal(intensity(0), 0);
  assert.equal(intensity(0.02), 0);
  assert.equal(intensity(0.5), 255);
  assert.equal(intensity(1), 255);
  assert.equal(intensity(Number.NaN), 0);
  let state = beginStart(initialState());
  const quiet = sampleLevels(state, 0, 0, 0);
  assert.equal(quiet, state);

  for (let index = 0; index < 60; index += 1) state = sampleLevels(state, 0.3, index % 2 ? 0.1 : 0.4, index);
  assert.equal(state.micHistory.length, LEVEL_HISTORY_MAX);
  assert.equal(state.speakerHistory.length, LEVEL_HISTORY_MAX);
  const expired = sampleLevels({ ...state, heardUntil: 10 }, 0.3, 0.4, 20);
  assert.equal(expired.heardUntil, null);
});
