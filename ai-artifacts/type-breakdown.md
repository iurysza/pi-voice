---
description: Traces Pi Voice's command, delegation, audio, settings, and error flows through their types and modules.
---

# Pi Voice type breakdown

Use this reference to find the code that owns a flow. Read the [runtime architecture](./architecture.md) first for the boundaries, and the [domain language](./CONTEXT.md) for the terms. Symbols are listed without line numbers so the map stays useful as files change.

## Core pattern

Both main reducers follow the same shape:

```text
(state, event, nowMs, config or capabilities) → { state, effects }
```

`VoiceRuntime` in `src/shell/runtime.ts` stores the state, sends events to `reduceSession()` and `reduceLedger()`, then runs the returned effects.

## Execution flow

### Start a session

```text
/voice handler                         extensions/voice.ts
  → startSession()                     loads settings and API key
  → VoiceRuntime.start()               src/shell/runtime.ts
      → boundCarryover()               src/core/prompt.ts
      → createLiveWsClient()           src/shell/ws-client.ts
      → createVoiceSessionLogger()     src/shell/session-log.ts
      → start_requested
          → effect start_host          startAudioHost()
          → effect open_leg            encodeInteractionCreate()
  → host_ready + interaction_created
  → SessionState "live"
```

### Delegate a request

```text
function_call WireEvent
  → LedgerEvent tool_call              name + args
  → reduceLedger()                     src/core/task-ledger.ts
  → effect start_pi_turn
  → PiBridge.startTurn()               src/shell/pi-bridge.ts
  → pi.sendMessage()                   customType: pi-voice.delegation
```

If Pi is busy, the bridge queues the delegation as a follow-up. A steer uses Pi's `steer` delivery.

### Return a result

```text
agent_end                              captures the final assistant reply
agent_settled                          reports done or failed
  → VoiceRuntime.handlePiSettled()
  → LedgerEvent pi_settled
  → boundPiAnswer()
  → send_tool_result                   when a tool call is waiting
    or send_context_text               in live mode
    or finished_unreported             in duplex mode, until pi_wait
```

## Type flows

### Gemini input

```text
WebSocket payload
  → decodeServerMessage()              schema validation
  → WireEvent[]                        closed union
  → VoiceRuntime.handleWireEvent()
  → session, ledger, caption, or log update
```

### Microphone audio

```text
Rust host stdout
  → 1,280-byte frame                   40 ms of 16 kHz mono s16le
  → AudioHostPort.onFrame
  → LiveSessionPort.sendAudio
  → input.audio.append                 base64 JSON
```

Frames are dropped until the interaction is ready. When muted, duplex sends the host's silent frames and live sends nothing.

### Playback audio

```text
output.audio.append
  → audio_chunk                        24 kHz PCM + peak
  → SessionEvent audio_out
  → effect write_playback
  → AudioHostPort.writePlayback
  → Rust host stdin
```

Duplex sends continuous audio, including silence. The session reducer drops silence after a short tail. If the host pipe is full, the audio client holds a bounded amount and discards the oldest audio first.

### Settings

```text
unknown JSON
  → FileSettings                       optional persisted fields
  → v1 migration                       mode, model, voice, and prompt
  → VoiceSettings                      complete values + diagnostics
  → SaveablePreferences                settings panel draft
  → sparse JSON patch                  non-default values only
```

Saves preserve unknown keys, remove retired v1 keys, and replace the file atomically.

## Important types

These definitions are shortened from the code.

```ts
type SessionState =
  | { tag: 'idle'; lastError?: string }
  | { tag: 'connecting'; caps: ModeCapabilities; hostReady: boolean; wsReady: { interactionId: string } | null }
  | { tag: 'live'; interactionId: string; caps: ModeCapabilities; leg: ConnectionLeg; mic: 'open' | 'muted'; speaker: 'idle' | 'playing'; usage: SessionUsage }
  | { tag: 'stopping'; reason: 'user' | 'idle_timeout' | 'error'; errorMessage?: string };

type ConnectionLeg =
  | { tag: 'connected' }
  | { tag: 'draining'; reason: string }
  | { tag: 'reconnecting'; attempt: number };
```

```ts
type TaskLedgerState =
  | { tag: 'idle'; nextSeq: number }
  | { tag: 'running'; taskId: string; version: number; steps: TaskStep[]; blockingPrompt: string | null; waiter: ActiveWaiter }
  | { tag: 'finished_unreported'; taskId: string; version: number; outcome: 'done' | 'failed'; answer: string };

type ActiveWaiter =
  | { tag: 'none' }
  | { tag: 'initial_ack'; callId: string; deadlineMs: number }
  | { tag: 'poll'; callId: string; deadlineMs: number };
```

```ts
interface LiveSessionPort {
  openLeg(input: LiveCreateInput): void;
  reconnectLeg(interactionId: string): void;
  updateTools(tools: readonly ToolDeclaration[]): void;
  sendAudio(pcm16k: Uint8Array): void;
  sendToolResult(callId: string, name: string, result: Json, isError: boolean): void;
  sendContextText(text: string): void;
  closeLeg(complete: boolean): void;
  onEvent(listener: (event: WireEvent) => void): () => void;
  onClose(listener: (info: LegCloseInfo) => void): () => void;
  close(): Promise<void>;
}

interface AudioHostPort {
  onFrame(listener: (pcm16k: Uint8Array) => void): () => void;
  onDeviceWarning(listener: (warning: DeviceWarning) => void): () => void;
  onError(listener: (message: string) => void): () => void;
  writePlayback(pcm24k: Uint8Array): void;
  flushPlayback(): void;
  setMuted(muted: boolean): void;
  close(): Promise<void>;
}
```

Tests replace these ports with `createFakeLiveSessionPort()` and `createFakeAudioHost()`.

## Error flow

| Failure | Result |
| --- | --- |
| Missing host, failed host startup, or host exit | `fatal_error`, notification, cleanup |
| WebSocket or Gemini error | `fatal_error`, notification, cleanup |
| Startup takes 15 seconds | Session stops with a timeout message |
| Reconnection fails three times | Session stops with an error |
| Failed or aborted Pi turn | Ledger returns a `failed` outcome |
| Unknown tool or missing required text | Error tool result; session stays live |
| Invalid setting on load | Default value and a warning |
| Unsafe or malformed settings file on save | Save fails and the file stays unchanged |
| Log write failure | Logging stops; the call continues |

## Change map

| Change | Primary owner | Related boundary |
| --- | --- | --- |
| Add a Gemini event | `src/core/live-interactions.ts` | Handle its `WireEvent` in `src/shell/runtime.ts` |
| Change lifecycle, reconnection, or cost rules | `src/core/session.ts` | Keep I/O in effects |
| Change delegation tools or deadlines | `src/core/task-ledger.ts` | Update the prompt in `src/core/prompt.ts` |
| Change how Pi receives work | `src/shell/pi-bridge.ts` | Keep delegations visible |
| Change capture, playback, or echo cancellation | `host/src/` | Keep `src/shell/audio-client.ts` and `host/README.md` in step |
| Change captions or the strip | `src/core/captions.ts`, `src/core/view-model.ts` | Render in `src/shell/ui/voice-strip.ts` |
| Add a setting | `src/shell/settings.ts` | Add it to `src/shell/ui/voice-settings-panel.ts` and the README |
| Change logs or the call summary | `src/shell/session-log.ts`, `src/core/call-summary.ts` | Keep credential redaction and size limits |
