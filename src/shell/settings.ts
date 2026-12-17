import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Effect, Option, Redacted, Result, Schema } from 'effect';
import {
  GEMINI_INTERACTIONS_WS_URL,
  THINKING_LEVELS,
  normalizeModelId,
  type Json,
  type ThinkingLevel,
} from '../core/live-interactions.ts';
import { DUPLEX_STYLES, storedBasePrompt, type DuplexStyle } from '../core/prompt.ts';
import {
  DEFAULT_GEMINI_VOICE,
  VOICE_MODES,
  VoiceError,
  isKnownGeminiVoice,
  type VoiceMode,
} from '../core/session.ts';

export const DEFAULT_SETTINGS_PATH = join(homedir(), '.config/pi-voice/settings.json');

// ctrl+m is Enter (\r) in terminals, so it must never be the default.
export const DEFAULT_MUTE_SHORTCUT = 'alt+m';

export const VoiceModeChoice = Schema.Literals(VOICE_MODES);

export const ThinkingLevelChoice = Schema.Literals(THINKING_LEVELS);

export const DuplexStyleChoice = Schema.Literals(DUPLEX_STYLES);

export const IdleTimeoutMin = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 120 }));

const MuteShortcut = Schema.String.check(Schema.isNonEmpty());

const KnownGeminiVoice = Schema.String.check(
  Schema.makeFilter((voice: string) => !voice || isKnownGeminiVoice(voice) || 'unknown Gemini voice'),
);

export const VoiceSettings = Schema.Struct({
  mode: VoiceModeChoice,
  model: Schema.String,
  voice: Schema.String,
  thinkingLevel: ThinkingLevelChoice,
  duplexStyle: DuplexStyleChoice,
  googleSearch: Schema.Boolean,
  duplexIdleTimeoutMin: IdleTimeoutMin,
  inputDevice: Schema.String,
  outputDevice: Schema.String,
  liveInstructions: Schema.String,
  voiceInstructions: Schema.String,
  wsUrl: Schema.String,
  muteShortcut: Schema.String,
  showStrip: Schema.Boolean,
  showStatusLine: Schema.Boolean,
});

export type VoiceSettings = typeof VoiceSettings.Type;

export const DEFAULT_SETTINGS: VoiceSettings = {
  mode: 'duplex',
  model: '',
  voice: DEFAULT_GEMINI_VOICE,
  thinkingLevel: 'low',
  duplexStyle: 'balanced',
  googleSearch: false,
  duplexIdleTimeoutMin: 2,
  inputDevice: '',
  outputDevice: '',
  liveInstructions: '',
  voiceInstructions: '',
  wsUrl: '',
  muteShortcut: DEFAULT_MUTE_SHORTCUT,
  showStrip: true,
  showStatusLine: true,
};

const FileSettings = Schema.Struct({
  mode: Schema.optionalKey(Schema.Unknown),
  model: Schema.optionalKey(Schema.String),
  voice: Schema.optionalKey(Schema.String),
  thinkingLevel: Schema.optionalKey(Schema.Unknown),
  duplexStyle: Schema.optionalKey(Schema.Unknown),
  googleSearch: Schema.optionalKey(Schema.Unknown),
  duplexIdleTimeoutMin: Schema.optionalKey(Schema.Unknown),
  inputDevice: Schema.optionalKey(Schema.String),
  outputDevice: Schema.optionalKey(Schema.String),
  liveInstructions: Schema.optionalKey(Schema.String),
  voiceInstructions: Schema.optionalKey(Schema.String),
  wsUrl: Schema.optionalKey(Schema.String),
  muteShortcut: Schema.optionalKey(Schema.Unknown),
  showStrip: Schema.optionalKey(Schema.Unknown),
  showStatusLine: Schema.optionalKey(Schema.Unknown),
});

const LEGACY_KEYS_TO_PRUNE: readonly string[] = [
  'provider',
  'halfDuplex',
  'echoGuard',
  'vadThreshold',
  'vadSilenceDurationMs',
  'interruptResponse',
  'playbackPaddingMs',
  'audioHost',
  'sampleRate',
  'captureCommand',
  'playbackCommand',
  'showBackendMessages',
];

const OPENAI_TO_GEMINI_VOICE: Readonly<Record<string, string>> = {
  alloy: 'Kore',
  ash: 'Fenrir',
  ballad: 'Puck',
  coral: 'Aoede',
  echo: 'Charon',
  sage: 'Kore',
  shimmer: 'Zephyr',
  verse: 'Puck',
  marin: 'Aoede',
  cedar: 'Charon',
};

const CREDENTIAL_KEYS = ['apiKey', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'] as const;

const LEGACY_V1_PROMPT_PATTERN = /delegate_to_pi|\[BACKEND\]/i;

const SAVEABLE_PREFERENCE_KEYS: readonly (keyof SaveablePreferences)[] = [
  'mode',
  'model',
  'voice',
  'thinkingLevel',
  'duplexStyle',
  'googleSearch',
  'duplexIdleTimeoutMin',
  'inputDevice',
  'outputDevice',
  'liveInstructions',
  'voiceInstructions',
  'muteShortcut',
  'showStrip',
  'showStatusLine',
];

const GEMINI_WS_HOST = new URL(GEMINI_INTERACTIONS_WS_URL).hostname;

function loopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

export function readGeminiApiKey(env: Readonly<Record<string, string | undefined>> = process.env): Redacted.Redacted<string> | undefined {
  const value = env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim();

  return value ? Redacted.make(value) : undefined;
}

export function canonicalizeWsUrl(raw: string): { readonly url: string; readonly diagnostics: readonly string[] } {
  const trimmed = raw.trim();

  if (!trimmed) return { url: '', diagnostics: [] };

  try {
    const parsed = new URL(trimmed);

    if (parsed.searchParams.has('key')) {
      return { url: '', diagnostics: ['Voice websocket URL must not carry an API key. Using the default Gemini endpoint.'] };
    }

    if (parsed.protocol === 'wss:' && parsed.hostname === GEMINI_WS_HOST) {
      return { url: parsed.toString(), diagnostics: [] };
    }

    if (parsed.protocol === 'ws:' && loopback(parsed.hostname)) {
      return { url: parsed.toString(), diagnostics: [] };
    }

    return { url: '', diagnostics: ['Voice websocket URL must target Gemini Live (or ws://localhost). Using default.'] };
  } catch {
    return { url: '', diagnostics: ['Voice websocket URL is invalid. Using default.'] };
  }
}

export function resolveWsUrl(settings: Pick<VoiceSettings, 'wsUrl'>): string {
  return settings.wsUrl.trim() || GEMINI_INTERACTIONS_WS_URL;
}

export function parseIdleTimeoutMin(raw: string): Option.Option<number> {
  const trimmed = raw.trim();

  if (!trimmed || !/^\d+$/.test(trimmed)) return Option.none();

  return Schema.decodeUnknownOption(IdleTimeoutMin)(Number(trimmed));
}

function migrateVoice(raw: string | undefined, diagnostics: string[]): string {
  const trimmed = raw?.trim() ?? '';

  if (!trimmed) return DEFAULT_GEMINI_VOICE;

  if (isKnownGeminiVoice(trimmed)) return trimmed;

  const mapped = OPENAI_TO_GEMINI_VOICE[trimmed.toLowerCase()];

  if (mapped) {
    diagnostics.push(`Migrated legacy voice "${trimmed}" to Gemini voice "${mapped}".`);

    return mapped;
  }

  diagnostics.push(`Unknown voice "${trimmed}"; using ${DEFAULT_GEMINI_VOICE}.`);

  return DEFAULT_GEMINI_VOICE;
}

function migrateModeAndModel(
  rawMode: unknown,
  rawModel: string | undefined,
  diagnostics: string[],
): { readonly mode: VoiceMode; readonly model: string } {
  const cleanedModel = rawModel ? normalizeModelId(rawModel) : '';
  const decodedMode = Schema.decodeUnknownOption(VoiceModeChoice)(rawMode);

  if (Option.isSome(decodedMode)) {
    const keepModel = cleanedModel && /^gemini-live/i.test(cleanedModel) ? cleanedModel : '';

    return { mode: decodedMode.value, model: keepModel };
  }

  if (rawMode !== undefined) diagnostics.push('Invalid voice mode; using duplex.');

  if (/^gemini-live-1\b/i.test(cleanedModel) || /^gemini-4-live$/i.test(cleanedModel)) {
    return { mode: 'live', model: '' };
  }

  if (/^gemini-live-duplex\b/i.test(cleanedModel)) {
    return { mode: 'duplex', model: '' };
  }

  return { mode: DEFAULT_SETTINGS.mode, model: '' };
}

function migrateBasePrompt(raw: string | undefined, diagnostics: string[]): string {
  const trimmed = raw?.trim() ?? '';

  if (!trimmed) return '';

  if (LEGACY_V1_PROMPT_PATTERN.test(trimmed)) {
    diagnostics.push('Ignored legacy v1 liveInstructions; using the default v2 peer prompt.');

    return '';
  }

  return storedBasePrompt(trimmed);
}

function readField<A>(
  name: string,
  raw: unknown,
  schema: Schema.ConstraintDecoder<A>,
  fallback: A,
  diagnostics: string[],
): A {
  if (raw === undefined) return fallback;
  const decoded = Schema.decodeUnknownOption(schema)(raw);

  if (Option.isSome(decoded)) return decoded.value;
  diagnostics.push(`Invalid voice ${name}; using ${String(fallback)}.`);

  return fallback;
}

export function normalizeSettingsWithDiagnostics(raw: unknown): {
  readonly settings: VoiceSettings;
  readonly diagnostics: readonly string[];
} {
  const diagnostics: string[] = [];
  const parsed = Schema.decodeUnknownOption(FileSettings)(raw);
  const value = Option.isSome(parsed) ? parsed.value : {};
  const { mode, model } = migrateModeAndModel(value.mode, value.model, diagnostics);
  const voice = migrateVoice(value.voice, diagnostics);
  const ws = canonicalizeWsUrl(value.wsUrl ?? '');
  diagnostics.push(...ws.diagnostics);

  const settings: VoiceSettings = {
    mode,
    model,
    voice,
    thinkingLevel: readField('thinkingLevel', value.thinkingLevel, ThinkingLevelChoice, DEFAULT_SETTINGS.thinkingLevel, diagnostics),
    duplexStyle: readField('duplexStyle', value.duplexStyle, DuplexStyleChoice, DEFAULT_SETTINGS.duplexStyle, diagnostics),
    googleSearch: readField('googleSearch', value.googleSearch, Schema.Boolean, DEFAULT_SETTINGS.googleSearch, diagnostics),
    duplexIdleTimeoutMin: readField('duplexIdleTimeoutMin', value.duplexIdleTimeoutMin, IdleTimeoutMin, DEFAULT_SETTINGS.duplexIdleTimeoutMin, diagnostics),
    inputDevice: value.inputDevice?.trim() ?? DEFAULT_SETTINGS.inputDevice,
    outputDevice: value.outputDevice?.trim() ?? DEFAULT_SETTINGS.outputDevice,
    liveInstructions: migrateBasePrompt(value.liveInstructions, diagnostics),
    voiceInstructions: value.voiceInstructions?.trim() ?? DEFAULT_SETTINGS.voiceInstructions,
    wsUrl: ws.url,
    muteShortcut: readField('muteShortcut', value.muteShortcut, MuteShortcut, DEFAULT_SETTINGS.muteShortcut, diagnostics),
    showStrip: readField('showStrip', value.showStrip, Schema.Boolean, DEFAULT_SETTINGS.showStrip, diagnostics),
    showStatusLine: readField('showStatusLine', value.showStatusLine, Schema.Boolean, DEFAULT_SETTINGS.showStatusLine, diagnostics),
  };

  return { settings, diagnostics };
}

export function normalizeSettings(raw: unknown): VoiceSettings {
  return normalizeSettingsWithDiagnostics(raw).settings;
}

export interface LoadedSettings {
  readonly path: string;
  readonly loaded: boolean;
  readonly settings: VoiceSettings;
  readonly diagnostics: readonly string[];
}

export const loadSettings = Effect.fn('loadSettings')(function*(path = DEFAULT_SETTINGS_PATH): Effect.fn.Return<LoadedSettings, VoiceError> {
  const text = yield* Effect.tryPromise({
    try: () => readFile(path, 'utf8'),
    catch: error => error,
  }).pipe(Effect.result);

  if (Result.isFailure(text)) {
    const code = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.String }))(text.failure);

    if (Option.isSome(code) && code.value.code === 'ENOENT') {
      return { path, loaded: false, settings: DEFAULT_SETTINGS, diagnostics: [] };
    }

    const message = text.failure instanceof Error ? text.failure.message : 'unknown settings error';

    return { path, loaded: false, settings: DEFAULT_SETTINGS, diagnostics: [`Failed to read voice settings: ${message}`] };
  }

  try {
    const parsed = JSON.parse(text.success);
    const result = normalizeSettingsWithDiagnostics(parsed);

    return { path, loaded: true, settings: result.settings, diagnostics: result.diagnostics };
  } catch {
    return {
      path,
      loaded: false,
      settings: DEFAULT_SETTINGS,
      diagnostics: ['Failed to read voice settings: Malformed JSON.'],
    };
  }
});

/** Synchronous read of the mute shortcut during Pi extension registration. */
export function readMuteShortcutSync(path = DEFAULT_SETTINGS_PATH): string {
  try {
    return normalizeSettings(JSON.parse(readFileSync(path, 'utf8'))).muteShortcut;
  } catch {
    return DEFAULT_SETTINGS.muteShortcut;
  }
}

const SaveablePreferences = Schema.Struct({
  mode: VoiceModeChoice,
  model: Schema.String,
  voice: KnownGeminiVoice,
  thinkingLevel: ThinkingLevelChoice,
  duplexStyle: DuplexStyleChoice,
  googleSearch: Schema.Boolean,
  duplexIdleTimeoutMin: IdleTimeoutMin,
  inputDevice: Schema.String,
  outputDevice: Schema.String,
  liveInstructions: Schema.String,
  voiceInstructions: Schema.String,
  muteShortcut: MuteShortcut,
  showStrip: Schema.Boolean,
  showStatusLine: Schema.Boolean,
});

export type SaveablePreferences = typeof SaveablePreferences.Type;

function decodeChecked<S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  value: unknown,
  label: string,
): S['Type'] {
  try {
    return Schema.decodeUnknownSync(schema)(value);
  } catch {
    throw new VoiceError({ code: 'invalid-request', message: label });
  }
}

const writeSettingsPatch = Effect.fn('writeSettingsPatch')(function*(
  patch: Record<string, Json>,
  path: string,
  removeKeys: readonly string[] = LEGACY_KEYS_TO_PRUNE,
) {
  yield* Effect.tryPromise({
    try: async () => {
      let current: Record<string, Json> = {};

      try {
        const info = await lstat(path);

        if (!info.isFile() || info.isSymbolicLink()) {
          throw new VoiceError({ code: 'settings-write', message: 'Voice settings must be a regular file.' });
        }

        const text = await readFile(path, 'utf8');
        let parsed: unknown;

        try {
          parsed = JSON.parse(text);
        } catch {
          throw new VoiceError({ code: 'settings-write', message: 'Voice settings contain invalid JSON; file left unchanged.' });
        }

        current = decodeChecked(Schema.Record(Schema.String, Schema.Json), parsed, 'Voice settings must be a JSON object; file left unchanged.');

        if (CREDENTIAL_KEYS.some(key => key in current)) {
          throw new VoiceError({
            code: 'settings-write',
            message: 'Remove credentials from voice settings before saving preferences. Use the process environment.',
          });
        }
      } catch (error) {
        const code = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.String }))(error);

        if (Option.isNone(code) || code.value.code !== 'ENOENT') throw error;
      }

      const merged: Record<string, Json> = { ...current, ...patch };

      for (const key of removeKeys) delete merged[key];

      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temporary = `${path}.${randomUUID()}.tmp`;

      try {
        await writeFile(temporary, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }
    },
    catch: error => error instanceof VoiceError
      ? error
      : new VoiceError({ code: 'settings-write', message: 'Could not save voice preferences. Check settings file permissions.' }),
  });
});

function buildSparsePatch(preferences: SaveablePreferences): {
  readonly set: Record<string, Json>;
  readonly remove: readonly string[];
} {
  const set: Record<string, Json> = {};
  const remove: string[] = [...LEGACY_KEYS_TO_PRUNE];

  for (const key of SAVEABLE_PREFERENCE_KEYS) {
    const value = preferences[key];

    if (value !== DEFAULT_SETTINGS[key]) {
      set[key] = value;
    } else {
      remove.push(key);
    }
  }

  return { set, remove };
}

export const saveVoiceSettings = Effect.fn('saveVoiceSettings')(function*(
  preferences: SaveablePreferences,
  path = DEFAULT_SETTINGS_PATH,
) {
  const payload = {
    ...preferences,
    model: normalizeModelId(preferences.model),
    voice: preferences.voice.trim() || DEFAULT_GEMINI_VOICE,
    liveInstructions: storedBasePrompt(preferences.liveInstructions),
    voiceInstructions: preferences.voiceInstructions.trim(),
    inputDevice: preferences.inputDevice.trim(),
    outputDevice: preferences.outputDevice.trim(),
    muteShortcut: preferences.muteShortcut.trim(),
  };

  const checked = decodeChecked(SaveablePreferences, payload, 'Invalid voice preferences.');
  const { set, remove } = buildSparsePatch(checked);
  yield* writeSettingsPatch(set, path, remove);
});

export const saveVoiceMode = Effect.fn('saveVoiceMode')(function*(
  mode: VoiceMode,
  path = DEFAULT_SETTINGS_PATH,
) {
  const checked = decodeChecked(VoiceModeChoice, mode, 'Invalid voice mode.');

  if (checked === DEFAULT_SETTINGS.mode) {
    yield* writeSettingsPatch({}, path, [...LEGACY_KEYS_TO_PRUNE, 'mode', 'model']);
  } else {
    yield* writeSettingsPatch({ mode: checked }, path, [...LEGACY_KEYS_TO_PRUNE, 'model']);
  }
});

export type { DuplexStyle, ThinkingLevel, VoiceMode };
