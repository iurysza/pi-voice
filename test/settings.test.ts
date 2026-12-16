import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import {
  DEFAULT_SETTINGS,
  canonicalizeWsUrl,
  loadSettings,
  normalizeSettingsWithDiagnostics,
  readGeminiApiKey,
  saveVoiceMode,
  saveVoiceSettings,
} from '../src/shell/settings.ts';

test('migrates legacy v1 settings cleanly and prunes dead OpenAI/VAD/halfDuplex keys on save', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.json');

  fs.writeFileSync(file, JSON.stringify({
    provider: 'gemini',
    model: 'gemini-4-live',
    voice: 'echo',
    halfDuplex: true,
    vadThreshold: 0.5,
    vadSilenceDurationMs: 400,
    audioHost: 'sox',
    inputDevice: 'Shure MV7',
    outputDevice: 'Studio Display Speakers',
    customUserFlag: 'keep-me',
  }));

  const loaded = await Effect.runPromise(loadSettings(file));
  assert.equal(loaded.loaded, true);
  assert.equal(loaded.settings.mode, 'live');
  assert.equal(loaded.settings.voice, 'Charon');
  assert.equal(loaded.settings.inputDevice, 'Shure MV7');
  assert.equal(loaded.settings.outputDevice, 'Studio Display Speakers');
  assert.equal(loaded.settings.duplexIdleTimeoutMin, 5);

  await Effect.runPromise(saveVoiceSettings({
    mode: loaded.settings.mode,
    model: loaded.settings.model,
    voice: loaded.settings.voice,
    thinkingLevel: 'high',
    duplexStyle: 'sparring',
    googleSearch: true,
    duplexIdleTimeoutMin: 0,
    inputDevice: loaded.settings.inputDevice,
    outputDevice: loaded.settings.outputDevice,
    liveInstructions: loaded.settings.liveInstructions,
    voiceInstructions: loaded.settings.voiceInstructions,
    muteShortcut: loaded.settings.muteShortcut,
    showStrip: loaded.settings.showStrip,
    showStatusLine: loaded.settings.showStatusLine,
  }, file));

  const persisted = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  assert.equal(persisted.mode, 'live');
  assert.equal(persisted.voice, 'Charon');
  assert.equal(persisted.thinkingLevel, 'high');
  assert.equal(persisted.customUserFlag, 'keep-me');
  assert.equal('halfDuplex' in persisted, false);
  assert.equal('vadThreshold' in persisted, false);
  assert.equal('provider' in persisted, false);
  assert.equal('audioHost' in persisted, false);
});

test('refuses credential-bearing settings files and strips key query params from wsUrl', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-cred-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ GEMINI_API_KEY: 'never-write' }));

  await assert.rejects(() => Effect.runPromise(saveVoiceMode('duplex', file)));

  const badUrl = canonicalizeWsUrl('wss://generativelanguage.googleapis.com/v1beta/interactions/live?key=secret');
  assert.equal(badUrl.url, '');
  assert.equal(badUrl.diagnostics.length, 1);

  assert.equal(readGeminiApiKey({}), undefined);
  assert.ok(readGeminiApiKey({ GEMINI_API_KEY: 'test-token' }));

  const fallback = normalizeSettingsWithDiagnostics({ mode: 'invalid', duplexIdleTimeoutMin: 999 });
  assert.equal(fallback.settings.mode, DEFAULT_SETTINGS.mode);
  assert.equal(fallback.settings.duplexIdleTimeoutMin, DEFAULT_SETTINGS.duplexIdleTimeoutMin);
  assert.ok(fallback.diagnostics.length >= 2);
});
