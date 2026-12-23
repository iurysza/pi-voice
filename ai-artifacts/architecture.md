---
description: Maps Pi Voice's runtime boundaries, session lifecycle, trust model, and delegation flow.
---

# Pi Voice architecture

Pi Voice separates low-latency conversation from coding work. Gemini Live listens, speaks, and decides when a request needs the workspace. The Pi agent keeps the project context and does the work. The [domain language](./CONTEXT.md) defines these actors, the [type breakdown](./type-breakdown.md) maps them to code, and [ADR-0001](./docs/adr/ADR-0001-separate-conversation-from-coding.md) explains the split.

The code has three layers:

- **Functional core (`src/core/`)**: pure reducers and codecs with no I/O. Callers pass in the current time.
- **Imperative shell (`src/shell/`, `extensions/voice.ts`)**: runs effects against Pi, the WebSocket, the audio host, and the file system.
- **Rust audio host (`host/`)**: a child process that owns the audio devices and echo cancellation.

## System context

```mermaid
flowchart LR
  User[User]

  subgraph Local[Local machine]
    Host[Rust audio host<br/>AEC3, NS, AGC]
    Runtime[Voice runtime<br/>in the Pi process]
    Pi[Pi agent]
  end

  Gemini[Gemini Live<br/>/v1beta/interactions/live]

  User <-->|speech| Host
  Host -->|16 kHz PCM| Runtime
  Runtime -->|24 kHz PCM| Host
  Runtime <-->|audio, transcripts, tool calls| Gemini
  Runtime -->|visible delegation| Pi
  Pi -->|steps, prompts, final answer| Runtime
```

## Component boundaries

| Boundary | Owns | Does not own |
| --- | --- | --- |
| Extension (`extensions/voice.ts`) | `/voice`, mute shortcut, message renderers, strip mounting, session lifetime | State transitions or wire formats |
| Runtime (`src/shell/runtime.ts`) | Dispatching events to reducers and running their effects | Policy decisions |
| Session core (`src/core/session.ts`) | Lifecycle, mode capabilities, reconnection, idle auto-stop, cost estimates | Timers, sockets, processes |
| Task ledger (`src/core/task-ledger.ts`) | The active Pi task, tool replies, deadlines, answer bounds | Sending Pi messages |
| Wire codec (`src/core/live-interactions.ts`) | Encoding and validating Gemini Live messages | Network I/O |
| WebSocket client (`src/shell/ws-client.ts`) | Connection legs, auth header, queued control messages | Reconnection policy |
| Audio client (`src/shell/audio-client.ts`) | Host process, framing, playback backpressure, control commands | Signal processing |
| Pi bridge (`src/shell/pi-bridge.ts`) | Delegation messages, Pi step and prompt events, final answer extraction | Task state |
| Captions and view model (`src/core/captions.ts`, `src/core/view-model.ts`) | Caption rows and strip projections | Terminal rendering |
| Prompt (`src/core/prompt.ts`) | System prompt, duplex styles, bounded session carryover | Settings persistence |
| Settings (`src/shell/settings.ts`) | Defaults, validation, v1 migration, sparse saves | Storing API credentials |
| Session log and call summary (`src/shell/session-log.ts`, `src/core/call-summary.ts`) | Redacted JSONL events and the end-of-call transcript message | Starting agent turns |

## Modes

`capabilitiesForMode()` turns a mode into explicit capabilities. Other code reads those capabilities instead of checking model names.

| Capability | `duplex` | `live` |
| --- | --- | --- |
| Default model | `gemini-live-duplex-1` | `gemini-live-1` |
| Full-duplex speech | Yes | No |
| Text pushed mid-session | No | Yes |
| Server interruption flushes playback | No | Yes |
| Billing estimate | Connected time plus thinking tokens | Tokens |
| Playout ceiling | 240 ms | 500 ms |

## Starting a session

```mermaid
sequenceDiagram
  actor User
  participant Extension
  participant Runtime
  participant Host as Rust audio host
  participant Gemini as Gemini Live

  User->>Extension: /voice start
  Extension->>Extension: load settings and API key
  Extension->>Runtime: start
  par Audio
    Runtime->>Host: spawn
    Host-->>Runtime: ready
  and Conversation
    Runtime->>Gemini: interaction.create with silent carryover
    Gemini-->>Runtime: interaction created
  end
  Runtime-->>User: listening
```

A session goes live only when both the host and the interaction are ready. Startup fails after 15 seconds. There is no automatic startup retry.

Carryover holds up to three recent Pi turns and 4,500 characters. It uses `input_mode: "silent"`, so the voice does not reply to it.

## Delegating a coding request

```mermaid
sequenceDiagram
  participant Gemini as Gemini Live
  participant Ledger as Task ledger
  participant Pi as Pi agent

  Gemini->>Ledger: pi_run(summary, request)
  Ledger->>Pi: visible pi-voice.delegation message
  alt Pi settles within 10 seconds
    Pi-->>Ledger: final answer
    Ledger-->>Gemini: completed result
  else Task is still running
    Ledger-->>Gemini: running, with current step
    Gemini->>Ledger: pi_wait(task_id)
    Pi-->>Ledger: final answer
    Ledger-->>Gemini: completed result
  end
```

| Tool | Behavior |
| --- | --- |
| `pi_run` | Starts a task. Replies with the result or a progress snapshot after 10 seconds. A second call returns `already_running`. |
| `pi_wait` | Waits up to 12 seconds for completion or a Pi prompt. |
| `pi_steer` | Sends a correction to the running task and increments its version. |
| `pi_cancel` | Aborts the running Pi task. |

If a task finishes while no tool call is waiting, `live` mode pushes the result as text. `duplex` mode cannot accept that push, so the ledger keeps the result until the model calls `pi_wait`.

If Pi opens a prompt, a waiting call returns `needs_user_input`. The user answers in the terminal.

Ending a call clears the ledger but does not abort the Pi task.

## Session state

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> connecting: start
  connecting --> live: host and interaction ready
  connecting --> stopping: stop, timeout, or error
  live --> stopping: stop, idle timeout, disconnect, or error
  stopping --> idle: resources closed
```

Within `live`, the connection leg is `connected`, `draining`, or `reconnecting`. When Gemini asks for a reconnection, Pi Voice closes the current leg and reconnects to the same interaction, with up to three attempts. An unexpected disconnect ends the call.

Mute is a field on `live`, not a separate state. The host keeps capture and echo cancellation running and emits silent frames. Duplex still sends those frames to keep its audio clock running. Live does not.

The idle auto-stop applies only to duplex. It waits for the speaker to be idle and for any delegated task to finish.

## Ending a call

The runtime closes open transcripts, logs `session_end`, and adds one `pi-voice.call-summary` message to the Pi session. The message includes the newest 12,000 characters and the log path. It uses `triggerTurn: false`, so it never starts an agent turn. Calls without speech add nothing. Later carryover skips these summaries.

## Data and trust boundaries

- The API key comes from `GEMINI_API_KEY` or `GOOGLE_API_KEY`. It is held as a redacted value and sent in the `x-goog-api-key` header, never in the URL.
- A custom WebSocket URL must use Google's Gemini host over `wss:` or a loopback address over `ws:`.
- The settings writer refuses files that contain known credential keys, malformed JSON, or symbolic links.
- Microphone audio, bounded carryover, task progress, and Pi's final answer cross the boundary to Google. Interactions are created with `store: false`.
- `boundPiAnswer()` removes marked analysis and commentary blocks, omits binary data, and shortens answers over 14,000 characters to their start and end.
- Incoming Gemini messages are decoded through schemas before they reach a reducer.
- Session logs omit raw audio and redact recognized credentials. They still contain transcripts and tool data.

## Constraints

- Capture is mono 16-bit PCM at 16 kHz in 40 ms frames of 1,280 bytes. Playback is 24 kHz.
- The Rust host is required. There is no fallback audio backend.
- The host opens the saved `inputDevice` and `outputDevice`, or the system defaults when they are empty or not found.
- Pi loads `extensions/voice.ts` directly. `dist/` exists only for type-checked builds and tests, because `pi install` from Git omits TypeScript.
- Separate input and output devices can drift apart and weaken echo cancellation. The host reports this as a device warning.
- Voice requires Pi's native TUI.
- Gemini usage and Pi model usage are billed separately.
