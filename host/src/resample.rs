//! Streaming sinc resampling with zero-latency 1:1 bypass when device rate == target rate.
//! Adapted from Codex `voice-host/src/processing.rs` (Apache-2.0, openai/codex rust-v0.155.0).

use std::time::Duration;
use std::time::Instant;

use rubato::Adjustable;
use rubato::Resampler;
use rubato::audioadapter_buffers::direct::InterleavedSlice;

use crate::buffers::Frame;

pub type Result<T> = std::result::Result<T, &'static str>;

/// One APM block: 10 ms at 48 kHz.
pub const APM_BLOCK: usize = 480;
pub const APM_RATE: u32 = 48_000;

enum ResampleEngine {
    Identity,
    Sinc {
        resampler: rubato::Async<f32>,
        scratch: Vec<f32>,
    },
}

/// Mono resampler with contiguous FIFO input and output (zero `make_contiguous` rotations).
pub struct Stream {
    engine: ResampleEngine,
    input: Vec<f32>,
    input_pos: usize,
    output: Vec<f32>,
    output_pos: usize,
    in_rate: u32,
    out_rate: u32,
}

fn compact_buf(buf: &mut Vec<f32>, pos: &mut usize) {
    if *pos == 0 {
        return;
    }
    let remaining = buf.len() - *pos;
    if remaining == 0 {
        buf.clear();
        *pos = 0;
    } else if *pos >= remaining {
        buf.copy_within(*pos.., 0);
        buf.truncate(remaining);
        *pos = 0;
    }
}

impl Stream {
    pub fn new(in_rate: u32, out_rate: u32) -> Result<Self> {
        Self::new_adjustable(in_rate, out_rate, 1.0)
    }

    pub fn new_adjustable(
        in_rate: u32,
        out_rate: u32,
        max_relative_ratio: f64,
    ) -> Result<Self> {
        // Fast zero-latency bypass for fixed 1:1 paths (e.g. macOS 48 kHz device -> 48 kHz APM).
        if in_rate == out_rate && (max_relative_ratio - 1.0).abs() <= f64::EPSILON {
            let block = in_rate.div_ceil(100) as usize;
            return Ok(Self {
                engine: ResampleEngine::Identity,
                input: Vec::new(),
                input_pos: 0,
                output: Vec::with_capacity(block * 4),
                output_pos: 0,
                in_rate,
                out_rate,
            });
        }

        let in_chunk = in_rate.div_ceil(100) as usize;
        // 64-tap Blackman-Harris2 sinc exceeds 16-bit s16le dynamic range (>95 dB stopband)
        // with 4x lower CPU usage, 4x lower group delay (~0.67 ms), and L1-friendly tables.
        let params = rubato::SincInterpolationParameters {
            sinc_len: 64,
            f_cutoff: None,
            oversampling_factor: 128,
            interpolation: rubato::SincInterpolationType::Linear,
            window: rubato::WindowFunction::BlackmanHarris2,
        };
        let resampler = rubato::Async::new_sinc(
            f64::from(out_rate) / f64::from(in_rate),
            max_relative_ratio,
            &params,
            in_chunk,
            1,
            rubato::FixedAsync::Input,
        )
        .map_err(|_| "failed to create voice resampler")?;
        let out_max = resampler.output_frames_max();
        let scratch = vec![0.0; out_max];
        Ok(Self {
            engine: ResampleEngine::Sinc { resampler, scratch },
            input: Vec::with_capacity(in_chunk * 4),
            input_pos: 0,
            output: Vec::with_capacity(out_max * 2),
            output_pos: 0,
            in_rate,
            out_rate,
        })
    }

    /// Smoothly adjusts playback speed (`speed > 1.0` plays faster, emitting fewer output samples).
    pub fn set_speed(&mut self, speed: f64) -> Result<()> {
        if !speed.is_finite() || speed <= 0.0 {
            return Err("invalid playback speed");
        }
        match &mut self.engine {
            ResampleEngine::Identity => Ok(()),
            ResampleEngine::Sinc { resampler, .. } => resampler
                .set_resample_ratio_relative(1.0 / speed, true)
                .map_err(|_| "failed to adjust playback speed"),
        }
    }

    pub fn push(&mut self, samples: &[f32]) -> Result<()> {
        match &mut self.engine {
            ResampleEngine::Identity => {
                if self.output.len() - self.output_pos + samples.len() > 2 * self.out_rate as usize
                {
                    return Err("voice resampler backlog exceeded");
                }
                compact_buf(&mut self.output, &mut self.output_pos);
                self.output.extend_from_slice(samples);
                Ok(())
            }
            ResampleEngine::Sinc { resampler, scratch } => {
                let buffered_in = self.input.len() - self.input_pos;
                if buffered_in + samples.len() > 2 * self.in_rate as usize {
                    return Err("voice resampler backlog exceeded");
                }
                compact_buf(&mut self.input, &mut self.input_pos);
                self.input.extend_from_slice(samples);
                while self.input.len() - self.input_pos >= resampler.input_frames_next() {
                    let available = &self.input[self.input_pos..];
                    let input = InterleavedSlice::new(available, 1, available.len())
                        .map_err(|_| "invalid voice resampler input")?;
                    let capacity = scratch.len();
                    let mut output = InterleavedSlice::new_mut(scratch, 1, capacity)
                        .map_err(|_| "invalid voice resampler output")?;
                    let (consumed, produced) = resampler
                        .process_into_buffer(&input, &mut output, None)
                        .map_err(|_| "failed to resample voice audio")?;
                    self.input_pos += consumed;
                    if self.input_pos == self.input.len() {
                        self.input.clear();
                        self.input_pos = 0;
                    }
                    self.output.extend_from_slice(&scratch[..produced]);
                }
                compact_buf(&mut self.input, &mut self.input_pos);
                Ok(())
            }
        }
    }

    /// Drops buffered input, output and filter history.
    pub fn reset(&mut self) {
        if let ResampleEngine::Sinc { resampler, .. } = &mut self.engine {
            resampler.reset();
        }
        self.input.clear();
        self.input_pos = 0;
        self.output.clear();
        self.output_pos = 0;
    }

    pub fn output_len(&self) -> usize {
        self.output.len() - self.output_pos
    }

    /// Moves every ready output sample into `into`.
    pub fn drain_into(&mut self, into: &mut Vec<f32>) {
        if self.output_pos < self.output.len() {
            into.extend_from_slice(&self.output[self.output_pos..]);
            self.output.clear();
            self.output_pos = 0;
        }
    }

    /// Pops exactly `out.len()` samples when available.
    pub fn pop_exact(&mut self, out: &mut [f32]) -> bool {
        let len = out.len();
        if self.output_len() < len {
            return false;
        }
        let end = self.output_pos + len;
        out.copy_from_slice(&self.output[self.output_pos..end]);
        self.output_pos = end;
        compact_buf(&mut self.output, &mut self.output_pos);
        true
    }

    /// Seconds of audio still inside the stream (input backlog plus output plus filter delay).
    pub fn pending_seconds(&self) -> f64 {
        let in_len = self.input.len() - self.input_pos;
        let out_len = self.output_len();
        let delay = match &self.engine {
            ResampleEngine::Identity => 0,
            ResampleEngine::Sinc { resampler, .. } => resampler.output_delay(),
        };
        in_len as f64 / f64::from(self.in_rate)
            + (out_len + delay) as f64 / f64::from(self.out_rate)
    }
}

/// Device rate → 48 kHz converter that tracks a timestamp per 480-sample block.
pub struct Converter {
    stream: Stream,
    pub rate: u32,
    pub end: Option<Instant>,
}

impl Converter {
    pub fn new(rate: u32) -> Result<Self> {
        Ok(Self {
            stream: Stream::new(rate, APM_RATE)?,
            rate,
            end: None,
        })
    }

    pub fn push(&mut self, frame: &Frame) -> Result<()> {
        if frame.len > frame.samples.len() || self.stream.output_len() > 48_000 {
            return Err("voice resampler backlog exceeded");
        }
        self.end =
            Some(frame.at + Duration::from_secs_f64(frame.len as f64 / f64::from(self.rate)));
        self.stream.push(&frame.samples[..frame.len])
    }

    /// Writes the next 480-sample block directly into `out` without returning a 1.9 KB array by value.
    pub fn next_into(&mut self, out: &mut [f32; APM_BLOCK]) -> Option<Instant> {
        if self.stream.output_len() < APM_BLOCK {
            return None;
        }
        let delay = self.stream.pending_seconds();
        let end = self.end?;
        let at = end
            .checked_sub(Duration::from_secs_f64(delay))
            .unwrap_or(end);
        self.stream.pop_exact(out);
        Some(at)
    }

    #[cfg(test)]
    pub fn next(&mut self) -> Option<(Instant, [f32; APM_BLOCK])> {
        let mut output = [0.0; APM_BLOCK];
        let at = self.next_into(&mut output)?;
        Some((at, output))
    }
}
