import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import { Effect, Predicate } from 'effect';
import type { CarryoverMessage } from './context-carryover.ts';
import { VoiceError, atomic, requireValue, type Json } from './domain.ts';
import { isGeminiDuplexModel, type Provider } from './providers.ts';
import type { VoiceSettings } from './settings.ts';

export const MAX_PENDING_FRAMES = 32;

export const DELEGATE_TOOL_NAME = 'delegate_to_pi';

export interface VoiceToolDeclaration {
  readonly name: string;
  readonly description: string;
  readonly parameters: Json;
}

export const DELEGATE_TOOL: VoiceToolDeclaration = {
  name: DELEGATE_TOOL_NAME,
  description: 'Hand work to the Pi coding agent. Use for any action, file work, commands, or tasks that are not a self-contained spoken answer. Send summary and request together. Do not attach a transcript.',
  parameters: {
    type: 'object',
    properties: {
      summary: { type: 'string', description: 'A tiny label of the user intent for the collapsed row. Describe the actual request. Do not invent details.' },
      request: { type: 'string', description: 'A self-contained task brief: intent, agreed choices, constraints, corrections, and necessary context. Preserve exact names and paths. Do not include the raw transcript.' },
    },
    required: ['summary', 'request'],
  },
};

export type TurnDetectionSettings = Pick<VoiceSettings, 'vadThreshold' | 'vadSilenceDurationMs' | 'interruptResponse'>;

export interface VoiceSessionCapabilities {
  readonly fullDuplex: boolean;
  readonly midSessionText: boolean;
  readonly serverInterrupts: boolean;
  readonly customVad: boolean;
  readonly reconnectable: boolean;
  readonly usageTracking: boolean;
  readonly captureSampleRate: number;
  readonly maxPlayoutMs: number;
}

export function capabilitiesFor(provider: Provider, model: string): VoiceSessionCapabilities {
  if (provider === 'openai') {
    return {
      fullDuplex: false,
      midSessionText: true,
      serverInterrupts: true,
      customVad: true,
      reconnectable: false,
      usageTracking: false,
      captureSampleRate: 24_000,
      maxPlayoutMs: 500,
    };
  }

  const duplex = isGeminiDuplexModel(model);

  return {
    fullDuplex: duplex,
    midSessionText: !duplex,
    serverInterrupts: !duplex,
    customVad: !duplex,
    reconnectable: true,
    usageTracking: true,
    captureSampleRate: 16_000,
    maxPlayoutMs: duplex ? 250 : 500,
  };
}

export type VoiceSessionEvent =
  | { readonly type: 'ready'; readonly sessionId: string }
  | { readonly type: 'audio'; readonly pcm24k: Uint8Array }
  | { readonly type: 'audioDone' }
  | { readonly type: 'interrupted' }
  | { readonly type: 'speechStarted'; readonly itemId?: string }
  | { readonly type: 'speechStopped'; readonly itemId?: string }
  | {
    readonly type: 'transcript';
    readonly id: string;
    readonly source: 'user' | 'assistant';
    readonly delta: string;
    readonly text: string;
    readonly final: boolean;
  }
  | {
    readonly type: 'toolCall';
    readonly callId: string;
    readonly name: string;
    readonly args: Readonly<Record<string, unknown>>;
  }
  | {
    readonly type: 'status';
    readonly state?: string;
    readonly audioSeconds?: number;
    readonly videoSeconds?: number;
    readonly thinkingTokens?: number;
  }
  | { readonly type: 'reconnecting'; readonly sessionId: string }
  | { readonly type: 'error'; readonly message: string; readonly fatal: boolean }
  | { readonly type: 'closed'; readonly reason?: string };

export interface VoiceSessionStartOptions {
  readonly instructions: string;
  readonly voice: string;
  readonly model: string;
  readonly carryover?: readonly CarryoverMessage[];
  readonly tools?: readonly VoiceToolDeclaration[];
}

export interface VoiceSession {
  readonly kind: 'fake' | 'gemini-live' | 'openai-live';
  readonly capabilities: VoiceSessionCapabilities;
  readonly start: (options: VoiceSessionStartOptions) => Promise<void>;
  readonly sendAudio: (pcm: Uint8Array) => void;
  readonly sendToolResult: (callId: string, name: string, resultJson: Json, isError?: boolean) => void;
  readonly sendContextText?: (text: string) => void;
  readonly sendVideoFrame?: (jpegBase64: string) => void;
  readonly setMuted?: (muted: boolean) => void;
  readonly onEvent: (listener: (event: VoiceSessionEvent) => void) => () => void;
  readonly complete: () => Promise<void>;
  readonly disconnect: () => Promise<void>;
}

export interface FakeVoiceSession extends VoiceSession {
  readonly kind: 'fake';
  readonly sent: unknown[];
  readonly emit: (event: VoiceSessionEvent) => void;
}

export interface HeaderSocket {
  send(data: string): void;
  close(): void;
  on?(event: string, listener: (value?: unknown, extra?: unknown) => void): void;
  addEventListener?(event: string, listener: (event: { data?: unknown }) => void): void;
}

export type CreateSocket = (url: string, options: { readonly headers: Readonly<Record<string, string>> }) => HeaderSocket;

export interface PacerClock {
  readonly now: () => number;
  readonly setInterval: (callback: () => void, ms: number) => unknown;
  readonly clearInterval: (handle: unknown) => void;
}

export const defaultPacerClock: PacerClock = {
  now: () => Date.now(),
  setInterval: (callback, ms) => {
    const handle = setInterval(callback, ms);
    handle.unref?.();

    return handle;
  },
  clearInterval: handle => { clearInterval(handle as ReturnType<typeof setInterval>); },
};

export const loadWebSocket = Effect.fn('loadWebSocket')(function*() {
  const specifier = 'ws';

  const loaded = yield* Effect.tryPromise({
    try: () => import(specifier) as Promise<unknown>,
    catch: error => new VoiceError({ code: 'transport-missing', message: error instanceof Error ? error.message : 'Voice realtime transport needs the `ws` package.' }),
  });

  return yield* atomic(() => {
    const record = Predicate.isObject(loaded) ? loaded as { default?: unknown; WebSocket?: unknown } : {};
    const ctor = record.default ?? record.WebSocket;
    requireValue(Predicate.isFunction(ctor), 'Voice realtime transport needs the `ws` package.', 'transport-missing');

    return (url: string, options: { readonly headers: Readonly<Record<string, string>> }) => new (ctor as new (url: string, options: { headers: Readonly<Record<string, string>> }) => HeaderSocket)(url, options);
  });
});

export function bindSocket(socket: HeaderSocket, event: string, listener: (value: unknown, extra?: unknown) => void): void {
  if (socket.on) socket.on(event, listener);
  else socket.addEventListener?.(event, listener);
}

export function socketData(value: unknown): unknown {
  if (typeof value === 'string' || Buffer.isBuffer(value)) return value.toString();

  if (value && typeof value === 'object' && 'data' in value) return (value as { data: unknown }).data;

  return value;
}

export function transportErrorMessage(value: unknown): string {
  if (value instanceof Error) return value.message;

  if (Predicate.isObject(value)) {
    const record = value as { error?: unknown; message?: unknown };

    if (record.error instanceof Error && record.error.message.trim()) return record.error.message;

    if (Predicate.isString(record.message) && record.message.trim()) return record.message;
  }

  return 'voice transport error';
}

const DEFAULT_FAKE_CAPABILITIES: VoiceSessionCapabilities = {
  fullDuplex: false,
  midSessionText: true,
  serverInterrupts: true,
  customVad: true,
  reconnectable: false,
  usageTracking: false,
  captureSampleRate: 24_000,
  maxPlayoutMs: 500,
};

export function createFakeVoiceSession(capabilities?: Partial<VoiceSessionCapabilities>): FakeVoiceSession {
  const events = new EventEmitter();
  const sent: unknown[] = [];
  let closed = false;
  const resolved: VoiceSessionCapabilities = { ...DEFAULT_FAKE_CAPABILITIES, ...capabilities };

  const session: {
    kind: 'fake';
    capabilities: VoiceSessionCapabilities;
    sent: unknown[];
    start: FakeVoiceSession['start'];
    sendAudio: FakeVoiceSession['sendAudio'];
    sendToolResult: FakeVoiceSession['sendToolResult'];
    sendContextText?: (text: string) => void;
    sendVideoFrame?: (jpegBase64: string) => void;
    setMuted: (muted: boolean) => void;
    onEvent: FakeVoiceSession['onEvent'];
    emit: FakeVoiceSession['emit'];
    complete: FakeVoiceSession['complete'];
    disconnect: FakeVoiceSession['disconnect'];
  } = {
    kind: 'fake',
    capabilities: resolved,
    sent,
    async start(options) {
      closed = false;
      sent.push({ type: 'start', ...options });
      events.emit('event', { type: 'ready', sessionId: 'fake' } satisfies VoiceSessionEvent);
    },
    sendAudio(pcm) {
      sent.push({ type: 'audio', bytes: pcm.byteLength, audio: Buffer.from(pcm).toString('base64') });
    },
    sendToolResult(callId, name, resultJson, isError = false) {
      sent.push({ type: 'toolResult', callId, name, result: resultJson, isError });
    },
    setMuted(muted) {
      sent.push({ type: 'muted', muted });
    },
    onEvent(listener) {
      events.on('event', listener);

      return () => { events.off('event', listener); };
    },
    emit(event) {
      if (!closed) events.emit('event', event);
    },
    async complete() {
      if (closed) return;
      closed = true;
      sent.push({ type: 'complete' });
      events.emit('event', { type: 'closed' } satisfies VoiceSessionEvent);
      events.removeAllListeners();
    },
    async disconnect() {
      if (closed) return;
      closed = true;
      sent.push({ type: 'disconnect' });
      events.emit('event', { type: 'closed' } satisfies VoiceSessionEvent);
      events.removeAllListeners();
    },
  };

  if (resolved.midSessionText) {
    session.sendContextText = (text: string) => { sent.push({ type: 'contextText', text }); };
  }

  if (resolved.fullDuplex) {
    session.sendVideoFrame = (jpegBase64: string) => { sent.push({ type: 'videoFrame', bytes: jpegBase64.length }); };
  }

  return session;
}

export const acquireFakeVoiceSession = Effect.fnUntraced(function*(capabilities?: Partial<VoiceSessionCapabilities>) {
  const session = createFakeVoiceSession(capabilities);
  yield* Effect.acquireRelease(Effect.succeed(session), resource => Effect.promise(() => resource.complete()));

  return session;
});
