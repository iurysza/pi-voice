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

    /// Queues the partial block, if any. Used at end of input so the tail is heard.
    pub fn flush(&mut self, queue: &ArrayQueue<Frame>) -> bool {
        match self.frame.take() {
            Some(partial) => queue.push(partial).is_ok(),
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
        let mut offset = 0;
        while offset < frame.len {
            let partial = self.frame.get_or_insert_with(|| Frame {
                samples: [0.0; BLOCK],
                len: 0,
                at: frame.at + Duration::from_secs_f64(offset as f64 / rate),
                generation: frame.generation,
            });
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
    /// Samples queued for playback (packer, queue and the block being played).
    pub queued: AtomicU32,
    /// Playback epoch; a flush advances it so every older frame is stale.
    pub epoch: AtomicU64,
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
            queued: AtomicU32::new(0),
            epoch: AtomicU64::new(0),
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

/// Callback-side reader for the playback queue.
#[derive(Default)]
pub struct Playback {
    frame: Option<Frame>,
    offset: usize,
}

impl Playback {
    /// Next sample to play, or None on underrun or after a flush emptied the queue.
    pub fn next(&mut self, buffers: &Buffers) -> Option<f32> {
        let epoch = buffers.epoch.load(Ordering::Acquire);
        if let Some(frame) = &self.frame
            && (self.offset == frame.len || frame.generation != epoch)
        {
            buffers.release(frame.len.saturating_sub(self.offset));
            self.frame = None;
        }
        // Bounded: skip stale frames left over from a flush.
        for _ in 0..buffers.playback.capacity() {
            if self.frame.is_some() {
                break;
            }
            let frame = buffers.playback.pop()?;
            if frame.generation == epoch && frame.len > 0 {
                self.frame = Some(frame);
                self.offset = 0;
            } else {
                buffers.release(frame.len);
            }
        }
        let frame = self.frame.as_ref()?;
        let sample = frame.samples[self.offset];
        self.offset += 1;
        buffers.release(1);
        Some(if sample.is_finite() {
            sample.clamp(-1.0, 1.0)
        } else {
            0.0
        })
    }
}
