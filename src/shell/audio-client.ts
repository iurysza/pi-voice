import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Option, Schema } from 'effect';
import { CAPTURE_FRAME_BYTES, CAPTURE_FRAME_MS, GEMINI_INPUT_RATE, GEMINI_OUTPUT_RATE } from '../core/live-interactions.ts';
import { VoiceError } from '../core/session.ts';

export const HELPER_READY_TIMEOUT_MS = 5_000;

export interface DeviceWarning {
  readonly reason: string;
  readonly input: string;
  readonly output: string;
}

export interface AudioDeviceInfo {
  readonly inputName: string;
  readonly outputName: string;
}

export interface AudioHostPort {
  readonly onFrame: (listener: (pcm16k: Uint8Array) => void) => () => void;
  readonly onDeviceWarning: (listener: (warning: DeviceWarning) => void) => () => void;
  readonly onError: (listener: (message: string) => void) => () => void;
  readonly writePlayback: (pcm24k: Uint8Array) => void;
  readonly flushPlayback: () => void;
  readonly setMuted: (muted: boolean) => void;
  readonly close: () => Promise<void>;
}

export interface FakeAudioHost extends AudioHostPort {
  readonly playback: Buffer[];
  readonly controls: string[];
  readonly muted: boolean;
  readonly emitFrame: (pcm16k: Uint8Array) => void;
  readonly emitDeviceWarning: (warning: DeviceWarning) => void;
  readonly emitError: (message: string) => void;
}

const HostStderrEvent = Schema.Union([
  Schema.Struct({
    event: Schema.Literal('ready'),
    inputRate: Schema.optionalKey(Schema.Number),
    outputRate: Schema.optionalKey(Schema.Number),
    captureRate: Schema.optionalKey(Schema.Number),
    frameMs: Schema.optionalKey(Schema.Number),
    maxPlayoutMs: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({
    event: Schema.Literal('device_warning'),
    reason: Schema.String,
    input: Schema.optionalKey(Schema.String),
    output: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    event: Schema.Literal('error'),
    message: Schema.String,
  }),
]);

export type HostStderrEvent = typeof HostStderrEvent.Type;

const decodeStderrLine = Schema.decodeUnknownOption(Schema.fromJsonString(HostStderrEvent));

export function parseHostStderrLine(line: string): Option.Option<HostStderrEvent> {
  return decodeStderrLine(line.trim());
}

const DeviceListSchema = Schema.Struct({
  input: Schema.optionalKey(Schema.Struct({ name: Schema.NullOr(Schema.String) })),
  output: Schema.optionalKey(Schema.Struct({ name: Schema.NullOr(Schema.String) })),
});

const decodeDeviceList = Schema.decodeUnknownOption(Schema.fromJsonString(DeviceListSchema));

const MAX_HOST_SEARCH_DEPTH = 6;

const EMPTY_BUFFER = Buffer.alloc(0);

const PLAYBACK_BYTES_PER_MS = (GEMINI_OUTPUT_RATE / 1000) * 2;

const MIN_HELD_PLAYBACK_BYTES = PLAYBACK_BYTES_PER_MS * 20;

export function maxHeldPlaybackBytes(maxPlayoutMs: number): number {
  const safeMs = Number.isFinite(maxPlayoutMs) && maxPlayoutMs > 0 ? maxPlayoutMs : 0;

  return Math.max(Math.floor(safeMs * PLAYBACK_BYTES_PER_MS), MIN_HELD_PLAYBACK_BYTES);
}

let cachedDefaultHostBinary: string | undefined;

export function resolveHostBinaryPath(fromUrl: string | URL = import.meta.url): string {
  const envOverride = process.env.PI_VOICE_HOST?.trim();

  if (envOverride) return envOverride;

  if (fromUrl === import.meta.url && cachedDefaultHostBinary && existsSync(cachedDefaultHostBinary)) {
    return cachedDefaultHostBinary;
  }

  const binaryName = process.platform === 'win32' ? 'pi-voice-host.exe' : 'pi-voice-host';
  const startDir = dirname(fileURLToPath(fromUrl));
  let dir = startDir;
  let packagedHost: string | undefined;

  for (let depth = 0; depth <= MAX_HOST_SEARCH_DEPTH; depth += 1) {
    const candidate = join(dir, 'host', 'target', 'release', binaryName);

    if (existsSync(candidate)) {
      if (fromUrl === import.meta.url) cachedDefaultHostBinary = candidate;

      return candidate;
    }

    // Not built yet: remember the package root so the missing-host error names the real path.
    if (!packagedHost && existsSync(join(dir, 'host', 'Cargo.toml'))) packagedHost = candidate;

    const parent = dirname(dir);

    if (parent === dir) break;

    dir = parent;
  }

  return packagedHost ?? join(startDir, '..', '..', '..', 'host', 'target', 'release', binaryName);
}

function parseDeviceListOutput(raw: string): AudioDeviceInfo | undefined {
  const parsed = decodeDeviceList(raw.trim());

  if (Option.isNone(parsed)) return undefined;

  return {
    inputName: parsed.value.input?.name ?? 'System default',
    outputName: parsed.value.output?.name ?? 'System default',
  };
}

export function listAudioDevices(binaryPath = resolveHostBinaryPath()): AudioDeviceInfo | undefined {
  if (!existsSync(binaryPath)) return undefined;

  try {
    const raw = execFileSync(binaryPath, ['--list-devices'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });

    return parseDeviceListOutput(raw);
  } catch {
    return undefined;
  }
}

export function listAudioDevicesAsync(binaryPath = resolveHostBinaryPath()): Promise<AudioDeviceInfo | undefined> {
  if (!existsSync(binaryPath)) return Promise.resolve(undefined);

  return new Promise(resolve => {
    execFile(binaryPath, ['--list-devices'], { encoding: 'utf8', timeout: 2000 }, (error, stdout) => {
      if (error) {
        resolve(undefined);

        return;
      }

      resolve(parseDeviceListOutput(stdout));
    });
  });
}

export interface AudioHostProcessLike {
  readonly stdin: {
    readonly writable: boolean;
    write(chunk: Uint8Array | string): boolean;
    end(): unknown;
    on(event: 'drain', listener: () => void): unknown;
    on(event: 'error', listener: (error: Error) => void): unknown;
  } | null;
  readonly stdout: {
    on(event: 'data', listener: (chunk: Buffer) => void): unknown;
    on(event: 'error', listener: (error: Error) => void): unknown;
  } | null;
  readonly stderr: {
    on(event: 'data', listener: (chunk: Buffer) => void): unknown;
  } | null;
  readonly stdio: readonly [
    unknown,
    unknown,
    unknown,
    ({
      readonly writable?: boolean;
      write?(chunk: string): unknown;
      destroy(): unknown;
      on(event: 'error', listener: (error: Error) => void): unknown;
    } | null | undefined)?,
    ...unknown[],
  ];
  kill(signal?: NodeJS.Signals): boolean;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'exit', listener: (code: number | null) => void): unknown;
}

export type SpawnAudioHost = (binaryPath: string, args: readonly string[]) => AudioHostProcessLike;

/** What a call needs from the host. An empty device name means the system default. */
export interface AudioHostRequest {
  readonly maxPlayoutMs: number;
  readonly inputDevice?: string;
  readonly outputDevice?: string;
}

export function audioHostArgs(request: AudioHostRequest): string[] {
  const args = [
    '--control-fd', '3',
    '--capture-rate', String(GEMINI_INPUT_RATE),
    '--frame-ms', String(CAPTURE_FRAME_MS),
    '--max-playout-ms', String(request.maxPlayoutMs),
  ];

  const inputDevice = request.inputDevice?.trim();
  const outputDevice = request.outputDevice?.trim();

  if (inputDevice) args.push('--input-device', inputDevice);

  if (outputDevice) args.push('--output-device', outputDevice);

  return args;
}

export interface StartAudioHostOptions extends AudioHostRequest {
  readonly binaryPath?: string;
  readonly readyTimeoutMs?: number;
  readonly spawnHost?: SpawnAudioHost;
}

export function startAudioHost(options: StartAudioHostOptions): Promise<AudioHostPort> {
  const binaryPath = options.binaryPath ?? resolveHostBinaryPath();

  if (!options.spawnHost && !existsSync(binaryPath)) {
    return Promise.reject(new VoiceError({
      code: 'host-missing',
      message: `Rust audio host missing at ${binaryPath}. Run \`npm run build:host\` to compile pi-voice-host.`,
    }));
  }

  const readyTimeoutMs = options.readyTimeoutMs ?? HELPER_READY_TIMEOUT_MS;
  const maxHeldBytes = maxHeldPlaybackBytes(options.maxPlayoutMs);

  const args = audioHostArgs(options);

  return new Promise((resolve, reject) => {
    const events = new EventEmitter();

    const child: AudioHostProcessLike = options.spawnHost
      ? options.spawnHost(binaryPath, args)
      : spawn(binaryPath, args, { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });

    const control = child.stdio[3];

    let ready = false;
    let closed = false;
    let lastError: string | undefined;
    let stderrBuffer = '';
    let remainder: Buffer = EMPTY_BUFFER;
    let heldPlayback: Buffer[] = [];
    let heldPlaybackBytes = 0;
    const startupWarnings: DeviceWarning[] = [];
    let stdinBlocked = false;

    const enqueueHeldPlayback = (chunk: Buffer) => {
      if (chunk.byteLength >= maxHeldBytes) {
        const keepBytes = maxHeldBytes & ~1;

        const tail = keepBytes > 0 && chunk.byteLength > keepBytes
          ? chunk.subarray(chunk.byteLength - keepBytes)
          : chunk;

        heldPlayback = [tail];
        heldPlaybackBytes = tail.byteLength;

        return;
      }

      heldPlayback.push(chunk);
      heldPlaybackBytes += chunk.byteLength;

      while (heldPlaybackBytes > maxHeldBytes && heldPlayback.length > 1) {
        const dropped = heldPlayback.shift();

        if (dropped) heldPlaybackBytes -= dropped.byteLength;
      }
    };

    const flushHeldPlayback = () => {
      stdinBlocked = false;

      while (heldPlayback.length > 0 && child.stdin?.writable) {
        const next = heldPlayback.shift();

        if (!next) continue;
        heldPlaybackBytes = Math.max(0, heldPlaybackBytes - next.byteLength);

        if (child.stdin.write(next) === false) {
          stdinBlocked = true;

          return;
        }
      }
    };

    const writeControl = (command: 'F' | 'M' | 'U') => {
      if (closed) return;

      if (control && 'writable' in control && control.writable && typeof control.write === 'function') {
        control.write(command);
      }
    };

    const settle = (error?: VoiceError, host?: AudioHostPort) => {
      clearTimeout(timer);

      if (error) {
        try { child.kill('SIGTERM'); } catch { /* already gone */ }

        reject(error);
      } else if (host) {
        resolve(host);
      }
    };

    const timer = setTimeout(() => {
      if (!ready) {
        settle(new VoiceError({
          code: 'host-timeout',
          message: 'Rust audio host did not report ready in time.',
        }));
      }
    }, readyTimeoutMs);

    const host: AudioHostPort = {
      onFrame(listener) {
        events.on('frame', listener);

        return () => { events.off('frame', listener); };
      },
      onDeviceWarning(listener) {
        events.on('device_warning', listener);

        for (const warning of startupWarnings.splice(0)) listener(warning);

        return () => { events.off('device_warning', listener); };
      },
      onError(listener) {
        events.on('error', listener);

        return () => { events.off('error', listener); };
      },
      writePlayback(pcm24k) {
        if (closed || pcm24k.byteLength === 0 || !child.stdin?.writable) return;

        const chunk = Buffer.isBuffer(pcm24k)
          ? pcm24k
          : Buffer.from(pcm24k.buffer, pcm24k.byteOffset, pcm24k.byteLength);

        if (stdinBlocked) {
          enqueueHeldPlayback(chunk);

          return;
        }

        if (child.stdin.write(chunk) === false) stdinBlocked = true;
      },
      flushPlayback() {
        if (closed) return;
        heldPlayback = [];
        heldPlaybackBytes = 0;
        writeControl('F');
      },
      setMuted(muted) {
        writeControl(muted ? 'M' : 'U');
      },
      async close() {
        if (closed) return;
        closed = true;
        heldPlayback = [];
        heldPlaybackBytes = 0;
        remainder = EMPTY_BUFFER;
        events.removeAllListeners();

        try { control?.destroy(); } catch { /* already closed */ }

        try { child.stdin?.end(); } catch { /* already closed */ }

        try { child.kill('SIGTERM'); } catch { /* already exited */ }
      },
    };

    child.stdin?.on('error', () => undefined);
    child.stdin?.on('drain', flushHeldPlayback);

    control?.on('error', error => {
      if (!closed) events.emit('error', `Audio host control pipe failed: ${error.message}`);
    });

    child.stdout?.on('error', () => undefined);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (closed || chunk.byteLength === 0) return;

      // Fast path: Rust emits exact 1,280-byte 40 ms frames. Zero copy when aligned.
      if (remainder.byteLength === 0 && chunk.byteLength === CAPTURE_FRAME_BYTES) {
        events.emit('frame', chunk);

        return;
      }

      const combined = remainder.byteLength === 0 ? chunk : Buffer.concat([remainder, chunk]);
      let offset = 0;

      while (offset + CAPTURE_FRAME_BYTES <= combined.byteLength) {
        events.emit('frame', combined.subarray(offset, offset + CAPTURE_FRAME_BYTES));
        offset += CAPTURE_FRAME_BYTES;
      }

      remainder = offset < combined.byteLength ? Buffer.from(combined.subarray(offset)) : EMPTY_BUFFER;
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuffer += chunk.toString('utf8');
      let newline = stderrBuffer.indexOf('\n');

      while (newline >= 0) {
        const line = stderrBuffer.slice(0, newline);
        stderrBuffer = stderrBuffer.slice(newline + 1);
        newline = stderrBuffer.indexOf('\n');
        const parsed = parseHostStderrLine(line);

        if (Option.isNone(parsed)) continue;

        if (parsed.value.event === 'ready' && !ready) {
          ready = true;
          settle(undefined, host);
        } else if (parsed.value.event === 'device_warning') {
          const warning: DeviceWarning = {
            reason: parsed.value.reason,
            input: parsed.value.input ?? '',
            output: parsed.value.output ?? '',
          };

          if (events.listenerCount('device_warning') > 0) events.emit('device_warning', warning);
          else startupWarnings.push(warning);
        } else if (parsed.value.event === 'error') {
          lastError = parsed.value.message;
        }
      }
    });

    child.once('error', error => {
      const missing = 'code' in error && error.code === 'ENOENT';

      settle(new VoiceError({
        code: 'host-missing',
        message: missing
          ? `Rust audio host binary not found at ${binaryPath}. Run \`npm run build:host\`.`
          : error.message,
      }));
    });

    child.once('exit', code => {
      if (!ready) {
        settle(new VoiceError({
          code: 'host-exit',
          message: lastError ?? 'Rust audio host exited before reporting ready.',
        }));

        return;
      }

      if (closed) return;
      closed = true;
      events.emit('error', lastError ?? `Rust audio host exited${code === null ? '' : ` with code ${code}`}.`);
    });
  });
}

export function createFakeAudioHost(): FakeAudioHost {
  const events = new EventEmitter();
  const playback: Buffer[] = [];
  const controls: string[] = [];
  let muted = false;
  let closed = false;

  return {
    playback,
    controls,
    get muted() { return muted; },
    onFrame(listener) {
      events.on('frame', listener);

      return () => { events.off('frame', listener); };
    },
    onDeviceWarning(listener) {
      events.on('device_warning', listener);

      return () => { events.off('device_warning', listener); };
    },
    onError(listener) {
      events.on('error', listener);

      return () => { events.off('error', listener); };
    },
    writePlayback(pcm24k) {
      if (!closed) playback.push(Buffer.from(pcm24k));
    },
    flushPlayback() {
      if (closed) return;
      playback.length = 0;
      controls.push('F');
    },
    setMuted(nextMuted) {
      if (closed) return;
      muted = nextMuted;
      controls.push(nextMuted ? 'M' : 'U');
    },
    emitFrame(pcm16k) {
      if (!closed) events.emit('frame', pcm16k);
    },
    emitDeviceWarning(warning) {
      if (!closed) events.emit('device_warning', warning);
    },
    emitError(message) {
      if (!closed) events.emit('error', message);
    },
    async close() {
      closed = true;
      events.removeAllListeners();
    },
  };
}
