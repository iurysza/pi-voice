import { Schema } from 'effect';

export const PROVIDERS = ['openai', 'gemini'] as const;

export type Provider = typeof PROVIDERS[number];

export const ProviderChoice = Schema.Literals(PROVIDERS);

export const GEMINI_BIDI_WS_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

export const GEMINI_INTERACTIONS_WS_URL = 'wss://generativelanguage.googleapis.com/v1beta/interactions/live';

export type GeminiProtocol = 'bidi' | 'interactions';

export type ModelPreset = {
  readonly id: string;
  readonly label: string;
  readonly description: string;
};

export const OPENAI_MODELS: readonly ModelPreset[] = [
  { id: 'gpt-realtime-2.1', label: 'GPT Realtime 2.1', description: 'default OpenAI realtime model' },
  { id: 'gpt-realtime-2.1-mini', label: 'GPT Realtime 2.1 Mini', description: 'lower-cost OpenAI realtime model' },
];

export const GEMINI_MODELS: readonly ModelPreset[] = [
  { id: 'gemini-live-duplex-1', label: 'Gemini Live Duplex 1', description: 'full-duplex live voice (default, Interactions API)' },
  { id: 'gemini-live-1', label: 'Gemini Live 1', description: 'turn-based live voice (70+ languages, Bidi API)' },
  { id: 'gemini-4-live', label: 'Gemini 4 Live', description: 'previous-gen turn-based live voice (Bidi API)' },
];

export const OPENAI_VOICES = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse', 'marin', 'cedar'] as const;

// Presets for the picker. Settings files may name any of Gemini's prebuilt voices.
export const GEMINI_VOICES = ['Puck', 'Charon', 'Kore', 'Fenrir', 'Aoede', 'Zephyr', 'Fola'] as const;

export const GEMINI_ALL_VOICES = [
  'Zephyr', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Leda', 'Orus', 'Aoede', 'Fola', 'Callirrhoe', 'Autonoe', 'Enceladus', 'Iapetus', 'Umbriel', 'Algieba', 'Despina',
  'Erinome', 'Algenib', 'Rasalgethi', 'Laomedeia', 'Achernar', 'Alnilam', 'Schedar', 'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi', 'Vindemiatrix',
  'Sadachbia', 'Sadaltager', 'Sulafat',
] as const;

export type ProviderProfile = {
  readonly label: string;
  readonly defaultModel: string;
  readonly models: readonly ModelPreset[];
  readonly defaultVoice: string;
  readonly voices: readonly string[];
  readonly wsUrl: string;
  readonly wsHost: string;
  readonly envKey: string;
  /** PCM rate the provider expects on input. Media always captures at 24 kHz. */
  readonly inputRate: number;
};

export const PROVIDER_PROFILES: Readonly<Record<Provider, ProviderProfile>> = {
  openai: {
    label: 'OpenAI Realtime',
    defaultModel: 'gpt-realtime-2.1',
    models: OPENAI_MODELS,
    defaultVoice: 'marin',
    voices: OPENAI_VOICES,
    wsUrl: 'wss://api.openai.com/v1/realtime',
    wsHost: 'api.openai.com',
    envKey: 'OPENAI_API_KEY',
    inputRate: 24_000,
  },
  gemini: {
    label: 'Gemini Live',
    defaultModel: 'gemini-live-duplex-1',
    models: GEMINI_MODELS,
    defaultVoice: 'Aoede',
    voices: GEMINI_VOICES,
    wsUrl: GEMINI_INTERACTIONS_WS_URL,
    wsHost: 'generativelanguage.googleapis.com',
    envKey: 'GEMINI_API_KEY',
    inputRate: 16_000,
  },
};

/** Duplex models require the Live Interactions API; turn-based Gemini models default to BidiGenerateContent. */
export function geminiProtocol(model: string, wsUrl?: string): GeminiProtocol {
  if (wsUrl && /\/interactions\/live(?:$|\?)/i.test(wsUrl)) return 'interactions';
  const normalized = model.trim().replace(/^models\//, '');

  return /^gemini-live-duplex\b/i.test(normalized) ? 'interactions' : 'bidi';
}

export function isGeminiDuplexModel(model: string): boolean {
  return /^gemini-live-duplex\b/i.test(model.trim().replace(/^models\//, ''));
}

export function providerWsUrl(provider: Provider, model: string): string {
  if (provider === 'openai') return PROVIDER_PROFILES.openai.wsUrl;

  return geminiProtocol(model) === 'interactions' ? GEMINI_INTERACTIONS_WS_URL : GEMINI_BIDI_WS_URL;
}

export function isProvider(value: unknown): value is Provider {
  return value === 'openai' || value === 'gemini';
}

/** Default when settings do not name a provider: Gemini when its key is in the environment, else OpenAI. */
export function defaultProvider(env: Readonly<Record<string, string | undefined>> = process.env): Provider {
  return env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim() ? 'gemini' : 'openai';
}

export function providerKey(provider: Provider, env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  const value = provider === 'gemini' ? env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY : env.OPENAI_API_KEY;

  return value?.trim() ? value : undefined;
}

// Rough character match so a saved voice survives a provider switch.
const OPENAI_TO_GEMINI: Readonly<Record<string, string>> = {
  alloy: 'Kore', ash: 'Fenrir', ballad: 'Puck', coral: 'Aoede', echo: 'Charon', sage: 'Kore', shimmer: 'Zephyr', verse: 'Puck', marin: 'Aoede', cedar: 'Charon',
};

const GEMINI_TO_OPENAI: Readonly<Record<string, string>> = {
  Puck: 'verse', Charon: 'cedar', Kore: 'sage', Fenrir: 'ash', Aoede: 'marin', Zephyr: 'shimmer',
};

export function knownVoice(provider: Provider, voice: string): boolean {
  return provider === 'gemini' ? (GEMINI_ALL_VOICES as readonly string[]).includes(voice) : (OPENAI_VOICES as readonly string[]).includes(voice);
}

/** Voice to send to this provider. Foreign names map to a similar voice; unknown names fall back to the provider default. */
export function voiceFor(provider: Provider, voice: string): { readonly voice: string; readonly mapped: 'same' | 'foreign' | 'unknown' } {
  if (knownVoice(provider, voice)) return { voice, mapped: 'same' };
  const profile = PROVIDER_PROFILES[provider];
  const other: Provider = provider === 'gemini' ? 'openai' : 'gemini';

  if (knownVoice(other, voice)) {
    const table = provider === 'gemini' ? OPENAI_TO_GEMINI : GEMINI_TO_OPENAI;

    return { voice: table[voice] ?? profile.defaultVoice, mapped: 'foreign' };
  }

  return { voice: profile.defaultVoice, mapped: 'unknown' };
}

/** Model to request. A model that obviously belongs to the other provider falls back to this provider's default. */
export function modelFor(provider: Provider, model: string | undefined): { readonly model: string; readonly foreign: boolean } {
  const trimmed = model?.trim().replace(/^models\//, '') ?? '';
  const profile = PROVIDER_PROFILES[provider];

  if (!trimmed) return { model: profile.defaultModel, foreign: false };
  const gemini = /^gemini/i.test(trimmed);

  if (provider === 'gemini' ? !gemini : gemini) return { model: profile.defaultModel, foreign: true };

  return { model: trimmed, foreign: false };
}
