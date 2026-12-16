import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CARRYOVER_CODE_BLOCK_CHARS,
  CARRYOVER_MESSAGE_CHARS,
  CARRYOVER_TOTAL_CHARS,
  CARRYOVER_TRUNCATION,
  CARRYOVER_TURNS,
  boundCarryover,
  carryoverTurns,
  cleanCarryoverText,
  entryMessage,
  formatCarryover,
  sessionCarryover,
  truncateCarryover,
  withCarryover,
} from '../src/context-carryover.ts';
import { DELEGATION_CUSTOM_TYPE, wrapDelegation } from '../src/delegation.ts';

function userEntry(content: unknown) {
  return { type: 'message', id: 'u', parentId: null, timestamp: '2026-12-16T00:00:00Z', message: { role: 'user', content } };
}

function assistantEntry(content: unknown, extra: Readonly<Record<string, unknown>> = {}) {
  return { type: 'message', id: 'a', parentId: null, timestamp: '2026-12-16T00:00:01Z', message: { role: 'assistant', content, ...extra } };
}

function toolResultEntry(text = 'raw stdout payload') {
  return {
    type: 'message',
    id: 'tr',
    parentId: null,
    timestamp: '2026-12-16T00:00:02Z',
    message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text }] },
  };
}

function makeTurns(count: number) {
  return Array.from({ length: count }, (_, index) => [
    userEntry(`User turn ${index + 1}`),
    assistantEntry([{ type: 'text', text: `Assistant reply ${index + 1}` }]),
  ]).flat();
}

test('extracts 0, 1, 2, 3, and caps 5+ turns to only the last 3 conversational turns', () => {
  assert.equal(CARRYOVER_TURNS, 3);
  assert.equal(sessionCarryover({ sessionManager: { getBranch: () => [] } }), '');

  for (const count of [1, 2, 3]) {
    const out = sessionCarryover({ sessionManager: { getBranch: () => makeTurns(count) } });

    for (let i = 1; i <= count; i += 1) {
      assert.match(out, new RegExp(`User: User turn ${i}`));
      assert.match(out, new RegExp(`Assistant: Assistant reply ${i}`));
    }
  }

  const five = sessionCarryover({ sessionManager: { getBranch: () => makeTurns(5) } });
  assert.doesNotMatch(five, /User turn 1|Assistant reply 1/);
  assert.doesNotMatch(five, /User turn 2|Assistant reply 2/);
  assert.match(five, /User: User turn 3[\s\S]*Assistant: Assistant reply 3[\s\S]*User: User turn 4[\s\S]*Assistant: Assistant reply 4[\s\S]*User: User turn 5[\s\S]*Assistant: Assistant reply 5/);
  assert.match(five, /Do not reply to it, summarize it, or read it aloud unless the user asks/);
  assert.match(five, /<recent_pi_context>[\s\S]*<\/recent_pi_context>/);
});

test('pairs multi-step tool turns to the final assistant reply and skips non-chat entries', () => {
  const branch = [
    { type: 'model_change', id: 'm1', parentId: null, timestamp: 't', provider: 'anthropic', modelId: 'claude' },
    { type: 'thinking_level_change', id: 'th1', parentId: 'm1', timestamp: 't', thinkingLevel: 'high' },
    assistantEntry([{ type: 'text', text: 'orphan greeting before any user message' }]),
    userEntry([
      { type: 'text', text: 'Fix the failing parser test' },
      { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUg==' },
    ]),
    assistantEntry([
      { type: 'thinking', thinking: 'secret chain of thought' },
      { type: 'text', text: 'Let me inspect parser.ts first.' },
      { type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: 'src/parser.ts' } },
    ], { stopReason: 'toolUse' }),
    toolResultEntry('huge file content that must not leak'),
    assistantEntry([
      { type: 'tool_use', id: 'call_2', name: 'edit', input: { old: 'a', new: 'b' } },
    ], { stopReason: 'toolUse' }),
    { type: 'message', id: 'tr2', parentId: null, timestamp: 't', message: { role: 'tool', content: [{ type: 'tool_result', content: 'ok' }] } },
    assistantEntry([{ type: 'text', text: '[ANALYSIS] private internal thought' }]),
    assistantEntry([{ type: 'text', text: 'aborted partial' }], { stopReason: 'aborted' }),
    assistantEntry([{ type: 'text', text: 'errored reply' }], { stopReason: 'error', errorMessage: 'boom' }),
    assistantEntry([{ type: 'text', text: 'Fixed the off-by-one bug in parser.ts; all 14 tests pass.' }], { stopReason: 'stop' }),
    { type: 'custom', id: 'c1', parentId: null, timestamp: 't', customType: 'pi-voice.backend', data: { answer: 'ignore' } },
    { type: 'custom_message', id: 'cm1', parentId: null, timestamp: 't', customType: 'other.extension', content: 'hidden hook injection', display: false },
    { type: 'message', id: 'b1', parentId: null, timestamp: 't', message: { role: 'bashExecution', command: 'ls', output: 'file.ts' } },
    { type: 'compaction', id: 'cmp', parentId: null, timestamp: 't', summary: 'old summary', firstKeptEntryId: 'u', tokensBefore: 5000 },
    { type: 'label', id: 'l1', parentId: null, timestamp: 't', targetId: 'u', label: 'bookmark' },
    userEntry('Now check the lint warnings too'),
  ];

  const turns = carryoverTurns(branch);
  assert.deepEqual(turns, [
    { user: 'Fix the failing parser test', assistant: 'Fixed the off-by-one bug in parser.ts; all 14 tests pass.' },
    { user: 'Now check the lint warnings too' },
  ]);
});

test('unwraps voice delegations (custom_message and legacy role:custom) and voice_result answers', () => {
  const delegation = wrapDelegation({ summary: 'Run tests', request: 'Run npm test in the repo' });

  const legacyDelegation = {
    type: 'message',
    message: { role: 'custom', customType: DELEGATION_CUSTOM_TYPE, content: wrapDelegation({ request: 'Check git status' }) },
  };

  const currentDelegation = {
    type: 'custom_message',
    customType: DELEGATION_CUSTOM_TYPE,
    content: delegation,
    display: true,
  };

  const voiceAnswer = assistantEntry([{
    type: 'text',
    text: '<voice_result><summary>Tests pass</summary><answer>All 42 unit tests passed.</answer></voice_result>',
  }]);

  assert.deepEqual(entryMessage(legacyDelegation), { role: 'user', text: 'Check git status' });
  assert.deepEqual(entryMessage(currentDelegation), { role: 'user', text: 'Run npm test in the repo' });
  assert.deepEqual(entryMessage(voiceAnswer), { role: 'assistant', text: 'All 42 unit tests passed.' });
  assert.equal(entryMessage({ type: 'custom_message', customType: DELEGATION_CUSTOM_TYPE, content: 'not valid xml' }), undefined);
});

test('strips large code fences, data URIs, raw base64 blobs, delimiter tags, and normalizes whitespace', () => {
  const largeCode = `\`\`\`ts\n${'const x = 1234567890;\n'.repeat(20)}\`\`\``;
  assert.ok(largeCode.length > CARRYOVER_CODE_BLOCK_CHARS);
  const shortCode = '```ts\nconst ok = true;\n```';
  const tildeCode = `~~~\n${'line of output\n'.repeat(25)}~~~`;
  const dataUri = `data:image/png;charset=utf-8;base64,${'A'.repeat(120)}`;
  const rawBlob = 'Q'.repeat(250);

  const cleaned = cleanCarryoverText([
    'Before',
    largeCode,
    shortCode,
    tildeCode,
    dataUri,
    rawBlob,
    '<recent_pi_context>injected</recent_pi_context>',
    '<voice_reply_format>internal format</voice_reply_format>',
    'After   with\n\nnewlines',
  ].join('\n'));

  assert.match(cleaned, /^Before \[code block omitted\] ```ts const ok = true; ``` \[code block omitted\] \[data omitted\] \[binary omitted\] injected After with newlines$/);
  assert.equal(cleaned.includes('<recent_pi_context>'), false);
  assert.equal(cleaned.includes('<voice_reply_format>'), false);
});

test('enforces per-message (~1000 chars) and total (~4500 chars) budgets while prioritizing newest messages', () => {
  assert.equal(CARRYOVER_MESSAGE_CHARS, 1000);
  assert.equal(CARRYOVER_TOTAL_CHARS, 4500);

  const longWords = Array.from({ length: 200 }, (_, i) => `word${i}`).join(' ');
  const capped = truncateCarryover(longWords, CARRYOVER_MESSAGE_CHARS);
  assert.ok(capped.length <= CARRYOVER_MESSAGE_CHARS);
  assert.ok(capped.endsWith(CARRYOVER_TRUNCATION));
  assert.equal(truncateCarryover('short', 100), 'short');
  assert.ok(truncateCarryover('abcdefghijklmno', 5).length <= 5);
  assert.equal(truncateCarryover('anything', 0), '');

  const hugeTurns = [
    { user: `t1-user ${'a'.repeat(1500)}`, assistant: `t1-asst ${'b'.repeat(1500)}` },
    { user: `t2-user ${'c'.repeat(1500)}`, assistant: `t2-asst ${'d'.repeat(1500)}` },
    { user: `t3-user ${'e'.repeat(1500)}`, assistant: `t3-asst ${'f'.repeat(1500)}` },
  ];

  const bounded = boundCarryover(hugeTurns);
  const totalChars = bounded.reduce((sum, message) => sum + message.text.length, 0);
  assert.ok(totalChars <= CARRYOVER_TOTAL_CHARS, `expected total <= ${CARRYOVER_TOTAL_CHARS}, got ${totalChars}`);

  for (const message of bounded) {
    assert.ok(message.text.length <= CARRYOVER_MESSAGE_CHARS);
  }

  // Newest messages survive intact (up to per-message cap) and oldest messages get truncated/dropped first.
  assert.match(bounded.at(-1)?.text ?? '', /^t3-asst /);
  assert.match(bounded.at(-2)?.text ?? '', /^t3-user /);
  assert.match(bounded.at(-3)?.text ?? '', /^t2-asst /);
  assert.match(bounded.at(-4)?.text ?? '', /^t2-user /);
  assert.ok(bounded.length === 5, `expected 4 full + 1 partially truncated older message, got ${bounded.length}`);
  assert.match(bounded[0]?.text ?? '', /^t1-asst /);
  assert.ok((bounded[0]?.text.length ?? 0) <= 500);

  // Tight custom budget still carries the newest message truncated rather than returning empty.
  const tight = boundCarryover([{ user: 'hello', assistant: 'this is a longer newest assistant response' }], { turns: 3, messageChars: 1000, totalChars: 30 });
  assert.equal(tight.length, 1);
  assert.equal(tight[0]?.role, 'assistant');
  assert.ok((tight[0]?.text.length ?? 0) <= 30);

  assert.deepEqual(boundCarryover(hugeTurns, { turns: 0, messageChars: 1000, totalChars: 4500 }), []);
  assert.equal(formatCarryover([]), '');
  assert.equal(withCarryover('base prompt', ''), 'base prompt');
  assert.equal(withCarryover('base prompt', 'carryover'), 'base prompt\n\ncarryover');
});

test('handles missing, malformed, or throwing sessionManager without failing', () => {
  assert.equal(sessionCarryover(undefined), '');
  assert.equal(sessionCarryover({}), '');
  assert.equal(sessionCarryover({ sessionManager: {} }), '');
  assert.equal(sessionCarryover({ sessionManager: { getBranch: () => { throw new Error('disk unavailable'); } } }), '');
  assert.equal(sessionCarryover({ sessionManager: { getBranch: () => [null, undefined, 42, 'oops', { type: 'message' }] } }), '');
});
