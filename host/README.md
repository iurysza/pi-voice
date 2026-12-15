# pi-voice-host

Duplex audio helper for pi-voice. One process replaces `rec` + `play`, and adds echo cancellation (AEC3), noise suppression and AGC through the [`sonora`](https://crates.io/crates/sonora) crate. The processing core is adapted from Codex `voice-host` (Apache-2.0, tag `rust-v0.155.0`).

## Protocol

- **stdin**: PCM to play. 24 000 Hz, mono, s16le.
- **stdout**: mic after AEC/NS/AGC. 24 000 Hz, mono, s16le, written in 960-byte blocks (480 samples, 20 ms).
- **stderr**: one JSON object per line. `{"event":"ready","inputRate":N,"outputRate":N}` once the devices are open; `{"event":"error","message":"..."}` before a non-zero exit. No audio content.
- **Exit**: 0 on stdin EOF after playback drains (or when stdout closes); 1 on device or processing failure. Stop with SIGTERM.
- **Flags**: `--list-devices` (JSON of default devices and rates), `--version`, `--control-fd N` (see Contract 2). Devices are the system defaults.
- **Mute** is the parent's job: discard stdout. The helper keeps capturing so AEC history stays warm.
- Capture older than 500 ms at processing time is an error (exit 1).

### Contract 2: flush (barge-in cut-off)

1. The parent opens a fourth stdio pipe, fd 3, and passes `--control-fd 3`.
2. The control stream carries one-byte commands. `F` (0x46) = flush: discard all playback audio not yet rendered, immediately. Unknown bytes are ignored. EOF on the control fd is not an error.
3. After a flush the helper keeps running and AEC state is kept. The next stdin bytes play normally.
4. Without `--control-fd` the helper behaves exactly as before. A control fd of 0–2 or a non-number is rejected with exit 1.

The helper reads stdin as fast as it arrives into an in-process buffer, so stale audio never waits in the kernel pipe. A feeder thread moves it through the resampler into a 0.5 s device queue. A flush clears the buffer, the resampler history, the partial block and the queue under one lock. It also advances a playback epoch, so the device callback drops the block it is part-way through.

Hidden test switch: `PI_VOICE_HOST_NO_AEC=1` disables the echo canceller (NS and AGC stay on).

## Build

Needs Rust ≥ 1.91 (`.tool-versions` pins 1.99.0 for asdf; run cargo from this directory).

```sh
cd packages/pi-voice/host && cargo build --release
# or from packages/pi-voice:
npm run build:host   # prints a fallback message instead of failing when cargo is missing
```

Binary: `target/release/pi-voice-host`.

## Test

```sh
cargo test          # synthetic frames, no devices; includes a real-time flush test
cargo clippy --all-targets
./target/release/pi-voice-host --list-devices

# Real devices: you should hear a 2 s tone; cap.raw is ~2 s of 24 kHz s16le.
sox -n -r 24000 -c 1 -b 16 -e signed -t raw tone.raw synth 2 sine 440
./target/release/pi-voice-host < tone.raw > cap.raw
PI_VOICE_HOST_NO_AEC=1 ./target/release/pi-voice-host < tone.raw > cap-noaec.raw
```
