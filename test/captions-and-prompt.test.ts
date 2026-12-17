import test from 'node:test';
import assert from 'node:assert/strict';
import { initialCaptionState, reduceCaptions, visibleCaptionLines } from '../src/core/captions.ts';
import {
  DUPLEX_BC_HIGH,
  DUPLEX_BC_LOW,
  DUPLEX_INT_HIGH,
  DUPLEX_INT_LOW,
  PEER_SYSTEM_PROMPT,
  buildCarryoverFromBranch,
  buildSystemInstruction,
  extractCarryoverTurns,
  extractRecentCarryoverTurns,
} from '../src/core/prompt.ts';

test('rolling captions tracks concurrent user and model streams, merges within 900ms, and caps at 3 rows', () => {
  let state = initialCaptionState();
  state = reduceCaptions(state, { tag: 'transcript_start', transcriptId: 'u1', source: 'user' }, 1_000);
  state = reduceCaptions(state, { tag: 'transcript_start', transcriptId: 'm1', source: 'model' }, 1_050);

  // Interim does not pollute finalized rows, only preview if no final rows yet.
  state = reduceCaptions(state, { tag: 'transcript_delta', transcriptId: 'u1', text: 'check', interim: true }, 1_100);
  assert.equal(state.rows.length, 0);
  assert.equal(visibleCaptionLines(state)[0]?.interim, true);

  // Final user + model overlapping streams stay separate.
  state = reduceCaptions(state, { tag: 'transcript_delta', transcriptId: 'u1', text: 'check the', interim: false }, 1_200);
  state = reduceCaptions(state, { tag: 'transcript_delta', transcriptId: 'm1', text: 'On it.', interim: false }, 1_300);
  // Same user resumes within 900ms -> merges into existing row!
  state = reduceCaptions(state, { tag: 'transcript_delta', transcriptId: 'u1', text: ' tests', interim: false }, 1_700);

  assert.equal(state.rows.length, 2);
  assert.equal(state.rows[0]?.source, 'user');
  assert.equal(state.rows[0]?.text, 'check the tests');
  assert.equal(state.rows[1]?.source, 'model');
  assert.equal(state.rows[1]?.text, 'On it.');

  // After >= 900ms silence, starts a new row and caps total rows at 3.
  state = reduceCaptions(state, { tag: 'transcript_delta', transcriptId: 'u1', text: 'also check lint', interim: false }, 3_000);
  state = reduceCaptions(state, { tag: 'transcript_delta', transcriptId: 'm1', text: 'Running lint too.', interim: false }, 4_500);
  assert.equal(state.rows.length, 3);
  assert.equal(visibleCaptionLines(state, 2).length, 2);
});

test('buildSystemInstruction keeps peer prompt lean and appends verbatim Duplex BC before INT', () => {
  assert.ok(PEER_SYSTEM_PROMPT.length < 1_200);

  const balanced = buildSystemInstruction({ fullDuplex: true, duplexStyle: 'balanced' });
  assert.equal(balanced, PEER_SYSTEM_PROMPT);

  const warm = buildSystemInstruction({ fullDuplex: true, duplexStyle: 'warm' });
  assert.ok(warm.endsWith(`\n\n${DUPLEX_BC_HIGH}\n\n${DUPLEX_INT_LOW}`));

  const sparring = buildSystemInstruction({ fullDuplex: true, duplexStyle: 'sparring' });
  assert.ok(sparring.endsWith(`\n\n${DUPLEX_BC_HIGH}\n\n${DUPLEX_INT_HIGH}`));

  const quiet = buildSystemInstruction({ fullDuplex: true, duplexStyle: 'quiet' });
  assert.ok(quiet.endsWith(`\n\n${DUPLEX_BC_LOW}\n\n${DUPLEX_INT_LOW}`));

  // Live mode omits Duplex BC/INT tuning blocks.
  const live = buildSystemInstruction({ fullDuplex: false, duplexStyle: 'sparring' });
  assert.equal(live, PEER_SYSTEM_PROMPT);
});

test('buildCarryoverFromBranch extracts last 3 turns cleanly without XML tags or failed turns', () => {
  const entries = [
    { type: 'message', message: { role: 'user', content: 'Turn 1' } },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Answer 1' }] } },
    { type: 'message', message: { role: 'user', content: 'Turn 2' } },
    { type: 'message', message: { role: 'assistant', content: 'Failed', stopReason: 'error' } },
    { type: 'message', message: { role: 'user', content: 'Turn 3' } },
    { type: 'message', message: { role: 'assistant', content: 'Answer 3' } },
    { type: 'message', message: { role: 'user', content: 'Turn 4' } },
    { type: 'message', message: { role: 'assistant', content: 'Answer 4' } },
  ];

  const text = buildCarryoverFromBranch(entries);
  assert.equal(text.includes('Turn 1'), false);
  assert.equal(text.includes('Failed'), false);
  assert.ok(text.includes('User: Turn 2'));
  assert.ok(text.includes('User: Turn 4'));
  assert.ok(text.includes('Assistant: Answer 4'));

  // O(tail) reverse scan matches forward extractCarryoverTurns().slice(-k) exactly across edge cases.
  const tricky = [
    { type: 'message', message: { role: 'assistant', content: 'Orphan assistant before any user' } },
    { type: 'message', message: { role: 'user', content: 'U1' } },
    { type: 'message', message: { role: 'assistant', content: 'A1 early' } },
    { type: 'message', message: { role: 'assistant', content: 'A1 final' } },
    { type: 'message', message: { role: 'user', content: 'U2' } },
    { type: 'message', message: { role: 'assistant', content: 'A2 clean' } },
    { type: 'message', message: { role: 'assistant', content: 'A2 failed', stopReason: 'error' } },
    { type: 'custom_message', customType: 'pi-voice.delegation', content: 'U3 delegated' },
    { type: 'message', message: { role: 'user', content: 'U4 no reply yet' } },
  ];

  assert.deepEqual(extractRecentCarryoverTurns(tricky, 3), extractCarryoverTurns(tricky).slice(-3));
  assert.deepEqual(extractRecentCarryoverTurns(tricky, 10), extractCarryoverTurns(tricky));
  assert.deepEqual(extractRecentCarryoverTurns([{ type: 'message', message: { role: 'assistant', content: 'Only assistant' } }], 3), []);
});
