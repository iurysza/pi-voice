<p align="center">
  <img src="./assets/pi-voice-cover.png" alt="Layered matte-obsidian 2.5D acoustic relief with a voice waveform and terminal conversation linked in a shared bidirectional cyan and violet loop" width="100%">
</p>

<h1 align="center">Pi Voice</h1>

<p align="center">Talk to your coding agent, and keep talking while it works.</p>

<p align="center">
  <a href="https://github.com/iurysza/pi-voice/actions/workflows/ci.yml"><img src="https://github.com/iurysza/pi-voice/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-3b82f6" alt="MIT licence"></a>
  <a href="https://github.com/badlogic/pi-mono"><img src="https://img.shields.io/badge/Pi-%3E%3D1.0.0%20(tested%201.11.0)-7c3aed" alt="Pi 1.0.0 or later, tested on 1.11.0"></a>
  <img src="https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20(experimental)-2563eb" alt="macOS, with experimental Linux support">
</p>

Pi Voice adds live speech to [Pi](https://github.com/badlogic/pi-mono). Google Gemini Live runs the conversation while your Pi agent codes with your model, tools and context. A local Rust host handles echo cancellation for speakers, and an inline strip shows captions, task status and cost.

## Demo

https://github.com/user-attachments/assets/f26df998-78da-4570-969e-1e88344704f8

## Quick start

You need Pi `>=1.0.0` (tested on `1.11.0`), Node `>=22.19.0`, Rust `>=1.91` (`cargo`) and a [Gemini API key](https://aistudio.google.com/apikey) with Live API access. Experimental Linux support also needs `pkg-config` and ALSA headers (`libasound2-dev` on Debian and Ubuntu).

```sh
pi install https://github.com/iurysza/pi-voice
export GEMINI_API_KEY="your-key"
pi
```

The first install compiles the Rust audio host and takes a few minutes. Inside Pi, run `/voice` and pick a mode. On macOS, grant your terminal microphone access when prompted.

## How it works

```mermaid
flowchart LR
  You <-->|speech| Host[Rust audio host]
  Host <-->|audio| Gemini[Gemini Live]
  Gemini -->|task| Pi[Your Pi agent]
  Pi -->|progress and result| Gemini
```

1. You talk to Gemini Live, which answers quick questions itself.
2. Gemini sends coding tasks to your Pi session as visible messages, one at a time.
3. You can keep talking while Pi works to steer or cancel the task. If a task takes longer than about 10 seconds, Gemini gets a progress update.
4. When you hang up, Pi Voice adds a collapsible transcript card without starting a turn. Running Pi tasks keep going.

## Modes and cost

| | `duplex` (default) | `live` |
| --- | --- | --- |
| Model | `gemini-live-duplex-1` | `gemini-live-1` |
| Speech | Both sides talk at once | Turn-based (speaking interrupts the reply) |
| Pi results | Model waits or checks | Pushed into the call |
| Cost estimate | $0.09 a minute connected, plus thinking tokens | About $0.023 an active minute (token-billed) |
| Idle auto-stop | 2 minutes by default | None |
| Best for | Pairing and thinking out loud | Lower cost and multilingual use |

Muting does not pause duplex billing. Idle auto-stop does not end a call while a Pi task runs. Estimates exclude Pi model usage. Check [Google's pricing](https://ai.google.dev/gemini-api/docs/pricing) for current rates.

## Controls

| Command | Action |
| --- | --- |
| `/voice` | Open the voice menu |
| `/voice start` | Toggle a call in your default mode |
| `/voice start duplex` or `live` | Start in that mode (restarts an active call) |
| `/voice stop` | Hang up |
| `/voice mute` or `Alt+M` | Toggle microphone mute |
| `/voice mode` | Show default mode (append `duplex` or `live` to save) |
| `/voice settings` | Edit voice, style and UI preferences |
| `/voice status` | Show mode, duration, cost, task and log path |
| `/voice log` | Show the log path |

## Settings

Use `/voice settings` or edit `~/.config/pi-voice/settings.json` with only the keys you want to override.

| Key | Default | Notes |
| --- | --- | --- |
| `mode` | `"duplex"` | `duplex` or `live` |
| `voice` | `"Aoede"` | Prebuilt Gemini voice |
| `duplexStyle` | `"balanced"` | `balanced`, `warm`, `sparring` or `quiet` (duplex only) |
| `thinkingLevel` | `"low"` | `low`, `medium` or `high` |
| `duplexIdleTimeoutMin` | `2` | `0` to `120` (`0` disables auto-stop) |
| `googleSearch` | `false` | Allow Gemini web search |
| `voiceInstructions` | `""` | Extra persona or speaking style |
| `liveInstructions` | `""` | Replace the base voice prompt |
| `muteShortcut` | `"alt+m"` | Restart Pi to apply |
| `showStrip` | `true` | Show captions, levels, task and cost |
| `showStatusLine` | `true` | One-line status when the strip is off |
| `model` | `""` | Override the active mode's model |
| `inputDevice` | `""` | Microphone name (system default if empty) |
| `outputDevice` | `""` | Speaker name (system default if empty) |

Use the full device name (case does not matter). Device changes apply to the next call. If Pi Voice cannot find a device, it shows a warning and uses the system default. Set your API key with `GEMINI_API_KEY` or `GOOGLE_API_KEY`, not in `settings.json`.

## Logs and privacy

During a call, Pi Voice sends Google your microphone audio and up to 3 recent Pi turns. It also sends task progress and results, which can include code, commands or file names.

Local JSONL logs live in `~/.local/state/pi-voice/sessions/` (override with `PI_VOICE_LOG_DIR`). They store transcripts, task activity, errors and usage without raw audio. Pi Voice redacts known API keys and auth headers, but treat logs as private.

Transcript cards hold up to 12,000 characters, link to the log and expand with `Ctrl+O`. Your Pi provider can see the card on the next turn.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| `Rust audio host missing` | Install Rust, then run `pi remove` and `pi install` with the same URL. In a clone, run `npm run build:host` |
| `Gemini voice needs GEMINI_API_KEY` | Export the key in the shell that starts Pi |
| `Gemini rejected GEMINI_API_KEY` | Check the key and Live API access |
| The voice hears itself | Use headphones, or use one device for microphone and speakers |
| No microphone input | Check terminal microphone permission and `inputDevice` |

## Development

Clone and install locally so Pi loads your TypeScript source directly. Restart Pi to pick up edits.

```sh
git clone https://github.com/iurysza/pi-voice.git
cd pi-voice
npm install
pi install "$PWD"
```

Run checks before opening a pull request:

```sh
npm run quality
cargo test --manifest-path host/Cargo.toml
```

Tests run offline without a microphone or API key. Set `PI_VOICE_SKIP_HOST=1` to skip building the Rust host.

| Path | Contents |
| --- | --- |
| [`src/core/`](./src/core) | Pure state machines for sessions, tasks, captions and the Gemini protocol |
| [`src/shell/`](./src/shell) | WebSocket, audio host, Pi events, settings, logs and UI |
| [`extensions/voice.ts`](./extensions/voice.ts) | `/voice` command and Pi integration |
| [`host/`](./host/README.md) | Rust audio capture, playback and echo cancellation |

See the [architecture guide](./ai-artifacts/architecture.md) for system design.

## Licence

Pi Voice is [MIT](./LICENSE) licensed. The audio host in [`host/`](./host/README.md) is Apache-2.0 and includes code adapted from Codex.
