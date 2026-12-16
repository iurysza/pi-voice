//! Streaming sinc resampling. Adapted from Codex `voice-host/src/processing.rs`
//! (Apache-2.0, openai/codex rust-v0.155.0).

use std::collections::VecDeque;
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

/// Mono resampler with FIFO input and output.
pub struct Stream {
    resampler: rubato::Async<f32>,
    input: VecDeque<f32>,
    output: VecDeque<f32>,
    scratch: Vec<f32>,
    in_rate: u32,
    out_rate: u32,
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
        let resampler = rubato::Async::new_sinc(
            f64::from(out_rate) / f64::from(in_rate),
            max_relative_ratio,
            &rubato::SincInterpolationParameters::default(),
            in_rate.div_ceil(100) as usize,
            1,
            rubato::FixedAsync::Input,
        )
        .map_err(|_| "failed to create voice resampler")?;
        let scratch = vec![0.0; resampler.output_frames_max()];
        Ok(Self {
            resampler,
            input: VecDeque::new(),
            output: VecDeque::new(),
            scratch,
            in_rate,
            out_rate,
        })
    }

    /// Smoothly adjusts playback speed (`speed > 1.0` plays faster, emitting fewer output samples).
    pub fn set_speed(&mut self, speed: f64) -> Result<()> {
        if !speed.is_finite() || speed <= 0.0 {
            return Err("invalid playback speed");
        }
        self.resampler
            .set_resample_ratio_relative(1.0 / speed, true)
            .map_err(|_| "failed to adjust playback speed")
    }

    pub fn push(&mut self, samples: &[f32]) -> Result<()> {
        if self.input.len() + samples.len() > 2 * self.in_rate as usize {
            return Err("voice resampler backlog exceeded");
        }
        self.input.extend(samples);
        while self.input.len() >= self.resampler.input_frames_next() {
            let samples = self.input.make_contiguous();
            let input = InterleavedSlice::new(samples, 1, samples.len())
                .map_err(|_| "invalid voice resampler input")?;
            let capacity = self.scratch.len();
            let mut output = InterleavedSlice::new_mut(&mut self.scratch, 1, capacity)
                .map_err(|_| "invalid voice resampler output")?;
            let (consumed, produced) = self
                .resampler
                .process_into_buffer(&input, &mut output, None)
                .map_err(|_| "failed to resample voice audio")?;
            self.input.drain(..consumed);
            self.output.extend(&self.scratch[..produced]);
        }
        Ok(())
    }

    /// Drops buffered input, output and filter history.
    pub fn reset(&mut self) {
        self.resampler.reset();
        self.input.clear();
        self.output.clear();
    }

    pub fn output_len(&self) -> usize {
        self.output.len()
    }

    /// Moves every ready output sample into `into`.
    pub fn drain_into(&mut self, into: &mut Vec<f32>) {
        into.extend(self.output.drain(..));
    }

    /// Pops exactly `out.len()` samples when available.
    pub fn pop_exact(&mut self, out: &mut [f32]) -> bool {
        let len = out.len();
        if self.output.len() < len {
            return false;
        }
        for (slot, sample) in out.iter_mut().zip(self.output.drain(..len)) {
            *slot = sample;
        }
        true
    }

    /// Seconds of audio still inside the stream (input backlog plus output plus filter delay).
    pub fn pending_seconds(&self) -> f64 {
        self.input.len() as f64 / f64::from(self.in_rate)
            + (self.output.len() + self.resampler.output_delay()) as f64 / f64::from(self.out_rate)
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

    pub fn next(&mut self) -> Option<(Instant, [f32; APM_BLOCK])> {
        if self.stream.output_len() < APM_BLOCK {
            return None;
        }
        let delay = self.stream.pending_seconds();
        let end = self.end?;
        let at = end
            .checked_sub(Duration::from_secs_f64(delay))
            .unwrap_or(end);
        let mut output = [0.0; APM_BLOCK];
        self.stream.pop_exact(&mut output);
        Some((at, output))
    }
}
