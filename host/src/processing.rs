//! Echo cancellation, noise suppression and AGC at 48 kHz, output at 16 kHz or 24 kHz s16le.
//! Adapted from Codex `voice-host/src/processing.rs` (Apache-2.0, openai/codex
//! rust-v0.155.0); the Opus encoder is replaced by a configurable capture resampler.

use std::time::Duration;
use std::time::Instant;

use sonora::AudioProcessing;
use sonora::StreamConfig;
use sonora::config::AdaptiveDigital;
use sonora::config::EchoCanceller;
use sonora::config::GainController2;
use sonora::config::NoiseSuppression;

use crate::buffers::CAPTURE_GAP_TOLERANCE;
use crate::buffers::Frame;
use crate::resample::APM_BLOCK;
use crate::resample::APM_RATE;
use crate::resample::Converter;
use crate::resample::Result;
use crate::resample::Stream;

pub const MAX_PROCESSING_DELAY: Duration = Duration::from_millis(500);
/// Playback wire format rate: 24 kHz s16le mono.
pub const WIRE_RATE: u32 = 24_000;
/// Supported capture output wire rates.
pub const CAPTURE_RATE_16K: u32 = 16_000;
pub const CAPTURE_RATE_24K: u32 = 24_000;

pub struct Processor {
    capture: Converter,
    render: Converter,
    apm: AudioProcessing,
    echo_cancel: bool,
    capture_rate: u32,
    capture_block: usize,
    out: Stream,
    pending: Vec<f32>,
    render_delay: i64,
}

fn build_apm(echo_cancel: bool) -> AudioProcessing {
    AudioProcessing::builder()
        .config(sonora::Config {
            echo_canceller: echo_cancel.then(EchoCanceller::default),
            noise_suppression: Some(NoiseSuppression::default()),
            gain_controller2: Some(GainController2 {
                adaptive_digital: Some(AdaptiveDigital::default()),
                ..Default::default()
            }),
            ..Default::default()
        })
        .capture_config(StreamConfig::new(APM_RATE, 1))
        .render_config(StreamConfig::new(APM_RATE, 1))
        .build()
}

impl Processor {
    #[cfg(test)]
    pub fn new(input_rate: u32, output_rate: u32, echo_cancel: bool) -> Result<Self> {
        Self::with_capture_rate(input_rate, output_rate, CAPTURE_RATE_24K, echo_cancel)
    }

    pub fn with_capture_rate(
        input_rate: u32,
        output_rate: u32,
        capture_rate: u32,
        echo_cancel: bool,
    ) -> Result<Self> {
        if capture_rate != CAPTURE_RATE_16K && capture_rate != CAPTURE_RATE_24K {
            return Err("unsupported capture rate");
        }
        // 20 ms wire blocks: 320 samples (640 B) at 16 kHz, 480 samples (960 B) at 24 kHz.
        let capture_block = (capture_rate as usize) / 50;
        Ok(Self {
            capture: Converter::new(input_rate)?,
            render: Converter::new(output_rate)?,
            apm: build_apm(echo_cancel),
            echo_cancel,
            capture_rate,
            capture_block,
            out: Stream::new(APM_RATE, capture_rate)?,
            pending: Vec::new(),
            render_delay: 0,
        })
    }

    fn reset(&mut self) -> Result<()> {
        *self = Self::with_capture_rate(
            self.capture.rate,
            self.render.rate,
            self.capture_rate,
            self.echo_cancel,
        )?;
        Ok(())
    }

    /// Feeds one rendered speaker block to the echo reference.
    pub fn render(&mut self, frame: &Frame) -> Result<()> {
        self.render.push(frame)?;
        while let Some((at, input)) = self.render.next() {
            let mut output = [0.0; APM_BLOCK];
            self.apm
                .process_render_f32(&[&input], &mut [&mut output])
                .map_err(|_| "voice echo reference failed")?;
            let now = Instant::now();
            self.render_delay = if at > now {
                at.duration_since(now).as_millis() as i64
            } else {
                -(now.duration_since(at).as_millis() as i64)
            };
        }
        Ok(())
    }

    /// Processes one capture block; appends 20 ms s16le blocks (640 B at 16 kHz or 960 B at 24 kHz) to `out`.
    pub fn capture(
        &mut self,
        frame: &Frame,
        now: impl Fn() -> Instant,
        out: &mut Vec<u8>,
    ) -> Result<()> {
        if self
            .capture
            .end
            .is_some_and(|end| frame.at.saturating_duration_since(end) > CAPTURE_GAP_TOLERANCE)
        {
            self.reset()?;
        }
        self.capture.push(frame)?;
        while let Some((at, input)) = self.capture.next() {
            let capture_age = now().saturating_duration_since(at);
            if capture_age > MAX_PROCESSING_DELAY {
                return Err("voice processing fell behind");
            }
            let delay = (capture_age.as_millis() as i64 + self.render_delay).max(0);
            if delay > MAX_PROCESSING_DELAY.as_millis() as i64 {
                return Err("voice processing fell behind");
            }
            self.apm
                .set_stream_delay_ms(delay as i32)
                .map_err(|_| "invalid voice echo delay")?;
            let mut output = [0.0; APM_BLOCK];
            self.apm
                .process_capture_f32(&[&input], &mut [&mut output])
                .map_err(|_| "voice capture processing failed")?;
            if output.iter().any(|sample| !sample.is_finite()) {
                return Err("invalid processed voice audio");
            }
            self.out.push(&output)?;
            self.out.drain_into(&mut self.pending);
            while self.pending.len() >= self.capture_block {
                for sample in self.pending.drain(..self.capture_block) {
                    let value = (sample.clamp(-1.0, 1.0) * 32767.0).round() as i16;
                    out.extend_from_slice(&value.to_le_bytes());
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(at: Instant, value: impl Fn(usize) -> f32, start: usize) -> Frame {
        let mut samples = [0.0; crate::buffers::BLOCK];
        for (i, s) in samples.iter_mut().enumerate() {
            *s = value(start + i);
        }
        Frame {
            samples,
            len: crate::buffers::BLOCK,
            at,
            generation: 0,
        }
    }

    #[test]
    fn capture_emits_20ms_s16le_blocks_at_24khz() {
        let mut p = Processor::new(48_000, 48_000, true).unwrap();
        let t0 = Instant::now();
        let mut out = Vec::new();
        // 1 s of 48 kHz sine in 256-sample frames, timestamped as real time.
        for n in 0..187 {
            let at = t0 + Duration::from_secs_f64((n * 256) as f64 / 48_000.0);
            let f = frame(at, |i| 0.3 * (i as f32 * 0.0654).sin(), n * 256);
            p.capture(
                &f,
                || t0 + Duration::from_secs_f64((n * 256) as f64 / 48_000.0 + 0.01),
                &mut out,
            )
            .unwrap();
        }
        assert_eq!(out.len() % 960, 0);
        // ~1 s in, minus filter delay: at least 40 blocks of 20 ms.
        assert!(out.len() / 960 >= 40, "got {} blocks", out.len() / 960);
    }

    #[test]
    fn converter_timestamps_trail_the_end_of_input() {
        let mut c = Converter::new(24_000).unwrap();
        let t0 = Instant::now();
        let mut produced = 0;
        for n in 0..40 {
            let at = t0 + Duration::from_secs_f64((n * 256) as f64 / 24_000.0);
            c.push(&frame(at, |_| 0.1, 0)).unwrap();
            while let Some((block_at, _)) = c.next() {
                produced += 1;
                let end = c.end.unwrap();
                assert!(block_at <= end);
            }
        }
        // 40*256 samples at 24 kHz is ~427 ms, i.e. ~42 blocks of 10 ms; filter delay eats a few.
        assert!((36..=42).contains(&produced), "produced {produced}");
    }

    #[test]
    fn stale_capture_fails_closed() {
        let mut p = Processor::new(48_000, 48_000, true).unwrap();
        let t0 = Instant::now();
        let mut out = Vec::new();
        let mut err = None;
        for n in 0..8 {
            let f = frame(t0, |_| 0.1, n * 256);
            if let Err(e) = p.capture(&f, || t0 + Duration::from_secs(2), &mut out) {
                err = Some(e);
                break;
            }
        }
        assert_eq!(err, Some("voice processing fell behind"));
    }

    #[test]
    fn capture_emits_20ms_s16le_blocks_at_16khz() {
        let mut p = Processor::with_capture_rate(48_000, 48_000, CAPTURE_RATE_16K, true).unwrap();
        let t0 = Instant::now();
        let mut out = Vec::new();
        for n in 0..187 {
            let at = t0 + Duration::from_secs_f64((n * 256) as f64 / 48_000.0);
            let f = frame(at, |i| 0.3 * (i as f32 * 0.0654).sin(), n * 256);
            p.capture(
                &f,
                || t0 + Duration::from_secs_f64((n * 256) as f64 / 48_000.0 + 0.01),
                &mut out,
            )
            .unwrap();
        }
        assert_eq!(out.len() % 640, 0);
        // ~1 s in at 16 kHz (320 samples = 640 B per 20 ms): at least 40 blocks.
        assert!(out.len() / 640 >= 40, "got {} blocks", out.len() / 640);
    }

    #[test]
    fn capture_gap_resets_without_error() {
        let mut p = Processor::new(48_000, 48_000, true).unwrap();
        let t0 = Instant::now();
        let mut out = Vec::new();
        p.capture(&frame(t0, |_| 0.1, 0), || t0, &mut out).unwrap();
        let later = t0 + Duration::from_millis(100);
        p.capture(&frame(later, |_| 0.1, 0), || later, &mut out)
            .unwrap();
    }
}
