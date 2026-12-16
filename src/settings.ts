import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Effect, Option, Result, Schema } from 'effect';
import { ECHO_GUARD_MODES, VoiceError, atomic, decodeJson, requireValue, type EchoGuardMode, type Json } from './domain.ts';
import { SAMPLE_RATE, commandSampleRate } from './media.ts';
import { DUPLEX_STYLES, storedLiveInstructions } from './prompt.ts';
import { PROVIDERS, PROVIDER_PROFILES, defaultProvider, knownVoice, modelFor, providerWsUrl, voiceFor, type Provider } from './providers.ts';

export const DEFAULT_SETTINGS_PATH = join(homedir(), '.config/pi-voice/settings.json');

export const DEFAULT_WS_URL = PROVIDER_PROFILES.openai.wsUrl;

export const PROVIDER_CHOICES = ['auto', ...PROVIDERS] as const;

export const ProviderSetting = Schema.Literals(PROVIDER_CHOICES);

export type ProviderSetting = typeof ProviderSetting.Type;

export const DEFAULT_REALTIME_VOICE = PROVIDER_PROFILES.openai.defaultVoice;

export { OPENAI_VOICES as REALTIME_VOICES } from './providers.ts';

export const AUDIO_HOSTS = ['auto', 'helper', 'sox'] as const;

export const AudioHostChoice = Schema.Literals(AUDIO_HOSTS);

export const EchoGuardChoice = Schema.Literals(ECHO_GUARD_MODES);

export const THINKING_LEVELS = ['low', 'medium', 'high'] as const;

export const ThinkingLevelChoice = Schema.Literals(THINKING_LEVELS);

export type ThinkingLevel = typeof ThinkingLevelChoice.Type;

export const DuplexStyleChoice = Schema.Literals(DUPLEX_STYLES);

// ctrl+m is the Enter byte (\r) in terminals, so it must never be the default.
export const DEFAULT_MUTE_SHORTCUT = 'alt+m';

export const VoiceSettings = Schema.Struct({
  provider: ProviderSetting,
  /** Empty means the provider's default model. */
  model: Schema.String,
  voice: Schema.String,
  liveInstructions: Schema.String,
  voiceInstructions: Schema.String,
  wsUrl: Schema.String,
  sampleRate: Schema.Number,
  vadThreshold: Schema.Number,
  vadSilenceDurationMs: Schema.Number,
  interruptResponse: Schema.Boolean,
  echoGuard: EchoGuardChoice,
  thinkingLevel: ThinkingLevelChoice,
  googleSearch: Schema.Boolean,
  duplexStyle: DuplexStyleChoice,
  playbackPaddingMs: Schema.Number,
  showBackendMessages: Schema.Boolean,
  showStatusLine: Schema.Boolean,
  audioHost: AudioHostChoice,
  muteShortcut: Schema.String,
  showStrip: Schema.Boolean,
  captureCommand: Schema.NullOr(Schema.Array(Schema.String)),
  playbackCommand: Schema.NullOr(Schema.Array(Schema.String)),
});

export type VoiceSettings = typeof VoiceSettings.Type;

export const DEFAULT_SETTINGS: VoiceSettings = {
  provider: 'auto',
  model: '',
  voice: '',
  liveInstructions: '',
  voiceInstructions: '',
  wsUrl: '',
  sampleRate: SAMPLE_RATE,
  vadThreshold: 0.7,
  vadSilenceDurationMs: 700,
  interruptResponse: true,
  echoGuard: 'auto',
  thinkingLevel: 'medium',
  googleSearch: false,
  duplexStyle: 'balanced',
  playbackPaddingMs: 150,
  showBackendMessages: false,
  showStatusLine: true,
  audioHost: 'auto',
  muteShortcut: DEFAULT_MUTE_SHORTCUT,
  showStrip: true,
  captureCommand: null,
  playbackCommand: null,
};

const FileSettings = Schema.Struct({
  provider: Schema.optionalKey(Schema.Unknown),
  model: Schema.optionalKey(Schema.String),
  voice: Schema.optionalKey(Schema.String),
  liveInstructions: Schema.optionalKey(Schema.String),
  voiceInstructions: Schema.optionalKey(Schema.String),
  wsUrl: Schema.optionalKey(Schema.String),
  sampleRate: Schema.optionalKey(Schema.Number),
  vadThreshold: Schema.optionalKey(Schema.Unknown),
  vadSilenceDurationMs: Schema.optionalKey(Schema.Unknown),
  interruptResponse: Schema.optionalKey(Schema.Unknown),
  echoGuard: Schema.optionalKey(Schema.Unknown),
  halfDuplex: Schema.optionalKey(Schema.Unknown),
  thinkingLevel: Schema.optionalKey(Schema.Unknown),
  googleSearch: Schema.optionalKey(Schema.Unknown),
  duplexStyle: Schema.optionalKey(Schema.Unknown),
  playbackPaddingMs: Schema.optionalKey(Schema.Unknown),
  showBackendMessages: Schema.optionalKey(Schema.Unknown),
  showStatusLine: Schema.optionalKey(Schema.Unknown),
  audioHost: Schema.optionalKey(Schema.Unknown),
  muteShortcut: Schema.optionalKey(Schema.Unknown),
  showStrip: Schema.optionalKey(Schema.Unknown),
  captureCommand: Schema.optionalKey(Schema.Array(Schema.String)),
  playbackCommand: Schema.optionalKey(Schema.Array(Schema.String)),
});

// Local tuning ranges: threshold is a fraction; pauses are at most two seconds.
export const VadThreshold = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

export const VadSilence = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2000 }));

export const PlaybackPadding = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2000 }));

export function parseBoundedNumber(raw: string, schema: typeof VadThreshold | typeof VadSilence | typeof PlaybackPadding): Option.Option<number> {
  const trimmed = raw.trim();

  if (!trimmed || !/^-?\d+(\.\d+)?$/.test(trimmed)) return Option.none();

  return Schema.decodeUnknownOption(schema)(Number(trimmed));
}

const MuteShortcut = Schema.String.check(Schema.isNonEmpty());

function audioControls(value: typeof FileSettings.Type) {
  const diagnostics: string[] = [];

  function read<A>(name: string, raw: unknown, schema: Schema.ConstraintDecoder<A>, fallback: A): A {
    if (raw === undefined) return fallback;
    const decoded = Schema.decodeUnknownOption(schema)(raw);

    if (Option.isSome(decoded)) return decoded.value;
    diagnostics.push(`Invalid voice ${name}; using ${String(fallback)}.`);

    return fallback;
  }

  function readEchoGuard(): EchoGuardMode {
    if (value.echoGuard !== undefined) return read('echoGuard', value.echoGuard, EchoGuardChoice, DEFAULT_SETTINGS.echoGuard);

    // Backwards compat: honor legacy `halfDuplex: false`, but ignore stale `halfDuplex: true`
    // written by older settings panels so AEC hosts run in true full-duplex mode by default.
    if (value.halfDuplex !== undefined) {
      const legacy = Schema.decodeUnknownOption(Schema.Boolean)(value.halfDuplex);

      if (Option.isSome(legacy)) return legacy.value ? 'auto' : 'off';
      diagnostics.push('Invalid voice halfDuplex; using auto.');
    }

    return DEFAULT_SETTINGS.echoGuard;
  }

  return {
    settings: {
      vadThreshold: read('vadThreshold', value.vadThreshold, VadThreshold, DEFAULT_SETTINGS.vadThreshold),
      vadSilenceDurationMs: read('vadSilenceDurationMs', value.vadSilenceDurationMs, VadSilence, DEFAULT_SETTINGS.vadSilenceDurationMs),
      interruptResponse: read('interruptResponse', value.interruptResponse, Schema.Boolean, DEFAULT_SETTINGS.interruptResponse),
      echoGuard: readEchoGuard(),
      thinkingLevel: read('thinkingLevel', value.thinkingLevel, ThinkingLevelChoice, DEFAULT_SETTINGS.thinkingLevel),
      googleSearch: read('googleSearch', value.googleSearch, Schema.Boolean, DEFAULT_SETTINGS.googleSearch),
      duplexStyle: read('duplexStyle', value.duplexStyle, DuplexStyleChoice, DEFAULT_SETTINGS.duplexStyle),
      playbackPaddingMs: read('playbackPaddingMs', value.playbackPaddingMs, PlaybackPadding, DEFAULT_SETTINGS.playbackPaddingMs),
      showBackendMessages: read('showBackendMessages', value.showBackendMessages, Schema.Boolean, DEFAULT_SETTINGS.showBackendMessages),
      showStatusLine: read('showStatusLine', value.showStatusLine, Schema.Boolean, DEFAULT_SETTINGS.showStatusLine),
      audioHost: read('audioHost', value.audioHost, AudioHostChoice, DEFAULT_SETTINGS.audioHost),
      muteShortcut: read('muteShortcut', value.muteShortcut, MuteShortcut, DEFAULT_SETTINGS.muteShortcut),
      showStrip: read('showStrip', value.showStrip, Schema.Boolean, DEFAULT_SETTINGS.showStrip),
    },
    diagnostics,
  };
}

function providerSetting(raw: unknown): ProviderSetting {
  const decoded = Schema.decodeUnknownOption(ProviderSetting)(raw);

  return Option.isSome(decoded) ? decoded.value : DEFAULT_SETTINGS.provider;
}

function loopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

const PROVIDER_HOSTS = new Set(PROVIDERS.map(provider => PROVIDER_PROFILES[provider].wsHost));

/** Empty means the provider default. Only provider hosts (or loopback for tests and proxies) are accepted. */
export function canonicalizeWsUrl(raw: string): { url: string; diagnostics: string[] } {
  if (!raw.trim()) return { url: '', diagnostics: [] };

  try {
    const parsed = new URL(raw);

    if (parsed.searchParams.has('key')) return { url: '', diagnostics: ['Voice websocket URL must not carry an API key. Using the provider default.'] };

    if (parsed.protocol === 'wss:') {
      if (PROVIDER_HOSTS.has(parsed.hostname)) return { url: parsed.toString(), diagnostics: [] };

      return { url: '', diagnostics: [`Voice websocket host ${parsed.hostname} is not a known provider. Using the provider default.`] };
    }

    if (parsed.protocol === 'ws:' && loopback(parsed.hostname)) return { url: parsed.toString(), diagnostics: [] };

    return { url: '', diagnostics: ['Voice websocket URL must be wss:// (or ws:// on localhost). Using the provider default.'] };
  } catch {
    return { url: '', diagnostics: ['Voice websocket URL is invalid. Using the provider default.'] };
  }
}

export type ResolvedSession = {
  readonly provider: Provider;
  readonly model: string;
  readonly voice: string;
  readonly wsUrl: string;
  readonly notes: readonly string[];
};

/** Pick the provider, model, voice and endpoint for one session. `override` comes from `/voice start <provider>`. */
export function resolveSession(settings: Pick<VoiceSettings, 'provider' | 'model' | 'voice' | 'wsUrl'>, override?: Provider, env: Readonly<Record<string, string | undefined>> = process.env): ResolvedSession {
  const provider = override ?? (settings.provider === 'auto' ? defaultProvider(env) : settings.provider);
  const profile = PROVIDER_PROFILES[provider];
  const notes: string[] = [];
  const model = modelFor(provider, settings.model);

  if (model.foreign) notes.push(`Model ${settings.model} is not a ${profile.label} model. Using ${model.model}.`);

  if (model.migratedFrom) notes.push(`Model ${model.migratedFrom} is retired; using ${model.model}.`);
  const voice = settings.voice ? voiceFor(provider, settings.voice) : { voice: profile.defaultVoice, mapped: 'same' as const };

  if (voice.mapped !== 'same') notes.push(`Voice ${settings.voice} is not a ${profile.label} voice. Using ${voice.voice}.`);
  let wsUrl = providerWsUrl(provider, model.model);

  if (settings.wsUrl) {
    const host = new URL(settings.wsUrl).hostname;
    const matches = host === profile.wsHost || loopback(host);

    if (matches) wsUrl = settings.wsUrl;
    else notes.push(`Voice websocket ${host} does not serve ${profile.label}. Using ${profile.wsHost}.`);
  }

  return { provider, model: model.model, voice: voice.voice, wsUrl, notes };
}

export function canonicalizeSettings(input: VoiceSettings): { settings: VoiceSettings; diagnostics: string[] } {
  const diagnostics: string[] = [];
  const voice = !input.voice || knownVoice('openai', input.voice) || knownVoice('gemini', input.voice) ? input.voice : '';

  if (voice !== input.voice) diagnostics.push(`Voice "${input.voice}" is not a known OpenAI or Gemini voice. Using the provider default.`);
  const sampleRate = input.sampleRate === SAMPLE_RATE ? input.sampleRate : SAMPLE_RATE;

  if (sampleRate !== input.sampleRate) diagnostics.push(`Voice audio is 24 kHz only. Ignoring sampleRate ${input.sampleRate}.`);
  const ws = canonicalizeWsUrl(input.wsUrl);
  diagnostics.push(...ws.diagnostics);

  for (const [label, command] of [['capture', input.captureCommand], ['playback', input.playbackCommand]] as const) {
    const rate = commandSampleRate(command);
    const allowed = label === 'capture' ? rate === '16000' || rate === String(SAMPLE_RATE) : rate === String(SAMPLE_RATE);

    if (rate && !allowed) diagnostics.push(`Voice ${label} uses sample rate ${rate}; voice audio is ${SAMPLE_RATE} Hz.`);
  }

  return {
    settings: { ...input, voice, sampleRate, wsUrl: ws.url },
    diagnostics,
  };
}

export function normalizeSettings(raw: unknown): VoiceSettings {
  const parsed = Schema.decodeUnknownOption(FileSettings)(raw);
  const value = Option.isSome(parsed) ? parsed.value : {};
  const sampleRate = value.sampleRate !== undefined && Number.isFinite(value.sampleRate) && value.sampleRate > 0 ? value.sampleRate : DEFAULT_SETTINGS.sampleRate;

  return canonicalizeSettings({
    provider: providerSetting(value.provider),
    model: value.model?.trim() ?? DEFAULT_SETTINGS.model,
    voice: value.voice?.trim() ?? DEFAULT_SETTINGS.voice,
    liveInstructions: storedLiveInstructions(value.liveInstructions ?? DEFAULT_SETTINGS.liveInstructions),
    voiceInstructions: value.voiceInstructions?.trim() ?? DEFAULT_SETTINGS.voiceInstructions,
    wsUrl: value.wsUrl?.trim() ?? DEFAULT_SETTINGS.wsUrl,
    sampleRate,
    ...audioControls(value).settings,
    captureCommand: value.captureCommand ?? null,
    playbackCommand: value.playbackCommand ?? null,
  }).settings;
}

export function settingsDiagnostics(raw: unknown): string[] {
  const parsed = Schema.decodeUnknownOption(FileSettings)(raw);
  const value = Option.isSome(parsed) ? parsed.value : {};
  const sampleRate = value.sampleRate !== undefined && Number.isFinite(value.sampleRate) && value.sampleRate > 0 ? value.sampleRate : DEFAULT_SETTINGS.sampleRate;

  return canonicalizeSettings({
    provider: providerSetting(value.provider),
    model: value.model?.trim() ?? DEFAULT_SETTINGS.model,
    voice: value.voice?.trim() ?? DEFAULT_SETTINGS.voice,
    liveInstructions: storedLiveInstructions(value.liveInstructions ?? DEFAULT_SETTINGS.liveInstructions),
    voiceInstructions: value.voiceInstructions?.trim() ?? DEFAULT_SETTINGS.voiceInstructions,
    wsUrl: value.wsUrl?.trim() ?? DEFAULT_SETTINGS.wsUrl,
    sampleRate,
    ...audioControls(value).settings,
    captureCommand: value.captureCommand ?? null,
    playbackCommand: value.playbackCommand ?? null,
  }).diagnostics.concat(audioControls(value).diagnostics, value.provider === undefined || Option.isSome(Schema.decodeUnknownOption(ProviderSetting)(value.provider)) ? [] : ['Invalid voice provider; using auto.']);
}

export const LoadedSettings = Schema.Struct({
  path: Schema.String,
  loaded: Schema.Boolean,
  settings: VoiceSettings,
  diagnostics: Schema.Array(Schema.String),
});

export type LoadedSettings = typeof LoadedSettings.Type;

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

  return yield* atomic(() => {
    const json = decodeJson(Schema.Json, JSON.parse(text.success), 'Malformed voice settings JSON');
    const settings = normalizeSettings(json);

    return { path, loaded: true, settings, diagnostics: settingsDiagnostics(json) };
  }).pipe(Effect.catch((error: VoiceError) => Effect.succeed({
    path,
    loaded: false,
    settings: DEFAULT_SETTINGS,
    diagnostics: [`Failed to read voice settings: ${error.message}`],
  })));
});


/** Synchronous read of the mute shortcut. Pi shortcuts must register while the extension loads. */
export function readMuteShortcutSync(path = DEFAULT_SETTINGS_PATH): string {
  try {
    return normalizeSettings(JSON.parse(readFileSync(path, 'utf8'))).muteShortcut;
  } catch {
    return DEFAULT_SETTINGS.muteShortcut;
  }
}

const KnownVoice = Schema.String.check(Schema.makeFilter((voice: string) => !voice || knownVoice('openai', voice) || knownVoice('gemini', voice) || 'unknown voice'));

const VoicePreferences = Schema.Struct({
  provider: ProviderSetting,
  model: Schema.optionalKey(Schema.String),
  voice: KnownVoice,
  liveInstructions: Schema.String,
  voiceInstructions: Schema.String,
  vadThreshold: VadThreshold,
  vadSilenceDurationMs: VadSilence,
  interruptResponse: Schema.Boolean,
  echoGuard: EchoGuardChoice,
  thinkingLevel: Schema.optionalKey(ThinkingLevelChoice),
  googleSearch: Schema.optionalKey(Schema.Boolean),
  duplexStyle: Schema.optionalKey(DuplexStyleChoice),
  playbackPaddingMs: PlaybackPadding,
  showBackendMessages: Schema.Boolean,
  showStatusLine: Schema.Boolean,
  audioHost: AudioHostChoice,
  muteShortcut: MuteShortcut,
  showStrip: Schema.Boolean,
});

export type VoicePreferences = typeof VoicePreferences.Type;

// Merge a checked patch into the file, preserving capture/playback commands and other user-owned keys.
// Invalid files and credential-bearing files must not be rewritten or backed up.
const writeSettingsPatch = Effect.fn('writeSettingsPatch')(function*(patch: Record<string, Json>, path: string, removeKeys: readonly string[] = []) {
  yield* Effect.tryPromise({
    try: async () => {
      let current: Record<string, Json> = {};

      try {
        const info = await lstat(path);
        requireValue(info.isFile() && !info.isSymbolicLink(), 'Voice settings must be a regular file.', 'settings-write');
        const text = await readFile(path, 'utf8');
        let parsed: unknown;

        try { parsed = JSON.parse(text); }
        catch { throw new VoiceError({ code: 'settings-write', message: 'Voice settings contain invalid JSON; file left unchanged.' }); }

        current = decodeJson(Schema.Record(Schema.String, Schema.Json), parsed, 'Voice settings must be a JSON object; file left unchanged.');
        requireValue(!['apiKey', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'].some(key => key in current), 'Remove credentials from voice settings before saving preferences. Use the process environment.', 'settings-write');
      } catch (error) {
        const code = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.String }))(error);

        if (Option.isNone(code) || code.value.code !== 'ENOENT') throw error;
      }

      const merged: Record<string, Json> = { ...current, ...patch };

      for (const key of removeKeys) delete merged[key];

      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temporary = `${path}.${randomUUID()}.tmp`;

      try {
        await writeFile(temporary, JSON.stringify(merged, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
        await rename(temporary, path);
      } finally { await rm(temporary, { force: true }); }
    },
    catch: error => error instanceof VoiceError ? error : new VoiceError({ code: 'settings-write', message: 'Could not save voice preferences. Check settings file permissions.' }),
  });
});

export const saveVoicePreferences = Effect.fn('saveVoicePreferences')(function*(preferences: VoicePreferences, path = DEFAULT_SETTINGS_PATH) {
  const payload = {
    ...preferences,
    liveInstructions: storedLiveInstructions(preferences.liveInstructions),
    voiceInstructions: preferences.voiceInstructions.trim(),
  };

  if (preferences.model !== undefined) payload.model = preferences.model.trim();
  const checked = yield* atomic(() => decodeJson(VoicePreferences, payload, 'Invalid voice preferences'));

  yield* writeSettingsPatch(checked, path, ['halfDuplex']);
});

/** `/voice provider <name>`: persist only the provider. */
export const saveVoiceProvider = Effect.fn('saveVoiceProvider')(function*(provider: ProviderSetting, path = DEFAULT_SETTINGS_PATH) {
  const checked = yield* atomic(() => decodeJson(ProviderSetting, provider, 'Invalid voice provider'));

  yield* writeSettingsPatch({ provider: checked }, path);
});

/** `/voice model <id|default>`: persist only the model (`''` means provider default). */
export const saveVoiceModel = Effect.fn('saveVoiceModel')(function*(model: string, path = DEFAULT_SETTINGS_PATH) {
  const checked = yield* atomic(() => decodeJson(Schema.String, model.trim().replace(/^models\//, ''), 'Invalid voice model'));

  yield* writeSettingsPatch({ model: checked }, path);
});
