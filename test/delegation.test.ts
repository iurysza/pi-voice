import test from 'node:test';
import assert from 'node:assert/strict';
import { Option } from 'effect';
import { CLOSE, MAX_FIELD_BYTES, MAX_SPEAKABLE_TOKENS, VOICE_REPLY_FORMAT, delegationContentForModel, escapeXml, isVoiceDelegationTurn, parseDelegation, speakableFinalText, voiceReply, wrapDelegation } from '../src/delegation.ts';

test('delegation XML round-trips the request and summary without a transcript', () => {
  const wrapped = wrapDelegation({ request: 'open <src/app.ts> & run', summary: 'Open the app' });
  const parsed = Option.getOrThrow(parseDelegation(wrapped));
  assert.equal(parsed.request, 'open <src/app.ts> & run');
  assert.equal(parsed.summary, 'Open the app');
  assert.equal(parsed.source, 'handoff');
  assert.equal(wrapped.includes('transcript'), false);
  assert.equal(Option.isNone(parseDelegation('not xml')), true);
});

test('wrapDelegation no longer persists the voice reply format', () => {
  const wrapped = wrapDelegation({ request: 'run tests', summary: 'Check the build' });
  const parsed = Option.getOrThrow(parseDelegation(wrapped));

  assert.equal(wrapped.includes('voice_reply_format'), false);
  assert.equal(parsed.request, 'run tests');
  assert.equal(parsed.summary, 'Check the build');
});

test('delegationContentForModel strips the legacy format and offers it only when asked', () => {
  const wrapped = wrapDelegation({ request: 'run tests', summary: 'Check the build' });
  const legacy = wrapped.replace(CLOSE, `  <voice_reply_format>old instruction\nsecond line</voice_reply_format>\n  <voice_reply_format>duplicate</voice_reply_format>\n${CLOSE}`);
  const stripped = delegationContentForModel(legacy, false);
  const offered = delegationContentForModel(legacy, true);

  assert.equal(stripped, wrapped);
  assert.equal(stripped.includes('voice_reply_format'), false);
  assert.equal(Option.getOrThrow(parseDelegation(legacy)).request, 'run tests');
  assert.equal(offered.split('<voice_reply_format>').length - 1, 1);
  assert.ok(offered.endsWith(`  <voice_reply_format>${escapeXml(VOICE_REPLY_FORMAT)}</voice_reply_format>\n${CLOSE}`));
  assert.equal(delegationContentForModel(offered, true), offered);
  assert.equal(delegationContentForModel(stripped, false), stripped);
  assert.equal(delegationContentForModel(offered, false), wrapped);
});

test('a missing summary still preserves the request, including older input tags', () => {
  const wrapped = wrapDelegation({ request: 'list the files' });
  const parsed = Option.getOrThrow(parseDelegation(wrapped));
  assert.equal(parsed.summary, undefined);
  assert.equal(parsed.request, 'list the files');
  const legacy = Option.getOrThrow(parseDelegation('<realtime_delegation>\n  <input>older request</input>\n</realtime_delegation>'));
  assert.equal(legacy.request, 'older request');
  assert.equal(legacy.summary, undefined);
});

test('tail-flush source is preserved and the request is capped at 4KiB escaped', () => {
  const wrapped = wrapDelegation({ request: 'x'.repeat(8000), source: 'transcript_tail_flush' });
  const parsed = Option.getOrThrow(parseDelegation(wrapped));
  assert.equal(parsed.source, 'transcript_tail_flush');
  assert.equal(wrapped.includes('<transcript'), false);
  assert.ok(Buffer.byteLength(parsed.request, 'utf8') <= MAX_FIELD_BYTES);
  assert.ok(parsed.request.endsWith('…'));
});

test('voice replies keep a missing summary and withhold oversized answers', () => {
  assert.deepEqual(voiceReply('<voice_result><summary>Files listed</summary><answer>src/session.ts</answer></voice_result>'), {
    summary: 'Files listed',
    answer: 'src/session.ts',
    returnedToVoice: true,
  });
  assert.equal(speakableFinalText('<voice_result><summary>Files listed</summary><answer>src/session.ts</answer></voice_result>'), 'src/session.ts');
  const plain = voiceReply('files are listed');
  assert.equal(plain?.summary, undefined);
  assert.equal(plain?.answer, 'files are listed');
  assert.equal(speakableFinalText('[ANALYSIS] hidden'), undefined);
  assert.equal(speakableFinalText('[COMMENTARY] hidden'), undefined);
  const oversized = 'a'.repeat((MAX_SPEAKABLE_TOKENS + 1) * 4);
  const withheld = voiceReply(`<voice_result><summary>Too long</summary><answer>${oversized}</answer></voice_result>`);
  assert.equal(withheld?.summary, 'Too long');
  assert.equal(withheld?.answer, oversized);
  assert.equal(withheld?.returnedToVoice, false);
  assert.equal(speakableFinalText(oversized), undefined);
  assert.equal(speakableFinalText('  files are listed  '), 'files are listed');
});

test('voice-originated turns are recognized from customType or XML', () => {
  assert.equal(isVoiceDelegationTurn({ messages: [{ role: 'user', content: 'typed' }] }), false);
  assert.equal(isVoiceDelegationTurn({ messages: [{ customType: 'pi-voice.delegation', content: wrapDelegation({ request: 'go' }) }] }), true);
  assert.equal(isVoiceDelegationTurn({ message: { customType: 'pi-voice.delegation' } }), true);
});

test('displayedReply shows only the answer from a voice_result block', async () => {
  const { displayedReply } = await import('../src/delegation.ts');
  assert.equal(displayedReply('plain text'), 'plain text');
  assert.equal(displayedReply('<voice_result>\n<summary>s</summary>\n<answer>Done and live.</answer>\n</voice_result>'), 'Done and live.');
  assert.equal(displayedReply('Notes first.\n\n<voice_result><answer>ok</answer></voice_result>'), 'Notes first.\n\nok');
});
