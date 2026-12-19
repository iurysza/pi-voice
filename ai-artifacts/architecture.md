---
description: Maps Pi Voice's runtime boundaries, session lifecycle, trust model, and delegation flow.
---

# Pi Voice architecture

Pi Voice separates low-latency conversation from coding work. The live model listens, speaks, and decides when a request needs tools. The Pi agent keeps project context, selects tools, and completes the work. The [domain language](./CONTEXT.md) defines the actors in this model, while the [execution and type flow](./type-breakdown.md) maps these boundaries to concrete modules and types. The [two-model decision](./docs/adr/ADR-0001-separate-conversation-from-coding.md) explains why this separation is deliberate.

## System context

```mermaid
flowchart LR
  User[User]

  subgraph Local[Local Pi process]
    Capture[SoX capture]
    Session[Pi Voice session]
    Playback[SoX playback]
    Pi[Pi agent]
  end

  Realtime[OpenAI Realtime or Gemini Live]

  User -->|speech| Capture
  Capture -->|24 kHz PCM| Session
  Session <-->|audio and Realtime events| Realtime
  Session -->|visible delegation| Pi
  Pi -->|user-facing result| Session
  Session -->|24 kHz PCM| Playback
  Playback -->|speech| User
```

The OpenAI Realtime connection never receives Pi's private reasoning or raw tool output. Pi Voice returns only a bounded, user-facing result.

## Component boundaries

```mermaid
flowchart TB
  Extension[Extension integration<br/>extensions/voice.ts]
  Coordinator[Session coordinator<br/>src/session.ts + src/domain.ts]
  Media[Media port<br/>src/media.ts]
  Transport[Transport port<br/>src/transport.ts, src/gemini-transport.ts]
  Protocol[Realtime protocol<br/>src/protocol.ts]
  Delegation[Delegation boundary<br/>src/delegation.ts]
  Config[Settings and prompt<br/>src/settings.ts + src/prompt.ts]

  Extension --> Coordinator
  Extension --> Config
  Coordinator --> Media
  Coordinator --> Transport
  Transport --> Protocol
  Coordinator --> Delegation
  Extension --> Delegation
```

| Boundary | Owns | Does not own |
| --- | --- | --- |
| Extension integration | `/voice`, Pi events, overlays, visible messages, session lifetime | Audio framing or Realtime event parsing |
| Session coordinator | State transitions, capture and playback gates, delegation sequencing | Pi UI rendering or WebSocket details |
| Media port | Microphone frames, player writes, SoX process lifetime | Speech detection or conversation state |
| Transport port | WebSocket lifetime, outbound queue, typed inbound events | Pi turns or terminal UI |
| Realtime protocol | OpenAI event shapes (`src/protocol.ts`), Gemini Live messages and the 24→16 kHz downsampler (`src/gemini.ts`), tool registration, audio and result messages. Both decode to the same `Inbound` events. | Network I/O |
| Provider selection | `src/providers.ts` and `resolveSession` in `src/settings.ts`: provider, model, voice and endpoint per session, with cross-provider fallbacks | Credentials (read from env at start) |
| Delegation boundary | Visible request wrapper and safe result filter | Coding work |
| Call summary | `src/core/call-summary.ts`: on call end, the runtime turns that call's flushed transcript into one `pi-voice.call-summary` message (`[User]`/`[Voice]` lines, newest 12k chars, JSONL log path), sent with `triggerTurn: false` and rendered by `renderCallSummary`. Zero-turn calls inject nothing. Carryover skips these messages. | Starting agent turns |
| Settings and prompt | Defaults, validation, persistence, live-model instructions, bounded session carryover (`src/context-carryover.ts`) | API credentials |

`VoiceLoop` depends on the `Media`, `Transport`, and `Host` interfaces. Fake implementations use those same ports in deterministic tests.

## Starting a voice session

```mermaid
sequenceDiagram
  actor User
  participant Extension as Pi extension
  participant Settings
  participant Media as SoX media
  participant Transport as Realtime transport
  participant Model as Live model

  User->>Extension: /voice start
  Extension->>Settings: loadSettings()
  Settings-->>Extension: VoiceSettings
  Extension->>Media: acquire capture and playback
  Extension->>Transport: acquire WebSocket
  Extension->>Transport: session.update
  Transport->>Model: instructions, audio config, delegate_to_pi
  Model-->>Transport: session.created or session.updated
  Transport-->>Extension: session_ready
  Extension-->>User: listening
```

A session becomes active after local resources start and the Realtime endpoint reports a session event. A ten-second timeout closes the resources and permits one clean retry.

## Delegating a coding request

```mermaid
sequenceDiagram
  actor User
  participant Media as SoX capture
  participant Model as Live model
  participant Session as VoiceLoop
  participant Pi as Pi agent
  participant Speaker as SoX playback

  User->>Media: speaks
  Media->>Session: PCM frames
  Session->>Model: input_audio_buffer.append
  Model-->>Session: delegate_to_pi(input)
  Session->>Pi: visible realtime_delegation
  Pi-->>Session: user-facing result
  Session->>Model: BACKEND result + function output
  Model-->>Session: audio deltas
  Session->>Speaker: PCM bytes
  Speaker-->>User: spoken result
```

The live model can answer a self-contained spoken question without delegation. Requests that need files, commands, lookups, or tools cross the visible delegation boundary.

Pi Voice ignores duplicate handoff identifiers. It also ties queued speech to an input generation, so a result from an older spoken turn cannot play after typed input supersedes that turn.

## Session state

```mermaid
stateDiagram-v2
  [*] --> inactive
  inactive --> starting: start
  starting --> active: local resources and Realtime ready
  starting --> stopping: stop or startup retry
  active --> stopping: stop, restart, or shutdown
  stopping --> inactive: resources close
  starting --> inactive: fatal failure
  active --> inactive: fatal failure or socket close
```

The lifecycle has four phases. Muted and typing are flags within `starting` or `active`, not separate phases.

| Condition | Presented state | Capture | Playback |
| --- | --- | --- | --- |
| `phase === "starting"` | connecting | Enabled unless muted | Gated until active |
| Active and `microphoneMuted` | muted | Disabled | Allowed when the latest input was voice |
| Active and `speakerSuppressed` | typing | Enabled unless muted | Disabled |
| Active without either flag | listening | Enabled | Allowed when the latest input was voice |
| `phase === "stopping"` | stopping | Disabled | Disabled |

A failure resets the lifecycle to `inactive` and stores a message for the host to report.

## Data and trust boundaries

- Pi Voice reads `OPENAI_API_KEY` from the process environment. It redacts the value inside the Effect runtime and never writes it to settings.
- `~/.config/pi-voice/settings.json` contains preferences only. The settings writer refuses credential-bearing, malformed, or symbolic-link files.
- Microphone audio and conversation text cross the provider boundary (OpenAI Realtime or Gemini Live). Gemini auth uses the `x-goog-api-key` header so the key never appears in a URL or log.
- Delegations enter the Pi transcript as visible `pi-voice.delegation` messages.
- Pi results return to the live model only when `speakableFinalText()` accepts them. Empty text, private analysis, private commentary, and results over the token limit are not spoken.
- A deliberate stop can flush unfinished user speech as a final delegation. A restart abandons unfinished speech to avoid creating an unintended Pi turn.

## Constraints

- Realtime PCM uses signed mono 16-bit audio at 24 kHz.
- SoX keeps audio local until Pi Voice sends microphone frames to OpenAI.
- SoX does not provide acoustic echo cancellation. Headphones prevent speaker-to-microphone feedback.
- OpenAI Realtime usage and Pi coding turns use separate providers and billing paths.
- Pi Voice supports the native Pi TUI and pins its compatible Pi version.
