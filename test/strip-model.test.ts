import test from 'node:test';
import assert from 'node:assert/strict';
import { initialState, type VoiceState } from '../src/domain.ts';
import { stripModelFor } from '../src/strip-model.ts';

const NOW = 10_000;

const opts = { now: NOW, muteHint: 'ctrl+m', animations: true } as const;

const active = (patch: Partial<VoiceState> = {}): VoiceState => ({ ...initialState(), phase: 'active', ...patch });

test('connecting while starting, active otherwise', () => {
  assert.equal(stripModelFor({ ...initialState(), phase: 'starting' }, opts)?.phase, 'connecting');
  assert.equal(stripModelFor({ ...initialState(), phase: 'starting' }, opts)?.activity, 'connecting');
  assert.equal(stripModelFor(active(), opts)?.phase, 'active');
  assert.equal(stripModelFor(initialState(), opts), undefined);
});

test('heard beats speaking; muted beats hearing; expired heard is ignored', () => {
  assert.equal(stripModelFor(active({ assistantSpeaking: true, heardUntil: NOW + 100 }), opts)?.activity, 'heard');
  assert.equal(stripModelFor(active({ assistantSpeaking: true, heardUntil: NOW - 1 }), opts)?.activity, 'speaking');
  assert.equal(stripModelFor(active({ microphoneMuted: true, userSpeaking: true }), opts)?.activity, 'muted');
  assert.equal(stripModelFor(active({ userSpeaking: true }), opts)?.activity, 'hearing');
  assert.equal(stripModelFor(active({ awaitingDelegation: true }), opts)?.activity, 'thinking');
});

test('mic liveness, error text and startedAt reset', () => {
  assert.equal(stripModelFor(active(), opts)?.micLive, true);
  const muted = stripModelFor(active({ microphoneMuted: true }), opts);
  assert.equal(muted?.micLive, false);
  assert.equal(muted?.micMuted, true);
  const failed = stripModelFor({ ...initialState(), failure: 'quota' }, opts);
  assert.equal(failed?.activity, 'error: quota');
  const first = stripModelFor(active(), opts);
  const later = stripModelFor(active(), { ...opts, now: NOW + 500, previous: first });
  assert.equal(later?.startedAt, NOW);
  const changed = stripModelFor(active({ userSpeaking: true }), { ...opts, now: NOW + 900, previous: first });
  assert.equal(changed?.startedAt, NOW + 900);
});
