import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect, Option } from 'effect';
import { acquireHelperMedia, helperBinaryPath, parseHelperLine, resolveAudioHost, FRAME_BYTES } from '../src/media.ts';

function fakeHelper(body: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-voice-host-'));
  const file = path.join(dir, 'host.js');
  fs.writeFileSync(file, `#!/usr/bin/env node\n${body}`, { mode: 0o755 });

  return file;
}

const ECHO = `
process.stderr.write('not json\\n{"event":"mystery"}\\n{"event":"ready","inputRate":24000,"outputRate":24000}\\n');
process.stdin.on('data', chunk => process.stdout.write(chunk));
process.stdin.on('end', () => process.exit(0));
`;

test('parseHelperLine decodes known events and ignores the rest', () => {
  assert.equal(Option.isSome(parseHelperLine('{"event":"ready","inputRate":1,"outputRate":2}')), true);
  assert.equal(Option.isSome(parseHelperLine('{"event":"error","message":"x"}')), true);
  assert.equal(Option.isNone(parseHelperLine('{"event":"other"}')), true);
  assert.equal(Option.isNone(parseHelperLine('nope')), true);
});

test('resolveAudioHost honours the setting and the binary override', () => {
  const file = fakeHelper(ECHO);
  const saved = process.env.PI_VOICE_HOST;

  try {
    process.env.PI_VOICE_HOST = file;
    assert.deepEqual(resolveAudioHost('auto'), { kind: 'helper', path: file });
    assert.deepEqual(resolveAudioHost('helper'), { kind: 'helper', path: file });
    assert.deepEqual(resolveAudioHost('sox'), { kind: 'sox' });
    process.env.PI_VOICE_HOST = path.join(os.tmpdir(), 'missing-pi-voice-host');
    assert.deepEqual(resolveAudioHost('auto'), { kind: 'sox' });
  } finally {
    if (saved === undefined) delete process.env.PI_VOICE_HOST; else process.env.PI_VOICE_HOST = saved;
  }
});

test('helper media pipes playback to stdout capture frames after ready', async () => {
  const file = fakeHelper(ECHO);
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const media = yield* acquireHelperMedia({ path: file });
    assert.equal(media.kind, 'helper');
    const frames: Uint8Array[] = [];
    media.onCapture(frame => frames.push(frame));
    media.writePlayback(Buffer.alloc(FRAME_BYTES, 7));
    yield* Effect.promise(() => new Promise<void>(resolve => { const t = setInterval(() => { if (frames.length > 0) { clearInterval(t); resolve(); } }, 10); }));
    assert.equal(frames[0]?.byteLength, FRAME_BYTES);
    assert.equal(frames[0]?.[0], 7);
  })));
});

test('helper exit while live reports a failure message', async () => {
  const file = fakeHelper(`
process.stderr.write('{"event":"ready"}\\n');
setTimeout(() => { process.stderr.write('{"event":"error","message":"device lost"}\\n'); process.exit(1); }, 50);
`);

  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const media = yield* acquireHelperMedia({ path: file });
    const message = yield* Effect.promise(() => new Promise<string>(resolve => { media.onError(resolve); }));
    assert.equal(message, 'device lost');
  })));
});

test('helper that dies before ready fails startup', async () => {
  const file = fakeHelper('process.exit(1);');
  await assert.rejects(Effect.runPromise(Effect.scoped(acquireHelperMedia({ path: file }))));
});

test('helperBinaryPath resolves to the package host dir, not dist', () => {
  const saved = process.env.PI_VOICE_HOST;
  delete process.env.PI_VOICE_HOST;

  try {
    const resolved = helperBinaryPath();
    assert.ok(resolved.endsWith('/host/target/release/pi-voice-host'), resolved);
    assert.ok(!resolved.includes('/dist/'), resolved);
  } finally {
    if (saved !== undefined) process.env.PI_VOICE_HOST = saved;
  }
});

test('helper gets --control-fd 3 and clearPlayback writes F to fd 3', async () => {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-voice-ctl-')), 'log.txt');

  const file = fakeHelper(`
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(log)}, 'args:' + process.argv.slice(2).join(' ') + '\\n');
fs.createReadStream(null, { fd: 3 }).on('data', d => fs.appendFileSync(${JSON.stringify(log)}, 'ctl:' + d.toString() + '\\n'));
process.stdin.resume();
process.stderr.write('{"event":"ready"}\\n');
`);

  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const media = yield* acquireHelperMedia({ path: file });
    media.clearPlayback();
    yield* Effect.promise(() => new Promise<void>(resolve => { const t = setInterval(() => { if (fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('ctl:F')) { clearInterval(t); resolve(); } }, 10); }));
  })));
  const text = fs.readFileSync(log, 'utf8');
  assert.match(text, /args:--control-fd 3/);
  assert.match(text, /ctl:F/);
});

test('held playback chunks are dropped by clearPlayback and written after drain', async () => {
  const file = fakeHelper(`
process.stderr.write('{"event":"ready"}\\n');
setTimeout(() => process.stdin.on('data', d => process.stdout.write(d)), 300);
`);

  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const media = yield* acquireHelperMedia({ path: file });
    const got: number[] = [];
    media.onCapture(frame => got.push(frame[0] ?? -1));
    const big = (value: number) => Buffer.alloc(FRAME_BYTES * 40, value);

    for (const value of [1, 2, 3, 4, 5, 6]) media.writePlayback(big(value));
    media.clearPlayback();
    media.writePlayback(big(9));
    yield* Effect.promise(() => new Promise<void>(resolve => { const t = setInterval(() => { if (got.includes(9)) { clearInterval(t); resolve(); } }, 20); }));
    assert.ok(got.includes(9));
    assert.ok(!got.includes(6), 'held chunk 6 was flushed away');
  })));
});
