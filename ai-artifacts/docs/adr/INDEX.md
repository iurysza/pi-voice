---
description: Routes Pi Voice changes to the decisions behind its model separation and audio boundary.
---

# Architectural decision records

Read this index when you need the reason behind a design. The [runtime architecture](../../architecture.md) shows where the decisions apply, and the [type breakdown](../../type-breakdown.md) points to the code.

## Active decisions

| ADR | Decision | Impact | Date |
| --- | --- | --- | --- |
| [0001](./ADR-0001-separate-conversation-from-coding.md) | Use a live model for conversation and Pi for coding work | Session orchestration, delegation, results, billing | 2026-09-19 |
| [0003](./ADR-0003-use-a-rust-audio-host.md) | Use a Rust process for local audio | Installation, latency, echo behavior, mute, tests | 2026-12-16 |

## Superseded decisions

| ADR | Decision | Replaced by |
| --- | --- | --- |
| [0002](./ADR-0002-use-sox-for-terminal-audio.md) | Use SoX behind the `Media` interface | [0003](./ADR-0003-use-a-rust-audio-host.md) |
