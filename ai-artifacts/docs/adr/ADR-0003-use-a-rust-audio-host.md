---
description: Records the move from SoX subprocesses to a Rust audio host with echo cancellation.
---

# ADR-0003: Use a Rust audio host

> **Quick Reference** | Status: Accepted | Date: 2026-12-16
> **Decision**: Run one Rust child process for capture, playback, echo cancellation, noise suppression, and gain control.
> **Context**: Full-duplex speech keeps the microphone open while the speaker plays, which SoX could not do without echo.
> **Supersedes**: [ADR-0002](./ADR-0002-use-sox-for-terminal-audio.md)
> **Impact**: Installation, audio latency, echo behavior, mute, tests

This record was written after the change, from the v2 code and commit history.

---

## Context

In duplex mode, the user and the live model can speak at the same time. Echo cancellation needs both the microphone signal and the exact audio sent to the speaker. Separate SoX `rec` and `play` processes did not share that information.

## Decision

**We use `pi-voice-host`, a required Rust child process, for all local audio.**

It uses CPAL for devices, `sonora` for WebRTC-style audio processing, and `rubato` for resampling. Node exchanges PCM with it over standard streams and sends flush and mute commands through a separate pipe. The [host README](../../../host/README.md) defines the protocol.

## Alternatives considered

| Option | Benefit | Drawback |
| --- | --- | --- |
| Keep SoX | Small and easy to install | No echo cancellation |
| Browser WebRTC | Mature audio processing | Needs a browser or companion service |
| Native Node module | No child process | Ties a native build to the Node process |
| Rust child process | Microphone and speaker audio in one process, isolated failures, simple test port | Needs a Rust build |

## Consequences

- **Positive**: Echo cancellation, muting, and playback limits live in one process.
- **Positive**: Tests can use a fake `AudioHostPort` without audio devices.
- **Negative**: Users need Rust to build from source, and Linux also needs ALSA headers.
- **Negative**: There is no fallback when the host is missing.

## Related

The [runtime architecture](../../architecture.md#component-boundaries) shows the audio boundary. The [type breakdown](../../type-breakdown.md#microphone-audio) follows the audio data.
