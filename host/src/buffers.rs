//! Lock-free block queues between CPAL callbacks and worker threads.
//! Callbacks only copy samples into preallocated 256-sample blocks.

use std::sync::atomic::AtomicBool;
use std::sync::atomic::AtomicU32;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;
use std::time::Duration;
use std::time::Instant;

use crossbeam_queue::ArrayQueue;

pub const BLOCK: usize = 256;
/// Tolerated timestamp jitter between consecutive capture callbacks.
pub const CAPTURE_GAP_TOLERANCE: Duration = Duration::from_millis(20);

pub struct Frame {
    pub samples: [f32; BLOCK],
    pub len: usize,
    pub at: Instant,
    /// Playback epoch at enqueue time. Frames from an older epoch are dropped unplayed.
    /// Capture and echo-reference frames use 0.
    pub generation: u64,
    /// Monotonic playback sequence number within an epoch; gaps trigger a 5 ms crossfade.
    /// Capture and echo-reference frames use 0.
    pub seq: u64,
    /// Explicit discontinuity marker (e.g. after a trim or resampler reset).
    pub discontinuity: bool,
}

/// 5 ms linear fade length at `sample_rate` (240 samples at 48 kHz).
pub fn fade_samples(sample_rate: u32) -> usize {
    ((u64::from(sample_rate) * 5) / 1000).max(1) as usize
}

/// Packs small callbacks into full queue slots. The oldest sample keeps its timestamp.
#[derive(Default)]
pub struct FramePacker {
    frame: Option<Frame>,
}

impl FramePacker {
    pub fn reset(&mut self) {
        self.frame = None;
    }

    /// Drops the partial block and returns how many samples it held.
    pub fn discard(&mut self) -> usize {
        self.frame.take().map_or(0, |partial| partial.len)
    }

    /// Queues a sequenced playback partial block, if any. Used at end of input so the tail is heard.
    pub fn flush_playback(&mut self, buffers: &Buffers) -> bool {
        match self.frame.take() {
            Some(mut partial) => {
                partial.seq = buffers.next_seq.fetch_add(1, Ordering::AcqRel);
                buffers.playback.push(partial).is_ok()
            }
            None => true,
        }
    }

    /// Drops a partial block when a gap would hide inside it.
    pub fn discard_gap(&mut self, start: Instant, rate: f64) {
        if self.frame.as_ref().is_some_and(|partial| {
            let end = partial.at + Duration::from_secs_f64(partial.len as f64 / rate);
            start.saturating_duration_since(end) > CAPTURE_GAP_TOLERANCE
        }) {
            self.reset();
        }
    }

    /// Returns false when the queue rejected a full block.
    pub fn push(&mut self, frame: Frame, rate: f64, queue: &ArrayQueue<Frame>) -> bool {
        self.push_inner(frame, rate, queue)
    }

    /// Packs and enqueues playback samples directly from a slice without an intermediate `Frame`.
    pub fn push_playback_slice(
        &mut self,
        samples: &[f32],
        at: Instant,
        rate: f64,
        generation: u64,
        mut discontinuity: bool,
        buffers: &Buffers,
    ) -> bool {
        let mut offset = 0;
        while offset < samples.len() {
            let partial = self.frame.get_or_insert_with(|| Frame {
                samples: [0.0; BLOCK],
                len: 0,
                at: at + Duration::from_secs_f64(offset as f64 / rate),
                generation,
                seq: 0,
                discontinuity: false,
            });
            if discontinuity {
                partial.discontinuity = true;
                discontinuity = false;
            }
            let count = (BLOCK - partial.len).min(samples.len() - offset);
            partial.samples[partial.len..partial.len + count]
                .copy_from_slice(&samples[offset..offset + count]);
            partial.len += count;
            offset += count;
            if partial.len == BLOCK
                && let Some(mut full) = self.frame.take()
            {
                full.seq = buffers.next_seq.fetch_add(1, Ordering::AcqRel);
                if buffers.playback.push(full).is_err() {
                    return false;
                }
            }
        }
        true
    }

    fn push_inner(
        &mut self,
        frame: Frame,
        rate: f64,
        queue: &ArrayQueue<Frame>,
    ) -> bool {
        let mut offset = 0;
        let mut discontinuity = frame.discontinuity;
        while offset < frame.len {
            let partial = self.frame.get_or_insert_with(|| Frame {
                samples: [0.0; BLOCK],
                len: 0,
                at: frame.at + Duration::from_secs_f64(offset as f64 / rate),
                generation: frame.generation,
                seq: 0,
                discontinuity: false,
            });
            if discontinuity {
                partial.discontinuity = true;
                discontinuity = false;
            }
            let count = (BLOCK - partial.len).min(frame.len - offset);
            partial.samples[partial.len..partial.len + count]
                .copy_from_slice(&frame.samples[offset..offset + count]);
            partial.len += count;
            offset += count;
            if partial.len == BLOCK
                && let Some(full) = self.frame.take()
                && queue.push(full).is_err()
            {
                return false;
            }
        }
        true
    }
}

/// Callbacks set the flag without locking; the main thread reports it.
#[derive(Default)]
pub struct Failure {
    failed: AtomicBool,
}

impl Failure {
    /// Callback-safe: no lock, no allocation. The main thread names the cause generically.
    pub fn flag(&self) {
        self.failed.store(true, Ordering::Release);
    }

    pub fn message(&self) -> Option<String> {
        if !self.failed.load(Ordering::Acquire) {
            return None;
        }
        Some("audio device failed or fell behind".to_string())
    }
}

pub struct Buffers {
    pub capture: ArrayQueue<Frame>,
    pub rendered: ArrayQueue<Frame>,
    pub playback: ArrayQueue<Frame>,
    pub output_rate: u32,
    /// Samples queued for playback (packer, queue and the block being played).
    pub queued: AtomicU32,
    /// Playback epoch; a flush advances it so every older frame is stale.
    pub epoch: AtomicU64,
    /// Monotonic sequence counter for playback frames to detect trims/gaps lock-free.
    pub next_seq: AtomicU64,
    pub failure: Failure,
}

pub const DEFAULT_PLAYBACK_MS: u32 = 500;

impl Buffers {
    #[cfg(test)]
    pub fn new(input_rate: u32, output_rate: u32) -> Self {
        Self::with_playback_ms(input_rate, output_rate, DEFAULT_PLAYBACK_MS)
    }

    pub fn with_playback_ms(input_rate: u32, output_rate: u32, playback_ms: u32) -> Self {
        // One second of headroom for worker scheduling; the processor fails on >500 ms age.
        let capacity = |rate: u32| (rate as usize).div_ceil(BLOCK) + 8;
        // Leave headroom for at least one 20 ms feed step plus a couple of blocks.
        let min_playback_blocks = (output_rate as usize / 50).div_ceil(BLOCK) + 2;
        let playback_samples = (u64::from(output_rate) * u64::from(playback_ms) / 1000) as usize;
        let playback_blocks = playback_samples.div_ceil(BLOCK).max(min_playback_blocks);
        Self {
            capture: ArrayQueue::new(capacity(input_rate)),
            rendered: ArrayQueue::new(capacity(output_rate)),
            playback: ArrayQueue::new(playback_blocks),
            output_rate,
            queued: AtomicU32::new(0),
            epoch: AtomicU64::new(0),
            next_seq: AtomicU64::new(0),
            failure: Failure::default(),
        }
    }

    /// Lowers the queued count without wrapping below zero.
    pub fn release(&self, samples: usize) {
        let samples = u32::try_from(samples).unwrap_or(u32::MAX);
        let mut current = self.queued.load(Ordering::Acquire);
        while let Err(actual) = self.queued.compare_exchange_weak(
            current,
            current.saturating_sub(samples),
            Ordering::AcqRel,
            Ordering::Acquire,
        ) {
            current = actual;
        }
    }
}

/// Callback-side reader for the playback queue with 5 ms clickless linear fades.
#[derive(Default)]
pub struct Playback {
    frame: Option<Frame>,
    offset: usize,
    last_epoch: u64,
    expected_seq: Option<u64>,
    last_sample: f32,
    fade_out_from: f32,
    fade_out_pos: usize,
    fade_out_len: usize,
    fade_in_from: f32,
    fade_in_pos: usize,
    fade_in_len: usize,
}

impl Playback {
    /// Fills `dst` with up to `dst.len()` playback samples, loading `epoch` and releasing
    /// `queued` once per block instead of per sample (cuts 48k/s atomic CAS down to ~187/s).
    pub fn fill_mono(&mut self, buffers: &Buffers, dst: &mut [f32]) {
        let epoch = buffers.epoch.load(Ordering::Acquire);
        let mut released: usize = 0;

        for slot in dst.iter_mut() {
            if let Some(frame) = &self.frame {
                if frame.generation != epoch {
                    buffers.release(released + frame.len.saturating_sub(self.offset));
                    released = 0;
                    self.frame = None;
                    self.expected_seq = None;
                } else if self.offset == frame.len {
                    self.frame = None;
                }
            }
            if self.frame.is_none() {
                for _ in 0..buffers.playback.capacity() {
                    let Some(frame) = buffers.playback.pop() else {
                        break;
                    };
                    if frame.generation == epoch && frame.len > 0 {
                        let discontinuous = self.expected_seq.is_none()
                            || self.last_epoch != epoch
                            || self.expected_seq != Some(frame.seq)
                            || frame.discontinuity
                            || self.fade_out_pos < self.fade_out_len;
                        if discontinuous {
                            self.fade_out_pos = 0;
                            self.fade_out_len = 0;
                            self.fade_in_from = self.last_sample;
                            self.fade_in_pos = 0;
                            self.fade_in_len = fade_samples(buffers.output_rate);
                        }
                        self.last_epoch = epoch;
                        self.expected_seq = Some(frame.seq.wrapping_add(1));
                        self.frame = Some(frame);
                        self.offset = 0;
                        break;
                    } else {
                        released += frame.len;
                    }
                }
            }

            let Some(frame) = self.frame.as_ref() else {
                self.expected_seq = None;
                self.fade_in_pos = 0;
                self.fade_in_len = 0;
                if self.fade_out_pos >= self.fade_out_len && self.last_sample.abs() > 1e-6 {
                    self.fade_out_from = self.last_sample;
                    self.fade_out_pos = 0;
                    self.fade_out_len = fade_samples(buffers.output_rate);
                }
                if self.fade_out_pos < self.fade_out_len {
                    self.fade_out_pos += 1;
                    let remaining = 1.0 - (self.fade_out_pos as f32 / self.fade_out_len as f32);
                    let sample = self.fade_out_from * remaining;
                    self.last_sample = sample;
                    if self.fade_out_pos >= self.fade_out_len {
                        self.fade_out_pos = 0;
                        self.fade_out_len = 0;
                        self.last_sample = 0.0;
                    }
                    *slot = sample;
                } else {
                    self.last_sample = 0.0;
                    *slot = 0.0;
                }
                continue;
            };

            let raw = frame.samples[self.offset];
            self.offset += 1;
            released += 1;
            let clean = if raw.is_finite() {
                raw.clamp(-1.0, 1.0)
            } else {
                0.0
            };
            let out = if self.fade_in_pos < self.fade_in_len {
                self.fade_in_pos += 1;
                let t = self.fade_in_pos as f32 / self.fade_in_len as f32;
                let mixed = self.fade_in_from * (1.0 - t) + clean * t;
                if self.fade_in_pos >= self.fade_in_len {
                    self.fade_in_pos = 0;
                    self.fade_in_len = 0;
                }
                mixed
            } else {
                clean
            };
            self.last_sample = out;
            *slot = out;
        }

        if released > 0 {
            buffers.release(released);
        }
    }

    /// Next sample to play, or None once silent on underrun or after a flush emptied the queue.
    /// Applies a 5 ms linear fade-out on underrun/flush and a 5 ms linear crossfade/fade-in
    /// on start, resume, flush recovery, or trim discontinuities so transitions never click.
    #[cfg(test)]
    pub fn next(&mut self, buffers: &Buffers) -> Option<f32> {
        let epoch = buffers.epoch.load(Ordering::Acquire);
        if let Some(frame) = &self.frame {
            if frame.generation != epoch {
                buffers.release(frame.len.saturating_sub(self.offset));
                self.frame = None;
                self.expected_seq = None;
            } else if self.offset == frame.len {
                self.frame = None;
            }
        }
        // Bounded: skip stale frames left over from a flush.
        if self.frame.is_none() {
            for _ in 0..buffers.playback.capacity() {
                let Some(frame) = buffers.playback.pop() else {
                    break;
                };
                if frame.generation == epoch && frame.len > 0 {
                    let discontinuous = self.expected_seq.is_none()
                        || self.last_epoch != epoch
                        || self.expected_seq != Some(frame.seq)
                        || frame.discontinuity
                        || self.fade_out_pos < self.fade_out_len;
                    if discontinuous {
                        self.fade_out_pos = 0;
                        self.fade_out_len = 0;
                        self.fade_in_from = self.last_sample;
                        self.fade_in_pos = 0;
                        self.fade_in_len = fade_samples(buffers.output_rate);
                    }
                    self.last_epoch = epoch;
                    self.expected_seq = Some(frame.seq.wrapping_add(1));
                    self.frame = Some(frame);
                    self.offset = 0;
                    break;
                } else {
                    buffers.release(frame.len);
                }
            }
        }

        let Some(frame) = self.frame.as_ref() else {
            self.expected_seq = None;
            self.fade_in_pos = 0;
            self.fade_in_len = 0;
            if self.fade_out_pos >= self.fade_out_len && self.last_sample.abs() > 1e-6 {
                self.fade_out_from = self.last_sample;
                self.fade_out_pos = 0;
                self.fade_out_len = fade_samples(buffers.output_rate);
            }
            if self.fade_out_pos < self.fade_out_len {
                self.fade_out_pos += 1;
                let remaining = 1.0 - (self.fade_out_pos as f32 / self.fade_out_len as f32);
                let sample = self.fade_out_from * remaining;
                self.last_sample = sample;
                if self.fade_out_pos >= self.fade_out_len {
                    self.fade_out_pos = 0;
                    self.fade_out_len = 0;
                    self.last_sample = 0.0;
                }
                return Some(sample);
            }
            self.last_sample = 0.0;
            return None;
        };

        let raw = frame.samples[self.offset];
        self.offset += 1;
        buffers.release(1);
        let clean = if raw.is_finite() {
            raw.clamp(-1.0, 1.0)
        } else {
            0.0
        };
        let out = if self.fade_in_pos < self.fade_in_len {
            self.fade_in_pos += 1;
            let t = self.fade_in_pos as f32 / self.fade_in_len as f32;
            let mixed = self.fade_in_from * (1.0 - t) + clean * t;
            if self.fade_in_pos >= self.fade_in_len {
                self.fade_in_pos = 0;
                self.fade_in_len = 0;
            }
            mixed
        } else {
            clean
        };
        self.last_sample = out;
        Some(out)
    }
}
