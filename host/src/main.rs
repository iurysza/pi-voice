//! pi-voice-host: stdin 24 kHz mono s16le → speaker; default mic → AEC/NS/AGC → stdout
//! 24 kHz mono s16le. Diagnostics are JSON lines on stderr. Optional control fd for flush.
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
use playout::Playout;
use processing::Processor;
use serde_json::json;

/// Control command: discard all playback not yet rendered.
const FLUSH: u8 = b'F';

fn event(value: serde_json::Value) {
    let mut err = std::io::stderr().lock();
    let _ = writeln!(err, "{value}");
}

fn fail(message: &str) -> ExitCode {
    event(json!({"event": "error", "message": message}));
    ExitCode::from(1)
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .as_slice()
    {
        ["--version"] => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        ["--list-devices"] => {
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
        [] => run(None),
        ["--control-fd", fd] => match fd.parse::<i32>() {
            Ok(fd) if fd > 2 => run(Some(fd)),
            _ => fail(&format!("invalid --control-fd {fd}")),
        },
        _ => fail(&format!("unknown arguments: {}", args.join(" "))),
    }
}

/// Worker threads report the first failure here; the main loop exits on it.
#[derive(Default)]
struct Shared {
    stop: AtomicBool,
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
}

fn run(control_fd: Option<i32>) -> ExitCode {
    let echo_cancel = std::env::var_os("PI_VOICE_HOST_NO_AEC").is_none();
    let (devices, buffers) = match devices::open(|i, o| Arc::new(Buffers::new(i, o))) {
        Ok(opened) => opened,
        Err(message) => return fail(&message),
    };
    let (input_rate, output_rate) = (devices.input_rate, devices.output_rate);
    let mut processor = match Processor::new(input_rate, output_rate, echo_cancel) {
        Ok(p) => p,
        Err(message) => return fail(message),
    };
    let playout = match Playout::new(buffers.clone(), output_rate) {
        Ok(p) => Arc::new(p),
        Err(message) => return fail(&message),
    };
    let shared = Arc::new(Shared::default());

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
                    Ok(false) => std::thread::sleep(Duration::from_millis(2)),
                    Err(message) => {
                        shared.fail(message);
                        break;
                    }
                }
            }
        })
    };

    if let Some(fd) = control_fd {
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
                        if commands[..n].contains(&FLUSH) {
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

    event(json!({"event": "ready", "inputRate": input_rate, "outputRate": output_rate}));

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
            if let Err(message) = processor.capture(&frame, Instant::now, &mut wire) {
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
    let _ = feeder.join();
    drop(devices);
    code
}
