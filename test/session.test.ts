import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SESSION_CONFIG,
  capabilitiesForMode,
  estimateSessionUsd,
  initialSessionState,
  reduceSession,
  type SessionState,
} from '../src/core/session.ts';

function startLiveSession(mode: 'duplex' | 'live', startMs = 1_000): SessionState {
  let state = initialSessionState();
  let t = reduceSession(state, { tag: 'start_requested', mode }, startMs);
  state = t.state;
  assert.equal(state.tag, 'connecting');
  assert.deepEqual(t.effects.map(e => e.tag), ['start_host', 'open_leg']);

  t = reduceSession(state, { tag: 'host_ready' }, startMs + 100);
  state = t.state;
  assert.equal(state.tag, 'connecting');

  t = reduceSession(state, { tag: 'interaction_created', interactionId: 'ix_live_1' }, startMs + 200);
  state = t.state;
  assert.equal(state.tag, 'live');

  return state;
}

test('transparent reconnection preserves interactionId, mic, usage, and keeps Audio Host warm', () => {
  let state = startLiveSession('duplex', 1_000);
  state = reduceSession(state, { tag: 'toggle_mute' }, 2_000).state;
  state = reduceSession(state, { tag: 'usage_updated', audioSeconds: 60 }, 3_000).state;

  const drain = reduceSession(state, { tag: 'requires_reconnection', reason: 'server_drain' }, 4_000);
  assert.equal(drain.state.tag, 'live');

  if (drain.state.tag !== 'live') return;
  assert.deepEqual(drain.state.leg, { tag: 'draining', reason: 'server_drain' });
  assert.deepEqual(drain.effects, [{ tag: 'close_leg', complete: false }]);

  const recon = reduceSession(drain.state, { tag: 'leg_closed', code: 1000 }, 4_100);
  assert.equal(recon.state.tag, 'live');

  if (recon.state.tag !== 'live') return;
  assert.deepEqual(recon.state.leg, { tag: 'reconnecting', attempt: 1 });
  assert.deepEqual(recon.effects, [{ tag: 'reconnect_leg', interactionId: 'ix_live_1', attempt: 1 }]);
  assert.equal(recon.effects.some(e => e.tag === 'stop_host'), false);

  const reconnected = reduceSession(recon.state, { tag: 'interaction_connected', interactionId: 'ix_live_1' }, 4_400);
  assert.equal(reconnected.state.tag, 'live');

  if (reconnected.state.tag !== 'live') return;
  assert.deepEqual(reconnected.state.leg, { tag: 'connected' });
  assert.equal(reconnected.state.interactionId, 'ix_live_1');
  assert.equal(reconnected.state.mic, 'muted');
  assert.equal(reconnected.state.usage.audioSeconds, 60);
  assert.ok(Math.abs(reconnected.state.usage.estimatedUsd - 0.09) < 1e-6);
});

test('duplex 2-minute idle guard pauses only when duplex, idle, silent, and no Pi task is active', () => {
  assert.equal(DEFAULT_SESSION_CONFIG.duplexIdleTimeoutMs, 2 * 60 * 1000);
  const start = 10_000;
  let duplex = startLiveSession('duplex', start);
  const idleDeadline = start + 200 + DEFAULT_SESSION_CONFIG.duplexIdleTimeoutMs;

  // Still active when a Pi task is running.
  const duringTask = reduceSession(duplex, { tag: 'tick', taskActive: true }, idleDeadline + 60_000);
  assert.equal(duringTask.state.tag, 'live');

  // User activity resets the idle timer.
  duplex = reduceSession(duplex, { tag: 'user_activity' }, idleDeadline - 1_000).state;
  const beforeResetExpiry = reduceSession(duplex, { tag: 'tick', taskActive: false }, idleDeadline + 1_000);
  assert.equal(beforeResetExpiry.state.tag, 'live');

  // Past 5m after last activity with no task running -> auto-stop.
  const timedOut = reduceSession(duplex, { tag: 'tick', taskActive: false }, idleDeadline - 1_000 + DEFAULT_SESSION_CONFIG.duplexIdleTimeoutMs);
  assert.equal(timedOut.state.tag, 'stopping');

  if (timedOut.state.tag === 'stopping') assert.equal(timedOut.state.reason, 'idle_timeout');
  assert.deepEqual(timedOut.effects.map(e => e.tag), ['close_leg', 'stop_host', 'notify']);

  // Live mode (token-billed) NEVER auto-stops on idle guard.
  const live = startLiveSession('live', start);
  const liveAfterHour = reduceSession(live, { tag: 'tick', taskActive: false }, start + 3_600_000);
  assert.equal(liveAfterHour.state.tag, 'live');

  // Timeout disabled (0) never auto-stops.
  const noTimeout = reduceSession(duplex, { tag: 'tick', taskActive: false }, idleDeadline + 9_999_999, {
    ...DEFAULT_SESSION_CONFIG,
    duplexIdleTimeoutMs: 0,
  });

  assert.equal(noTimeout.state.tag, 'live');
});

test('duplex gates pure silence after hang tail while live mode flushes on server_interrupted', () => {
  let duplex = startLiveSession('duplex', 1_000);
  const loud = new Uint8Array([0x00, 0x20]);
  const silent = new Uint8Array([0x00, 0x00]);

  // Idle silence does not wake speaker.
  const idleSilent = reduceSession(duplex, { tag: 'audio_out', pcm24k: silent, peak: 0 }, 2_000);
  assert.equal(idleSilent.effects.length, 0);

  // Active speech plays and arms 6-chunk tail.
  const active = reduceSession(duplex, { tag: 'audio_out', pcm24k: loud, peak: 8192 }, 2_040);
  assert.equal(active.effects.length, 1);
  assert.equal(active.state.tag === 'live' && active.state.speaker, 'playing');

  duplex = active.state;

  for (let i = 0; i < 6; i += 1) {
    const step = reduceSession(duplex, { tag: 'audio_out', pcm24k: silent, peak: 0 }, 2_080 + i * 40);
    assert.equal(step.effects.length, 1);
    duplex = step.state;
  }

  assert.equal(duplex.tag === 'live' && duplex.speaker, 'idle');

  // Duplex ignores server_interrupted; live mode flushes speaker.
  assert.equal(reduceSession(duplex, { tag: 'server_interrupted' }, 3_000).effects.length, 0);

  const live = startLiveSession('live', 1_000);
  const interrupted = reduceSession(live, { tag: 'server_interrupted' }, 3_000);
  assert.deepEqual(interrupted.effects, [{ tag: 'flush_playback' }]);
});

test('cost calculation tracks duplex duration + thinking token pricing and live token pricing', () => {
  const duplexCaps = capabilitiesForMode('duplex');
  const liveCaps = capabilitiesForMode('live');
  assert.equal(duplexCaps.playoutCeilingMs, 240);
  assert.equal(liveCaps.playoutCeilingMs, 500);

  // Duplex pure audio duration ($0.09/min).
  assert.ok(Math.abs(estimateSessionUsd(duplexCaps, { audioSeconds: 120, videoSeconds: 0, thinkingInputTokens: 0, thinkingOutputTokens: 0 }) - 0.18) < 1e-6);

  // Duplex audio ($0.09/min) + video ($0.105/min) + thinking input ($1.50/M) + thinking output ($7.50/M).
  assert.ok(Math.abs(estimateSessionUsd(duplexCaps, {
    audioSeconds: 60,
    videoSeconds: 60,
    thinkingInputTokens: 100_000,
    thinkingOutputTokens: 20_000,
  }) - 0.495) < 1e-6);

  // Monotonic usage accumulation in reduceSession keeps cumulative totals and combined USD accurate.
  let duplex = startLiveSession('duplex', 1_000);
  duplex = reduceSession(duplex, { tag: 'usage_updated', audioSeconds: 60, thinkingInputTokens: 10_000, thinkingOutputTokens: 2_000 }, 61_000).state;
  duplex = reduceSession(duplex, { tag: 'usage_updated', audioSeconds: 50, thinkingInputTokens: 100_000, thinkingOutputTokens: 1_000 }, 62_000).state;

  assert.equal(duplex.tag, 'live');

  if (duplex.tag === 'live') {
    assert.equal(duplex.usage.audioSeconds, 60);
    assert.equal(duplex.usage.thinkingInputTokens, 100_000);
    assert.equal(duplex.usage.thinkingOutputTokens, 2_000);
    // $0.09 (1m audio) + $0.15 (100k in) + $0.015 (2k out) = $0.255.
    assert.ok(Math.abs(duplex.usage.estimatedUsd - 0.255) < 1e-6);
  }

  assert.ok(Math.abs(estimateSessionUsd(liveCaps, { audioSeconds: 60, videoSeconds: 0, thinkingInputTokens: 10_000, thinkingOutputTokens: 2_000 }) - 0.011) < 1e-6);
});
