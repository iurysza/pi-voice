import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ANSWER_VERBATIM_MAX_CHARS,
  INITIAL_ACK_MS,
  POLL_WAIT_MS,
  boundPiAnswer,
  initialLedgerState,
  reduceLedger,
} from '../src/core/task-ledger.ts';

const DUPLEX_CAPS = { midSessionText: false } as const;

const LIVE_CAPS = { midSessionText: true } as const;

test('pi_run fast-acks at 10s, rejects duplicates, polls at 12s, and returns finished_unreported immediately on duplex', () => {
  let state = initialLedgerState();

  const start = reduceLedger(state, {
    tag: 'tool_call',
    callId: 'c1',
    name: 'pi_run',
    args: { summary: 'Fix session test', request: 'Run vitest and fix failing timeout' },
  }, 1_000, DUPLEX_CAPS);

  state = start.state;
  assert.equal(state.tag, 'running');
  assert.equal(start.effects[0]?.tag, 'start_pi_turn');

  // Duplicate pi_run rejected while running.
  const dup = reduceLedger(state, {
    tag: 'tool_call',
    callId: 'c2',
    name: 'pi_run',
    args: { summary: 'Second task', request: 'Do something else' },
  }, 2_000, DUPLEX_CAPS);

  assert.equal(dup.effects.length, 1);
  assert.equal(dup.effects[0]?.tag, 'send_tool_result');

  if (dup.effects[0]?.tag === 'send_tool_result') {
    const res = dup.effects[0].result as Record<string, unknown>;
    assert.equal(res.status, 'already_running');
    assert.equal(res.completed, false);
    assert.equal(res.task_id, 't1');
  }

  // Record a Pi tool step.
  state = reduceLedger(state, { tag: 'pi_step_started', tool: 'bash', label: 'running vitest' }, 3_000, DUPLEX_CAPS).state;

  // At 10s deadline, pi_run fast-acks with still-running snapshot.
  const ack = reduceLedger(state, { tag: 'tick' }, 1_000 + INITIAL_ACK_MS, DUPLEX_CAPS);
  state = ack.state;
  assert.equal(ack.effects.length, 1);

  if (ack.effects[0]?.tag === 'send_tool_result') {
    const res = ack.effects[0].result as Record<string, unknown>;
    assert.equal(res.status, 'running');
    assert.equal(res.completed, false);
    assert.equal(res.current_step, 'running vitest');
  }

  // pi_wait opens a 12s poll window; hitting 12s returns another progress snapshot.
  const pollStart = reduceLedger(state, { tag: 'tool_call', callId: 'c3', name: 'pi_wait', args: { task_id: 't1' } }, 12_000, DUPLEX_CAPS);
  state = pollStart.state;
  assert.equal(pollStart.effects.length, 0);

  const pollTimeout = reduceLedger(state, { tag: 'tick' }, 12_000 + POLL_WAIT_MS, DUPLEX_CAPS);
  state = pollTimeout.state;
  assert.equal(pollTimeout.effects[0]?.tag, 'send_tool_result');

  // Pi settles while no waiter is open on duplex -> stored as finished_unreported.
  const settled = reduceLedger(state, { tag: 'pi_settled', outcome: 'done', answer: 'All 12 tests pass.' }, 26_000, DUPLEX_CAPS);
  state = settled.state;
  assert.equal(state.tag, 'finished_unreported');
  assert.equal(settled.effects.length, 0);

  // Next pi_wait returns immediately (< 5 ms) and resets ledger to idle.
  const collected = reduceLedger(state, { tag: 'tool_call', callId: 'c4', name: 'pi_wait', args: { task_id: 't1' } }, 26_002, DUPLEX_CAPS);
  assert.equal(collected.state.tag, 'idle');
  assert.equal(collected.effects[0]?.tag, 'send_tool_result');

  if (collected.effects[0]?.tag === 'send_tool_result') {
    const res = collected.effects[0].result as Record<string, unknown>;
    assert.equal(res.status, 'done');
    assert.equal(res.completed, true);
    assert.equal(res.answer, 'All 12 tests pass.');
  }
});

test('pi_steer bumps version and pi_cancel aborts and ignores late PiSettled (no ghost delivery)', () => {
  let state = reduceLedger(initialLedgerState(), {
    tag: 'tool_call',
    callId: 'c1',
    name: 'pi_run',
    args: { summary: 'Build project', request: 'Run npm run build' },
  }, 1_000, DUPLEX_CAPS).state;

  const steered = reduceLedger(state, {
    tag: 'tool_call',
    callId: 'c2',
    name: 'pi_steer',
    args: { task_id: 't1', instruction: 'Use bun instead of npm' },
  }, 2_000, DUPLEX_CAPS);

  state = steered.state;
  assert.equal(state.tag === 'running' && state.version, 2);
  assert.deepEqual(steered.effects.map(e => e.tag), ['steer_pi', 'send_tool_result']);

  const cancelled = reduceLedger(state, {
    tag: 'tool_call',
    callId: 'c3',
    name: 'pi_cancel',
    args: { task_id: 't1' },
  }, 3_000, DUPLEX_CAPS);

  state = cancelled.state;
  assert.equal(state.tag, 'idle');
  // Emits abort_pi, resolves open initial_ack waiter (c1) as cancelled, resolves c3 as cancelled, updates tools.
  assert.deepEqual(cancelled.effects.map(e => e.tag), ['abort_pi', 'send_tool_result', 'send_tool_result', 'update_tools']);

  // Late Pi settlement after cancel is dropped cleanly!
  const late = reduceLedger(state, { tag: 'pi_settled', outcome: 'done', answer: 'Stale ghost output' }, 9_000, DUPLEX_CAPS);
  assert.equal(late.state.tag, 'idle');
  assert.equal(late.effects.length, 0);
});

test('live mode pushes unsolicited completion via send_context_text when waiter is idle', () => {
  let state = reduceLedger(initialLedgerState(), {
    tag: 'tool_call',
    callId: 'c1',
    name: 'pi_run',
    args: { summary: 'Check git status', request: 'Run git status' },
  }, 1_000, LIVE_CAPS).state;

  // Let initial_ack expire at 10s.
  state = reduceLedger(state, { tag: 'tick' }, 11_000, LIVE_CAPS).state;

  const settled = reduceLedger(state, { tag: 'pi_settled', outcome: 'done', answer: 'Working tree is clean.' }, 15_000, LIVE_CAPS);
  assert.equal(settled.state.tag, 'idle');
  assert.equal(settled.effects[0]?.tag, 'send_context_text');

  if (settled.effects[0]?.tag === 'send_context_text') {
    assert.match(settled.effects[0].text, /Working tree is clean/);
  }
});

test('ui_prompt_start immediately releases open waiter with needs_user_input', () => {
  const running = reduceLedger(initialLedgerState(), {
    tag: 'tool_call',
    callId: 'c1',
    name: 'pi_run',
    args: { summary: 'Deploy', request: 'Run deploy script' },
  }, 1_000, DUPLEX_CAPS).state;

  const blocked = reduceLedger(running, {
    tag: 'pi_prompt_started',
    prompt: 'Pi is waiting for approval: Allow push?',
  }, 3_000, DUPLEX_CAPS);

  assert.equal(blocked.effects.length, 1);

  if (blocked.effects[0]?.tag === 'send_tool_result') {
    const res = blocked.effects[0].result as Record<string, unknown>;
    assert.equal(res.status, 'needs_user_input');
    assert.match(String(res.prompt), /Allow push/);
  }
});

test('boundPiAnswer keeps replies under 14k chars verbatim and uses head+tail for huge answers', () => {
  const medium = 'All checks passed in module. '.repeat(200).trim(); // ~5,800 chars, well above old 990-token drop wall!
  assert.equal(boundPiAnswer(medium), medium);

  const privateStripped = boundPiAnswer('[ANALYSIS]secret thought[/ANALYSIS]\nVisible result.\ndata:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAUA');
  assert.equal(privateStripped.includes('secret thought'), false);
  assert.equal(privateStripped.includes('Visible result.'), true);
  assert.equal(privateStripped.includes('[binary data omitted]'), true);

  const huge = `HEAD_MARKER ${'sentence with normal words. '.repeat(Math.ceil((ANSWER_VERBATIM_MAX_CHARS + 5_000) / 28))} TAIL_MARKER`;
  const bounded = boundPiAnswer(huge);
  assert.ok(bounded.includes('HEAD_MARKER'));
  assert.ok(bounded.includes('TAIL_MARKER'));
  assert.ok(bounded.includes('[full details visible in terminal]'));
  assert.ok(bounded.length < 4_000);
});
