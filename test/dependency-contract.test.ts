import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Schema } from 'effect';

const Versions = Schema.Record(Schema.String, Schema.String);

const Manifest = Schema.Struct({
  peerDependencies: Versions,
  devDependencies: Versions,
  files: Schema.Array(Schema.String),
  pi: Schema.Struct({ extensions: Schema.Array(Schema.String) }),
});

const LockEntry = Schema.Struct({ version: Schema.optional(Schema.String), dependencies: Schema.optional(Versions) });

const Lock = Schema.Struct({ packages: Schema.Record(Schema.String, LockEntry) });

const InstalledPackage = Schema.Struct({ version: Schema.String });

const manifest = Schema.decodeUnknownSync(Manifest)(JSON.parse(fs.readFileSync('package.json', 'utf8')));

const lock = Schema.decodeUnknownSync(Lock)(JSON.parse(fs.readFileSync('package-lock.json', 'utf8')));

const PI_DEV_VERSION = '1.10.0';

function installedVersion(packagePath: string): string {
  const metadata = JSON.parse(fs.readFileSync(path.join(packagePath, 'package.json'), 'utf8'));

  return Schema.decodeUnknownSync(InstalledPackage)(metadata).version;
}

test(`Pi peer ranges stay open while development pins and installed lock entries agree on ${PI_DEV_VERSION}`, () => {
  for (const name of ['@earendil-works/pi-ai', '@earendil-works/pi-coding-agent', '@earendil-works/pi-tui']) {
    assert.equal(manifest.peerDependencies[name], '>=1.0.0', `${name} peer range`);
    assert.equal(manifest.devDependencies[name], PI_DEV_VERSION, `${name} development pin`);
    const entries = Object.entries(lock.packages).filter(([location]) => location.endsWith(`node_modules/${name}`));

    assert.deepEqual(entries.map(([location, entry]) => [location, entry.version]), [[`node_modules/${name}`, PI_DEV_VERSION]]);
    assert.equal(installedVersion(`node_modules/${name}`), PI_DEV_VERSION, `${name} installed version`);
  }
});

test('Pi resolves only Undici 8.12.4, above the alert fixed version 8.12.2', () => {
  assert.equal(lock.packages['node_modules/@earendil-works/pi-coding-agent']?.dependencies?.undici, '8.12.4');
  const entries = Object.entries(lock.packages).filter(([location]) => location.endsWith('node_modules/undici'));

  // An exact independent baseline rejects vulnerable copies, including nested ones.
  assert.deepEqual(entries.map(([location, entry]) => [location, entry.version]), [['node_modules/undici', '8.12.4']]);
  assert.equal(installedVersion('node_modules/undici'), '8.12.4');
});

test('Pi loads the TypeScript source, so a --omit=dev git install needs no dist/', () => {
  assert.deepEqual(manifest.pi.extensions, ['./extensions/voice.ts']);

  for (const entry of ['src', 'extensions', 'scripts', 'host/src']) {
    assert.equal(manifest.files.includes(entry), true, `${entry} is packed`);
  }
});
