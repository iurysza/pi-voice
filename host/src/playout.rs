//! Playback path: stdin bytes → in-process buffer → resampler → packer → playback queue.
//! The stdin reader never blocks on the device, so no stale audio waits in the pipe.
//! A flush clears every stage under one lock and advances the playback epoch.

use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::PoisonError;
use std::sync::atomic::Ordering;
use std::time::Instant;

use crate::buffers::BLOCK;
use crate::buffers::Buffers;
use crate::buffers::Frame;
use crate::buffers::FramePacker;
use crate::processing::WIRE_RATE;
use crate::resample::Stream;

/// Wire bytes moved per feed step: 20 ms at 24 kHz s16le.
const FEED_BYTES: usize = 960;

struct Feeder {
    /// Wire-format bytes read from stdin but not yet resampled.
    pending: VecDeque<u8>,
    stream: Stream,
    packer: FramePacker,
    eof: bool,
    /// Set once EOF was seen and the tail went to the queue.
    drained: bool,
    samples: Vec<f32>,
    resampled: Vec<f32>,
}

pub struct Playout {
    feeder: Mutex<Feeder>,
    buffers: Arc<Buffers>,
    rate: u32,
    max_playout_ms: Option<u32>,
}

impl Playout {
    #[cfg(test)]
    pub fn new(buffers: Arc<Buffers>, output_rate: u32) -> Result<Self, String> {
        Self::with_max_playout_ms(buffers, output_rate, None)
    }

    pub fn with_max_playout_ms(
        buffers: Arc<Buffers>,
        output_rate: u32,
        max_playout_ms: Option<u32>,
    ) -> Result<Self, String> {
        Ok(Self {
            feeder: Mutex::new(Feeder {
                pending: VecDeque::new(),
                stream: Stream::new(WIRE_RATE, output_rate).map_err(str::to_string)?,
                packer: FramePacker::default(),
                eof: false,
                drained: false,
                samples: Vec::with_capacity(FEED_BYTES / 2),
                resampled: Vec::new(),
            }),
            buffers,
            rate: output_rate,
            max_playout_ms,
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Feeder> {
        self.feeder.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn queued_wire_bytes(&self) -> usize {
        let queued_samples = u64::from(self.buffers.queued.load(Ordering::Acquire));
        ((queued_samples * u64::from(WIRE_RATE) * 2) / u64::from(self.rate)) as usize
    }

    /// Bounds total buffered speaker lead (`feeder.pending` + `buffers.playback`) to `cap_ms`.
    /// Drops oldest unplayed audio cleanly at frame/sample boundaries so Duplex 1 barge-in stays bounded.
    fn trim_excess(&self, feeder: &mut Feeder, cap_ms: u32) {
        let max_wire_bytes = ((u64::from(WIRE_RATE) * u64::from(cap_ms)) / 1000) as usize * 2;
        if self.queued_wire_bytes() + feeder.pending.len() <= max_wire_bytes {
            return;
        }
        // First drop oldest queued device frames cleanly at BLOCK boundaries.
        while self.queued_wire_bytes() + feeder.pending.len() > max_wire_bytes {
            match self.buffers.playback.pop() {
                Some(frame) => self.buffers.release(frame.len),
                None => break,
            }
        }
        // If pending stdin bytes alone still exceed the cap, drop oldest pending samples at s16le boundaries.
        let total = self.queued_wire_bytes() + feeder.pending.len();
        if total > max_wire_bytes {
            let partial = feeder.packer.discard();
            self.buffers.release(partial);
            feeder.stream.reset();
            let excess = (self.queued_wire_bytes() + feeder.pending.len()).saturating_sub(max_wire_bytes);
            let max_even = feeder.pending.len() & !1;
            let drop_bytes = ((excess + 1) & !1).min(max_even);
            if drop_bytes > 0 {
                feeder.pending.drain(..drop_bytes);
            }
        }
    }

    /// Called by the stdin reader with whatever arrived. Never blocks on the device.
    pub fn write(&self, bytes: &[u8]) {
        let mut feeder = self.lock();
        feeder.pending.extend(bytes);
        feeder.drained = false;
        if let Some(cap_ms) = self.max_playout_ms {
            self.trim_excess(&mut feeder, cap_ms);
        }
    }

    pub fn end(&self) {
        self.lock().eof = true;
    }

    /// Moves at most one feed step into the playback queue.
    /// Returns Ok(true) when it did work.
    pub fn feed(&self) -> Result<bool, String> {
        let mut guard = self.lock();
        let feeder = &mut *guard;
        let queue = &self.buffers.playback;
        // Leave room for the blocks one step can complete (20 ms at up to 192 kHz).
        let step_blocks = (self.rate as usize / 50).div_ceil(BLOCK) + 1;
        if queue.len() + step_blocks > queue.capacity() {
            return Ok(false);
        }
        if feeder.pending.len() >= 2 {
            let take = feeder.pending.len().min(FEED_BYTES) & !1;
            feeder.samples.clear();
            let bytes: Vec<u8> = feeder.pending.drain(..take).collect();
            let (pairs, _) = bytes.as_chunks::<2>();
            feeder.samples.extend(
                pairs
                    .iter()
                    .map(|p| f32::from(i16::from_le_bytes(*p)) / 32768.0),
            );
            feeder
                .stream
                .push(&feeder.samples)
                .map_err(str::to_string)?;
            feeder.resampled.clear();
            feeder.stream.drain_into(&mut feeder.resampled);
            let generation = self.buffers.epoch.load(Ordering::Acquire);
            for chunk in feeder.resampled.chunks(BLOCK) {
                let mut frame = Frame {
                    samples: [0.0; BLOCK],
                    len: chunk.len(),
                    at: Instant::now(),
                    generation,
                };
                frame.samples[..chunk.len()].copy_from_slice(chunk);
                self.buffers
                    .queued
                    .fetch_add(frame.len as u32, Ordering::AcqRel);
                if !feeder
                    .packer
                    .push(frame, f64::from(self.rate), &self.buffers.playback)
                {
                    return Err("speaker queue overflow".into());
                }
            }
            return Ok(true);
        }
        if feeder.eof && !feeder.drained {
            feeder.drained = true;
            if !feeder.packer.flush(&self.buffers.playback) {
                return Err("speaker queue overflow".into());
            }
            return Ok(true);
        }
        Ok(false)
    }

    /// Discards all audio not yet rendered. AEC and capture are untouched.
    pub fn flush(&self) {
        let mut feeder = self.lock();
        feeder.pending.clear();
        feeder.stream.reset();
        let partial = feeder.packer.discard();
        self.buffers.release(partial);
        // Callback drops anything older than the new epoch, even mid-frame.
        self.buffers.epoch.fetch_add(1, Ordering::AcqRel);
        while let Some(frame) = self.buffers.playback.pop() {
            self.buffers.release(frame.len);
        }
    }

    /// Stdin ended, everything was handed over and the device played it.
    pub fn finished(&self) -> bool {
        let feeder = self.lock();
        feeder.eof
            && feeder.pending.is_empty()
            && feeder.drained
            && self.buffers.queued.load(Ordering::Acquire) == 0
    }

    /// Nothing is waiting to play.
    #[cfg(test)]
    pub fn idle(&self) -> bool {
        let feeder = self.lock();
        feeder.pending.is_empty()
            && self.buffers.playback.is_empty()
            && self.buffers.queued.load(Ordering::Acquire) == 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::buffers::Playback;
    use std::sync::atomic::AtomicBool;
    use std::time::Duration;

    const RATE: u32 = 48_000;

    fn tone(seconds: f64) -> Vec<u8> {
        let n = (seconds * f64::from(WIRE_RATE)) as usize;
        (0..n)
            .flat_map(|i| {
                let v = (0.4
                    * (2.0 * std::f64::consts::PI * 440.0 * i as f64 / 24_000.0).sin()
                    * 32767.0) as i16;
                v.to_le_bytes()
            })
            .collect()
    }

    fn setup() -> (Arc<Buffers>, Playout) {
        let buffers = Arc::new(Buffers::new(RATE, RATE));
        let playout = Playout::new(buffers.clone(), RATE).unwrap();
        (buffers, playout)
    }

    #[test]
    fn flush_clears_buffer_packer_and_queue() {
        let (buffers, playout) = setup();
        playout.write(&tone(1.0));
        while playout.feed().unwrap() {}
        assert!(!buffers.playback.is_empty());
        assert!(buffers.queued.load(Ordering::Acquire) > 0);
        let epoch = buffers.epoch.load(Ordering::Acquire);

        playout.flush();

        assert!(buffers.playback.is_empty());
        assert_eq!(buffers.queued.load(Ordering::Acquire), 0);
        assert_eq!(buffers.epoch.load(Ordering::Acquire), epoch + 1);
        assert!(playout.idle());
        // A device callback sees nothing to play and the counter does not wrap.
        let mut playback = Playback::default();
        assert_eq!(playback.next(&buffers), None);
        assert_eq!(buffers.queued.load(Ordering::Acquire), 0);
    }

    #[test]
    fn audio_after_flush_plays_normally() {
        let (buffers, playout) = setup();
        playout.write(&tone(0.2));
        while playout.feed().unwrap() {}
        playout.flush();
        playout.write(&tone(0.2));
        while playout.feed().unwrap() {}
        let mut playback = Playback::default();
        let mut played = 0;
        while playback.next(&buffers).is_some() {
            played += 1;
        }
        // 200 ms at 48 kHz minus resampler latency and the unflushed partial block.
        assert!(played > 8_000, "played {played}");
        assert!(buffers.queued.load(Ordering::Acquire) < BLOCK as u32);
    }

    #[test]
    fn callback_drops_frame_in_progress_on_flush() {
        let (buffers, playout) = setup();
        playout.write(&tone(0.5));
        while playout.feed().unwrap() {}
        let mut playback = Playback::default();
        for _ in 0..10 {
            assert!(playback.next(&buffers).is_some());
        }
        playout.flush();
        assert_eq!(playback.next(&buffers), None);
        assert_eq!(buffers.queued.load(Ordering::Acquire), 0);
    }

    #[test]
    fn eof_drains_the_tail() {
        let (buffers, playout) = setup();
        playout.write(&tone(0.1));
        playout.end();
        while playout.feed().unwrap() {}
        let mut playback = Playback::default();
        while playback.next(&buffers).is_some() {}
        assert!(playout.finished());
    }

    /// Real-time simulation: a writer streams 2 s of tone, a fake device consumes
    /// 10 ms per tick, a flush arrives at 200 ms. Playback must be idle within 100 ms.
    #[test]
    fn flush_mid_stream_goes_idle_fast() {
        let (buffers, playout) = setup();
        let playout = Arc::new(playout);
        let stop = Arc::new(AtomicBool::new(false));
        let feeder = {
            let playout = playout.clone();
            let stop = stop.clone();
            std::thread::spawn(move || {
                while !stop.load(Ordering::Acquire) {
                    if !playout.feed().unwrap() {
                        std::thread::sleep(Duration::from_millis(1));
                    }
                }
            })
        };
        let device = {
            let buffers = buffers.clone();
            let stop = stop.clone();
            std::thread::spawn(move || {
                let mut playback = Playback::default();
                while !stop.load(Ordering::Acquire) {
                    for _ in 0..(RATE / 100) {
                        let _ = playback.next(&buffers);
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
            })
        };
        // The parent writes everything at once, like a fast network burst.
        playout.write(&tone(2.0));
        std::thread::sleep(Duration::from_millis(200));
        assert!(!playout.idle(), "should still be playing before the flush");

        let sent = Instant::now();
        playout.flush();
        while !playout.idle() {
            assert!(
                sent.elapsed() < Duration::from_millis(100),
                "not idle after flush"
            );
            std::thread::sleep(Duration::from_millis(1));
        }
        let idle_after = sent.elapsed();
        stop.store(true, Ordering::Release);
        feeder.join().unwrap();
        device.join().unwrap();
        assert!(idle_after < Duration::from_millis(100), "{idle_after:?}");
    }

    #[test]
    fn max_playout_ms_bounds_pending_and_playback_and_keeps_newest_audio() {
        let cap_ms = 250;
        let buffers = Arc::new(Buffers::with_playback_ms(RATE, RATE, cap_ms));
        let playout = Playout::with_max_playout_ms(buffers.clone(), RATE, Some(cap_ms)).unwrap();
        let max_wire_bytes = (WIRE_RATE as usize * cap_ms as usize / 1000) * 2; // 12_000 B

        // Write 1.5 s of distinguishable ramps: old audio (value 100) then recent audio (value 2000).
        let old = vec![100i16; WIRE_RATE as usize]
            .into_iter()
            .flat_map(i16::to_le_bytes)
            .collect::<Vec<u8>>();
        let recent = vec![2000i16; (WIRE_RATE as usize) / 4]
            .into_iter()
            .flat_map(i16::to_le_bytes)
            .collect::<Vec<u8>>();

        playout.write(&old);
        while playout.feed().unwrap() {}
        // Device queue + pending must stay <= 250 ms.
        {
            let feeder = playout.lock();
            assert!(
                playout.queued_wire_bytes() + feeder.pending.len() <= max_wire_bytes,
                "buffered {} > {}",
                playout.queued_wire_bytes() + feeder.pending.len(),
                max_wire_bytes
            );
        }

        // Bursting 250 ms of fresh audio must drop the older queued audio so lead stays <= 250 ms.
        playout.write(&recent);
        {
            let feeder = playout.lock();
            assert!(
                playout.queued_wire_bytes() + feeder.pending.len() <= max_wire_bytes,
                "buffered after burst {} > {}",
                playout.queued_wire_bytes() + feeder.pending.len(),
                max_wire_bytes
            );
        }
        while playout.feed().unwrap() {}
        playout.end();
        while playout.feed().unwrap() {}

        let mut playback = Playback::default();
        let mut played = Vec::new();
        while let Some(sample) = playback.next(&buffers) {
            played.push(sample);
        }
        // Total played samples at 48 kHz must be at most ~250 ms (12_000 samples + small resampler tail).
        assert!(played.len() <= 13_000, "played {} samples (>250ms)", played.len());
        // The tail should reflect the newest (2000/32768 ≈ 0.061) audio, not the stale (100/32768 ≈ 0.003).
        let tail_avg: f32 = played[played.len().saturating_sub(500)..]
            .iter()
            .copied()
            .sum::<f32>()
            / 500.0;
        assert!(tail_avg > 0.04, "expected newest audio in playout, got tail_avg={tail_avg}");
    }
}
