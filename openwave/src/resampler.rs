const MAX_RATIO_OFFSET: f64 = 0.005;
const FADE_FRAMES: usize = 16;

pub struct AdaptiveRingBuffer {
    ring: Vec<[f32; 2]>,
    mask: usize,
    write_pos: u64,
    read_pos: u64,
    frac: f64,
    target_frames: f64,
    max_frames: usize,
    avg_fill: f64,
    integral: f64,
    ratio: f64,
    kp: f64,
    ki: f64,
    priming: bool,
    fade_in_remaining: usize,
    history: [[f32; 2]; 4],
    underruns: u64,
    overruns: u64,
}

impl AdaptiveRingBuffer {
    pub fn new(target_frames: usize, max_frames: usize, sample_rate: usize) -> Self {
        let target = target_frames.max(32);
        let max_f = max_frames.max(target * 3).max(128);
        let cap = max_f.next_power_of_two();
        let sr = sample_rate.max(8_000) as f64;
        let kp = 0.20 / sr;
        let ki = 0.02 / (sr * sr);
        Self {
            ring: vec![[0.0; 2]; cap],
            mask: cap - 1,
            write_pos: 0,
            read_pos: 0,
            frac: 0.0,
            target_frames: target as f64,
            max_frames: max_f,
            avg_fill: target as f64,
            integral: 0.0,
            ratio: 1.0,
            kp,
            ki,
            priming: true,
            fade_in_remaining: 0,
            history: [[0.0; 2]; 4],
            underruns: 0,
            overruns: 0,
        }
    }

    pub fn clear(&mut self) {
        self.write_pos = 0;
        self.read_pos = 0;
        self.frac = 0.0;
        self.avg_fill = self.target_frames;
        self.integral = 0.0;
        self.ratio = 1.0;
        self.priming = true;
        self.fade_in_remaining = 0;
        self.history = [[0.0; 2]; 4];
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.write_pos.saturating_sub(self.read_pos) as usize
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    #[inline]
    pub fn ratio(&self) -> f64 {
        self.ratio
    }

    #[inline]
    pub fn underruns(&self) -> u64 {
        self.underruns
    }

    #[inline]
    pub fn overruns(&self) -> u64 {
        self.overruns
    }

    #[inline]
    pub fn push(&mut self, frame: [f32; 2]) {
        if self.len() >= self.max_frames {
            self.read_pos = self.read_pos.saturating_add(1);
            self.overruns = self.overruns.saturating_add(1);
        }
        let idx = (self.write_pos as usize) & self.mask;
        self.ring[idx] = frame;
        self.write_pos = self.write_pos.saturating_add(1);
    }

    pub fn push_slice(&mut self, frames: &[[f32; 2]]) {
        let dropped = (self.len() + frames.len()).saturating_sub(self.max_frames) as u64;
        self.overruns = self.overruns.saturating_add(dropped);
        self.read_pos += dropped;
        self.write_pos += frames.len() as u64;

        let frames = &frames[frames.len().saturating_sub(self.max_frames)..];
        let start = (self.write_pos as usize).wrapping_sub(frames.len()) & self.mask;
        let (head, tail) = self.ring.split_at_mut(start);
        let first = tail.len().min(frames.len());
        tail[..first].copy_from_slice(&frames[..first]);
        head[..frames.len() - first].copy_from_slice(&frames[first..]);
    }

    #[inline]
    fn advance_history(&mut self) -> bool {
        if self.read_pos >= self.write_pos {
            return false;
        }
        let idx = (self.read_pos as usize) & self.mask;
        self.read_pos = self.read_pos.saturating_add(1);
        self.history[0] = self.history[1];
        self.history[1] = self.history[2];
        self.history[2] = self.history[3];
        self.history[3] = self.ring[idx];
        true
    }

    #[inline]
    pub fn read_into(&mut self, output: &mut [[f32; 2]]) -> [f32; 2] {
        self.read_block(output, output.len())
    }

    pub fn read_periods(&mut self, output: &mut [[f32; 2]], period: usize) -> [f32; 2] {
        let target = self.target_frames as usize;
        let keep = target + output.len().saturating_sub(period);
        if !output.is_empty() && period <= target && self.len() > keep + target {
            let skip = self.len() - keep - self.history.len();
            if !self.priming {
                for i in 0..FADE_FRAMES {
                    let old = self.ring[(self.read_pos as usize + i) & self.mask];
                    let new = &mut self.ring[(self.read_pos as usize + skip + i) & self.mask];
                    let weight = (i + 1) as f32 / FADE_FRAMES as f32;
                    for ch in 0..2 {
                        new[ch] = old[ch] * (1.0 - weight) + new[ch] * weight;
                    }
                }
            }
            self.read_pos += skip as u64;
        }
        self.read_block(output, period)
    }

    fn read_block(&mut self, mut output: &mut [[f32; 2]], period: usize) -> [f32; 2] {
        if output.is_empty() {
            return [0.0; 2];
        }

        let mut extra = 0;
        if self.priming {
            if self.len() < self.target_frames as usize {
                output.fill([0.0; 2]);
                return [0.0; 2];
            }
            let spare = output.len().saturating_sub(period);
            extra = spare.min(self.len() - self.target_frames as usize);
            output[..spare - extra].fill([0.0; 2]);
            output = &mut output[spare - extra..];
            for _ in 0..4 {
                self.advance_history();
            }
            self.frac = 0.0;
            self.avg_fill = (self.len() - extra) as f64;
            self.priming = false;
            self.fade_in_remaining = FADE_FRAMES;
        }

        let needed = output.len();
        let current_fill = (self.len() - extra) as f64 - self.frac;
        let alpha = 0.05;
        self.avg_fill += alpha * (current_fill - self.avg_fill);
        let error = self.avg_fill - self.target_frames;
        self.integral = (self.integral + error * needed as f64).clamp(-50_000.0, 50_000.0);
        let offset =
            (self.kp * error + self.ki * self.integral).clamp(-MAX_RATIO_OFFSET, MAX_RATIO_OFFSET);
        self.ratio = 1.0 + offset;

        let mut peak = [0.0_f32; 2];
        for (i, out) in output.iter_mut().enumerate() {
            while self.frac >= 1.0 {
                if !self.advance_history() {
                    self.underruns = self.underruns.saturating_add(1);
                    let tail = self.history[2];
                    let rem = output.len() - i;
                    let fade = rem.min(FADE_FRAMES);
                    for (j, slot) in output[i..].iter_mut().enumerate() {
                        if j < fade {
                            let g = (fade - j - 1) as f32 / fade as f32;
                            *slot = [tail[0] * g, tail[1] * g];
                        } else {
                            *slot = [0.0; 2];
                        }
                    }
                    self.priming = true;
                    self.frac = 0.0;
                    self.integral = 0.0;
                    self.ratio = 1.0;
                    return peak;
                }
                self.frac -= 1.0;
            }

            let t = self.frac as f32;
            let mut l = hermite(
                self.history[0][0],
                self.history[1][0],
                self.history[2][0],
                self.history[3][0],
                t,
            );
            let mut r = hermite(
                self.history[0][1],
                self.history[1][1],
                self.history[2][1],
                self.history[3][1],
                t,
            );

            if self.fade_in_remaining > 0 {
                let g = (FADE_FRAMES - self.fade_in_remaining + 1) as f32 / FADE_FRAMES as f32;
                self.fade_in_remaining -= 1;
                l *= g;
                r *= g;
            }

            *out = [l, r];
            peak[0] = peak[0].max(l.abs());
            peak[1] = peak[1].max(r.abs());
            self.frac += self.ratio;
        }

        peak
    }
}

#[inline]
fn hermite(y0: f32, y1: f32, y2: f32, y3: f32, t: f32) -> f32 {
    let c0 = y1;
    let c1 = 0.5 * (y2 - y0);
    let c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
    let c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
    ((c3 * t + c2) * t + c1) * t + c0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_ring_retains_newest_frames_after_wraparound() {
        let mut buffer = AdaptiveRingBuffer::new(32, 128, 48_000);
        assert_eq!(buffer.ring.len(), 128);
        for index in 0..300 {
            buffer.push([index as f32; 2]);
        }
        assert_eq!(buffer.overruns(), 172);
        for index in 172..300 {
            assert!(buffer.advance_history());
            assert_eq!(buffer.history[3], [index as f32; 2]);
        }
        assert!(!buffer.advance_history());
    }

    #[test]
    fn packet_writes_match_individual_pushes_across_wrap_and_overflow() {
        let mut single = AdaptiveRingBuffer::new(32, 173, 48_000);
        let mut batch = AdaptiveRingBuffer::new(32, 173, 48_000);
        let mut index = 0;
        for size in [0, 48, 128, 99, 173, 256, 960, 1, 0, 22] {
            let packet: Vec<_> = (index..index + size).map(|i| [i as f32, -(i as f32)]).collect();
            index += size;
            for &frame in &packet {
                single.push(frame);
            }
            batch.push_slice(&packet);
            assert_eq!(batch.overruns(), single.overruns());
            assert_eq!(batch.len(), single.len());
            for i in single.read_pos..single.write_pos {
                let slot = i as usize & single.mask;
                assert_eq!(batch.ring[slot], single.ring[slot]);
            }
            for _ in 0..31 {
                assert_eq!(batch.advance_history(), single.advance_history());
            }
        }
    }

    #[test]
    fn live_stall_recovery_crossfades_and_keeps_the_refill_reserve() {
        for rate in [48_000, 96_000] {
            let ms = rate / 1000;
            let period = 3 * ms;
            let packet = vec![[0.25; 2]; period];
            for periods in [1, 2] {
                let mut ring = AdaptiveRingBuffer::new(4 * ms, 40 * ms, rate);
                let mut out = vec![[0.0; 2]; periods * period];
                for _ in 0..200 {
                    ring.push_slice(&packet);
                    ring.read_periods(&mut out[..period], period);
                }
                ring.push_slice(&vec![[-0.25; 2]; 30 * ms]);
                ring.read_periods(&mut out, period);
                assert!(out[0][0] > 0.2 && out.last().unwrap()[0] < -0.2);
                assert!(out.windows(2).all(|p| (p[0][0] - p[1][0]).abs() < 0.05));
                assert!(ring.len().abs_diff(ms) <= 5);
                for _ in 0..333 {
                    ring.push_slice(&packet);
                    ring.read_periods(&mut out[..period], period);
                }
                assert_eq!((ring.underruns(), ring.overruns()), (0, 0));
                assert!(ring.len().abs_diff(ms) <= 5);
            }
        }
    }

    #[test]
    fn only_live_excess_is_skipped_when_priming() {
        for (live, count, sign) in [(false, 512, 1.0), (true, 384, 1.0), (true, 512, -1.0)] {
            let mut ring = AdaptiveRingBuffer::new(192, 1024, 48_000);
            ring.push_slice(&[[0.5; 2]; 192]);
            ring.push_slice(&vec![[-0.5; 2]; count - 192]);
            let mut out = [[0.0; 2]; 144];
            if live {
                ring.read_periods(&mut out, 144);
            } else {
                ring.read_into(&mut out);
            }
            assert!(out.iter().all(|frame| frame[0] * sign > 0.0));
        }
    }

    #[test]
    fn multi_period_start_preserves_reserve_and_does_not_reprime() {
        for (rate, period) in [(48_000, 128), (48_000, 480), (96_000, 256), (96_000, 960)] {
            let reserve = rate / 1000;
            let target = period + reserve;
            for extra in [0, period / 2, period] {
                let mut ring = AdaptiveRingBuffer::new(target, target * 4, rate);
                let mut out = vec![[1.0; 2]; period * 2];
                ring.push_slice(&vec![[0.5; 2]; target - 1]);
                ring.read_periods(&mut out, period);
                assert!(out.iter().all(|&s| s == [0.0; 2]));
                ring.push_slice(&vec![[0.5; 2]; extra + 1]);
                ring.read_periods(&mut out, period);
                let start = period - extra;
                assert!(out[..start].iter().all(|&s| s == [0.0; 2]));
                assert!(out[start..].iter().all(|s| s[0] > 0.0));
                assert!(ring.len() >= reserve - 4);
                for _ in 0..100 {
                    ring.push_slice(&out[period..]);
                    ring.read_periods(&mut out[period..], period);
                    assert_eq!(ring.underruns(), 0);
                }
            }
        }
    }

    #[test]
    fn adaptive_ring_buffer_tracks_clock_drift_without_underruns_or_overruns() {
        let mut buf = AdaptiveRingBuffer::new(192, 1024, 48_000);

        let mut cap_accum = 0.0_f64;
        let mut phase = 0.0_f64;
        let mut out = [[0.0_f32; 2]; 128];
        let mut started = false;

        for _ in 0..1875 {
            cap_accum += 128.0 * 1.00015;
            let to_push = cap_accum as usize;
            cap_accum -= to_push as f64;
            for _ in 0..to_push {
                let s = (phase * 440.0 * std::f64::consts::TAU / 48_000.0).sin() as f32;
                phase += 1.0;
                buf.push([s, -s]);
            }
            let peak = buf.read_periods(&mut out, 128);
            if peak[0] > 0.1 {
                started = true;
            }
        }

        assert!(started);
        assert_eq!(buf.underruns(), 0);
        assert_eq!(buf.overruns(), 0);
        assert!(
            buf.ratio() > 1.0,
            "expected ratio > 1.0 for fast capture clock, got {}",
            buf.ratio()
        );
        assert!(
            (buf.len() as isize - 192).abs() < 128,
            "fill drifted too far from target: {}",
            buf.len()
        );
    }

    #[test]
    fn adaptive_ring_buffer_tracks_slow_capture_clock_without_underruns() {
        let mut buf = AdaptiveRingBuffer::new(192, 1024, 48_000);
        let mut cap_accum = 0.0_f64;
        let mut out = [[0.0_f32; 2]; 128];

        for _ in 0..1875 {
            cap_accum += 128.0 * 0.99985;
            let to_push = cap_accum as usize;
            cap_accum -= to_push as f64;
            for _ in 0..to_push {
                buf.push([0.5, -0.5]);
            }
            buf.read_periods(&mut out, 128);
        }

        assert_eq!(buf.underruns(), 0);
        assert_eq!(buf.overruns(), 0);
        assert!(
            buf.ratio() < 1.0,
            "expected ratio < 1.0 for slow capture clock, got {}",
            buf.ratio()
        );
    }

    #[test]
    fn adaptive_ring_buffer_recovers_cleanly_from_true_underrun() {
        let mut buf = AdaptiveRingBuffer::new(64, 512, 48_000);
        for _ in 0..72 {
            buf.push([1.0, 1.0]);
        }
        let mut out = [[0.0_f32; 2]; 64];
        let peak = buf.read_into(&mut out);
        assert!(peak[0] > 0.9);
        assert_eq!(buf.underruns(), 0);

        buf.read_into(&mut out);
        assert_eq!(buf.underruns(), 1);
        assert_eq!(out[63], [0.0, 0.0]);
    }
}
