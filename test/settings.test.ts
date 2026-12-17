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
  type SaveablePreferences,
} from '../src/shell/settings.ts';

function defaultPreferences(): SaveablePreferences {
  return {
    mode: DEFAULT_SETTINGS.mode,
    model: DEFAULT_SETTINGS.model,
    voice: DEFAULT_SETTINGS.voice,
    thinkingLevel: DEFAULT_SETTINGS.thinkingLevel,
    duplexStyle: DEFAULT_SETTINGS.duplexStyle,
    googleSearch: DEFAULT_SETTINGS.googleSearch,
    duplexIdleTimeoutMin: DEFAULT_SETTINGS.duplexIdleTimeoutMin,
    inputDevice: DEFAULT_SETTINGS.inputDevice,
    outputDevice: DEFAULT_SETTINGS.outputDevice,
    liveInstructions: DEFAULT_SETTINGS.liveInstructions,
    voiceInstructions: DEFAULT_SETTINGS.voiceInstructions,
    muteShortcut: DEFAULT_SETTINGS.muteShortcut,
    showStrip: DEFAULT_SETTINGS.showStrip,
    showStatusLine: DEFAULT_SETTINGS.showStatusLine,
  };
}

test('opinionated v2 defaults use duplex, low thinking, 2 min idle guard, and standard UI flags', () => {
  assert.equal(DEFAULT_SETTINGS.mode, 'duplex');
  assert.equal(DEFAULT_SETTINGS.thinkingLevel, 'low');
  assert.equal(DEFAULT_SETTINGS.duplexStyle, 'balanced');
  assert.equal(DEFAULT_SETTINGS.googleSearch, false);
  assert.equal(DEFAULT_SETTINGS.duplexIdleTimeoutMin, 2);
  assert.equal(DEFAULT_SETTINGS.showStrip, true);
  assert.equal(DEFAULT_SETTINGS.showStatusLine, true);
  assert.equal(DEFAULT_SETTINGS.muteShortcut, 'alt+m');
});

test('migrates legacy v1 settings cleanly, writes sparse overrides, and prunes dead keys on save', async t => {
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
  assert.equal(loaded.settings.thinkingLevel, 'low');
  assert.equal(loaded.settings.inputDevice, 'Shure MV7');
  assert.equal(loaded.settings.outputDevice, 'Studio Display Speakers');
  assert.equal(loaded.settings.duplexIdleTimeoutMin, 2);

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
  assert.deepEqual(persisted, {
    customUserFlag: 'keep-me',
    mode: 'live',
    voice: 'Charon',
    thinkingLevel: 'high',
    duplexStyle: 'sparring',
    googleSearch: true,
    duplexIdleTimeoutMin: 0,
    inputDevice: 'Shure MV7',
    outputDevice: 'Studio Display Speakers',
  });
  assert.equal('showStrip' in persisted, false);
  assert.equal('showStatusLine' in persisted, false);
  assert.equal('muteShortcut' in persisted, false);
  assert.equal('halfDuplex' in persisted, false);
  assert.equal('vadThreshold' in persisted, false);
  assert.equal('provider' in persisted, false);
  assert.equal('audioHost' in persisted, false);
});

test('sparse save persists only non-default overrides and reset to defaults writes {} cleanly', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-sparse-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.json');

  await Effect.runPromise(saveVoiceSettings({
    ...defaultPreferences(),
    voice: 'Charon',
    voiceInstructions: 'Speak concisely and calmly.',
  }, file));

  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    voice: 'Charon',
    voiceInstructions: 'Speak concisely and calmly.',
  });

  // Resetting to defaults removes overridden keys and leaves {}.
  await Effect.runPromise(saveVoiceSettings(defaultPreferences(), file));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});

  const reloaded = await Effect.runPromise(loadSettings(file));
  assert.deepEqual(reloaded.settings, DEFAULT_SETTINGS);

  // saveVoiceMode writes sparse override for live and removes mode for default duplex.
  await Effect.runPromise(saveVoiceMode('live', file));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { mode: 'live' });

  await Effect.runPromise(saveVoiceMode('duplex', file));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});
});

test('stale v1 liveInstructions guard ignores delegate_to_pi and [BACKEND] while preserving valid v2 prompts', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-v1-prompt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.json');

  const withDelegate = normalizeSettingsWithDiagnostics({
    liveInstructions: 'Call delegate_to_pi whenever the user asks to edit files.',
  });

  assert.equal(withDelegate.settings.liveInstructions, '');
  assert.ok(withDelegate.diagnostics.some(d => d.includes('legacy v1')));

  const withBackend = normalizeSettingsWithDiagnostics({
    liveInstructions: 'Summarize [BACKEND] progress messages briefly.',
  });

  assert.equal(withBackend.settings.liveInstructions, '');
  assert.ok(withBackend.diagnostics.some(d => d.includes('legacy v1')));

  const customV2Prompt = 'Be terse and always use pi_run and pi_wait for repo tasks.';
  const validV2 = normalizeSettingsWithDiagnostics({ liveInstructions: customV2Prompt });
  assert.equal(validV2.settings.liveInstructions, customV2Prompt);
  assert.equal(validV2.diagnostics.length, 0);

  // Loading a stale v1 prompt file and re-saving prunes liveInstructions from disk.
  fs.writeFileSync(file, JSON.stringify({
    voice: 'Charon',
    liveInstructions: 'Legacy prompt mentioning delegate_to_pi and [BACKEND].',
  }));

  const loaded = await Effect.runPromise(loadSettings(file));
  assert.equal(loaded.settings.liveInstructions, '');

  await Effect.runPromise(saveVoiceSettings({
    ...defaultPreferences(),
    voice: loaded.settings.voice,
    liveInstructions: loaded.settings.liveInstructions,
  }, file));

  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { voice: 'Charon' });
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
