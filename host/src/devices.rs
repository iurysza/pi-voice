//! CPAL streams on the default devices. Callbacks allocate nothing and take no locks.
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

pub struct Devices {
    _input: cpal::Stream,
    _output: cpal::Stream,
    pub input_rate: u32,
    pub output_rate: u32,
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

/// Opens both default devices. `make_buffers` receives (input_rate, output_rate).
pub fn open(
    make_buffers: impl FnOnce(u32, u32) -> Arc<Buffers>,
) -> Result<(Devices, Arc<Buffers>), String> {
    let host = cpal::default_host();
    let input = host
        .default_input_device()
        .ok_or("microphone unavailable")?;
    let output = host.default_output_device().ok_or("speaker unavailable")?;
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
            let start = Instant::now()
                .checked_sub(
                    timestamp
                        .callback
                        .checked_duration_since(timestamp.capture)
                        .unwrap_or_default(),
                )
                .unwrap_or_else(Instant::now);
            packer.discard_gap(start, rate);
            for (index, chunk) in data.chunks(BLOCK * channels).enumerate() {
                let mut frame = Frame {
                    samples: [0.0; BLOCK],
                    len: chunk.len() / channels,
                    at: start + Duration::from_secs_f64((index * BLOCK) as f64 / rate),
                    generation: 0,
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
            let start = Instant::now()
                + timestamp
                    .playback
                    .checked_duration_since(timestamp.callback)
                    .unwrap_or_default();
            for (index, chunk) in data.chunks_mut(BLOCK * channels).enumerate() {
                let mut frame = Frame {
                    samples: [0.0; BLOCK],
                    len: chunk.len() / channels,
                    at: start + Duration::from_secs_f64((index * BLOCK) as f64 / rate),
                    generation: 0,
                };
                for (out, slot) in chunk.chunks_mut(channels).zip(&mut frame.samples) {
                    let rendered = T::from_sample(playback.next(&buffers).unwrap_or(0.0));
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
