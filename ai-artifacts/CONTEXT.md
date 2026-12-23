---
description: Defines the domain language for Pi Voice's two-model conversation and coding architecture.
---

# Pi Voice context

Pi Voice adds a spoken interface to Pi without replacing Pi as the coding agent. The live model manages the conversation. Pi keeps the project context, tools, and responsibility for coding work. These terms are shared by the [runtime architecture](./architecture.md) and the [type breakdown](./type-breakdown.md).

## Model

```mermaid
flowchart LR
  User <-->|speech| VoiceSession
  VoiceSession <-->|audio and tool calls| LiveModel
  LiveModel -->|work request| Delegation
  Delegation -->|visible request| PiAgent
  PiAgent -->|progress and result| TaskLedger
  TaskLedger -->|tool result| LiveModel
```

## Language

**Voice session**:
The temporary spoken interaction between starting and stopping voice. It owns the audio host and the live-model connection. User-facing text may say "call".
_Avoid_: chat session

**Live model**:
The Gemini Live model that receives audio, speaks, and asks for coding work when needed.
_Avoid_: coding agent, backend

**Mode**:
The conversation style and capabilities of a voice session: `duplex` or `live`.
_Avoid_: provider

**Pi agent**:
The user's active Pi agent. It completes delegated work with its normal context and tools.
_Avoid_: voice model

**Delegation**:
A visible request from the live model to the Pi agent, sent as a `pi-voice.delegation` message.
_Avoid_: hidden prompt, internal message

**Task ledger**:
The state machine that tracks the one active delegated task, its progress, and its unreported result.
_Avoid_: queue

**User-facing result**:
Pi's bounded final answer returned to the live model. It omits marked private text and binary data.
_Avoid_: agent transcript, model reasoning

**Audio host**:
The Rust child process that captures and plays audio, with echo cancellation, noise suppression, and gain control.
_Avoid_: media server

**Capture**:
Processed microphone PCM sent to the live model.
_Avoid_: recording

**Playback**:
PCM received from the live model and written to the speaker.
_Avoid_: audio output

**Carryover**:
Recent Pi turns sent silently to the live model when a session starts.
_Avoid_: memory

**Call summary**:
The transcript message added to the Pi session after a call with speech.
_Avoid_: generated summary
