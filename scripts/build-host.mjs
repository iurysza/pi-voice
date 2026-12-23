#!/usr/bin/env node
// Builds the Rust AEC audio host (host/ -> host/target/release/pi-voice-host).
//
// - PI_VOICE_SKIP_HOST=1: skip on purpose (CI without audio dev libraries).
// - cargo missing or not runnable: print a note and skip; pi-voice requires the compiled host at runtime.
// - cargo present and the build fails: always exit 1 with the cargo output.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const manifest = join(root, 'host', 'Cargo.toml');

const binary = join(root, 'host', 'target', 'release', process.platform === 'win32' ? 'pi-voice-host.exe' : 'pi-voice-host');

if (process.env.PI_VOICE_SKIP_HOST === '1') {
  console.log('[pi-voice] PI_VOICE_SKIP_HOST=1: skipping the Rust audio host.');
  process.exit(0);
}

if (!existsSync(manifest)) {
  console.error('[pi-voice] host/Cargo.toml not found.');
  process.exit(1);
}

const probe = spawnSync('cargo', ['--version'], { encoding: 'utf8' });

if (probe.error || probe.status !== 0) {
  // A version-manager shim can exist on PATH yet fail, so show its own message.
  const reason = probe.error ? 'cargo not found' : `cargo does not run here: ${probe.stderr.trim()}`;

  console.log(`[pi-voice] ${reason}`);
  console.log('[pi-voice] Skipping the Rust audio host. Voice calls need it: set up Rust, then build again.');
  process.exit(0);
}

console.log(`[pi-voice] building Rust audio host with ${probe.stdout.trim()}`);

const build = spawnSync('cargo', ['build', '--release', '--locked', '--manifest-path', manifest], { stdio: 'inherit' });

if (build.error || build.status !== 0 || !existsSync(binary)) {
  const detail = build.error ? build.error.message : `exit ${build.status ?? 'signal'}`;

  console.error(`[pi-voice] Rust audio host build failed (${detail}). Set PI_VOICE_SKIP_HOST=1 to skip.`);
  process.exit(1);
}

console.log(`[pi-voice] Rust audio host ready: ${binary}`);
