---
description: Start here to understand Pi Voice's language, architecture, type flow, and accepted decisions.
---

# Pi Voice knowledge base

Pi Voice adds spoken interaction to Pi without moving coding work out of the active Pi agent. Gemini Live handles the conversation, a Rust process handles local audio, and Pi does the coding.

| Need | Read |
| --- | --- |
| The meaning of a term such as *live model* or *delegation* | [Domain language](./CONTEXT.md) |
| Which component owns a behavior | [Runtime architecture](./architecture.md) |
| Which module, type, or function to change | [Type breakdown](./type-breakdown.md) |
| Why the design looks this way | [Architectural decision records](./docs/adr/INDEX.md) |
| How the Rust process and its protocol work | [Audio host](../host/README.md) |

## Suggested routes

- **Spoken requests and Pi results**: read the [delegation sequence](./architecture.md#delegating-a-coding-request), then the [delegation flow](./type-breakdown.md#delegate-a-request).
- **Capture, playback, echo, or latency**: read the [audio host decision](./docs/adr/ADR-0003-use-a-rust-audio-host.md), then the [microphone flow](./type-breakdown.md#microphone-audio).
- **Startup, reconnection, or shutdown**: read the [session state model](./architecture.md#session-state), then the [startup flow](./type-breakdown.md#start-a-session).
- **Pi version support**: read the [Pi dependency notes](./pi-1.5-dependency-update.md). They cover the current range and the earlier exact pins.
