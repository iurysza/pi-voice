//! CPAL streams on the chosen or default devices. Callbacks allocate nothing and take no locks.
//! Adapted from Codex `voice-host/src/devices.rs` (Apache-2.0, openai/codex rust-v0.155.0).

use std::sync::Arc;
use std::time::Duration;
use std::time::Instant;

use cpal::FromSample;
use cpal::Sample;
use cpal::SampleFormat;
use cpal::SizedSample;
use cpal::traits::DeviceTrait;
use cpal::traits::HostTrait;
use cpal::traits::StreamTrait;

use crate::buffers::BLOCK;
use crate::buffers::Buffers;
use crate::buffers::Frame;
use crate::buffers::FramePacker;
use crate::buffers::Playback;

/// Maximum plausible single-stream CPAL timestamp offset from `Instant::now()`.
/// Guards against CPAL 0.18.2 macOS CoreAudio timestamp double-counting
/// (`RustAudio/cpal#1398`) or transient negative/skewed host-time offsets.
const MAX_TIMESTAMP_OFFSET: Duration = Duration::from_millis(120);

pub struct Devices {
    _input: cpal::Stream,
    _output: cpal::Stream,
    pub input_name: Option<String>,
    pub output_name: Option<String>,
    /// Requested names that matched nothing, so the system default was opened instead.
    pub missing_input: Option<String>,
    pub missing_output: Option<String>,
    pub input_rate: u32,
    pub output_rate: u32,
}

fn normalize_device_domain(name: &str) -> String {
    let lower = name.trim().to_ascii_lowercase();
    let mut words: Vec<&str> = lower.split_whitespace().collect();
    while let Some(&last) = words.last() {
        if matches!(
            last,
            "microphone"
                | "mic"
                | "input"
                | "speakers"
                | "speaker"
                | "output"
                | "headphones"
                | "headphone"
                | "audio"
        ) {
            words.pop();
        } else {
            break;
        }
    }
    if words.is_empty() {
        lower
    } else {
        words.join(" ")
    }
}

/// Returns true when the selected input and output device names appear to belong
/// to separate hardware clock domains (e.g. AirPods output + MacBook mic).
pub fn separate_clock_domains(input_name: Option<&str>, output_name: Option<&str>) -> bool {
    let (Some(input), Some(output)) = (input_name, output_name) else {
        return false;
    };
    let input = input.trim();
    let output = output.trim();
    if input.is_empty() || output.is_empty() {
        return false;
    }
    normalize_device_domain(input) != normalize_device_domain(output)
}

fn capture_start_time(now: Instant, capture_lag: Option<Duration>) -> Instant {
    capture_start_time_with_guard(now, capture_lag, cfg!(target_os = "macos"))
}

fn capture_start_time_with_guard(
    now: Instant,
    capture_lag: Option<Duration>,
    macos_double_counted: bool,
) -> Instant {
    let mut lag = capture_lag.unwrap_or_default();
    if macos_double_counted {
        // CPAL 0.18.2 on macOS CoreAudio shifts mHostTime a second time by buffer +
        // device latency + safety offset (RustAudio/cpal#1398), roughly doubling lag.
        lag /= 2;
    }
    lag = lag.min(MAX_TIMESTAMP_OFFSET);
    now.checked_sub(lag).unwrap_or(now)
}

fn playback_start_time(now: Instant, playback_lead: Option<Duration>) -> Instant {
    playback_start_time_with_guard(now, playback_lead, cfg!(target_os = "macos"))
}

fn playback_start_time_with_guard(
    now: Instant,
    playback_lead: Option<Duration>,
    macos_double_counted: bool,
) -> Instant {
    let mut lead = playback_lead.unwrap_or_default();
    if macos_double_counted {
        lead /= 2;
    }
    lead = lead.min(MAX_TIMESTAMP_OFFSET);
    now + lead
}

pub struct Info {
    pub input_name: Option<String>,
    pub input_rate: Option<u32>,
    pub output_name: Option<String>,
    pub output_rate: Option<u32>,
}

fn name(device: &cpal::Device) -> Option<String> {
    device.description().ok().map(|d| d.name().to_string())
}

/// Finds `wanted` by exact name, then ignoring case. The first match wins.
fn find_by_name<T>(candidates: Vec<(String, T)>, wanted: &str) -> Option<T> {
    let folded = wanted.to_lowercase();
    let index = candidates
        .iter()
        .position(|(name, _)| name == wanted)
        .or_else(|| {
            candidates
                .iter()
                .position(|(name, _)| name.to_lowercase() == folded)
        })?;
    candidates.into_iter().nth(index).map(|(_, device)| device)
}

/// Returns the device to open, plus the requested name when it was not found.
fn select<T>(
    wanted: Option<&str>,
    candidates: impl FnOnce() -> Vec<(String, T)>,
    default: impl FnOnce() -> Option<T>,
) -> (Option<T>, Option<String>) {
    let Some(wanted) = wanted else {
        return (default(), None);
    };
    match find_by_name(candidates(), wanted) {
        Some(device) => (Some(device), None),
        None => (default(), Some(wanted.to_string())),
    }
}

/// A backend that cannot enumerate devices yields no candidates, so the default is used.
fn named<I: Iterator<Item = cpal::Device>>(
    devices: Result<I, cpal::Error>,
) -> Vec<(String, cpal::Device)> {
    devices
        .into_iter()
        .flatten()
        .filter_map(|device| Some((name(&device)?, device)))
        .collect()
}

pub fn list() -> Info {
    let host = cpal::default_host();
    let input = host.default_input_device();
    let output = host.default_output_device();
    Info {
        input_name: input.as_ref().and_then(name),
        input_rate: input
            .as_ref()
            .and_then(|d| d.default_input_config().ok())
            .map(|c| c.sample_rate()),
        output_name: output.as_ref().and_then(name),
        output_rate: output
            .as_ref()
            .and_then(|d| d.default_output_config().ok())
            .map(|c| c.sample_rate()),
    }
}

macro_rules! stream {
    ($format:expr, $build:ident, $($arg:expr),+) => {
        match $format {
            SampleFormat::I8 => $build::<i8>($($arg),+),
            SampleFormat::I16 => $build::<i16>($($arg),+),
            SampleFormat::I32 => $build::<i32>($($arg),+),
            SampleFormat::I64 => $build::<i64>($($arg),+),
            SampleFormat::U8 => $build::<u8>($($arg),+),
            SampleFormat::U16 => $build::<u16>($($arg),+),
            SampleFormat::U32 => $build::<u32>($($arg),+),
            SampleFormat::U64 => $build::<u64>($($arg),+),
            SampleFormat::F32 => $build::<f32>($($arg),+),
            SampleFormat::F64 => $build::<f64>($($arg),+),
            _ => Err(cpal::Error::from(cpal::ErrorKind::UnsupportedConfig)),
        }
    };
}

/// Opens the named devices, or the system defaults. `make_buffers` receives (input_rate, output_rate).
pub fn open(
    input_device: Option<&str>,
    output_device: Option<&str>,
    make_buffers: impl FnOnce(u32, u32) -> Arc<Buffers>,
) -> Result<(Devices, Arc<Buffers>), String> {
    let host = cpal::default_host();
    let (input, missing_input) = select(
        input_device,
        || named(host.input_devices()),
        || host.default_input_device(),
    );
    let (output, missing_output) = select(
        output_device,
        || named(host.output_devices()),
        || host.default_output_device(),
    );
    let input = input.ok_or("microphone unavailable")?;
    let output = output.ok_or("speaker unavailable")?;
    let input_name = name(&input);
    let output_name = name(&output);
    let input_config = input
        .default_input_config()
        .map_err(|_| "microphone configuration unavailable")?;
    let output_config = output
        .default_output_config()
        .map_err(|_| "speaker configuration unavailable")?;
    for config in [&input_config, &output_config] {
        if config.channels() == 0
            || config.channels() > 32
            || !(8_000..=384_000).contains(&config.sample_rate())
        {
            return Err("unsupported audio device configuration".into());
        }
    }
    let input_stream_config = bounded_stream_config(&input_config);
    let output_stream_config = bounded_stream_config(&output_config);
    let buffers = make_buffers(input_config.sample_rate(), output_config.sample_rate());
    let input_stream = stream!(
        input_config.sample_format(),
        build_input,
        &input,
        &input_stream_config,
        buffers.clone()
    )
    .map_err(|e| format!("failed to open microphone: {e}"))?;
    let output_stream = stream!(
        output_config.sample_format(),
        build_output,
        &output,
        &output_stream_config,
        buffers.clone()
    )
    .map_err(|e| format!("failed to open speaker: {e}"))?;
    output_stream
        .play()
        .map_err(|e| format!("failed to start speaker: {e}"))?;
    input_stream
        .play()
        .map_err(|e| format!("failed to start microphone: {e}"))?;
    Ok((
        Devices {
            _input: input_stream,
            _output: output_stream,
            input_name,
            output_name,
            missing_input,
            missing_output,
            input_rate: input_config.sample_rate(),
            output_rate: output_config.sample_rate(),
        },
        buffers,
    ))
}

/// Aims for 10 ms callbacks; falls back to the backend default when it has no range.
fn bounded_stream_config(supported: &cpal::SupportedStreamConfig) -> cpal::StreamConfig {
    let mut config = supported.config();
    if let cpal::SupportedBufferSize::Range { min, max } = *supported.buffer_size() {
        let min = min.max(1);
        let max = max.min((BLOCK * 32) as u32);
        if min <= max {
            config.buffer_size =
                cpal::BufferSize::Fixed((config.sample_rate / 100).clamp(min, max));
        }
    }
    config
}

// CPAL reports recoverable underruns/overruns through the same callback as device loss.
fn handle_stream_error(buffers: &Buffers, error: cpal::Error) {
    if error.kind() != cpal::ErrorKind::Xrun {
        buffers.failure.flag();
    }
}

fn build_input<T>(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    buffers: Arc<Buffers>,
) -> Result<cpal::Stream, cpal::Error>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    let channels = usize::from(config.channels);
    let rate = f64::from(config.sample_rate);
    let failure = buffers.clone();
    let mut packer = FramePacker::default();
    device.build_input_stream(
        *config,
        move |data: &[T], info: &cpal::InputCallbackInfo| {
            let timestamp = info.timestamp();
            let start = capture_start_time(
                Instant::now(),
                timestamp.callback.checked_duration_since(timestamp.capture),
            );
            packer.discard_gap(start, rate);
            for (index, chunk) in data.chunks(BLOCK * channels).enumerate() {
                let mut frame = Frame {
                    samples: [0.0; BLOCK],
                    len: chunk.len() / channels,
                    at: start + Duration::from_secs_f64((index * BLOCK) as f64 / rate),
                    generation: 0,
                    seq: 0,
                    discontinuity: false,
                };
                for (out, input) in frame.samples.iter_mut().zip(chunk.chunks_exact(channels)) {
                    *out =
                        input.iter().map(|s| f32::from_sample(*s)).sum::<f32>() / channels as f32;
                    if !out.is_finite() {
                        buffers.failure.flag();
                        return;
                    }
                }
                if !packer.push(frame, rate, &buffers.capture) {
                    buffers.failure.flag();
                    return;
                }
            }
        },
        move |error| handle_stream_error(&failure, error),
        None,
    )
}

fn build_output<T>(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    buffers: Arc<Buffers>,
) -> Result<cpal::Stream, cpal::Error>
where
    T: SizedSample + FromSample<f32>,
    f32: FromSample<T>,
{
    let channels = usize::from(config.channels);
    let rate = f64::from(config.sample_rate);
    let failure = buffers.clone();
    let mut playback = Playback::default();
    let mut reference = FramePacker::default();
    device.build_output_stream(
        *config,
        move |data: &mut [T], info: &cpal::OutputCallbackInfo| {
            let timestamp = info.timestamp();
            let start = playback_start_time(
                Instant::now(),
                timestamp
                    .playback
                    .checked_duration_since(timestamp.callback),
            );
            for (index, chunk) in data.chunks_mut(BLOCK * channels).enumerate() {
                let len = chunk.len() / channels;
                let mut frame = Frame {
                    samples: [0.0; BLOCK],
                    len,
                    at: start + Duration::from_secs_f64((index * BLOCK) as f64 / rate),
                    generation: 0,
                    seq: 0,
                    discontinuity: false,
                };
                playback.fill_mono(&buffers, &mut frame.samples[..len]);
                for (out, slot) in chunk.chunks_mut(channels).zip(&mut frame.samples[..len]) {
                    let rendered = T::from_sample(*slot);
                    out.fill(rendered);
                    *slot = f32::from_sample(rendered);
                }
                if !reference.push(frame, rate, &buffers.rendered) {
                    buffers.failure.flag();
                }
            }
        },
        move |error| handle_stream_error(&failure, error),
        None,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn separate_clock_domains_detects_mismatched_hardware() {
        assert!(separate_clock_domains(
            Some("MacBook Pro Microphone"),
            Some("Alex's AirPods Pro")
        ));
        assert!(separate_clock_domains(
            Some("Shure MV7"),
            Some("MacBook Pro Speakers")
        ));
        assert!(separate_clock_domains(
            Some("iPhone Microphone"),
            Some("MacBook Air Speakers")
        ));

        assert!(!separate_clock_domains(
            Some("MacBook Pro Microphone"),
            Some("MacBook Pro Speakers")
        ));
        assert!(!separate_clock_domains(
            Some("Built-in Microphone"),
            Some("Built-in Output")
        ));
        assert!(!separate_clock_domains(
            Some("Alex's AirPods Pro"),
            Some("Alex's AirPods Pro")
        ));
        assert!(!separate_clock_domains(
            Some("Studio Display Microphone"),
            Some("Studio Display Speakers")
        ));
        assert!(!separate_clock_domains(None, Some("MacBook Pro Speakers")));
    }

    #[test]
    fn device_selection_prefers_exact_then_ignores_case_then_uses_default() {
        let devices = || {
            vec![
                ("shure mv7".to_string(), 1),
                ("Shure MV7".to_string(), 2),
                ("Studio Display Speakers".to_string(), 3),
            ]
        };
        let pick = |wanted| select(wanted, devices, || Some(0));

        assert_eq!(pick(Some("Shure MV7")), (Some(2), None));
        assert_eq!(pick(Some("SHURE MV7")), (Some(1), None));
        assert_eq!(pick(Some("studio display speakers")), (Some(3), None));
        // Partial names do not match.
        assert_eq!(pick(Some("Shure")), (Some(0), Some("Shure".to_string())));
        assert_eq!(pick(None), (Some(0), None));
        assert_eq!(
            select::<i32>(Some("Shure"), Vec::new, || None),
            (None, Some("Shure".to_string()))
        );
    }

    #[test]
    fn macos_timestamp_guard_halves_and_clamps_skew() {
        let now = Instant::now();
        // Negative / inverted timestamps (None) safely fall back to `now`.
        assert_eq!(capture_start_time_with_guard(now, None, true), now);
        assert_eq!(playback_start_time_with_guard(now, None, true), now);

        // macOS double-counted 40 ms lag becomes 20 ms.
        let cap = capture_start_time_with_guard(now, Some(Duration::from_millis(40)), true);
        assert_eq!(now.duration_since(cap), Duration::from_millis(20));

        // Huge skew is clamped to MAX_TIMESTAMP_OFFSET (120 ms).
        let clamped_cap =
            capture_start_time_with_guard(now, Some(Duration::from_secs(5)), true);
        assert_eq!(now.duration_since(clamped_cap), MAX_TIMESTAMP_OFFSET);
        let clamped_play =
            playback_start_time_with_guard(now, Some(Duration::from_secs(5)), true);
        assert_eq!(clamped_play.duration_since(now), MAX_TIMESTAMP_OFFSET);
    }
}
