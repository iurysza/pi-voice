#!/usr/bin/env node
// npm `prepare`: runs for a dev clone (`npm install`) and for `pi install <git-url>`.
//
// Pi installs git packages with --omit=dev, so TypeScript is absent there. Pi loads extensions/voice.ts
// directly, which makes dist/ a development and test output. The Rust audio host is always needed.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function run(args) {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });

  if (result.error) console.error(`[pi-voice] ${result.error.message}`);

  if (result.status !== 0) process.exit(result.status ?? 1);
}

const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');

if (existsSync(tsc)) run([tsc]);
else console.log('[pi-voice] TypeScript not installed (production install); skipping dist/.');

run([join(root, 'scripts', 'build-host.mjs')]);
