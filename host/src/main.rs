//! pi-voice-host: stdin 24 kHz mono s16le → speaker; default mic → AEC/NS/AGC → stdout
//! 16 kHz or 24 kHz mono s16le. Diagnostics are JSON lines on stderr. Optional control fd for flush.
//! See README.md.

mod buffers;
mod devices;
mod playout;
mod processing;
mod resample;

use std::io::Read;
use std::io::Write;
use std::os::fd::FromRawFd;
use std::process::ExitCode;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::PoisonError;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;
use std::time::Duration;
use std::time::Instant;

use buffers::Buffers;
use buffers::DEFAULT_PLAYBACK_MS;
use playout::Playout;
use processing::CAPTURE_RATE_16K;
use processing::CAPTURE_RATE_24K;
use processing::FRAME_MS_20;
use processing::FRAME_MS_40;
use processing::Processor;
use serde_json::json;

/// Control command: discard all playback not yet rendered.
const FLUSH: u8 = b'F';
/// Control command: soft-mute mic (keep CoreAudio + AEC3 warm, emit zero-PCM frames).
const MUTE: u8 = b'M';
/// Control command: unmute mic (resume live AEC-processed PCM frames).
const UNMUTE: u8 = b'U';

fn event(value: serde_json::Value) {
    let mut err = std::io::stderr().lock();
    let _ = writeln!(err, "{value}");
}

fn fail(message: &str) -> ExitCode {
    event(json!({"event": "error", "message": message}));
    ExitCode::from(1)
}

#[derive(Debug, PartialEq, Eq)]
enum Command {
    Version,
    ListDevices,
    Run(RunConfig),
}

#[derive(Debug, Default, PartialEq, Eq)]
struct RunConfig {
    control_fd: Option<i32>,
    capture_rate: u32,
    frame_ms: u32,
    max_playout_ms: Option<u32>,
    /// `None` opens the system default.
    input_device: Option<String>,
    output_device: Option<String>,
}

/// A blank name means the system default.
fn device_name(value: &str) -> Option<String> {
    let name = value.trim();
    (!name.is_empty()).then(|| name.to_string())
}

fn parse_args(args: &[String]) -> Result<Command, String> {
    if args.len() == 1 {
        match args[0].as_str() {
            "--version" => return Ok(Command::Version),
            "--list-devices" => return Ok(Command::ListDevices),
            _ => {}
        }
    }
    let mut config = RunConfig {
        control_fd: None,
        capture_rate: CAPTURE_RATE_24K,
        frame_ms: FRAME_MS_20,
        max_playout_ms: None,
        input_device: None,
        output_device: None,
    };
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--control-fd" => {
                let value = args
                    .get(index + 1)
                    .ok_or_else(|| "missing value for --control-fd".to_string())?;
                match value.parse::<i32>() {
                    Ok(fd) if fd > 2 => config.control_fd = Some(fd),
                    _ => return Err(format!("invalid --control-fd {value}")),
                }
                index += 2;
            }
            "--capture-rate" => {
                let value = args
                    .get(index + 1)
                    .ok_or_else(|| "missing value for --capture-rate".to_string())?;
                match value.parse::<u32>() {
                    Ok(rate) if rate == CAPTURE_RATE_16K || rate == CAPTURE_RATE_24K => {
                        config.capture_rate = rate;
                    }
                    _ => {
                        return Err(format!(
                            "invalid --capture-rate {value} (expected 16000 or 24000)"
                        ));
                    }
                }
                index += 2;
            }
            "--frame-ms" => {
                let value = args
                    .get(index + 1)
                    .ok_or_else(|| "missing value for --frame-ms".to_string())?;
                match value.parse::<u32>() {
                    Ok(ms) if ms == FRAME_MS_20 || ms == FRAME_MS_40 => {
                        config.frame_ms = ms;
                    }
                    _ => {
                        return Err(format!("invalid --frame-ms {value} (expected 20 or 40)"));
                    }
                }
                index += 2;
            }
            "--max-playout-ms" => {
                let value = args
                    .get(index + 1)
                    .ok_or_else(|| "missing value for --max-playout-ms".to_string())?;
                match value.parse::<u32>() {
                    Ok(ms) if (40..=10_000).contains(&ms) => config.max_playout_ms = Some(ms),
                    _ => {
                        return Err(format!(
                            "invalid --max-playout-ms {value} (expected 40..=10000)"
                        ));
                    }
                }
                index += 2;
            }
            "--input-device" => {
                let value = args
                    .get(index + 1)
                    .ok_or_else(|| "missing value for --input-device".to_string())?;
                config.input_device = device_name(value);
                index += 2;
            }
            "--output-device" => {
                let value = args
                    .get(index + 1)
                    .ok_or_else(|| "missing value for --output-device".to_string())?;
                config.output_device = device_name(value);
                index += 2;
            }
            _ => return Err(format!("unknown arguments: {}", args.join(" "))),
        }
    }
    Ok(Command::Run(config))
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match parse_args(&args) {
        Ok(Command::Version) => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        Ok(Command::ListDevices) => {
            let info = devices::list();
            println!(
                "{}",
                json!({
                    "input": {"name": info.input_name, "rate": info.input_rate},
                    "output": {"name": info.output_name, "rate": info.output_rate},
                })
            );
            ExitCode::SUCCESS
        }
        Ok(Command::Run(config)) => run(config),
        Err(message) => fail(&message),
    }
}

/// Worker threads report the first failure here; the main loop exits on it.
#[derive(Default)]
struct Shared {
    stop: AtomicBool,
    muted: AtomicBool,
    error: Mutex<Option<String>>,
}

impl Shared {
    fn fail(&self, message: String) {
        let mut slot = self.error.lock().unwrap_or_else(PoisonError::into_inner);
        slot.get_or_insert(message);
    }

    fn take_error(&self) -> Option<String> {
        self.error
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take()
    }

    fn stopped(&self) -> bool {
        self.stop.load(Ordering::Acquire)
    }

    fn is_muted(&self) -> bool {
        self.muted.load(Ordering::Acquire)
    }
}

/// Applies control-fd command bytes in arrival order.
/// Returns `true` if one or more flush (`F`) commands were seen.
fn apply_control_commands(commands: &[u8], muted: &AtomicBool) -> bool {
    let mut flush = false;
    for &cmd in commands {
        match cmd {
            FLUSH => flush = true,
            MUTE => muted.store(true, Ordering::Release),
            UNMUTE => muted.store(false, Ordering::Release),
            _ => {}
        }
    }
    flush
}

fn run(config: RunConfig) -> ExitCode {
    let echo_cancel = std::env::var_os("PI_VOICE_HOST_NO_AEC").is_none();
    let playback_queue_ms = config.max_playout_ms.unwrap_or(DEFAULT_PLAYBACK_MS);
    let (devices, buffers) = match devices::open(
        config.input_device.as_deref(),
        config.output_device.as_deref(),
        |i, o| Arc::new(Buffers::with_playback_ms(i, o, playback_queue_ms)),
    ) {
        Ok(opened) => opened,
        Err(message) => return fail(&message),
    };
    let (input_rate, output_rate) = (devices.input_rate, devices.output_rate);
    let mut processor = match Processor::with_options(
        input_rate,
        output_rate,
        config.capture_rate,
        config.frame_ms,
        echo_cancel,
    ) {
        Ok(p) => p,
        Err(message) => return fail(message),
    };
    let playout = match Playout::with_max_playout_ms(
        buffers.clone(),
        output_rate,
        config.max_playout_ms,
    ) {
        Ok(p) => Arc::new(p),
        Err(message) => return fail(&message),
    };
    let shared = Arc::new(Shared::default());

    if devices::separate_clock_domains(
        devices.input_name.as_deref(),
        devices.output_name.as_deref(),
    ) {
        event(json!({
            "event": "device_warning",
            "reason": "separate_clock_domains",
            "input": devices.input_name.as_deref().unwrap_or(""),
            "output": devices.output_name.as_deref().unwrap_or(""),
        }));
    }

    // Sent last because Pi Voice shows only the newest warning, and this one is actionable.
    if devices.missing_input.is_some() || devices.missing_output.is_some() {
        event(json!({
            "event": "device_warning",
            "reason": "device_not_found",
            "input": devices.missing_input.as_deref().unwrap_or(""),
            "output": devices.missing_output.as_deref().unwrap_or(""),
        }));
    }

    // Reader: drains stdin as fast as it arrives so no stale audio waits in the pipe.
    // Not joined: it may sit in a blocking read when the main loop exits.
    {
        let playout = playout.clone();
        let shared = shared.clone();
        std::thread::spawn(move || {
            let mut stdin = std::io::stdin().lock();
            let mut raw = [0u8; 8192];
            loop {
                match stdin.read(&mut raw) {
                    Ok(0) => break,
                    Ok(n) => playout.write(&raw[..n]),
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                    Err(e) => {
                        shared.fail(format!("stdin read failed: {e}"));
                        break;
                    }
                }
            }
            playout.end();
        });
    }

    let feeder = {
        let playout = playout.clone();
        let shared = shared.clone();
        std::thread::spawn(move || {
            while !shared.stopped() {
                match playout.feed() {
                    Ok(true) => {}
                    Ok(false) => playout.wait_for_work(Duration::from_millis(5), &shared.stop),
                    Err(message) => {
                        shared.fail(message);
                        break;
                    }
                }
            }
        })
    };

    if let Some(fd) = config.control_fd {
        // SAFETY: the parent passed this fd for our exclusive use (Contract 2).
        // This thread is its only owner and closes it when done.
        let mut control = unsafe { std::fs::File::from_raw_fd(fd) };
        let playout = playout.clone();
        let shared = shared.clone();
        std::thread::spawn(move || {
            let mut commands = [0u8; 64];
            loop {
                match control.read(&mut commands) {
                    // EOF on the control fd is not an error: flush is just no longer possible.
                    Ok(0) => break,
                    Ok(n) => {
                        if apply_control_commands(&commands[..n], &shared.muted) {
                            playout.flush();
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                    Err(e) => {
                        shared.fail(format!("control fd read failed: {e}"));
                        break;
                    }
                }
            }
        });
    }

    event(json!({
        "event": "ready",
        "inputRate": input_rate,
        "outputRate": output_rate,
        "captureRate": config.capture_rate,
        "frameMs": config.frame_ms,
        "maxPlayoutMs": playback_queue_ms,
    }));

    let mut stdout = std::io::stdout().lock();
    let mut wire = Vec::with_capacity(4096);
    let mut drained_since: Option<Instant> = None;
    let code = loop {
        if let Some(message) = buffers.failure.message() {
            break fail(&message);
        }
        if let Some(message) = shared.take_error() {
            break fail(&message);
        }
        let mut busy = false;
        // Render first so the echo reference is ahead of the capture it explains.
        while let Some(frame) = buffers.rendered.pop() {
            busy = true;
            if let Err(message) = processor.render(&frame) {
                shared.stop.store(true, Ordering::Release);
                return fail(message);
            }
        }
        while let Some(frame) = buffers.capture.pop() {
            busy = true;
            wire.clear();
            if let Err(message) =
                processor.capture_with_mute(&frame, Instant::now, shared.is_muted(), &mut wire)
            {
                shared.stop.store(true, Ordering::Release);
                return fail(message);
            }
            if !wire.is_empty() && (stdout.write_all(&wire).is_err() || stdout.flush().is_err()) {
                // Parent closed stdout: nothing left to serve.
                shared.stop.store(true, Ordering::Release);
                return ExitCode::SUCCESS;
            }
        }
        // Stdin EOF: finish once playback has been heard (plus a short tail).
        if playout.finished() {
            let since = *drained_since.get_or_insert_with(Instant::now);
            if since.elapsed() >= Duration::from_millis(150) {
                break ExitCode::SUCCESS;
            }
        } else {
            drained_since = None;
        }
        if !busy {
            std::thread::sleep(Duration::from_millis(2));
        }
    };
    shared.stop.store(true, Ordering::Release);
    playout.wake();
    let _ = feeder.join();
    drop(devices);
    code
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(items: &[&str]) -> Vec<String> {
        items.iter().map(|v| (*v).to_string()).collect()
    }

    #[test]
    fn parses_defaults_and_duplex_flags() {
        assert_eq!(
            parse_args(&s(&[])),
            Ok(Command::Run(RunConfig {
                control_fd: None,
                capture_rate: 24_000,
                frame_ms: 20,
                max_playout_ms: None,
                ..RunConfig::default()
            }))
        );
        assert_eq!(
            parse_args(&s(&[
                "--control-fd",
                "3",
                "--capture-rate",
                "16000",
                "--frame-ms",
                "40",
                "--max-playout-ms",
                "250"
            ])),
            Ok(Command::Run(RunConfig {
                control_fd: Some(3),
                capture_rate: 16_000,
                frame_ms: 40,
                max_playout_ms: Some(250),
                ..RunConfig::default()
            }))
        );
        assert!(parse_args(&s(&["--capture-rate", "8000"])).is_err());
        assert!(parse_args(&s(&["--frame-ms", "10"])).is_err());
        assert!(parse_args(&s(&["--frame-ms", "30"])).is_err());
        assert!(parse_args(&s(&["--max-playout-ms", "10"])).is_err());
        assert!(parse_args(&s(&["--control-fd", "2"])).is_err());
    }

    #[test]
    fn parses_device_names() {
        assert_eq!(
            parse_args(&s(&[
                "--input-device",
                "Shure MV7",
                "--output-device",
                "  Studio Display Speakers ",
            ])),
            Ok(Command::Run(RunConfig {
                capture_rate: 24_000,
                frame_ms: 20,
                input_device: Some("Shure MV7".into()),
                output_device: Some("Studio Display Speakers".into()),
                ..RunConfig::default()
            }))
        );
        // Blank means the system default, and a name may look like a flag.
        assert_eq!(
            parse_args(&s(&["--input-device", " ", "--output-device", "--version"])),
            Ok(Command::Run(RunConfig {
                capture_rate: 24_000,
                frame_ms: 20,
                output_device: Some("--version".into()),
                ..RunConfig::default()
            }))
        );
        assert!(parse_args(&s(&["--input-device"])).is_err());
        assert!(parse_args(&s(&["--output-device"])).is_err());
    }

    #[test]
    fn control_commands_apply_flush_mute_unmute_in_order() {
        let muted = AtomicBool::new(false);
        assert!(!apply_control_commands(b"M", &muted));
        assert!(muted.load(Ordering::Acquire));

        assert!(apply_control_commands(b"FMU", &muted));
        assert!(!muted.load(Ordering::Acquire));

        assert!(apply_control_commands(b"xUF?M", &muted));
        assert!(muted.load(Ordering::Acquire));

        assert!(!apply_control_commands(b"U", &muted));
        assert!(!muted.load(Ordering::Acquire));
    }
}
