import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_VOICE_LOG_DIR,
  MAX_LOG_STRING_CHARS,
  boundLogString,
  createVoiceSessionLogger,
  resolveDeterministicSessionLogPath,
  resolveSessionLogPath,
  resolveVoiceLogDir,
  sanitizeSessionId,
} from '../src/shell/session-log.ts';

test('resolveVoiceLogDir honors option > PI_VOICE_LOG_DIR > default ~/.local/state/pi-voice/sessions', () => {
  assert.equal(resolveVoiceLogDir({ env: {} }), DEFAULT_VOICE_LOG_DIR);
  assert.equal(DEFAULT_VOICE_LOG_DIR.endsWith(path.join('.local', 'state', 'pi-voice', 'sessions')), true);
  assert.equal(resolveVoiceLogDir({ env: { PI_VOICE_LOG_DIR: '/tmp/custom-env-logs' } }), '/tmp/custom-env-logs');
  assert.equal(
    resolveVoiceLogDir({ logDir: '/tmp/explicit-logs', env: { PI_VOICE_LOG_DIR: '/tmp/custom-env-logs' } }),
    '/tmp/explicit-logs',
  );
});

test('sanitizeSessionId and resolveSessionLogPath correlate Pi sessions safely and fall back to ephemeral names', () => {
  assert.equal(sanitizeSessionId('550e8400-e29b-41d4-a716-446655440000'), '550e8400-e29b-41d4-a716-446655440000');
  assert.equal(sanitizeSessionId('../../etc/passwd'), 'etc_passwd');
  assert.equal(sanitizeSessionId('///...///'), '');
  assert.equal(sanitizeSessionId(undefined), '');

  const linked = resolveSessionLogPath({
    piSessionId: 'pi-sess-42',
    logDir: '/tmp/voice-logs',
  });

  assert.deepEqual(linked, {
    logPath: path.join('/tmp/voice-logs', 'pi-sess-42.jsonl'),
    piSessionId: 'pi-sess-42',
    ephemeral: false,
  });

  assert.equal(
    resolveDeterministicSessionLogPath('pi-sess-42', '/tmp/voice-logs'),
    path.join('/tmp/voice-logs', 'pi-sess-42.jsonl'),
  );
  assert.equal(resolveDeterministicSessionLogPath('', '/tmp/voice-logs'), undefined);

  const ephemeral = resolveSessionLogPath({
    piSessionId: undefined,
    logDir: '/tmp/voice-logs',
    nowMs: Date.UTC(2026, 11, 17, 9, 5, 3),
    ephemeralUuid: 'abcdef12-3456-7890-abcd-ef1234567890',
  });

  assert.deepEqual(ephemeral, {
    logPath: path.join('/tmp/voice-logs', 'ephemeral-20261217-090503-abcdef12.jsonl'),
    piSessionId: null,
    ephemeral: true,
  });
});

test('createVoiceSessionLogger creates 0o700 dir / 0o600 file, appends multiple runs, and emits finalized transcripts only', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-session-log-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logDir = path.join(root, 'nested', 'sessions');

  let clock = Date.UTC(2026, 11, 17, 10, 0, 0);

  const run1 = createVoiceSessionLogger({ piSessionId: 'sess-alpha', logDir, now: () => clock });
  run1.log({
    event: 'session_start',
    piSessionFile: '/tmp/pi/sess-alpha.jsonl',
    cwd: '/tmp/workspace',
    mode: 'duplex',
    model: 'gemini-live-duplex-1',
    voice: 'Aoede',
    thinkingLevel: 'low',
    duplexStyle: 'balanced',
    googleSearch: false,
    duplexIdleTimeoutMin: 2,
    carryoverChars: 120,
    carryoverTurns: 1,
  });

  clock += 1_000;
  run1.log({ event: 'interaction_ready', interactionId: 'ix_1', reconnected: false });

  // Interim hypotheses + chunked final deltas collapse into a single finalized transcript line on stop.
  run1.recordTranscriptStart('tr_u1', 'user', clock);
  run1.recordTranscriptDelta('tr_u1', 'check', true);
  run1.recordTranscriptDelta('tr_u1', 'check the', true);
  run1.recordTranscriptDelta('tr_u1', 'Check the ', false);
  run1.recordTranscriptDelta('tr_u1', 'tests please.', false);
  clock += 500;
  run1.recordTranscriptStop('tr_u1', clock);

  // Interrupted model transcript flushes non-empty text once; late stop does not duplicate.
  run1.recordTranscriptStart('tr_m1', 'model', clock);
  run1.recordTranscriptDelta('tr_m1', 'Running them now', false);
  clock += 400;
  run1.flushTranscripts('model', clock);
  run1.recordTranscriptStop('tr_m1', clock + 100);

  // Whitespace-only transcript is skipped completely.
  run1.recordTranscriptStart('tr_empty', 'user', clock);
  run1.recordTranscriptDelta('tr_empty', '   \n  ', false);
  run1.recordTranscriptStop('tr_empty', clock);

  // Unfinished utterance at session_end flushes before session_end.
  run1.recordTranscriptStart('tr_u2', 'user', clock);
  run1.recordTranscriptDelta('tr_u2', 'Hold on a second', true);
  clock += 1_000;
  run1.flushTranscripts(undefined, clock);
  run1.log({
    event: 'session_end',
    reason: 'user',
    durationSeconds: 3,
    usage: { audioSeconds: 3, videoSeconds: 0, thinkingInputTokens: 15, thinkingOutputTokens: 40, estimatedUsd: 0.005 },
    estimatedUsd: 0.005,
  });

  // Second run in the same Pi session appends to the exact same JSONL file.
  clock += 5_000;
  const run2 = createVoiceSessionLogger({ piSessionId: 'sess-alpha', logDir, now: () => clock });
  assert.equal(run2.logPath, run1.logPath);
  run2.log({ event: 'mic_toggle', muted: true });
  await run2.close();

  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(logDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(run1.logPath).mode & 0o777, 0o600);
  }

  const lines = fs.readFileSync(run1.logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
  assert.equal(lines.length, 7);
  assert.deepEqual(lines.map(l => l.event), [
    'session_start',
    'interaction_ready',
    'transcript',
    'transcript',
    'transcript',
    'session_end',
    'mic_toggle',
  ]);

  assert.equal(lines[0]?.piSessionId, 'sess-alpha');
  assert.equal(lines[0]?.interactionId, undefined);
  assert.equal(lines[1]?.interactionId, 'ix_1');
  assert.equal(lines[2]?.interactionId, 'ix_1');
  assert.equal(lines[2]?.source, 'user');
  assert.equal(lines[2]?.text, 'Check the tests please.');
  assert.equal(lines[3]?.source, 'model');
  assert.equal(lines[3]?.text, 'Running them now');
  assert.equal(lines[4]?.source, 'user');
  assert.equal(lines[4]?.text, 'Hold on a second');

  const usage = lines[5]?.usage as Record<string, unknown>;
  assert.equal(usage.thinkingInputTokens, 15);
  assert.equal(usage.thinkingOutputTokens, 40);
});

test('createVoiceSessionLogger redacts secrets/audio blobs, bounds giant payloads, and is fail-safe on fs errors', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-log-hygiene-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const logger = createVoiceSessionLogger({ piSessionId: 'hygiene-sess', logDir: root });
  const fakeApiKey = 'AIzaSyFakeKey1234567890ABCDEFGHIJ';
  const giantBase64 = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo='.repeat(15);
  const giantAnswer = 'test result line '.repeat(265); // 4505 chars (> 4000)

  logger.log({
    event: 'tool_call',
    callId: 'c1',
    name: 'pi_run',
    args: {
      request: `Call https://example.test/?key=secret999 with ${fakeApiKey} and x-goog-api-key: topsecret123`,
      apiKey: 'never-write-this',
      pcm24k: 'raw-audio-bytes',
      blob: `data:audio/pcm;base64,${giantBase64}`,
    },
  });

  logger.log({
    event: 'tool_result',
    callId: 'c1',
    name: 'pi_run',
    isError: false,
    result: {
      status: 'done',
      answer: giantAnswer,
      rawBase64: giantBase64,
    },
  });

  await logger.close();

  const raw = fs.readFileSync(logger.logPath, 'utf8');
  assert.equal(raw.includes(fakeApiKey), false);
  assert.equal(raw.includes('secret999'), false);
  assert.equal(raw.includes('topsecret123'), false);
  assert.equal(raw.includes('never-write-this'), false);
  assert.equal(raw.includes('raw-audio-bytes'), false);
  assert.equal(raw.includes(giantBase64.slice(0, 80)), false);

  const parsed = raw.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
  const args = parsed[0]?.args as Record<string, unknown>;
  assert.equal(args.apiKey, '[redacted]');
  assert.equal(args.pcm24k, '[audio omitted]');
  assert.equal(args.blob, '[base64 omitted]');

  const result = parsed[1]?.result as Record<string, unknown>;
  assert.match(String(result.answer), new RegExp(`…\\[truncated ${giantAnswer.length - MAX_LOG_STRING_CHARS} chars\\]$`));
  assert.equal(result.rawBase64, '[base64 omitted]');
  assert.equal(boundLogString('short', 100), 'short');

  // Fail-safe: writing under a path whose parent is an existing regular file never throws and warns only once.
  const blockingFile = path.join(root, 'not-a-dir');
  fs.writeFileSync(blockingFile, 'file');
  const warnings: string[] = [];

  const broken = createVoiceSessionLogger({
    piSessionId: 'broken-sess',
    logDir: path.join(blockingFile, 'subdir'),
    onWarning: msg => warnings.push(msg),
  });

  assert.doesNotThrow(() => {
    broken.log({ event: 'mic_toggle', muted: true });
    broken.log({ event: 'mic_toggle', muted: false });
  });

  await broken.flush();
  assert.equal(warnings.length, 1);
});
