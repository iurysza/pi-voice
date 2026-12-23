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

Pi Voice is an extension for [Pi](https://github.com/badlogic/pi-mono), the terminal coding agent. Google Gemini Live handles the conversation. Your Pi agent does the coding, with the model, tools, and project context you already use.

- **Speak naturally.** In duplex mode, you and the voice can talk at the same time.
- **Keep talking while Pi works.** Ask for progress, change direction, or cancel a task by voice.
- **Use your speakers.** Built-in echo cancellation reduces how much of its own voice the model hears.
- **See the conversation.** Rolling captions, task status, and estimated cost sit in a strip inside Pi.
- **Continue by typing.** When you hang up, the call transcript joins your Pi session as a collapsible card.

## Demo

https://github.com/user-attachments/assets/f26df998-78da-4570-969e-1e88344704f8

## Quick start

You need:

- Pi `>=1.0.0` (tested on `1.11.0`)
- Node `>=22.19.0`
- Rust `>=1.91` with `cargo`, to build the audio host
- A [Gemini API key](https://aistudio.google.com/apikey) with Live API access

On Linux, you also need `pkg-config` and the ALSA development headers (`libasound2-dev` on Debian and Ubuntu). Linux support is experimental.

**1. Install**

```sh
pi install https://github.com/iurysza/pi-voice
```

Pi clones the repository, installs its dependencies, and compiles the audio host. The first build can take a few minutes. If `cargo` is missing, the install still succeeds but calls cannot start: install Rust, then run `pi remove` and `pi install` with the same URL.

**2. Start talking**

```sh
export GEMINI_API_KEY="your-key"
pi
```

Run `/voice` inside Pi and choose a mode. On macOS, allow your terminal to use the microphone when asked.

## How it works

```mermaid
flowchart LR
  You <-->|speech| Host[Rust audio host]
  Host <-->|audio| Gemini[Gemini Live]
  Gemini -->|task| Pi[Your Pi agent]
  Pi -->|progress and result| Gemini
```

1. **You talk to Gemini Live.** It answers quick questions itself.
2. **It hands workspace tasks to Pi.** Reading files, running commands, editing, and testing all happen in your normal Pi session. Each request appears there as a message you can inspect.
3. **The conversation stays open.** If a task takes longer than about 10 seconds, the voice model gets a progress update and can keep talking. Only one voice task runs at a time.
4. **You can step in.** Say "use the other file" to steer the task, or "stop" to cancel it. If Pi needs approval, answer in the terminal.
5. **You hang up.** Pi Voice adds a transcript card to the session without starting an agent turn. Your next typed request can refer to the call.

Hanging up does not cancel a task that Pi has already started.

## Modes and cost

| | `duplex` (default) | `live` |
| --- | --- | --- |
| Model | `gemini-live-duplex-1` | `gemini-live-1` |
| Conversation | Both sides can talk at once, with short acknowledgements while you speak | Turn-based; speaking interrupts the reply |
| Finished Pi tasks | The voice model waits for or checks the result | Pi Voice can push the result into the conversation |
| Estimated cost | $0.09 per minute connected, plus thinking tokens | Billed by token, about $0.023 per active minute |
| Idle auto-stop | After 2 minutes by default | None |
| Good for | Pairing and thinking out loud | Lower cost and multilingual use |

Muting does not pause duplex billing. The idle timer stops an unused duplex session, but not while a Pi task is running.

Costs are estimates based on rates built into Pi Voice. Check [Google's pricing](https://ai.google.dev/gemini-api/docs/pricing) for current rates. Pi's own model usage is separate.

## Controls

| Command | What it does |
| --- | --- |
| `/voice` | Open the voice menu |
| `/voice start` | Start in your default mode, or stop if voice is active |
| `/voice start duplex` or `/voice start live` | Start in that mode, restarting any active call |
| `/voice stop` | Hang up |
| `/voice mute` or `Alt+M` | Mute or unmute the microphone during a call |
| `/voice mode` | Show the default mode |
| `/voice mode duplex` or `/voice mode live` | Save the default mode |
| `/voice settings` | Change the voice, persona, conversation style, and other preferences |
| `/voice status` | Show the mode, duration, estimated cost, current task, and log path |
| `/voice log` | Show the log path |

## Settings

Use `/voice settings`, or edit `~/.config/pi-voice/settings.json`. The file only needs values that differ from the defaults:

```json
{
  "mode": "live",
  "voice": "Kore",
  "duplexIdleTimeoutMin": 5
}
```

| Key | Default | Notes |
| --- | --- | --- |
| `mode` | `"duplex"` | `duplex` or `live` |
| `voice` | `"Aoede"` | A prebuilt Gemini voice |
| `duplexStyle` | `"balanced"` | `balanced`, `warm`, `sparring`, or `quiet`; duplex only |
| `thinkingLevel` | `"low"` | `low`, `medium`, or `high` |
| `duplexIdleTimeoutMin` | `2` | `0` to `120`; `0` turns auto-stop off |
| `googleSearch` | `false` | Let the voice model search the web |
| `voiceInstructions` | `""` | Extra persona or speaking style |
| `liveInstructions` | `""` | Replaces the base voice prompt |
| `muteShortcut` | `"alt+m"` | Restart Pi after changing it |
| `showStrip` | `true` | Show captions, levels, task, and cost |
| `showStatusLine` | `true` | Show a one-line status when the strip is off |
| `model` | `""` | Override the model for the chosen mode |
| `inputDevice` | `""` | Microphone name; empty uses the system default |
| `outputDevice` | `""` | Speaker name; empty uses the system default |

Audio uses your system's default input and output devices unless you set `inputDevice` or `outputDevice`. Use the full device name as your system shows it; case does not matter. If a device is not found, Pi Voice shows a warning and uses the system default. Changes apply to the next call.

The API key comes only from `GEMINI_API_KEY` or `GOOGLE_API_KEY`. Do not put it in the settings file. Pi Voice converts supported v1 settings when it loads them and removes retired keys when you save.

## Session logs and privacy

During a call, Pi Voice sends these to Google:

- Microphone audio
- Up to three recent Pi turns, as background context
- Task progress and Pi's final answers, which can include code, commands, or file names

Pi Voice also keeps a local JSONL log for each Pi session in `~/.local/state/pi-voice/sessions/`. It records transcripts, task requests, tool activity, errors, and usage. Set `PI_VOICE_LOG_DIR` to use another folder.

Logs do not include raw audio. Pi Voice redacts API keys and auth headers it recognizes, but the logs still contain what you said and what Pi returned. Treat them as private.

After a call with any speech, the transcript card holds up to 12,000 characters and links to the full log. Press `Ctrl+O` to expand it. The card becomes part of your Pi session, so your Pi model provider can receive it with your next request.

## Troubleshooting

| Problem | Try this |
| --- | --- |
| `Rust audio host missing` | Install Rust, then reinstall the package, or run `npm run build:host` in your clone |
| `Gemini voice needs GEMINI_API_KEY` | Export the key in the shell that starts Pi |
| `Gemini rejected GEMINI_API_KEY` | Check the key and its Live API access |
| The voice hears itself | Use headphones, or use one device for both microphone and speakers |
| No microphone input | Check your terminal's microphone permission and the selected input device |

## Development

To work on Pi Voice, install it from a clone. Pi loads the TypeScript source from that folder, so keep the clone and restart Pi to pick up changes.

```sh
git clone https://github.com/iurysza/pi-voice.git
cd pi-voice
npm install
pi install "$PWD"
```

`npm install` also builds the audio host. Before you open a pull request, run:

```sh
npm run quality
cargo test --manifest-path host/Cargo.toml
```

`npm run quality` runs lint, type checks, the build, tests, and a package dry run. The build includes the Rust host when `cargo` is available. Set `PI_VOICE_SKIP_HOST=1` to skip it. Tests need no microphone, network, or API key.

| Path | Contents |
| --- | --- |
| [`src/core/`](./src/core) | Pure state machines for sessions, tasks, captions, and the Gemini protocol |
| [`src/shell/`](./src/shell) | WebSocket, audio process, Pi events, settings, logs, and UI |
| [`extensions/voice.ts`](./extensions/voice.ts) | The `/voice` command and Pi integration |
| [`host/`](./host/README.md) | Rust audio capture, playback, and echo cancellation |

Start with the [architecture guide](./ai-artifacts/architecture.md) before making larger changes.

## Licence

Pi Voice is [MIT](./LICENSE) licensed. The audio host in [`host/`](./host/README.md) is Apache-2.0 and includes code adapted from Codex.
