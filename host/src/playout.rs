//! Playback path: stdin bytes → in-process buffer → resampler → packer → playback queue.
//! The stdin reader never blocks on the device, so no stale audio waits in the pipe.
//! A flush clears every stage under one lock and advances the playback epoch.

use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::Condvar;
use std::sync::Mutex;
use std::sync::PoisonError;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;
use std::time::Duration;
use std::time::Instant;

use crate::buffers::BLOCK;
use crate::buffers::Buffers;
use crate::buffers::FramePacker;
use crate::processing::WIRE_RATE;
use crate::resample::Stream;

/// Wire bytes moved per feed step: 20 ms at 24 kHz s16le.
const FEED_BYTES: usize = 960;
/// Pre-roll target when transitioning from idle to absorb WiFi jitter.
const PREROLL_MS: u32 = 60;
/// Peak absolute s16le amplitude considered digital silence for 20 ms chunk trimming.
const SILENCE_PEAK_THRESHOLD: u16 = 16;
/// Mild NetEq-style catch-up playback speed when active speech bursts exceed `max_playout_ms`.
const CATCHUP_SPEED: f64 = 1.06;
/// Max relative ratio allowed on the playout resampler for smooth catch-up.
const MAX_PLAYOUT_RELATIVE_RATIO: f64 = 1.1;
/// Target lead kept in the lock-free device queue when `max_playout_ms` is active,
/// keeping remaining audio in `feeder.pending` for silence-first trim and catch-up resampling.
const DEVICE_QUEUE_TARGET_MS: u32 = 80;
/// Minimum emergency hard-drop ceiling when active speech bursts faster than real time.
const MIN_EMERGENCY_CEILING_MS: u32 = 600;
/// 5 ms linear fade-in at 24 kHz wire rate whenever the resampler starts from empty state.
const WIRE_FADE_IN_SAMPLES: usize = (WIRE_RATE as usize * 5) / 1000;

fn ms_to_wire_bytes(ms: u32) -> usize {
    ((u64::from(WIRE_RATE) * u64::from(ms)) / 1000) as usize * 2
}

fn emergency_ceiling_ms(cap_ms: u32) -> u32 {
    cap_ms.saturating_mul(2).max(MIN_EMERGENCY_CEILING_MS)
}

fn chunk_peak_abs(bytes: &[u8]) -> u16 {
    let (pairs, _) = bytes.as_chunks::<2>();
    pairs
        .iter()
        .map(|p| i16::from_le_bytes(*p).unsigned_abs())
        .max()
        .unwrap_or(0)
}

struct Feeder {
    /// Wire-format bytes read from stdin but not yet resampled.
    pending: VecDeque<u8>,
    stream: Stream,
    packer: FramePacker,
    eof: bool,
    /// Set once EOF was seen and the tail went to the queue.
    drained: bool,
    /// True once initial pre-roll (~60 ms) has accumulated after idle/flush/underrun.
    primed: bool,
    /// True while mild catch-up resampling (~1.06x) is active.
    catchup_active: bool,
    /// Marks the next resampled frame so `Playback` applies a 5 ms clickless crossfade.
    discontinuity_next: bool,
    /// Progress of the 5 ms wire-side linear fade-in after start, flush, or resampler reset.
    fade_in_pos: usize,
    /// Monotonic generation bumped under the mutex on write/end/flush/wake.
    signal_gen: u64,
    /// Last `signal_gen` observed by `feed()` (when idle) or `wait_for_work()`.
    seen_gen: u64,
    /// Sticky wake flag set by `wake()` so shutdown wakeups survive an intervening `feed()`.
    woken: bool,
    samples: Vec<f32>,
    resampled: Vec<f32>,
}

pub struct Playout {
    feeder: Mutex<Feeder>,
    wake: Condvar,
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
                pending: VecDeque::with_capacity(16_384),
                stream: Stream::new_adjustable(WIRE_RATE, output_rate, MAX_PLAYOUT_RELATIVE_RATIO)
                    .map_err(str::to_string)?,
                packer: FramePacker::default(),
                eof: false,
                drained: false,
                primed: false,
                catchup_active: false,
                discontinuity_next: false,
                fade_in_pos: 0,
                signal_gen: 0,
                seen_gen: 0,
                woken: false,
                samples: Vec::with_capacity(FEED_BYTES / 2),
                resampled: Vec::with_capacity(4_096),
            }),
            wake: Condvar::new(),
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

    /// Real-time playout controller for bounded latency:
    /// 1. Trims 20 ms digital-silence chunks (`peak <= 16`) FIRST whenever buffered audio
    ///    exceeds `cap_ms` so Duplex 1 continuous silence never builds speaker lead.
    /// 2. Preserves active speech bursts in `(cap_ms, emergency_ceiling_ms]` so sentence
    ///    starts are never chopped; `feed()` drains the burst via mild 1.06x catch-up.
    /// 3. Hard-drops oldest unplayed audio ONLY above `max(cap_ms * 2, 600 ms)` and flags
    ///    a discontinuity so `Playback` crossfades over 5 ms without clicking.
    fn trim_excess(&self, feeder: &mut Feeder, cap_ms: u32) {
        let soft_cap_bytes = ms_to_wire_bytes(cap_ms);
        let total_bytes = self.queued_wire_bytes() + feeder.pending.len();
        if total_bytes <= soft_cap_bytes {
            return;
        }

        // Phase 1: Drop 20 ms digital-silence chunks (peak <= 16) from pending first (in-place, zero alloc).
        let mut excess = total_bytes.saturating_sub(soft_cap_bytes);
        if feeder.pending.len() >= FEED_BYTES {
            let full_chunks = feeder.pending.len() / FEED_BYTES;
            let total_len = feeder.pending.len();
            let contiguous = feeder.pending.make_contiguous();
            let mut write_pos = 0usize;
            let mut dropped_any = false;
            let mut saw_speech_before_drop = false;
            let mut dropped_after_speech = false;

            for i in 0..full_chunks {
                let start = i * FEED_BYTES;
                let chunk = &contiguous[start..start + FEED_BYTES];
                let is_silence = chunk_peak_abs(chunk) <= SILENCE_PEAK_THRESHOLD;
                if excess > 0 && is_silence {
                    excess = excess.saturating_sub(FEED_BYTES);
                    dropped_any = true;
                    if saw_speech_before_drop {
                        dropped_after_speech = true;
                    }
                } else {
                    if !is_silence {
                        saw_speech_before_drop = true;
                    }
                    if write_pos != start {
                        contiguous.copy_within(start..start + FEED_BYTES, write_pos);
                    }
                    write_pos += FEED_BYTES;
                }
            }
            if dropped_any {
                let tail_start = full_chunks * FEED_BYTES;
                let tail_len = total_len - tail_start;
                if tail_len > 0 && write_pos != tail_start {
                    contiguous.copy_within(tail_start..total_len, write_pos);
                }
                feeder.pending.truncate(write_pos + tail_len);
                if dropped_after_speech {
                    feeder.discontinuity_next = true;
                }
            }
        }

        // Phase 2: Keep active speech bursts below the emergency ceiling intact;
        // `feed()` gently catches up at 1.06x without chopping sentence starts.
        let emergency_cap_bytes = ms_to_wire_bytes(emergency_ceiling_ms(cap_ms));
        if self.queued_wire_bytes() + feeder.pending.len() <= emergency_cap_bytes {
            return;
        }

        // Phase 3: Emergency ceiling exceeded — drop oldest unplayed audio cleanly.
        let mut hard_dropped = false;
        while self.queued_wire_bytes() + feeder.pending.len() > emergency_cap_bytes {
            match self.buffers.playback.pop() {
                Some(frame) => {
                    self.buffers.release(frame.len);
                    hard_dropped = true;
                }
                None => break,
            }
        }
        let total = self.queued_wire_bytes() + feeder.pending.len();
        if total > emergency_cap_bytes {
            let partial = feeder.packer.discard();
            self.buffers.release(partial);
            feeder.stream.reset();
            feeder.catchup_active = false;
            feeder.fade_in_pos = 0;
            let drop_excess = (self.queued_wire_bytes() + feeder.pending.len())
                .saturating_sub(emergency_cap_bytes);
            let max_even = feeder.pending.len() & !1;
            let drop_bytes = ((drop_excess + 1) & !1).min(max_even);
            if drop_bytes > 0 {
                feeder.pending.drain(..drop_bytes);
                hard_dropped = true;
            }
        }
        if hard_dropped {
            feeder.discontinuity_next = true;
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
        feeder.signal_gen = feeder.signal_gen.wrapping_add(1);
        drop(feeder);
        self.wake.notify_one();
    }

    pub fn end(&self) {
        let mut feeder = self.lock();
        feeder.eof = true;
        feeder.signal_gen = feeder.signal_gen.wrapping_add(1);
        drop(feeder);
        self.wake.notify_one();
    }

    /// Wakes the feeder thread immediately (used on shutdown).
    pub fn wake(&self) {
        let mut feeder = self.lock();
        feeder.woken = true;
        feeder.signal_gen = feeder.signal_gen.wrapping_add(1);
        drop(feeder);
        self.wake.notify_all();
    }

    fn has_work_locked(&self, feeder: &Feeder) -> bool {
        if feeder.pending.is_empty()
            && self.buffers.queued.load(Ordering::Acquire) == 0
            && !feeder.eof
        {
            return false;
        }
        if !feeder.primed {
            let preroll_ms = match self.max_playout_ms {
                Some(cap_ms) => PREROLL_MS.min(cap_ms),
                None => PREROLL_MS,
            };
            if !feeder.eof && feeder.pending.len() < ms_to_wire_bytes(preroll_ms) {
                return false;
            }
        }
        if let Some(cap_ms) = self.max_playout_ms {
            let device_target_ms = DEVICE_QUEUE_TARGET_MS.min(cap_ms);
            if !feeder.eof && self.queued_wire_bytes() >= ms_to_wire_bytes(device_target_ms) {
                return false;
            }
        }
        let queue = &self.buffers.playback;
        let step_blocks = (self.rate as usize / 50).div_ceil(BLOCK) + 2;
        if queue.len() + step_blocks > queue.capacity() {
            return false;
        }
        feeder.pending.len() >= 2 || (feeder.eof && !feeder.drained)
    }

    /// Sleeps until new stdin audio arrives, flush/EOF/wake happens, `stop` is set,
    /// or `timeout` elapses. Checks the predicate under the mutex so wakeups arriving
    /// between `feed()` and `wait_for_work()` are never lost.
    pub fn wait_for_work(&self, timeout: Duration, stop: &AtomicBool) {
        let guard = self.lock();
        let (mut guard, _) = self
            .wake
            .wait_timeout_while(guard, timeout, |feeder| {
                !stop.load(Ordering::Acquire)
                    && !feeder.woken
                    && feeder.signal_gen == feeder.seen_gen
                    && !self.has_work_locked(feeder)
            })
            .unwrap_or_else(PoisonError::into_inner);
        guard.seen_gen = guard.signal_gen;
        guard.woken = false;
    }

    /// Moves at most one feed step into the playback queue.
    /// Returns Ok(true) when it did work.
    pub fn feed(&self) -> Result<bool, String> {
        let mut guard = self.lock();
        let did_work = self.feed_locked(&mut guard)?;
        if !did_work {
            guard.seen_gen = guard.signal_gen;
        }
        Ok(did_work)
    }

    fn feed_locked(&self, feeder: &mut Feeder) -> Result<bool, String> {

        // Detect underrun while live so the next burst re-builds the 60 ms jitter pre-roll.
        if feeder.pending.is_empty()
            && self.buffers.queued.load(Ordering::Acquire) == 0
            && !feeder.eof
        {
            feeder.primed = false;
            if feeder.catchup_active {
                feeder.stream.set_speed(1.0).map_err(str::to_string)?;
                feeder.catchup_active = false;
            }
            return Ok(false);
        }

        // Wait for ~60 ms pre-roll when starting from idle (unless EOF arrived first).
        if !feeder.primed {
            let preroll_ms = match self.max_playout_ms {
                Some(cap_ms) => PREROLL_MS.min(cap_ms),
                None => PREROLL_MS,
            };
            if feeder.eof || feeder.pending.len() >= ms_to_wire_bytes(preroll_ms) {
                feeder.primed = true;
            } else {
                return Ok(false);
            }
        }

        // When bounded playout is active, keep the lock-free device queue short (~80 ms)
        // while live so excess audio remains in `pending` for silence trim and 1.06x catch-up.
        if let Some(cap_ms) = self.max_playout_ms {
            let device_target_ms = DEVICE_QUEUE_TARGET_MS.min(cap_ms);
            if !feeder.eof && self.queued_wire_bytes() >= ms_to_wire_bytes(device_target_ms) {
                return Ok(false);
            }
            let soft_cap_bytes = ms_to_wire_bytes(cap_ms);
            let low_water_bytes = (soft_cap_bytes * 3) / 4;
            let buffered_bytes = self.queued_wire_bytes() + feeder.pending.len();
            if !feeder.catchup_active && buffered_bytes > soft_cap_bytes {
                feeder
                    .stream
                    .set_speed(CATCHUP_SPEED)
                    .map_err(str::to_string)?;
                feeder.catchup_active = true;
            } else if feeder.catchup_active && buffered_bytes <= low_water_bytes {
                feeder.stream.set_speed(1.0).map_err(str::to_string)?;
                feeder.catchup_active = false;
            }
        }

        let queue = &self.buffers.playback;
        // Leave room for the blocks one step can complete (20 ms at up to 192 kHz) plus a flush block.
        let step_blocks = (self.rate as usize / 50).div_ceil(BLOCK) + 2;
        if queue.len() + step_blocks > queue.capacity() {
            return Ok(false);
        }
        if feeder.pending.len() >= 2 {
            if feeder.discontinuity_next && !feeder.packer.flush_playback(&self.buffers) {
                return Err("speaker queue overflow".into());
            }
            let take = feeder.pending.len().min(FEED_BYTES) & !1;
            feeder.samples.clear();
            let mut raw_buf = [0u8; FEED_BYTES];
            {
                let (s1, s2) = feeder.pending.as_slices();
                let first = s1.len().min(take);
                raw_buf[..first].copy_from_slice(&s1[..first]);
                if first < take {
                    raw_buf[first..take].copy_from_slice(&s2[..take - first]);
                }
            }
            feeder.pending.drain(..take);
            let (pairs, _) = raw_buf[..take].as_chunks::<2>();
            for p in pairs {
                let mut sample = f32::from(i16::from_le_bytes(*p)) / 32768.0;
                if feeder.fade_in_pos < WIRE_FADE_IN_SAMPLES {
                    feeder.fade_in_pos += 1;
                    sample *= feeder.fade_in_pos as f32 / WIRE_FADE_IN_SAMPLES as f32;
                }
                feeder.samples.push(sample);
            }
            feeder
                .stream
                .push(&feeder.samples)
                .map_err(str::to_string)?;
            feeder.resampled.clear();
            feeder.stream.drain_into(&mut feeder.resampled);
            if !feeder.resampled.is_empty() {
                let generation = self.buffers.epoch.load(Ordering::Acquire);
                let discontinuity = std::mem::take(&mut feeder.discontinuity_next);
                self.buffers
                    .queued
                    .fetch_add(feeder.resampled.len() as u32, Ordering::AcqRel);
                if !feeder.packer.push_playback_slice(
                    &feeder.resampled,
                    Instant::now(),
                    f64::from(self.rate),
                    generation,
                    discontinuity,
                    &self.buffers,
                ) {
                    return Err("speaker queue overflow".into());
                }
            }
            return Ok(true);
        }
        if feeder.eof && !feeder.drained {
            feeder.drained = true;
            if !feeder.packer.flush_playback(&self.buffers) {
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
        feeder.primed = false;
        feeder.catchup_active = false;
        feeder.discontinuity_next = false;
        feeder.fade_in_pos = 0;
        let partial = feeder.packer.discard();
        self.buffers.release(partial);
        // Callback drops anything older than the new epoch, even mid-frame,
        // and ramps smoothly to silence over 5 ms.
        self.buffers.epoch.fetch_add(1, Ordering::AcqRel);
        while let Some(frame) = self.buffers.playback.pop() {
            self.buffers.release(frame.len);
        }
        feeder.signal_gen = feeder.signal_gen.wrapping_add(1);
        drop(feeder);
        self.wake.notify_one();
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

    fn constant_pcm(value: i16, ms: u32) -> Vec<u8> {
        let samples = (WIRE_RATE as usize * ms as usize) / 1000;
        vec![value; samples]
            .into_iter()
            .flat_map(i16::to_le_bytes)
            .collect()
    }

    fn drain_all(buffers: &Buffers, playout: &Playout, playback: &mut Playback) -> Vec<f32> {
        let mut played = Vec::new();
        loop {
            while playout.feed().unwrap() {}
            let mut stepped = false;
            while let Some(sample) = playback.next(buffers) {
                played.push(sample);
                stepped = true;
                if played.len() % 480 == 0 {
                    let _ = playout.feed().unwrap();
                }
            }
            if !playout.feed().unwrap() && !stepped {
                break;
            }
        }
        played
    }

    #[test]
    fn callback_drops_frame_in_progress_on_flush() {
        let (buffers, playout) = setup();
        playout.write(&constant_pcm(12_000, 500));
        while playout.feed().unwrap() {}
        let mut playback = Playback::default();
        let mut last = 0.0;
        // Advance past resampler delay + 5 ms fade-in so we flush at steady amplitude.
        for _ in 0..700 {
            last = playback.next(&buffers).unwrap();
        }
        assert!(last > 0.3, "expected steady amplitude before flush, got {last}");

        playout.flush();
        let first_after_flush = playback.next(&buffers).unwrap();
        // Queued counter drops to 0 immediately even while the 5 ms fade-out plays.
        assert_eq!(buffers.queued.load(Ordering::Acquire), 0);
        assert!(
            (first_after_flush - last).abs() < 0.01,
            "flush caused step jump: {last} -> {first_after_flush}"
        );

        let mut fade_tail = vec![first_after_flush];
        while let Some(sample) = playback.next(&buffers) {
            fade_tail.push(sample);
        }
        assert_eq!(fade_tail.len(), crate::buffers::fade_samples(RATE));
        assert!(fade_tail.last().unwrap().abs() < 1e-6);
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
    fn preroll_holds_until_60ms_from_idle_and_releases_on_eof() {
        let buffers = Arc::new(Buffers::with_playback_ms(RATE, RATE, 240));
        let playout = Playout::with_max_playout_ms(buffers.clone(), RATE, Some(240)).unwrap();

        // 40 ms from idle stays buffered until the 60 ms pre-roll target is met.
        playout.write(&constant_pcm(8_000, 40));
        assert!(!playout.feed().unwrap());
        assert_eq!(buffers.queued.load(Ordering::Acquire), 0);

        // Adding 20 ms reaches 60 ms -> primes and feeds.
        playout.write(&constant_pcm(8_000, 20));
        assert!(playout.feed().unwrap());
        assert!(buffers.queued.load(Ordering::Acquire) > 0);

        // Flush returns to idle; short 20 ms clip followed by EOF still plays out.
        playout.flush();
        playout.write(&constant_pcm(8_000, 20));
        assert!(!playout.feed().unwrap());
        playout.end();
        assert!(playout.feed().unwrap());
    }

    #[test]
    fn silence_first_trimming_preserves_burst_speech_start() {
        let cap_ms = 240;
        let buffers = Arc::new(Buffers::with_playback_ms(RATE, RATE, cap_ms));
        let playout = Playout::with_max_playout_ms(buffers.clone(), RATE, Some(cap_ms)).unwrap();
        let soft_cap_bytes = ms_to_wire_bytes(cap_ms);

        // Burst: 160 ms of digital silence (peak <= 16) + 120 ms of start-of-sentence speech (12_000)
        // + 120 ms of digital silence + 80 ms of end-of-sentence speech (6_000).
        // Total = 480 ms (> 240 ms cap), active speech = 200 ms (<= 240 ms cap).
        let mut burst = Vec::new();
        burst.extend_from_slice(&constant_pcm(12, 160));
        burst.extend_from_slice(&constant_pcm(12_000, 120));
        burst.extend_from_slice(&constant_pcm(-10, 120));
        burst.extend_from_slice(&constant_pcm(6_000, 80));

        playout.write(&burst);
        {
            let feeder = playout.lock();
            // Silence chunks must be dropped until buffered <= cap_ms, keeping all 200 ms of speech!
            assert!(
                playout.queued_wire_bytes() + feeder.pending.len() <= soft_cap_bytes,
                "buffered {} > {}",
                playout.queued_wire_bytes() + feeder.pending.len(),
                soft_cap_bytes
            );
            assert!(
                feeder.pending.len() >= ms_to_wire_bytes(200),
                "active speech was chopped: pending {} bytes",
                feeder.pending.len()
            );
        }

        playout.end();
        let mut playback = Playback::default();
        let played = drain_all(&buffers, &playout, &mut playback);

        // Verify the start-of-sentence speech (12_000/32768 ≈ 0.366) is intact at the start,
        // NOT chopped! Skip the 5 ms (240-sample) fade-in and inspect the next 2000 samples.
        let start_slice = &played[300..2_300];
        let start_avg = start_slice.iter().copied().sum::<f32>() / start_slice.len() as f32;
        assert!(
            start_avg > 0.30,
            "start-of-sentence speech was chopped! start_avg={start_avg}"
        );
    }

    #[test]
    fn active_speech_burst_uses_mild_catchup_without_chopping_below_emergency_ceiling() {
        let cap_ms = 240;
        let buffers = Arc::new(Buffers::with_playback_ms(RATE, RATE, cap_ms));
        let playout = Playout::with_max_playout_ms(buffers.clone(), RATE, Some(cap_ms)).unwrap();

        // 400 ms pure active speech burst: > 240 ms soft cap, but <= 600 ms emergency ceiling.
        // First 160 ms is high amplitude (14_000), remaining 240 ms is lower amplitude (4_000).
        let mut burst = Vec::new();
        burst.extend_from_slice(&constant_pcm(14_000, 160));
        burst.extend_from_slice(&constant_pcm(4_000, 240));
        playout.write(&burst);

        // Zero active speech dropped!
        assert_eq!(playout.lock().pending.len(), ms_to_wire_bytes(400));

        // First feed step activates mild catch-up resampling (~1.06x).
        assert!(playout.feed().unwrap());
        assert!(
            playout.lock().catchup_active,
            "expected mild catch-up to activate for 400 ms speech burst"
        );

        playout.end();
        let mut playback = Playback::default();
        let played = drain_all(&buffers, &playout, &mut playback);

        // Start of the sentence (14_000/32768 ≈ 0.427) plays out completely intact!
        let start_slice = &played[400..3_400];
        let start_avg = start_slice.iter().copied().sum::<f32>() / start_slice.len() as f32;
        assert!(
            start_avg > 0.35,
            "expected sentence start intact, got start_avg={start_avg}"
        );
        // Played duration at ~1.06x catch-up should be slightly shorter than 400 ms (19_200 samples),
        // while preserving all audio (not chopped to 240 ms = 11_520 samples).
        assert!(
            played.len() > 16_000 && played.len() < 19_500,
            "expected ~1.06x catch-up length for 400 ms burst, got {} samples",
            played.len()
        );
    }

    #[test]
    fn emergency_ceiling_bounds_runaway_speech_and_keeps_newest_audio() {
        let cap_ms = 250;
        let ceiling_ms = emergency_ceiling_ms(cap_ms); // 600 ms
        let buffers = Arc::new(Buffers::with_playback_ms(RATE, RATE, cap_ms));
        let playout = Playout::with_max_playout_ms(buffers.clone(), RATE, Some(cap_ms)).unwrap();
        let ceiling_wire_bytes = ms_to_wire_bytes(ceiling_ms);

        // Runaway 1.5 s of active speech (100) followed by 250 ms of recent speech (2_000).
        playout.write(&constant_pcm(100, 1_500));
        while playout.feed().unwrap() {}
        {
            let feeder = playout.lock();
            assert!(
                playout.queued_wire_bytes() + feeder.pending.len() <= ceiling_wire_bytes,
                "buffered {} > {}",
                playout.queued_wire_bytes() + feeder.pending.len(),
                ceiling_wire_bytes
            );
        }

        playout.write(&constant_pcm(2_000, 250));
        {
            let feeder = playout.lock();
            assert!(
                playout.queued_wire_bytes() + feeder.pending.len() <= ceiling_wire_bytes,
                "buffered after burst {} > {}",
                playout.queued_wire_bytes() + feeder.pending.len(),
                ceiling_wire_bytes
            );
        }
        playout.end();
        let mut playback = Playback::default();
        let played = drain_all(&buffers, &playout, &mut playback);

        // Total played samples bounded by emergency ceiling (~600 ms = 28_800 samples + fade/tail).
        assert!(
            played.len() <= 30_000,
            "played {} samples (>600ms ceiling)",
            played.len()
        );
        // The tail (before the final 240-sample fade-out) reflects the newest audio (2000/32768 ≈ 0.061).
        let end = played.len().saturating_sub(300);
        let start = end.saturating_sub(1_000);
        let tail_avg: f32 = played[start..end].iter().copied().sum::<f32>() / (end - start) as f32;
        assert!(
            tail_avg > 0.04,
            "expected newest audio in playout, got tail_avg={tail_avg}"
        );
    }

    #[test]
    fn linear_5ms_fade_continuity_on_underrun_flush_and_trim() {
        let fade_len = crate::buffers::fade_samples(RATE);
        assert_eq!(fade_len, 240);

        let (buffers, playout) = setup();
        let mut playback = Playback::default();

        // 1. Start + underrun: play a constant +0.5 DC signal, let queue run dry.
        playout.write(&constant_pcm(16_384, 120));
        playout.end();
        let mut underrun_wave = Vec::new();
        while playout.feed().unwrap() {}
        while let Some(s) = playback.next(&buffers) {
            underrun_wave.push(s);
        }
        // Check zero step discontinuity across start (from 0.0), body, and underrun fade-out (to 0.0).
        let mut prev = 0.0f32;
        let mut max_step = 0.0f32;
        for &s in &underrun_wave {
            max_step = max_step.max((s - prev).abs());
            prev = s;
        }
        // Final sample before returning None must be at 0.0 (no click to silence).
        assert!(prev.abs() < 1e-6, "underrun did not fade to 0: {prev}");
        assert!(
            max_step < 0.015,
            "step discontinuity detected on start/underrun: max_step={max_step}"
        );

        // 2. Mid-stream F flush followed by resume: check zero step discontinuity across flush & resume.
        let (buffers, playout) = setup();
        let mut playback = Playback::default();
        playout.write(&constant_pcm(16_384, 300));
        while playout.feed().unwrap() {}
        let mut flush_wave = Vec::new();
        for _ in 0..1_000 {
            flush_wave.push(playback.next(&buffers).unwrap());
        }
        playout.flush();
        // Pull 100 samples of the 240-sample fade-out, then immediately write opposite-polarity audio (-0.5)!
        for _ in 0..100 {
            flush_wave.push(playback.next(&buffers).unwrap());
        }
        playout.write(&constant_pcm(-16_384, 120));
        playout.end();
        while playout.feed().unwrap() {}
        while let Some(s) = playback.next(&buffers) {
            flush_wave.push(s);
        }
        let mut prev = 0.0f32;
        let mut max_flush_step = 0.0f32;
        for &s in &flush_wave {
            max_flush_step = max_flush_step.max((s - prev).abs());
            prev = s;
        }
        assert!(prev.abs() < 1e-6, "flush tail did not fade to 0: {prev}");
        assert!(
            max_flush_step < 0.015,
            "step discontinuity across F flush + polarity flip: max_step={max_flush_step}"
        );

        // 3. Emergency trim discontinuity: positive (+0.5) trimmed mid-stream to negative (-0.5).
        let cap_ms = 240;
        let buffers = Arc::new(Buffers::with_playback_ms(RATE, RATE, cap_ms));
        let playout = Playout::with_max_playout_ms(buffers.clone(), RATE, Some(cap_ms)).unwrap();
        let mut playback = Playback::default();
        playout.write(&constant_pcm(16_384, 200));
        while playout.feed().unwrap() {}
        let mut trim_wave = Vec::new();
        for _ in 0..600 {
            trim_wave.push(playback.next(&buffers).unwrap());
        }
        // Burst 800 ms of negative polarity so emergency ceiling drops queued positive frames!
        playout.write(&constant_pcm(-16_384, 800));
        playout.end();
        trim_wave.extend(drain_all(&buffers, &playout, &mut playback));

        let mut prev = 0.0f32;
        let mut max_trim_step = 0.0f32;
        for &s in &trim_wave {
            max_trim_step = max_trim_step.max((s - prev).abs());
            prev = s;
        }
        assert!(prev.abs() < 1e-6, "trim tail did not fade to 0: {prev}");
        assert!(
            max_trim_step < 0.02,
            "step discontinuity across trim crossfade: max_step={max_trim_step}"
        );
    }

    #[test]
    fn fill_mono_batches_release_with_exact_queued_accounting_and_fade_continuity() {
        let (buffers, playout) = setup();
        let mut playback = Playback::default();
        playout.write(&constant_pcm(12_000, 120));
        playout.end();
        while playout.feed().unwrap() {}

        let mut block = [0.0f32; BLOCK];
        let mut wave = Vec::new();
        for _ in 0..40 {
            playback.fill_mono(&buffers, &mut block);
            wave.extend_from_slice(&block);
        }

        assert_eq!(buffers.queued.load(Ordering::Acquire), 0);
        assert!(playout.finished());
        let mut prev = 0.0f32;
        let mut max_step = 0.0f32;
        for &s in &wave {
            max_step = max_step.max((s - prev).abs());
            prev = s;
        }
        assert!(prev.abs() < 1e-6);
        assert!(max_step < 0.015, "fill_mono step discontinuity: {max_step}");
    }

    #[test]
    fn wait_for_work_never_loses_wakeup_from_write_flush_end_wake_or_stop() {
        let stop = AtomicBool::new(false);
        let long_timeout = Duration::from_secs(2);
        let max_immediate = Duration::from_millis(100);

        // 1. write() right after feed() returns Ok(false) must return immediately (even sub-preroll).
        let (_buffers, playout) = setup();
        assert!(!playout.feed().unwrap());
        playout.write(&constant_pcm(8_000, 20));
        let start = Instant::now();
        playout.wait_for_work(long_timeout, &stop);
        assert!(
            start.elapsed() < max_immediate,
            "write() wakeup lost: waited {:?}",
            start.elapsed()
        );

        // 2. write() with enough audio for preroll returns immediately too.
        assert!(!playout.feed().unwrap());
        playout.write(&constant_pcm(8_000, 60));
        let start = Instant::now();
        playout.wait_for_work(long_timeout, &stop);
        assert!(
            start.elapsed() < max_immediate,
            "primed write() wakeup lost: waited {:?}",
            start.elapsed()
        );
        while playout.feed().unwrap() {}

        // 3. flush() right after feed() returns Ok(false) must return immediately.
        let (_buffers, playout) = setup();
        assert!(!playout.feed().unwrap());
        playout.flush();
        let start = Instant::now();
        playout.wait_for_work(long_timeout, &stop);
        assert!(
            start.elapsed() < max_immediate,
            "flush() wakeup lost: waited {:?}",
            start.elapsed()
        );

        // 4. end() right after feed() returns Ok(false) must return immediately.
        let (_buffers, playout) = setup();
        assert!(!playout.feed().unwrap());
        playout.end();
        let start = Instant::now();
        playout.wait_for_work(long_timeout, &stop);
        assert!(
            start.elapsed() < max_immediate,
            "end() wakeup lost: waited {:?}",
            start.elapsed()
        );

        // 5. wake() called even before an intervening feed() must not be swallowed.
        let (_buffers, playout) = setup();
        playout.wake();
        assert!(!playout.feed().unwrap());
        let start = Instant::now();
        playout.wait_for_work(long_timeout, &stop);
        assert!(
            start.elapsed() < max_immediate,
            "wake() wakeup lost across feed(): waited {:?}",
            start.elapsed()
        );

        // 6. stop flag set right before wait_for_work returns immediately.
        let (_buffers, playout) = setup();
        assert!(!playout.feed().unwrap());
        stop.store(true, Ordering::Release);
        let start = Instant::now();
        playout.wait_for_work(long_timeout, &stop);
        assert!(
            start.elapsed() < max_immediate,
            "stop flag wakeup lost: waited {:?}",
            start.elapsed()
        );

        // 7. When truly idle with no new events, wait_for_work sleeps the timeout instead of spinning.
        stop.store(false, Ordering::Release);
        let (_buffers, playout) = setup();
        assert!(!playout.feed().unwrap());
        let start = Instant::now();
        playout.wait_for_work(Duration::from_millis(25), &stop);
        assert!(
            start.elapsed() >= Duration::from_millis(15),
            "wait_for_work busy-spun when idle: {:?}",
            start.elapsed()
        );
    }
}
