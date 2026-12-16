import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import { Effect, Predicate, Redacted } from 'effect';
import { atomic, requireValue } from './domain.ts';
import {
  Downsampler,
  GEMINI_INPUT_RATE,
  GEMINI_INTERACTIONS_KEEPALIVE_MS,
  GEMINI_INTERACTIONS_SILENCE_BYTES,
  GeminiDecoder,
  GeminiInteractionsDecoder,
  geminiAudio,
  geminiCloseMessage,
  geminiInteractionsAudio,
  geminiInteractionsComplete,
  geminiInteractionsCreate,
  geminiInteractionsText,
  geminiInteractionsToolResponse,
  geminiSetup,
  geminiText,
  geminiToolResponse,
  isGeminiAudio,
  isGeminiInteractionsAudio,
} from './gemini.ts';
import { SAMPLE_RATE } from './media.ts';
import type { Inbound, TurnDetectionSettings } from './protocol.ts';
import { geminiProtocol, isGeminiDuplexModel } from './providers.ts';
import { MAX_PENDING_FRAMES, PredicateStringData, bind, loadWebSocket, transportErrorMessage, type CreateSocket, type Transport } from './transport.ts';

export type GeminiTransportOptions = {
  readonly apiKey: Redacted.Redacted<string>;
  readonly model: string;
  readonly voice: string;
  readonly instructions: string;
  readonly wsUrl: string;
  readonly turnDetection?: TurnDetectionSettings;
  readonly createSocket: CreateSocket;
  /** Override Duplex 1 silence keepalive interval (ms). 0 disables the timer. */
  readonly keepaliveMs?: number;
};

const SILENCE_KEEPALIVE_PAYLOAD = JSON.stringify(geminiInteractionsAudio(Buffer.alloc(GEMINI_INTERACTIONS_SILENCE_BYTES)));

function closeDetails(code: unknown, reason: unknown): { code?: number; reason?: string } {
  if (Predicate.isObject(code) && !Buffer.isBuffer(code)) {
    const record = code as { code?: unknown; reason?: unknown };

    return closeDetails(record.code, record.reason);
  }

  const out: { code?: number; reason?: string } = {};

  if (Predicate.isNumber(code)) out.code = code;

  if (Buffer.isBuffer(reason) || Predicate.isString(reason)) out.reason = reason.toString();

  return out;
}

/**
 * Gemini Live transport for both `BidiGenerateContent` (`gemini-live-1`, `gemini-4-live`)
 * and `Live Interactions` (`gemini-live-duplex-1`).
 * The key travels in the `x-goog-api-key` header, never in the URL.
 * Frames wait until `setupComplete` / `interaction.created`.
 */
export function createGeminiTransport(options: GeminiTransportOptions): Transport {
  const protocol = geminiProtocol(options.model, options.wsUrl);
  const interactions = protocol === 'interactions';
  const duplex = isGeminiDuplexModel(options.model);
  const keepaliveMs = options.keepaliveMs ?? GEMINI_INTERACTIONS_KEEPALIVE_MS;
  const socket = options.createSocket(options.wsUrl, { headers: { 'x-goog-api-key': Redacted.value(options.apiKey) } });
  const events = new EventEmitter();
  const decoder = interactions ? new GeminiInteractionsDecoder({ gateSilence: duplex }) : new GeminiDecoder();
  const isAudioPayload = interactions ? isGeminiInteractionsAudio : isGeminiAudio;
  const downsample = new Downsampler(SAMPLE_RATE, GEMINI_INPUT_RATE);
  let opened = false;
  let ready = false;
  let closed = false;
  let setup: string | undefined;
  let lastAudioSentAt = 0;
  let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
  const pending: string[] = [];

  function stopKeepalive() {
    if (keepaliveTimer !== undefined) clearInterval(keepaliveTimer);
    keepaliveTimer = undefined;
  }

  function startKeepalive() {
    if (!interactions || !duplex || keepaliveMs <= 0 || keepaliveTimer !== undefined || closed) return;
    keepaliveTimer = setInterval(() => {
      if (!ready || closed) return;
      const now = Date.now();

      if (now - lastAudioSentAt < keepaliveMs) return;
      lastAudioSentAt = now;
      write(SILENCE_KEEPALIVE_PAYLOAD);
    }, keepaliveMs);
    keepaliveTimer.unref?.();
  }

  function write(payload: string) {
    try { socket.send(payload); } catch { /* socket closing; the close event reports it */ }
  }

  function send(message: unknown) {
    const payload = JSON.stringify(message);

    if (ready) {
      if (isAudioPayload(payload)) lastAudioSentAt = Date.now();
      write(payload);

      return;
    }

    if (isAudioPayload(payload) && pending.filter(isAudioPayload).length >= MAX_PENDING_FRAMES) {
      pending.splice(pending.findIndex(isAudioPayload), 1);
    }

    pending.push(payload);
  }

  function sendSetup() {
    if (!opened || !setup) return;
    write(setup);
    setup = undefined;
  }

  bind(socket, 'open', () => {
    opened = true;
    sendSetup();
  });
  bind(socket, 'message', value => {
    for (const event of decoder.decode(PredicateStringData(value))) {
      if (event.type === 'session_ready' && !ready) {
        ready = true;
        const flushed = pending.splice(0);

        for (const payload of flushed) {
          if (isAudioPayload(payload)) lastAudioSentAt = Date.now();
          write(payload);
        }

        startKeepalive();
      }

      events.emit('event', event);
    }
  });
  bind(socket, 'close', (code, reason) => {
    stopKeepalive();
    const details = closeDetails(code, reason);
    const message = geminiCloseMessage(details.code, details.reason);

    // Before setupComplete / interaction.created a close is a refused session, so surface it as an error.
    if (message && !ready) events.emit('event', { type: 'error', message, fatal: true } satisfies Inbound);
    events.emit('event', message && ready ? { type: 'closed', reason: message } satisfies Inbound : { type: 'closed' } satisfies Inbound);
  });
  bind(socket, 'error', value => {
    stopKeepalive();
    const raw = transportErrorMessage(value);
    const message = /401|403/.test(raw) ? `Gemini rejected GEMINI_API_KEY (${raw}).` : raw;
    events.emit('event', { type: 'error', message, fatal: true } satisfies Inbound);
  });

  return {
    kind: 'websocket',
    async start(session) {
      const input: Parameters<typeof geminiSetup>[0] = {
        model: session.model || options.model,
        voice: session.voice || options.voice,
        instructions: session.instructions || options.instructions,
      };

      const frame = interactions
        ? (options.turnDetection ? geminiInteractionsCreate({ ...input, turnDetection: options.turnDetection }) : geminiInteractionsCreate(input))
        : (options.turnDetection ? geminiSetup({ ...input, turnDetection: options.turnDetection }) : geminiSetup(input));

      setup = JSON.stringify(frame);
      sendSetup();
    },
    send,
    appendAudio(audio) {
      const pcm = Predicate.isString(audio) ? Buffer.from(audio, 'base64') : audio;
      const resampled = downsample.push(pcm);

      if (resampled.byteLength > 0) send(interactions ? geminiInteractionsAudio(resampled) : geminiAudio(resampled));
    },
    appendSpeech(text) {
      if (interactions) {
        // Duplex 1 rejects mid-session discrete text `input` events; tool results travel via `completeHandoff`.
        if (!duplex) send(geminiInteractionsText(`[BACKEND] ${text}`));

        return;
      }

      send(geminiText(`[BACKEND] ${text}`));
    },
    completeHandoff(input) {
      if (interactions) {
        if (input.callId) {
          send(geminiInteractionsToolResponse(input.output ? { callId: input.callId, output: input.output } : { callId: input.callId }));

          return;
        }

        if (!duplex && input.output) send(geminiInteractionsText(`[BACKEND] ${input.output}`));

        return;
      }

      if (input.callId) {
        send(geminiToolResponse(input.output ? { callId: input.callId, output: input.output } : { callId: input.callId }));

        return;
      }

      if (input.output) send(geminiText(`[BACKEND] ${input.output}`));
    },
    onEvent(listener) {
      events.on('event', listener);

      return () => { events.off('event', listener); };
    },
    async close() {
      closed = true;
      stopKeepalive();

      if (interactions && opened && ready) write(JSON.stringify(geminiInteractionsComplete()));

      try { socket.close(); } catch { /* already closed */ }

      events.removeAllListeners();
    },
  };
}

export const acquireGeminiTransport = Effect.fn('acquireGeminiTransport')(function*(options: Omit<GeminiTransportOptions, 'createSocket'> & { readonly createSocket?: CreateSocket }) {
  yield* atomic(() => { requireValue(Redacted.value(options.apiKey).trim(), 'Gemini voice needs GEMINI_API_KEY in the environment.', 'missing-key'); });
  const createSocket = options.createSocket ?? (yield* loadWebSocket());
  const transport = createGeminiTransport({ ...options, createSocket });
  yield* Effect.acquireRelease(Effect.succeed(transport), resource => Effect.promise(() => resource.close()));

  return transport;
});
