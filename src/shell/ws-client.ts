import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { Predicate, Redacted } from 'effect';
import {
  decodeServerMessage,
  encodeAudioAppend,
  encodeAudioAppendJson,
  encodeContextText,
  encodeFunctionResult,
  encodeInteractionComplete,
  encodeInteractionConnect,
  encodeInteractionCreate,
  encodeInteractionDisconnect,
  encodeInteractionUpdateTools,
  type Json,
  type LiveCreateInput,
  type ToolDeclaration,
  type WireEvent,
} from '../core/live-interactions.ts';

export interface HeaderSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  addEventListener?(event: string, listener: (value: unknown) => void): unknown;
}

export type CreateSocket = (url: string, options: { readonly headers: Readonly<Record<string, string>> }) => HeaderSocket;

export interface LegCloseInfo {
  readonly code?: number;
  readonly reason?: string;
}

/** Narrow provider-agnostic port for live voice sessions. */
export interface LiveSessionPort {
  readonly openLeg: (input: LiveCreateInput) => void;
  readonly reconnectLeg: (interactionId: string) => void;
  readonly updateTools: (tools: readonly ToolDeclaration[]) => void;
  readonly sendAudio: (pcm16k: Uint8Array) => void;
  readonly sendToolResult: (callId: string, name: string, result: Json, isError: boolean) => void;
  readonly sendContextText: (text: string) => void;
  readonly closeLeg: (complete: boolean) => void;
  readonly onEvent: (listener: (event: WireEvent) => void) => () => void;
  readonly onClose: (listener: (info: LegCloseInfo) => void) => () => void;
  readonly close: () => Promise<void>;
}

export interface FakeLiveSessionPort extends LiveSessionPort {
  readonly sent: Json[];
  readonly emitEvent: (event: WireEvent) => void;
  readonly emitClose: (info?: LegCloseInfo) => void;
}

const MAX_PENDING_CONTROL = 32;

function bindSocket(socket: HeaderSocket, event: string, listener: (...args: unknown[]) => void): void {
  if (socket.on) {
    socket.on(event, listener);

    return;
  }

  socket.addEventListener?.(event, listener);
}

function socketPayloadText(value: unknown): string {
  if (Predicate.isString(value)) return value;

  if (Buffer.isBuffer(value)) return value.toString('utf8');

  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('utf8');

  if (Predicate.isObject(value) && Predicate.hasProperty(value, 'data')) {
    return socketPayloadText(value.data);
  }

  return '';
}

function parseCloseInfo(code: unknown, reason: unknown): LegCloseInfo {
  if (Predicate.isObject(code) && !Buffer.isBuffer(code)) {
    const record = code as { code?: unknown; reason?: unknown };

    return parseCloseInfo(record.code, record.reason);
  }

  const info: { code?: number; reason?: string } = {};

  if (Predicate.isNumber(code)) info.code = code;

  if (Buffer.isBuffer(reason) || Predicate.isString(reason)) info.reason = reason.toString();

  return info;
}

function parseTransportError(value: unknown): string {
  if (Predicate.isError(value)) return value.message;

  if (Predicate.isObject(value) && Predicate.hasProperty(value, 'message') && Predicate.isString(value.message)) {
    return value.message;
  }

  return 'Voice WebSocket connection failed.';
}

type WebSocketConstructor = new (
  url: string,
  options: {
    readonly headers: Readonly<Record<string, string>>;
    readonly perMessageDeflate?: boolean;
  },
) => HeaderSocket;

const require = createRequire(import.meta.url);

let cachedWebSocket: WebSocketConstructor | undefined;

export const defaultCreateSocket: CreateSocket = (url, options) => {
  if (!cachedWebSocket) {
    // SAFETY: `ws` ships without bundled .d.ts; its default export is the WebSocket constructor accepting (url, { headers, perMessageDeflate }).
    cachedWebSocket = require('ws') as WebSocketConstructor;
  }

  // Disable permessage-deflate: base64 PCM audio is incompressible and wastes CPU in zlib.
  return new cachedWebSocket(url, { headers: { ...options.headers }, perMessageDeflate: false });
};

export interface LiveWsClientOptions {
  readonly wsUrl: string;
  readonly apiKey: Redacted.Redacted<string>;
  readonly createSocket?: CreateSocket;
}

export function createLiveWsClient(options: LiveWsClientOptions): LiveSessionPort {
  const createSocket = options.createSocket ?? defaultCreateSocket;
  const events = new EventEmitter();
  const pendingControl: string[] = [];

  let socket: HeaderSocket | undefined;
  let opened = false;
  let ready = false;
  let disposed = false;
  let handshakePayload: string | undefined;

  function writeRaw(target: HeaderSocket | undefined, payload: string): void {
    if (!target) return;

    try {
      target.send(payload);
    } catch {
      // Socket close handler reports transport termination.
    }
  }

  function sendControl(frame: Json): void {
    if (disposed) return;
    const payload = JSON.stringify(frame);

    if (ready && socket) {
      writeRaw(socket, payload);

      return;
    }

    if (pendingControl.length >= MAX_PENDING_CONTROL) pendingControl.shift();
    pendingControl.push(payload);
  }

  function attachLeg(handshake: Json): void {
    if (disposed) return;
    const previous = socket;
    socket = undefined;
    opened = false;
    ready = false;

    if (previous) {
      try { previous.close(); } catch { /* already closed */ }
    }

    handshakePayload = JSON.stringify(handshake);

    const next = createSocket(options.wsUrl, {
      headers: { 'x-goog-api-key': Redacted.value(options.apiKey) },
    });

    socket = next;

    bindSocket(next, 'open', () => {
      if (socket !== next || disposed) return;
      opened = true;

      if (handshakePayload) {
        writeRaw(next, handshakePayload);
        handshakePayload = undefined;
      }
    });

    bindSocket(next, 'message', raw => {
      if (socket !== next || disposed) return;
      const text = socketPayloadText(raw);

      if (!text) return;

      for (const decoded of decodeServerMessage(text)) {
        if (decoded.tag === 'created' || decoded.tag === 'connected') {
          ready = true;

          for (const queued of pendingControl.splice(0)) writeRaw(next, queued);
        }

        events.emit('event', decoded);
      }
    });

    bindSocket(next, 'close', (code, reason) => {
      if (socket !== next || disposed) return;
      socket = undefined;
      opened = false;
      ready = false;
      events.emit('close', parseCloseInfo(code, reason));
    });

    bindSocket(next, 'error', value => {
      if (socket !== next || disposed) return;
      const raw = parseTransportError(value);
      const message = /401|403/.test(raw) ? `Gemini rejected GEMINI_API_KEY (${raw}).` : raw;
      events.emit('event', { tag: 'error', message, fatal: true } satisfies WireEvent);
    });
  }

  return {
    openLeg(input) {
      attachLeg(encodeInteractionCreate(input));
    },
    reconnectLeg(interactionId) {
      attachLeg(encodeInteractionConnect(interactionId));
    },
    updateTools(tools) {
      sendControl(encodeInteractionUpdateTools(tools));
    },
    sendAudio(pcm16k) {
      if (disposed || !ready || !socket || pcm16k.byteLength === 0) return;
      writeRaw(socket, encodeAudioAppendJson(pcm16k));
    },
    sendToolResult(callId, name, result, isError) {
      sendControl(encodeFunctionResult(callId, name, result, isError));
    },
    sendContextText(text) {
      sendControl(encodeContextText(text));
    },
    closeLeg(complete) {
      const current = socket;

      if (!current) return;

      if (opened && ready) {
        writeRaw(current, JSON.stringify(complete ? encodeInteractionComplete() : encodeInteractionDisconnect()));
      }

      try { current.close(1000); } catch { /* already closed */ }
    },
    onEvent(listener) {
      events.on('event', listener);

      return () => { events.off('event', listener); };
    },
    onClose(listener) {
      events.on('close', listener);

      return () => { events.off('close', listener); };
    },
    async close() {
      if (disposed) return;
      disposed = true;
      const current = socket;
      socket = undefined;
      pendingControl.length = 0;

      if (current) {
        if (opened && ready) {
          writeRaw(current, JSON.stringify(encodeInteractionComplete()));
        }

        try { current.close(1000); } catch { /* already closed */ }
      }

      opened = false;
      ready = false;
      events.removeAllListeners();
    },
  };
}

export function createFakeLiveSessionPort(): FakeLiveSessionPort {
  const events = new EventEmitter();
  const sent: Json[] = [];
  let closed = false;

  return {
    sent,
    openLeg(input) {
      if (!closed) sent.push(encodeInteractionCreate(input));
    },
    reconnectLeg(interactionId) {
      if (!closed) sent.push(encodeInteractionConnect(interactionId));
    },
    updateTools(tools) {
      if (!closed) sent.push(encodeInteractionUpdateTools(tools));
    },
    sendAudio(pcm16k) {
      if (!closed) sent.push(encodeAudioAppend(pcm16k));
    },
    sendToolResult(callId, name, result, isError) {
      if (!closed) sent.push(encodeFunctionResult(callId, name, result, isError));
    },
    sendContextText(text) {
      if (!closed) sent.push(encodeContextText(text));
    },
    closeLeg(complete) {
      if (!closed) sent.push(complete ? encodeInteractionComplete() : encodeInteractionDisconnect());
    },
    onEvent(listener) {
      events.on('event', listener);

      return () => { events.off('event', listener); };
    },
    onClose(listener) {
      events.on('close', listener);

      return () => { events.off('close', listener); };
    },
    emitEvent(event) {
      if (!closed) events.emit('event', event);
    },
    emitClose(info = { code: 1000 }) {
      if (!closed) events.emit('close', info);
    },
    async close() {
      closed = true;
      events.removeAllListeners();
    },
  };
}
