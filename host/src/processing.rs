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
/// Maximum stream delay hint passed to WebRTC AEC3 (`set_stream_delay_ms`).
/// Clamping to [0, 250] prevents CPAL 0.18.2 macOS CoreAudio timestamp skew
/// (RustAudio/cpal#1398) or separate-clock drift from corrupting AEC3 or aborting capture.
pub const MAX_AEC_STREAM_DELAY_MS: i32 = 250;
/// Playback wire format rate: 24 kHz s16le mono.
pub const WIRE_RATE: u32 = 24_000;
/// Supported capture output wire rates.
pub const CAPTURE_RATE_16K: u32 = 16_000;
pub const CAPTURE_RATE_24K: u32 = 24_000;
/// Supported capture output wire frame durations in milliseconds.
pub const FRAME_MS_20: u32 = 20;
pub const FRAME_MS_40: u32 = 40;

pub(crate) fn compute_render_delay_ms(render_at: Instant, now: Instant) -> i64 {
    if render_at >= now {
        i64::try_from(render_at.duration_since(now).as_millis()).unwrap_or(i64::MAX)
    } else {
        let behind = i64::try_from(now.duration_since(render_at).as_millis()).unwrap_or(i64::MAX);
        behind.saturating_neg()
    }
}

pub(crate) fn compute_aec_stream_delay_ms(capture_age: Duration, render_delay_ms: i64) -> i32 {
    let capture_ms = i64::try_from(capture_age.as_millis()).unwrap_or(i64::MAX);
    capture_ms
        .saturating_add(render_delay_ms)
        .clamp(0, i64::from(MAX_AEC_STREAM_DELAY_MS)) as i32
}

pub struct Processor {
    capture: Converter,
    render: Converter,
    apm: AudioProcessing,
    echo_cancel: bool,
    capture_rate: u32,
    frame_ms: u32,
    capture_block: usize,
    out: Stream,
    pending: Vec<f32>,
    apm_in: [f32; APM_BLOCK],
    apm_out: [f32; APM_BLOCK],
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
        Self::with_options(
            input_rate,
            output_rate,
            CAPTURE_RATE_24K,
            FRAME_MS_20,
            echo_cancel,
        )
    }

    #[cfg(test)]
    pub fn with_capture_rate(
        input_rate: u32,
        output_rate: u32,
        capture_rate: u32,
        echo_cancel: bool,
    ) -> Result<Self> {
        Self::with_options(input_rate, output_rate, capture_rate, FRAME_MS_20, echo_cancel)
    }

    pub fn with_options(
        input_rate: u32,
        output_rate: u32,
        capture_rate: u32,
        frame_ms: u32,
        echo_cancel: bool,
    ) -> Result<Self> {
        if capture_rate != CAPTURE_RATE_16K && capture_rate != CAPTURE_RATE_24K {
            return Err("unsupported capture rate");
        }
        if frame_ms != FRAME_MS_20 && frame_ms != FRAME_MS_40 {
            return Err("unsupported frame duration");
        }
        // e.g. 20 ms @ 16 kHz = 320 samples (640 B); 40 ms @ 16 kHz = 640 samples (1,280 B).
        let capture_block = (capture_rate as usize * frame_ms as usize) / 1000;
        Ok(Self {
            capture: Converter::new(input_rate)?,
            render: Converter::new(output_rate)?,
            apm: build_apm(echo_cancel),
            echo_cancel,
            capture_rate,
            frame_ms,
            capture_block,
            out: Stream::new(APM_RATE, capture_rate)?,
            pending: Vec::with_capacity(capture_block * 2),
            apm_in: [0.0; APM_BLOCK],
            apm_out: [0.0; APM_BLOCK],
            render_delay: 0,
        })
    }

    fn reset(&mut self) -> Result<()> {
        *self = Self::with_options(
            self.capture.rate,
            self.render.rate,
            self.capture_rate,
            self.frame_ms,
            self.echo_cancel,
        )?;
        Ok(())
    }

    /// Feeds one rendered speaker block to the echo reference.
    pub fn render(&mut self, frame: &Frame) -> Result<()> {
        self.render_with_clock(frame, Instant::now)
    }

    pub(crate) fn render_with_clock(
        &mut self,
        frame: &Frame,
        now: impl Fn() -> Instant,
    ) -> Result<()> {
        self.render.push(frame)?;
        while let Some(at) = self.render.next_into(&mut self.apm_in) {
            self.apm
                .process_render_f32(&[&self.apm_in], &mut [&mut self.apm_out])
                .map_err(|_| "voice echo reference failed")?;
            self.render_delay = compute_render_delay_ms(at, now());
        }
        Ok(())
    }

    /// Processes one capture block; appends `--frame-ms` s16le wire blocks to `out`.
    #[cfg(test)]
    pub fn capture(
        &mut self,
        frame: &Frame,
        now: impl Fn() -> Instant,
        out: &mut Vec<u8>,
    ) -> Result<()> {
        self.capture_with_mute(frame, now, false, out)
    }

    /// Processes one capture block while keeping AEC3/NS/AGC and resampling warm.
    /// When `muted` is true, emits all-zero PCM wire blocks at the exact capture cadence.
    pub fn capture_with_mute(
        &mut self,
        frame: &Frame,
        now: impl Fn() -> Instant,
        muted: bool,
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
        while let Some(at) = self.capture.next_into(&mut self.apm_in) {
            let capture_age = now().saturating_duration_since(at);
            if capture_age > MAX_PROCESSING_DELAY {
                return Err("voice processing fell behind");
            }
            let delay_ms = compute_aec_stream_delay_ms(capture_age, self.render_delay);
            self.apm
                .set_stream_delay_ms(delay_ms)
                .map_err(|_| "invalid voice echo delay")?;
            self.apm
                .process_capture_f32(&[&self.apm_in], &mut [&mut self.apm_out])
                .map_err(|_| "voice capture processing failed")?;
            if self.apm_out.iter().any(|sample| !sample.is_finite()) {
                return Err("invalid processed voice audio");
            }
            self.out.push(&self.apm_out)?;
            self.out.drain_into(&mut self.pending);
            let blocks = self.pending.len() / self.capture_block;
            if blocks > 0 {
                let consume = blocks * self.capture_block;
                if muted {
                    out.resize(out.len() + consume * 2, 0);
                } else {
                    out.reserve(consume * 2);
                    for &sample in &self.pending[..consume] {
                        let value = (sample.clamp(-1.0, 1.0) * 32767.0).round() as i16;
                        out.extend_from_slice(&value.to_le_bytes());
                    }
                }
                if consume == self.pending.len() {
                    self.pending.clear();
                } else {
                    self.pending.drain(..consume);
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
            seq: 0,
            discontinuity: false,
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
    fn capture_emits_40ms_s16le_blocks_at_16khz() {
        let mut p =
            Processor::with_options(48_000, 48_000, CAPTURE_RATE_16K, FRAME_MS_40, true).unwrap();
        let t0 = Instant::now();
        let mut out = Vec::new();
        for n in 0..187 {
            let at = t0 + Duration::from_secs_f64((n * 256) as f64 / 48_000.0);
            let f = frame(at, |i| 0.3 * (i as f32 * 0.0654).sin(), n * 256);
            let before = out.len();
            p.capture(
                &f,
                || t0 + Duration::from_secs_f64((n * 256) as f64 / 48_000.0 + 0.01),
                &mut out,
            )
            .unwrap();
            assert_eq!((out.len() - before) % 1280, 0);
        }
        assert_eq!(out.len() % 1280, 0);
        // ~1 s at 16 kHz in 40 ms frames (640 samples = 1,280 B): at least 20 blocks.
        assert!(out.len() / 1280 >= 20, "got {} blocks", out.len() / 1280);
    }

    #[test]
    fn soft_mute_emits_zero_pcm_at_exact_cadence_and_preserves_aec() {
        let mut p =
            Processor::with_options(48_000, 48_000, CAPTURE_RATE_16K, FRAME_MS_40, true).unwrap();
        let t0 = Instant::now();
        let mut unmuted_before = Vec::new();
        let mut muted_wire = Vec::new();
        let mut unmuted_after = Vec::new();

        // Phase 1: 400 ms live speech + echo reference.
        for n in 0..75 {
            let at = t0 + Duration::from_secs_f64((n * 256) as f64 / 48_000.0);
            let now_fn = || at + Duration::from_millis(10);
            let rf = frame(at, |i| 0.2 * (i as f32 * 0.04).sin(), n * 256);
            p.render_with_clock(&rf, now_fn).unwrap();
            let cf = frame(at, |i| 0.35 * (i as f32 * 0.09).sin(), n * 256);
            p.capture_with_mute(&cf, now_fn, false, &mut unmuted_before)
                .unwrap();
        }
        assert_eq!(unmuted_before.len() % 1280, 0);
        assert!(unmuted_before.len() >= 1280 * 7);
        assert!(unmuted_before.iter().any(|&b| b != 0));

        // Phase 2: 400 ms soft-muted (`M`) — must emit exact 1,280 B all-zero frames at identical cadence.
        for n in 75..150 {
            let at = t0 + Duration::from_secs_f64((n * 256) as f64 / 48_000.0);
            let now_fn = || at + Duration::from_millis(10);
            let rf = frame(at, |i| 0.2 * (i as f32 * 0.04).sin(), n * 256);
            p.render_with_clock(&rf, now_fn).unwrap();
            let cf = frame(at, |i| 0.35 * (i as f32 * 0.09).sin(), n * 256);
            let before = muted_wire.len();
            p.capture_with_mute(&cf, now_fn, true, &mut muted_wire)
                .unwrap();
            assert_eq!((muted_wire.len() - before) % 1280, 0);
        }
        assert_eq!(muted_wire.len() % 1280, 0);
        // 75 * 256 / 48_000 = 400 ms -> 10 frames of 40 ms (allow +/- 1 boundary frame).
        let muted_frames = muted_wire.len() / 1280;
        assert!(
            (9..=11).contains(&muted_frames),
            "expected ~10 muted 40ms frames, got {muted_frames}"
        );
        assert!(
            muted_wire.iter().all(|&b| b == 0),
            "muted wire output must be all-zero PCM"
        );

        // Phase 3: 400 ms unmuted (`U`) — immediately resumes live non-zero audio without reset.
        for n in 150..225 {
            let at = t0 + Duration::from_secs_f64((n * 256) as f64 / 48_000.0);
            let now_fn = || at + Duration::from_millis(10);
            let rf = frame(at, |i| 0.2 * (i as f32 * 0.04).sin(), n * 256);
            p.render_with_clock(&rf, now_fn).unwrap();
            let cf = frame(at, |i| 0.35 * (i as f32 * 0.09).sin(), n * 256);
            p.capture_with_mute(&cf, now_fn, false, &mut unmuted_after)
                .unwrap();
        }
        assert_eq!(unmuted_after.len() % 1280, 0);
        let after_frames = unmuted_after.len() / 1280;
        assert!(
            (9..=11).contains(&after_frames),
            "expected ~10 unmuted 40ms frames, got {after_frames}"
        );
        assert!(unmuted_after.iter().any(|&b| b != 0));
    }

    #[test]
    fn aec_delay_clamp_handles_negative_and_large_skew_safely() {
        assert_eq!(compute_aec_stream_delay_ms(Duration::from_millis(10), -500), 0);
        assert_eq!(compute_aec_stream_delay_ms(Duration::from_millis(10), -10), 0);
        assert_eq!(compute_aec_stream_delay_ms(Duration::from_millis(15), 40), 55);
        assert_eq!(
            compute_aec_stream_delay_ms(Duration::from_millis(20), 900),
            MAX_AEC_STREAM_DELAY_MS
        );
        assert_eq!(
            compute_aec_stream_delay_ms(Duration::from_millis(300), i64::MAX),
            MAX_AEC_STREAM_DELAY_MS
        );

        // End-to-end: wildly negative and wildly positive render skew must not abort capture.
        let mut p =
            Processor::with_options(48_000, 48_000, CAPTURE_RATE_16K, FRAME_MS_40, true).unwrap();
        let t0 = Instant::now();
        let mut out = Vec::new();
        for n in 0..40 {
            let at = t0 + Duration::from_secs_f64((n * 256) as f64 / 48_000.0);
            // First half: render timestamp appears 600 ms in the past (negative delay).
            // Second half: render timestamp appears 900 ms in the future (huge positive skew).
            let skewed_render_at = if n < 20 {
                at.checked_sub(Duration::from_millis(600)).unwrap_or(at)
            } else {
                at + Duration::from_millis(900)
            };
            let rf = frame(skewed_render_at, |i| 0.2 * (i as f32 * 0.05).sin(), n * 256);
            p.render_with_clock(&rf, || at).unwrap();
            let cf = frame(at, |i| 0.3 * (i as f32 * 0.07).sin(), n * 256);
            p.capture_with_mute(&cf, || at + Duration::from_millis(12), false, &mut out)
                .unwrap();
        }
        assert!(out.len() >= 1280);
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
