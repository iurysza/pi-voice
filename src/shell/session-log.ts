import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { mkdir, open, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Json, ThinkingLevel } from '../core/live-interactions.ts';
import type { DuplexStyle } from '../core/prompt.ts';
import type { SessionUsage, VoiceMode } from '../core/session.ts';

export const DEFAULT_VOICE_LOG_DIR = join(homedir(), '.local', 'state', 'pi-voice', 'sessions');

export const VOICE_SESSION_ENTRY_TYPE = 'pi-voice.session';

export const MAX_LOG_STRING_CHARS = 4_000;

export const MAX_ANSWER_PREVIEW_CHARS = 500;

const MAX_SANITISED_DEPTH = 6;

const MAX_SANITISED_ARRAY_ITEMS = 50;

const SENSITIVE_KEY_PATTERN = /^(?:api[_-]?key|gemini_api_key|google_api_key|openai_api_key|x-goog-api-key|authorization|secret|password|bearer|access_token|refresh_token|id_token|auth_token|client_secret)$/i;

const AUDIO_KEY_PATTERN = /^(?:pcm|pcm16k|pcm24k|audio_?data|audio_?bytes|raw_?audio)$/i;

const GOOGLE_API_KEY_PATTERN = /AIza[0-9A-Za-z_-]{20,}/g;

const QUERY_KEY_PATTERN = /([?&]key=)[^&\s"'<>]+/gi;

const HEADER_API_KEY_PATTERN = /(x-goog-api-key\s*[:=]\s*["']?)[^\s"',}]+/gi;

const HEADER_AUTH_PATTERN = /(authorization\s*[:=]\s*["']?(?:Bearer\s+)?)[^\s"',}]+/gi;

const DATA_URI_BASE64_PATTERN = /data:[\w.+-]+\/[\w.+-]+(?:;[\w.+-]+=[\w.+-]+)*;base64,[A-Za-z0-9+/=_-]+/gi;

const LONG_BASE64_TEST = /[A-Za-z0-9+/=]{240}/;

const LONG_BASE64_PATTERN = /[A-Za-z0-9+/=]{240,}/g;

const QUICK_SECRET_CHECK = /AIza|[?&]key=|x-goog-api-key|authorization|data:/i;

export interface ResolveLogDirOptions {
  readonly logDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface ResolveSessionLogPathOptions extends ResolveLogDirOptions {
  readonly piSessionId?: string | undefined;
  readonly nowMs?: number;
  readonly ephemeralUuid?: string;
}

export interface ResolvedSessionLogPath {
  readonly logPath: string;
  readonly piSessionId: string | null;
  readonly ephemeral: boolean;
}

export type VoiceLogPayload =
  | {
      readonly event: 'session_start';
      readonly piSessionFile: string | null;
      readonly cwd: string;
      readonly mode: VoiceMode;
      readonly model: string;
      readonly voice: string;
      readonly thinkingLevel: ThinkingLevel;
      readonly duplexStyle: DuplexStyle;
      readonly googleSearch: boolean;
      readonly duplexIdleTimeoutMin: number;
      readonly carryoverChars: number;
      readonly carryoverTurns: number;
    }
  | {
      readonly event: 'interaction_ready';
      readonly interactionId: string;
      readonly reconnected: boolean;
    }
  | {
      readonly event: 'transcript';
      readonly transcriptId: string;
      readonly source: 'user' | 'model';
      readonly text: string;
    }
  | {
      readonly event: 'tool_call';
      readonly callId: string;
      readonly name: string;
      readonly args: Readonly<Record<string, Json>>;
    }
  | {
      readonly event: 'tool_result';
      readonly callId: string;
      readonly name: string;
      readonly isError: boolean;
      readonly result: Json;
    }
  | {
      readonly event: 'pi_step';
      readonly taskId: string;
      readonly version: number;
      readonly phase: 'start' | 'end';
      readonly tool: string;
      readonly label?: string;
      readonly failed?: boolean;
    }
  | {
      readonly event: 'pi_prompt';
      readonly taskId: string;
      readonly version: number;
      readonly prompt: string;
    }
  | {
      readonly event: 'pi_settled';
      readonly taskId: string;
      readonly version: number;
      readonly outcome: 'done' | 'failed';
      readonly answerChars: number;
      readonly answerPreview: string;
    }
  | {
      readonly event: 'context_text';
      readonly text: string;
    }
  | {
      readonly event: 'reconnect';
      readonly phase: 'draining' | 'reconnecting' | 'connected';
      readonly reason?: string;
      readonly attempt?: number;
    }
  | {
      readonly event: 'device_warning';
      readonly reason: string;
      readonly input: string;
      readonly output: string;
    }
  | {
      readonly event: 'mic_toggle';
      readonly muted: boolean;
    }
  | {
      readonly event: 'error';
      readonly code?: string;
      readonly message: string;
    }
  | {
      readonly event: 'session_end';
      readonly reason: 'user' | 'idle_timeout' | 'error';
      readonly durationSeconds: number;
      readonly usage: SessionUsage;
      readonly estimatedUsd: number;
      readonly error?: string;
    };

export interface CreateSessionLoggerOptions {
  readonly piSessionId?: string | undefined;
  readonly logDir?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => number;
  readonly onWarning?: (message: string) => void;
  readonly ephemeralUuid?: string;
}

export interface VoiceSessionLogger {
  readonly logPath: string;
  readonly piSessionId: string | null;
  readonly ephemeral: boolean;
  readonly setInteractionId: (interactionId: string) => void;
  readonly log: (payload: VoiceLogPayload, nowMs?: number) => void;
  readonly recordTranscriptStart: (transcriptId: string, source: 'user' | 'model', nowMs?: number) => void;
  readonly recordTranscriptDelta: (transcriptId: string, text: string, interim: boolean) => void;
  readonly recordTranscriptStop: (transcriptId: string, nowMs?: number) => void;
  readonly flushTranscripts: (filterSource?: 'user' | 'model', nowMs?: number) => void;
  /** Finalized transcript turns flushed by THIS logger (one logger per call), oldest first. */
  readonly transcriptTurns: () => readonly VoiceTranscriptTurn[];
  readonly flush: () => Promise<void>;
  readonly flushSync: () => void;
  readonly close: () => Promise<void>;
}

export interface VoiceTranscriptTurn {
  readonly source: 'user' | 'model';
  readonly text: string;
}

interface PendingTranscript {
  readonly source: 'user' | 'model';
  finalText: string;
  lastInterim: string;
}

export function resolveVoiceLogDir(options: ResolveLogDirOptions = {}): string {
  const env = options.env ?? process.env;

  return options.logDir?.trim() || env.PI_VOICE_LOG_DIR?.trim() || DEFAULT_VOICE_LOG_DIR;
}

export function sanitizeSessionId(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? '';

  if (!trimmed) return '';

  return trimmed
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/[^A-Za-z0-9]+$/, '')
    .slice(0, 128);
}

function formatEphemeralTimestamp(ms: number): string {
  const iso = new Date(ms).toISOString();

  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
}

export function resolveDeterministicSessionLogPath(
  piSessionId: string | undefined,
  logDir?: string,
  env?: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const sanitized = sanitizeSessionId(piSessionId);

  if (!sanitized) return undefined;

  const dirOptions: { logDir?: string; env?: Readonly<Record<string, string | undefined>> } = {};

  if (logDir) dirOptions.logDir = logDir;

  if (env) dirOptions.env = env;

  return join(resolveVoiceLogDir(dirOptions), `${sanitized}.jsonl`);
}

export function resolveSessionLogPath(options: ResolveSessionLogPathOptions = {}): ResolvedSessionLogPath {
  const dirOptions: { logDir?: string; env?: Readonly<Record<string, string | undefined>> } = {};

  if (options.logDir) dirOptions.logDir = options.logDir;

  if (options.env) dirOptions.env = options.env;

  const dir = resolveVoiceLogDir(dirOptions);
  const sanitized = sanitizeSessionId(options.piSessionId);

  if (sanitized) {
    return {
      logPath: join(dir, `${sanitized}.jsonl`),
      piSessionId: sanitized,
      ephemeral: false,
    };
  }

  const stamp = formatEphemeralTimestamp(options.nowMs ?? Date.now());
  const shortUuid = (options.ephemeralUuid ?? randomUUID()).replace(/[^A-Za-z0-9]/g, '').slice(0, 8) || '00000000';

  return {
    logPath: join(dir, `ephemeral-${stamp}-${shortUuid}.jsonl`),
    piSessionId: null,
    ephemeral: true,
  };
}

export function scrubSensitiveText(text: string): string {
  const maybeSecret = QUICK_SECRET_CHECK.test(text);
  const maybeLongBase64 = text.length >= 240 && LONG_BASE64_TEST.test(text);

  if (!maybeSecret && !maybeLongBase64) return text;

  let clean = text;

  if (maybeSecret) {
    clean = clean
      .replace(GOOGLE_API_KEY_PATTERN, '[redacted-api-key]')
      .replace(QUERY_KEY_PATTERN, '$1[redacted]')
      .replace(HEADER_API_KEY_PATTERN, '$1[redacted]')
      .replace(HEADER_AUTH_PATTERN, '$1[redacted]')
      .replace(DATA_URI_BASE64_PATTERN, '[base64 omitted]');
  }

  if (maybeLongBase64 || clean.length >= 240) {
    clean = clean.replace(LONG_BASE64_PATTERN, '[base64 omitted]');
  }

  return clean;
}

export function boundLogString(text: string, maxChars = MAX_LOG_STRING_CHARS): string {
  const clean = scrubSensitiveText(text);

  if (clean.length <= maxChars) return clean;

  const omitted = clean.length - maxChars;

  return `${clean.slice(0, maxChars)} …[truncated ${omitted} chars]`;
}

function sanitizeLogValue(value: unknown, maxChars = MAX_LOG_STRING_CHARS, depth = 0, seen?: WeakSet<object>): Json {
  if (value === null || value === undefined) return null;

  if (typeof value === 'boolean') return value;

  if (typeof value === 'number') return Number.isFinite(value) ? value : null;

  if (typeof value === 'string') return boundLogString(value, maxChars);

  if (value instanceof Uint8Array) return '[binary omitted]';

  if (depth >= MAX_SANITISED_DEPTH) return '[max depth]';

  if (typeof value !== 'object') return boundLogString(String(value), maxChars);

  const visited = seen ?? new WeakSet<object>();

  if (visited.has(value)) return '[circular]';
  visited.add(value);

  if (Array.isArray(value)) {
    const out: Json[] = [];
    const limit = Math.min(value.length, MAX_SANITISED_ARRAY_ITEMS);

    for (let index = 0; index < limit; index += 1) {
      out.push(sanitizeLogValue(value[index], maxChars, depth + 1, visited));
    }

    if (value.length > limit) {
      out.push(`…[+${value.length - limit} items]`);
    }

    return out;
  }

  const out: Record<string, Json> = {};

  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue;

    if (SENSITIVE_KEY_PATTERN.test(key)) {
      out[key] = '[redacted]';
      continue;
    }

    if (AUDIO_KEY_PATTERN.test(key)) {
      out[key] = '[audio omitted]';
      continue;
    }

    out[key] = sanitizeLogValue(entry, maxChars, depth + 1, visited);
  }

  return out;
}

function combineTranscriptText(entry: PendingTranscript): string {
  const finalPart = entry.finalText;
  const interimPart = entry.lastInterim;

  if (!interimPart) return finalPart.trim();

  if (!finalPart) return interimPart.trim();

  const needsSpace = !/\s$/.test(finalPart) && !/^\s/.test(interimPart);

  return `${finalPart}${needsSpace ? ' ' : ''}${interimPart}`.trim();
}

export function createVoiceSessionLogger(options: CreateSessionLoggerOptions = {}): VoiceSessionLogger {
  const now = options.now ?? Date.now;

  const resolveOptions: {
    piSessionId?: string | undefined;
    logDir?: string;
    env?: Readonly<Record<string, string | undefined>>;
    nowMs: number;
    ephemeralUuid?: string;
  } = {
    piSessionId: options.piSessionId,
    nowMs: now(),
  };

  if (options.logDir) resolveOptions.logDir = options.logDir;

  if (options.env) resolveOptions.env = options.env;

  if (options.ephemeralUuid) resolveOptions.ephemeralUuid = options.ephemeralUuid;

  const resolved = resolveSessionLogPath(resolveOptions);
  const openTranscripts = new Map<string, PendingTranscript>();
  const flushedTurns: VoiceTranscriptTurn[] = [];
  const pendingLines: string[] = [];

  let currentInteractionId: string | undefined;
  let dirReady = false;
  let warned = false;
  let disabled = false;
  let closed = false;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let handle: FileHandle | undefined;
  let flushPromise: Promise<void> | undefined;
  let closePromise: Promise<void> | undefined;

  const FLUSH_INTERVAL_MS = 25;
  const FLUSH_BATCH_LINES = 32;

  function clearFlushTimer(): void {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
  }

  function warnOnce(error: unknown): void {
    disabled = true;
    clearFlushTimer();
    pendingLines.length = 0;

    const current = handle;
    handle = undefined;

    if (current) {
      void current.close().catch(() => undefined);
    }

    if (!warned) {
      warned = true;
      const detail = error instanceof Error ? error.message : 'write failed';
      options.onWarning?.(`pi-voice session log disabled: ${detail}`);
    }
  }

  async function drainAsync(): Promise<void> {
    while (pendingLines.length > 0 && !disabled) {
      try {
        if (!dirReady) {
          await mkdir(dirname(resolved.logPath), { recursive: true, mode: 0o700 });
          dirReady = true;
        }

        if (disabled || pendingLines.length === 0) return;

        if (!handle) {
          handle = await open(resolved.logPath, 'a', 0o600);
        }

        if (disabled || pendingLines.length === 0) return;

        const batch = pendingLines.join('');
        pendingLines.length = 0;

        await handle.write(batch, null, 'utf8');
      } catch (error) {
        warnOnce(error);

        return;
      }
    }
  }

  function startFlush(): Promise<void> {
    clearFlushTimer();

    if (!flushPromise) {
      flushPromise = drainAsync().finally(() => {
        flushPromise = undefined;

        if (pendingLines.length > 0 && !disabled && !closed) {
          scheduleFlush();
        }
      });
    }

    return flushPromise;
  }

  function scheduleFlush(): void {
    if (disabled || closed || flushPromise) return;

    if (pendingLines.length >= FLUSH_BATCH_LINES) {
      void startFlush();

      return;
    }

    if (flushTimer !== undefined) return;
    flushTimer = setTimeout(() => {
      flushTimer = undefined;

      if (pendingLines.length > 0 && !disabled && !closed) {
        void startFlush();
      }
    }, FLUSH_INTERVAL_MS);
    flushTimer.unref?.();
  }

  function flushSync(): void {
    clearFlushTimer();

    if (disabled || pendingLines.length === 0) return;
    const batch = pendingLines.join('');
    pendingLines.length = 0;

    try {
      if (!dirReady) {
        mkdirSync(dirname(resolved.logPath), { recursive: true, mode: 0o700 });
        dirReady = true;
      }

      appendFileSync(resolved.logPath, batch, { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      warnOnce(error);
    }
  }

  async function flush(): Promise<void> {
    clearFlushTimer();

    if (closePromise) {
      await closePromise;

      return;
    }

    if (disabled || closed) return;

    if (flushPromise) {
      await flushPromise;
    }

    if (pendingLines.length > 0 && !disabled && !closed) {
      await startFlush();
    }
  }

  function close(): Promise<void> {
    if (closePromise) return closePromise;
    closed = true;
    clearFlushTimer();
    openTranscripts.clear();

    closePromise = (async () => {
      if (!disabled) {
        if (flushPromise) {
          await flushPromise;
        }

        if (pendingLines.length > 0 && !disabled) {
          await startFlush();
        }
      }

      const current = handle;
      handle = undefined;

      if (current) {
        try {
          await current.close();
        } catch {
          // Ignore close errors during teardown.
        }
      }
    })();

    return closePromise;
  }

  function enqueueLine(record: Record<string, Json>, syncFlush: boolean): void {
    if (disabled || closed) return;
    pendingLines.push(`${JSON.stringify(record)}\n`);

    if (syncFlush) {
      flushSync();

      return;
    }

    scheduleFlush();
  }

  function log(payload: VoiceLogPayload, nowMs = now()): void {
    if (disabled || closed) return;

    const record: Record<string, Json> = {
      ts: new Date(nowMs).toISOString(),
      piSessionId: resolved.piSessionId,
    };

    const effectiveInteractionId = payload.event === 'interaction_ready'
      ? payload.interactionId
      : currentInteractionId;

    if (effectiveInteractionId) {
      record.interactionId = effectiveInteractionId;
    }

    if (payload.event === 'interaction_ready' && payload.interactionId) {
      currentInteractionId = payload.interactionId;
    }

    record.event = payload.event;

    for (const [key, value] of Object.entries(payload)) {
      if (key === 'event' || key === 'interactionId' || value === undefined) continue;

      if (SENSITIVE_KEY_PATTERN.test(key)) {
        record[key] = '[redacted]';
        continue;
      }

      record[key] = sanitizeLogValue(value);
    }

    enqueueLine(record, payload.event === 'session_end');
  }

  function flushOne(transcriptId: string, entry: PendingTranscript, nowMs: number): void {
    const text = combineTranscriptText(entry);

    if (!text) return;

    // Collected even when file writes are disabled so the call summary survives log I/O failures.
    if (!closed) flushedTurns.push({ source: entry.source, text: scrubSensitiveText(text) });

    log({
      event: 'transcript',
      transcriptId,
      source: entry.source,
      text,
    }, nowMs);
  }

  return {
    logPath: resolved.logPath,
    piSessionId: resolved.piSessionId,
    ephemeral: resolved.ephemeral,
    setInteractionId(interactionId) {
      if (interactionId.trim()) currentInteractionId = interactionId.trim();
    },
    log,
    recordTranscriptStart(transcriptId, source, nowMs = now()) {
      if (disabled || closed) return;
      const existing = openTranscripts.get(transcriptId);

      if (existing) {
        openTranscripts.delete(transcriptId);
        flushOne(transcriptId, existing, nowMs);
      }

      openTranscripts.set(transcriptId, { source, finalText: '', lastInterim: '' });
    },
    recordTranscriptDelta(transcriptId, text, interim) {
      const entry = openTranscripts.get(transcriptId);

      if (!entry || !text) return;

      if (interim) {
        entry.lastInterim = text;

        return;
      }

      entry.finalText += text;
      entry.lastInterim = '';
    },
    recordTranscriptStop(transcriptId, nowMs = now()) {
      const entry = openTranscripts.get(transcriptId);

      if (!entry) return;
      openTranscripts.delete(transcriptId);
      flushOne(transcriptId, entry, nowMs);
    },
    flushTranscripts(filterSource, nowMs = now()) {
      for (const [transcriptId, entry] of openTranscripts) {
        if (filterSource && entry.source !== filterSource) continue;
        openTranscripts.delete(transcriptId);
        flushOne(transcriptId, entry, nowMs);
      }
    },
    transcriptTurns: () => flushedTurns.slice(),
    flush,
    flushSync,
    close,
  };
}
