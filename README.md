<p align="center">
  <img src="./assets/pi-voice-cover.png" alt="A pixel-art microphone, waveform, and code screens at a midnight terminal desk" width="100%">
</p>

<h1 align="center">Pi Voice</h1>

<p align="center">Full-duplex voice pair programming inside Pi, built on Google's Live Interactions API and a real-time Rust WebRTC AEC audio host.</p>

<p align="center">
  <a href="https://github.com/iurysza/pi-voice/actions/workflows/ci.yml"><img src="https://github.com/iurysza/pi-voice/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-3b82f6" alt="MIT licence"></a>
  <a href="https://github.com/badlogic/pi-mono"><img src="https://img.shields.io/badge/Pi-1.10.0-7c3aed" alt="Pi 1.10.0"></a>
  <img src="https://img.shields.io/badge/platforms-macOS%20%7C%20Linux-2563eb" alt="macOS and Linux">
</p>

Pi Voice is a [Pi](https://github.com/badlogic/pi-mono) extension for hands-free coding sessions. Google Gemini Live (`gemini-live-duplex-1` for true full-duplex overlap, or `gemini-live-1` for low-cost multilingual coding) handles the spoken conversation while Pi runs your real coding tools and workspace turns.

## Architecture

Pi Voice v2 follows **Functional Core, Imperative Shell, plus a Real-Time Rust Audio Host**:

- **Functional Core (`src/core/`)**: Pure TypeScript discriminated-union state machines with zero I/O or wall-clock dependencies:
  - `session.ts`: `SessionState` (`idle | connecting | live | stopping`), `ModeCapabilities` (`duplex` vs `live`), transparent `interaction.requires_reconnection` recovery, and Duplex idle cost guard.
  - `task-ledger.ts`: Versioned Jarvis-inspired `TaskLedger` coordinating fast-ack tools (`pi_run`, `pi_wait`, `pi_steer`, `pi_cancel`) within 10–12 s windows, duplicate guards, late-settlement gating, and ~3,500-token head+tail answer bounding.
  - `captions.ts`: 3-row Rolling Captions keyed by `transcript_id` and speaker with 900 ms merge windows.
  - `live-interactions.ts`: Pure `/v1beta/interactions/live` wire codec with create-time `input_mode: "silent"` carryover and `interaction.status_update` usage tracking.
  - `prompt.ts` & `view-model.ts`: Lean peer system prompt, verbatim Duplex `Backchannel` / `Interruption` presets, and pure voice-strip projections.
- **Imperative Shell (`src/shell/`, `extensions/voice.ts`)**: Thin WebSocket client (`LiveSessionPort`), Rust host IPC client (`1,280`-byte 40 ms 16 kHz passthrough + fd 3 `M`/`U`/`F` soft-mute/flush), Pi event bridge (`tool_execution_start/end`, `ui_prompt_start/end`, `agent_end`, `agent_settled`), and TUI strip/settings overlays.
- **Real-Time Rust Audio Host (`host/src/`)**: CoreAudio/CPAL I/O, WebRTC AEC3/NS/AGC (`sonora`), `rubato` 48 kHz → 16 kHz capture framing, soft-mute zero-PCM pacing, and clickless bounded playout (`240 ms` on Duplex, `500 ms` on Live).

## Requirements

- Pi `>=1.0.0`, Node `>=22.19.0`
- Rust toolchain (`cargo`) to compile `host/target/release/pi-voice-host` (`npm run build:host`)
- `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) exported in your shell environment (never stored in settings files)

```sh
export GEMINI_API_KEY=...
pi
```

## Controls

| Control | What it does |
| --- | --- |
| `/voice` | Open the Voice action menu. |
| `/voice start [duplex\|live]` | Start voice (or toggle stop when already active with no mode argument). |
| `/voice stop` | Stop the active voice session cleanly. |
| `/voice mute` (or `Alt+M`) | Soft-mute/unmute microphone while keeping CoreAudio & AEC3 warm. |
| `/voice mode <duplex\|live>` | View or save default mode (`duplex` = `gemini-live-duplex-1`, `live` = `gemini-live-1`). |
| `/voice settings` | Configure mode, Gemini voice, thinking level, Duplex style, Google Search, idle auto-stop, and audio devices. |
| `/voice status` | Show active mode, model, duration, estimated cost, running Pi task, and session log path. |
| `/voice log` | Show the current Pi session's persistent voice transcript and debug log path. |

## Modes & Cost

| Mode | Model | Feel | Billing & Idle |
| --- | --- | --- | --- |
| `duplex` (default) | `gemini-live-duplex-1` | True full-duplex overlap, backchannels, smooth barge-in | `$0.09/min` continuous; 5-minute idle auto-stop guard (configurable, `0` = off) |
| `live` | `gemini-live-1` | Turn-based, 70+ languages, proactive Pi text pushes | Token-billed (~`$0.023/active min`), auto-suspends when idle |

## Settings (`~/.config/pi-voice/settings.json`)

```json
{
  "mode": "duplex",
  "model": "",
  "voice": "Aoede",
  "thinkingLevel": "medium",
  "duplexStyle": "balanced",
  "googleSearch": false,
  "duplexIdleTimeoutMin": 5,
  "inputDevice": "",
  "outputDevice": "",
  "muteShortcut": "alt+m",
  "showStrip": true,
  "showStatusLine": true
}
```

Legacy v1 keys (`provider`, `halfDuplex`, `vadThreshold`, `audioHost`, etc.) are automatically migrated on load and pruned on save.

## Session debug logs (`~/.local/state/pi-voice/sessions/`)

Each voice run appends structured JSONL events (session start/end, finalized user and model transcripts, tool calls and results, Pi delegation steps, reconnects, device warnings, and usage) to `~/.local/state/pi-voice/sessions/<piSessionId>.jsonl` (or `ephemeral-<timestamp>-<id>.jsonl` when no Pi session ID exists; override the directory with `PI_VOICE_LOG_DIR`).

Starting voice also appends a `pi-voice.session` custom entry to the Pi session JSONL pointing back to the voice log path without adding anything to LLM context. When a call ends (hang-up, idle timeout, or disconnect) and anything was said, Pi Voice adds one `pi-voice.call-summary` message to the Pi session: the call's `[User]` / `[Voice]` transcript (newest 12,000 chars, with a pointer to the log for earlier turns) plus the log path. It renders as a collapsible card (`Ctrl+O` shows the transcript), does not start an agent turn, and gives your next typed request the call as context. Run `/voice log` or `/voice status` to view the active log path. API keys, auth headers, and raw audio payloads are never written to the log.

## Development

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run quality
cargo test --manifest-path host/Cargo.toml
```

## Licence

[MIT](LICENSE)
