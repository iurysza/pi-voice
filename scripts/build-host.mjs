#!/usr/bin/env node
// Builds the optional Rust AEC audio host (host/ -> host/target/release/pi-voice-host).
//
// - cargo missing: print a note and skip; Pi Voice falls back to SoX.
// - PI_VOICE_SKIP_HOST=1: skip on purpose (CI without audio dev libraries).
// - cargo present and the build fails: exit 1 with the cargo output, except during
//   `npm install` (`prepare`), where a broken optional helper must not break the install.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const manifest = join(root, 'host', 'Cargo.toml');

const binary = join(root, 'host', 'target', 'release', process.platform === 'win32' ? 'pi-voice-host.exe' : 'pi-voice-host');

const lenient = process.env.npm_lifecycle_event === 'prepare';

if (process.env.PI_VOICE_SKIP_HOST === '1') {
  console.log('[pi-voice] PI_VOICE_SKIP_HOST=1: skipping the Rust audio host; SoX fallback stays available.');
  process.exit(0);
}

if (!existsSync(manifest)) {
  console.log('[pi-voice] host/Cargo.toml not found; skipping the Rust audio host.');
  process.exit(0);
}

const probe = spawnSync('cargo', ['--version'], { encoding: 'utf8' });

if (probe.error || probe.status !== 0) {
  console.log('[pi-voice] cargo not found; skipping the Rust audio host. Install Rust to get echo cancellation, or use SoX.');
  process.exit(0);
}

console.log(`[pi-voice] building Rust audio host with ${probe.stdout.trim()}`);

const build = spawnSync('cargo', ['build', '--release', '--locked', '--manifest-path', manifest], { stdio: 'inherit' });

if (build.status !== 0 || !existsSync(binary)) {
  const message = `[pi-voice] Rust audio host build failed (exit ${build.status ?? 'signal'}).`;

  if (lenient) {
    console.warn(`${message} Continuing install; Pi Voice falls back to SoX.`);
    process.exit(0);
  }

  console.error(`${message} Set PI_VOICE_SKIP_HOST=1 to build without it.`);
  process.exit(1);
}

console.log(`[pi-voice] Rust audio host ready: ${binary}`);
