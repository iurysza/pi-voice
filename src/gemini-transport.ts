import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import { Effect, Predicate, Redacted } from 'effect';
import { atomic, requireValue } from './domain.ts';
import { Downsampler, GEMINI_INPUT_RATE, GeminiDecoder, geminiAudio, geminiCloseMessage, geminiSetup, geminiText, geminiToolResponse, isGeminiAudio } from './gemini.ts';
import { SAMPLE_RATE } from './media.ts';
import type { Inbound, TurnDetectionSettings } from './protocol.ts';
import { MAX_PENDING_FRAMES, PredicateStringData, bind, loadWebSocket, transportErrorMessage, type CreateSocket, type Transport } from './transport.ts';

export type GeminiTransportOptions = {
  readonly apiKey: Redacted.Redacted<string>;
  readonly model: string;
  readonly voice: string;
  readonly instructions: string;
  readonly wsUrl: string;
  readonly turnDetection?: TurnDetectionSettings;
  readonly createSocket: CreateSocket;
};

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
 * Gemini Live (BidiGenerateContent). The key travels in the x-goog-api-key header, never in the URL.
 * Frames wait until setupComplete: Gemini closes the socket on anything sent before it.
 */
export function createGeminiTransport(options: GeminiTransportOptions): Transport {
  const socket = options.createSocket(options.wsUrl, { headers: { 'x-goog-api-key': Redacted.value(options.apiKey) } });
  const events = new EventEmitter();
  const decoder = new GeminiDecoder();
  const downsample = new Downsampler(SAMPLE_RATE, GEMINI_INPUT_RATE);
  let opened = false;
  let ready = false;
  let setup: string | undefined;
  const pending: string[] = [];

  function write(payload: string) {
    try { socket.send(payload); } catch { /* socket closing; the close event reports it */ }
  }

  function send(message: unknown) {
    const payload = JSON.stringify(message);

    if (ready) {
      write(payload);

      return;
    }

    if (isGeminiAudio(payload) && pending.filter(isGeminiAudio).length >= MAX_PENDING_FRAMES) {
      pending.splice(pending.findIndex(isGeminiAudio), 1);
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

        for (const payload of pending.splice(0)) write(payload);
      }

      events.emit('event', event);
    }
  });
  bind(socket, 'close', (code, reason) => {
    const details = closeDetails(code, reason);
    const message = geminiCloseMessage(details.code, details.reason);

    // Before setupComplete a close is a refused session, so surface it as an error.
    if (message && !ready) events.emit('event', { type: 'error', message, fatal: true } satisfies Inbound);
    events.emit('event', message && ready ? { type: 'closed', reason: message } satisfies Inbound : { type: 'closed' } satisfies Inbound);
  });
  bind(socket, 'error', value => {
    const raw = transportErrorMessage(value);
    const message = /401|403/.test(raw) ? `Gemini rejected GEMINI_API_KEY (${raw}).` : raw;
    events.emit('event', { type: 'error', message, fatal: true } satisfies Inbound);
  });

  return {
    kind: 'websocket',
    async start(session) {
      const input: Parameters<typeof geminiSetup>[0] = { model: session.model || options.model, voice: session.voice || options.voice, instructions: session.instructions || options.instructions };

      setup = JSON.stringify(options.turnDetection ? geminiSetup({ ...input, turnDetection: options.turnDetection }) : geminiSetup(input));
      sendSetup();
    },
    send,
    appendAudio(audio) {
      const pcm = Predicate.isString(audio) ? Buffer.from(audio, 'base64') : audio;
      const resampled = downsample.push(pcm);

      if (resampled.byteLength > 0) send(geminiAudio(resampled));
    },
    appendSpeech(text) { send(geminiText(`[BACKEND] ${text}`)); },
    completeHandoff(input) {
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
