# pi-voice-host

`pi-voice-host` is the audio process for Pi Voice. It captures the microphone, plays the voice, and applies echo cancellation (AEC3), noise suppression, and automatic gain control through [`sonora`](https://crates.io/crates/sonora).

Parts of the processing core are adapted from Codex `voice-host` (Apache-2.0, tag `rust-v0.155.0`).

## Build

You need Rust `>=1.91`. Linux also needs `pkg-config` and the ALSA development headers (`libasound2-dev` on Debian and Ubuntu).

From the repository root:

```sh
npm run build:host
```

Or build it directly:

```sh
cargo build --release --locked --manifest-path host/Cargo.toml
```

The binary is `host/target/release/pi-voice-host`. The npm script skips the build when `cargo` is missing or `PI_VOICE_SKIP_HOST=1` is set. Pi Voice cannot start a call without the binary. Set `PI_VOICE_HOST` to use a binary from another path.

## Protocol

All audio is mono signed 16-bit little-endian PCM.

| Stream | Content |
| --- | --- |
| stdin | 24 kHz audio to play |
| stdout | Processed microphone audio in fixed-size frames |
| stderr | One JSON event per line, with no audio |
| control fd | Optional one-byte commands |

Pi Voice starts the host with these options:

```sh
pi-voice-host --control-fd 3 --capture-rate 16000 --frame-ms 40 --max-playout-ms 240
```

Each capture frame is then 1,280 bytes. Duplex uses a 240 ms playout limit and live uses 500 ms.

### Options

| Option | Default | Values |
| --- | --- | --- |
| `--control-fd N` | Off | A file descriptor above 2 |
| `--capture-rate N` | `24000` | `16000` or `24000` |
| `--frame-ms N` | `20` | `20` or `40` |
| `--max-playout-ms N` | Off | `40` to `10000` |
| `--input-device NAME` | System default | An input device name |
| `--output-device NAME` | System default | An output device name |
| `--list-devices` | | Print the default devices and rates as JSON |
| `--version` | | Print the version |

Device names match exactly first, then ignoring case. If a name is not found, the host sends a `device_warning` event and opens the system default. Pi Voice passes these options when `inputDevice` or `outputDevice` is set.

### Control commands

| Byte | Action |
| --- | --- |
| `F` | Discard audio that has not played yet |
| `M` | Mute: output silent frames while capture and echo cancellation keep running |
| `U` | Unmute |

The host ignores unknown bytes. Closing the control pipe is not an error.

### Events

| Event | Meaning |
| --- | --- |
| `ready` | Devices are open. Includes input, output, and capture rates, frame size, and playout limit. |
| `device_warning` | `reason` is `separate_clock_domains` when input and output appear to use separate hardware clocks, which can weaken echo cancellation, or `device_not_found` when a requested device is missing. For `device_not_found`, `input` and `output` hold only the missing names. |
| `error` | A fatal error. The host then exits with code 1. |

The host exits with code 0 after stdin closes and playback finishes, or when stdout closes. Capture audio that waits more than 500 ms for processing is a fatal error.

### Playback limit

When buffered audio passes `--max-playout-ms`, the host removes silence first, then plays about 6% faster until it catches up. It drops speech only above twice the limit or 600 ms, whichever is higher. Without the option, it applies no trimming or catch-up.

## Test

Run these from the `host/` directory:

```sh
cargo test
cargo clippy --all-targets
```

The tests use synthetic audio and no devices. To check real devices, build the host and install SoX for the test tone:

```sh
./target/release/pi-voice-host --list-devices
sox -n -r 24000 -c 1 -b 16 -e signed -t raw tone.raw synth 2 sine 440
./target/release/pi-voice-host < tone.raw > cap.raw
PI_VOICE_HOST_NO_AEC=1 ./target/release/pi-voice-host < tone.raw > cap-noaec.raw
```

You should hear a two-second tone. Each capture file should hold about two seconds of 24 kHz audio. `PI_VOICE_HOST_NO_AEC=1` disables echo cancellation for comparison.

## Licence

Apache-2.0, as declared in [`Cargo.toml`](./Cargo.toml).
