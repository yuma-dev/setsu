use crate::driver_mix::Bus;
use dfn3_rs::{ALGORITHM_DELAY, Denoiser, FRAME_SIZE};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SpeechTuning {
    pub dereverb: f32,
    pub noise_suppression: f32,
    pub auto_makeup: bool,
}

impl Default for SpeechTuning {
    fn default() -> Self {
        Self { dereverb: 1.0, noise_suppression: 1.0, auto_makeup: true }
    }
}

static SPEECH_DEREVERB: AtomicU32 = AtomicU32::new(1.0_f32.to_bits());
static SPEECH_NOISE_SUPPRESSION: AtomicU32 = AtomicU32::new(1.0_f32.to_bits());
static SPEECH_AUTO_MAKEUP: AtomicBool = AtomicBool::new(true);

pub fn set_global_tuning(tuning: SpeechTuning) {
    SPEECH_DEREVERB.store(sanitize_strength(tuning.dereverb).to_bits(), Ordering::Relaxed);
    SPEECH_NOISE_SUPPRESSION
        .store(sanitize_strength(tuning.noise_suppression).to_bits(), Ordering::Relaxed);
    SPEECH_AUTO_MAKEUP.store(tuning.auto_makeup, Ordering::Relaxed);
}

pub fn global_tuning() -> SpeechTuning {
    SpeechTuning {
        dereverb: f32::from_bits(SPEECH_DEREVERB.load(Ordering::Relaxed)),
        noise_suppression: f32::from_bits(SPEECH_NOISE_SUPPRESSION.load(Ordering::Relaxed)),
        auto_makeup: SPEECH_AUTO_MAKEUP.load(Ordering::Relaxed),
    }
}

pub fn applies_to(bus: Bus) -> bool {
    matches!(bus, Bus::Stream | Bus::MicrophoneFx)
}

const SAMPLE_RATE_48K: f32 = 48_000.0;
const DELAY: usize = FRAME_SIZE + ALGORITHM_DELAY;
const _: () = assert!(DELAY.is_multiple_of(FRAME_SIZE));
const _: () = assert!(ALGORITHM_DELAY.is_multiple_of(FRAME_SIZE));

const STRENGTH_RAMP_SAMPLES: f32 = 960.0;
const STRENGTH_MAX_STEP: f32 = 1.0 / STRENGTH_RAMP_SAMPLES;

const DFN_MIN_LSNR_DB: f32 = -12.0;
const DFN_MAX_ERB_LSNR_DB: f32 = 40.0;
const DFN_MAX_DF_LSNR_DB: f32 = 35.0;

#[derive(Default)]
pub struct AtomicStrength(AtomicU32);

impl AtomicStrength {
    #[cfg(test)]
    pub fn new(strength: f32) -> Self {
        Self(AtomicU32::new(sanitize_strength(strength).to_bits()))
    }

    pub fn load(&self) -> f32 {
        f32::from_bits(self.0.load(Ordering::Relaxed))
    }

    pub fn store(&self, strength: f32) {
        self.0.store(sanitize_strength(strength).to_bits(), Ordering::Relaxed);
    }
}

pub(crate) fn sanitize_strength(strength: f32) -> f32 {
    if strength.is_finite() { strength.clamp(0.0, 1.0) } else { 0.0 }
}

pub fn strength_to_attenuation_db(strength: f32) -> f32 {
    let s = sanitize_strength(strength);
    if s <= 0.0 {
        0.0
    } else if s >= 0.995 {
        100.0
    } else {
        52.0 * s.powf(1.4)
    }
}

pub fn strength_to_wet_mix(strength: f32) -> f32 {
    let db = strength_to_attenuation_db(strength);
    if db <= 0.0 {
        0.0
    } else if db >= 100.0 {
        1.0
    } else {
        1.0 - 10.0_f32.powf(-db / 20.0)
    }
}

pub struct SpeechEnhancer {
    model: Option<Box<Denoiser>>,
    retain_model: bool,
    enhanced: [f32; FRAME_SIZE],
    dry: [f32; DELAY],
    delay: usize,
    block_step: Option<usize>,
    makeup: MakeupGain,
    dereverb: MultiBandDereverb,
    post_filter: ResidualPostFilter,
    target_strength: f32,
    current_strength: f32,
    wet_mix: f32,
    resampler: Option<Box<HalfRate>>,
}

impl SpeechEnhancer {
    fn create_model() -> Box<Denoiser> {
        let mut model = Box::new(Denoiser::new());
        model.set_thresholds(DFN_MIN_LSNR_DB, DFN_MAX_ERB_LSNR_DB, DFN_MAX_DF_LSNR_DB);
        model.set_attenuation_limit(100.0);
        model
    }

    pub fn new(rate: u32, strength: f32) -> Self {
        let strength = sanitize_strength(strength);
        Self {
            model: (strength > 0.0).then(Self::create_model),
            retain_model: false,
            enhanced: [0.0; FRAME_SIZE],
            dry: [0.0; DELAY],
            delay: 0,
            block_step: None,
            makeup: MakeupGain::new(),
            dereverb: MultiBandDereverb::new(),
            post_filter: ResidualPostFilter::new(),
            target_strength: strength,
            current_strength: strength,
            wet_mix: strength_to_wet_mix(strength),
            resampler: (rate == 96_000).then(|| Box::new(HalfRate::new())),
        }
    }

    pub fn set_strength(&mut self, strength: f32) {
        self.target_strength = sanitize_strength(strength);
        if self.target_strength > 0.0 {
            self.model.get_or_insert_with(Self::create_model);
        }
    }

    pub fn sync_strength(&mut self, shared: &AtomicStrength) {
        self.retain_model = true;
        self.set_strength(shared.load());
    }

    pub fn latency_samples(&self) -> usize {
        let delay = DELAY - self.block_step.unwrap_or(0);
        if self.resampler.is_some() { delay * 2 + HalfRate::DELAY_96K } else { delay }
    }

    pub fn render(
        rate: u32,
        strength: f32,
        samples: impl Iterator<Item = f32>,
    ) -> impl Iterator<Item = f32> {
        let mut processor = Self::new(rate, strength);
        let delay = processor.latency_samples();
        samples.chain(std::iter::repeat_n(0.0, delay)).enumerate().filter_map(move |(i, sample)| {
            let output = processor.process(sample);
            (i >= delay).then_some(output)
        })
    }

    pub fn process_block(&mut self, input: &[f32], output: &mut [f32]) {
        let len = input.len().min(output.len());
        if len == 0 {
            return;
        }
        let stride = if self.resampler.is_some() { 2 } else { 1 };
        let step = *self.block_step.get_or_insert_with(|| {
            let (mut a, mut b) = (FRAME_SIZE, len / stride);
            while b != 0 {
                (a, b) = (b, a % b);
            }
            a
        });
        if step == 0 || !len.is_multiple_of(step * stride) {
            for (out, &sample) in output.iter_mut().zip(input) {
                *out = self.process(sample);
            }
            return;
        }
        let mut half = self.resampler.take();
        for (src, dst) in
            input.chunks_exact(step * stride).zip(output.chunks_exact_mut(step * stride))
        {
            let incoming = &mut self.dry[self.delay..self.delay + step];
            if let Some(filter) = half.as_mut() {
                for (pair, sample) in src.as_chunks::<2>().0.iter().zip(incoming) {
                    filter.push_dec(pair[0]);
                    filter.push_dec(pair[1]);
                    *sample = filter.decimate();
                }
            } else {
                incoming.copy_from_slice(src);
            }
            let frame = self.advance(step);
            for (i, out) in dst.chunks_exact_mut(stride).enumerate() {
                let dry = self.dry[self.delay + i];
                let wet = self.step_wet_mix();
                let sample = dry + wet * (self.enhanced[frame + i] - dry);
                if let Some(filter) = half.as_mut() {
                    out[0] = filter.pending_even;
                    out[1] = filter.interpolate(sample);
                } else {
                    out[0] = sample;
                }
            }
        }
        self.resampler = half;
    }

    pub fn process(&mut self, sample: f32) -> f32 {
        self.block_step = Some(0);
        if let Some(mut resampler) = self.resampler.take() {
            let output = resampler.process(sample, |s| self.process_48k(s));
            self.resampler = Some(resampler);
            return output;
        }
        self.process_48k(sample)
    }

    fn step_wet_mix(&mut self) -> f32 {
        let diff = self.target_strength - self.current_strength;
        if diff != 0.0 {
            if diff.abs() <= STRENGTH_MAX_STEP {
                self.current_strength = self.target_strength;
            } else {
                self.current_strength += diff.signum() * STRENGTH_MAX_STEP;
            }
            self.wet_mix = strength_to_wet_mix(self.current_strength);
        }
        if self.current_strength == 0.0 && !self.retain_model {
            self.model = None;
        }
        self.wet_mix
    }

    fn advance(&mut self, samples: usize) -> usize {
        self.delay = (self.delay + samples) % DELAY;
        let offset = self.delay % FRAME_SIZE;
        if offset == 0 {
            self.run_frame();
        }
        offset
    }

    fn run_frame(&mut self) {
        let frames = self.dry.as_chunks::<FRAME_SIZE>().0;
        let aligned_dry = &frames[self.delay / FRAME_SIZE];
        let input = &frames[(self.delay + ALGORITHM_DELAY) % DELAY / FRAME_SIZE];
        let Some(model) = &mut self.model else {
            self.enhanced.copy_from_slice(aligned_dry);
            return;
        };
        let snr = model.process(input, &mut self.enhanced);
        let eff_strength = self.current_strength.max(self.target_strength);
        let tuning = global_tuning();
        self.dereverb.process_frame(&mut self.enhanced, eff_strength * tuning.dereverb);
        if tuning.auto_makeup {
            self.makeup.apply(snr, aligned_dry, &mut self.enhanced);
        }
        self.post_filter.process_frame(
            snr,
            eff_strength * tuning.noise_suppression,
            &mut self.enhanced,
        );
    }

    fn process_48k(&mut self, sample: f32) -> f32 {
        let dry = std::mem::replace(&mut self.dry[self.delay], sample);
        let enhanced = self.enhanced[self.delay % FRAME_SIZE];
        self.advance(1);
        let wet = self.step_wet_mix();
        dry + wet * (enhanced - dry)
    }
}

struct MakeupGain {
    gain: f32,
}

impl MakeupGain {
    const MAX_GAIN: f32 = 2.0;
    const SNR_FLOOR_DB: f32 = 2.0;
    const SNR_SPAN_DB: f32 = 10.0;
    const ATTACK: f32 = 0.35;
    const RELEASE_SPEECH: f32 = 0.45;
    const RELEASE_SILENCE: f32 = 0.80;

    fn new() -> Self {
        Self { gain: 1.0 }
    }

    fn apply(&mut self, snr: f32, dry: &[f32], enhanced: &mut [f32]) -> f32 {
        let mut cross_power = 0.0_f32;
        let mut wet_power = 0.0_f32;
        let mut dry_peak = 0.0_f32;
        for (&d, &w) in dry.iter().zip(enhanced.iter()) {
            cross_power += d * w;
            wet_power += w * w;
            dry_peak = dry_peak.max(d.abs());
        }

        let matching_gain = (cross_power / wet_power.max(1.0e-9)).clamp(1.0, Self::MAX_GAIN);
        let confidence = ((snr - Self::SNR_FLOOR_DB) / Self::SNR_SPAN_DB).clamp(0.0, 1.0);
        let target = 1.0 + confidence * (matching_gain - 1.0);
        let response = if target > self.gain {
            Self::ATTACK
        } else if confidence == 0.0 {
            Self::RELEASE_SILENCE
        } else {
            Self::RELEASE_SPEECH
        };
        let previous = self.gain;
        let next = previous + response * (target - previous);
        let ceiling = dry_peak.min(1.0);
        let step = (next - previous) / enhanced.len() as f32;
        let mut current = previous;
        for sample in enhanced.iter_mut() {
            current += step;
            let boosted = *sample * current;
            *sample = soft_limit(boosted, ceiling);
        }
        self.gain = next;
        next
    }
}

fn soft_limit(sample: f32, ceiling: f32) -> f32 {
    if ceiling <= 0.0 {
        return 0.0;
    }
    let abs = sample.abs();
    let knee = ceiling * 0.85;
    if abs <= knee {
        sample
    } else {
        let head = (ceiling - knee).max(1.0e-6);
        let over = (abs - knee) / head;
        let limited = knee + head * (over / (1.0 + over));
        sample.signum() * limited.min(ceiling)
    }
}

struct MultiBandDereverb {
    splits: [OnePoleSplit; Self::BANDS - 1],
    fast_env: [f32; Self::BANDS],
    reverb_env: [f32; Self::BANDS],
    gain: [f32; Self::BANDS],
    delay_ring: [[f32; Self::DELAY_MS]; Self::BANDS],
    delay_pos: usize,
    sub_count: usize,
    sub_acc: [f32; Self::BANDS],
    reverb_decay: [f32; Self::BANDS],
}

#[derive(Clone, Copy)]
struct OnePoleSplit {
    alpha: f32,
    beta: f32,
    prev_x: f32,
    prev_y: f32,
}

impl OnePoleSplit {
    fn new(cutoff_hz: f32, sample_rate: f32) -> Self {
        let k = (std::f32::consts::PI * cutoff_hz / sample_rate).tan();
        let alpha = k / (1.0 + k);
        let beta = (1.0 - k) / (1.0 + k);
        Self { alpha, beta, prev_x: 0.0, prev_y: 0.0 }
    }

    #[inline]
    fn split(&mut self, x: f32) -> (f32, f32) {
        let lp = self.alpha * (x + self.prev_x) + self.beta * self.prev_y;
        self.prev_x = x;
        self.prev_y = lp;
        (lp, x - lp)
    }
}

impl MultiBandDereverb {
    const BANDS: usize = 8;
    const SUB_BLOCK: usize = 48;
    const DELAY_MS: usize = 35;
    const SPLIT_HZ: [f32; Self::BANDS - 1] = [200.0, 400.0, 800.0, 1400.0, 2400.0, 4000.0, 7000.0];
    const DECAY_MS: [f32; Self::BANDS] = [140.0, 140.0, 130.0, 120.0, 105.0, 90.0, 75.0, 60.0];

    fn new() -> Self {
        let splits = std::array::from_fn(|i| OnePoleSplit::new(Self::SPLIT_HZ[i], SAMPLE_RATE_48K));
        let reverb_decay = std::array::from_fn(|i| (-1.0_f32 / Self::DECAY_MS[i]).exp());
        Self {
            splits,
            fast_env: [0.0; Self::BANDS],
            reverb_env: [0.0; Self::BANDS],
            gain: [1.0; Self::BANDS],
            delay_ring: [[0.0; Self::DELAY_MS]; Self::BANDS],
            delay_pos: 0,
            sub_count: 0,
            sub_acc: [0.0; Self::BANDS],
            reverb_decay,
        }
    }

    fn process_frame(&mut self, frame: &mut [f32; FRAME_SIZE], strength: f32) {
        let amount = strength.clamp(0.0, 1.0).powf(1.2);
        let beta = 0.85 * amount;
        let g_min = 1.0 - 0.82 * amount;
        let fast_alpha = (-1.0_f32 / 5.0).exp();
        let attack_alpha = (-1.0_f32 / 3.0).exp();
        let release_alpha = (-1.0_f32 / 40.0).exp();

        let mut start_gain = self.gain;
        for sample in frame.iter_mut() {
            let mut bands = [0.0_f32; Self::BANDS];
            let mut rem = *sample;
            for (i, split) in self.splits.iter_mut().enumerate() {
                let (lp, hp) = split.split(rem);
                bands[i] = lp;
                rem = hp;
            }
            bands[Self::BANDS - 1] = rem;

            let mut out = 0.0_f32;
            let frac = self.sub_count as f32 / Self::SUB_BLOCK as f32;
            for b in 0..Self::BANDS {
                let x = bands[b];
                self.sub_acc[b] += x * x;
                let g = start_gain[b] + frac * (self.gain[b] - start_gain[b]);
                out += x * g;
            }
            *sample = out;

            self.sub_count += 1;
            if self.sub_count == Self::SUB_BLOCK {
                self.sub_count = 0;
                start_gain = self.gain;
                let inv = 1.0 / Self::SUB_BLOCK as f32;
                for b in 0..Self::BANDS {
                    let block_power = self.sub_acc[b] * inv;
                    self.sub_acc[b] = 0.0;
                    self.fast_env[b] =
                        fast_alpha * self.fast_env[b] + (1.0 - fast_alpha) * block_power;
                    let delayed = std::mem::replace(
                        &mut self.delay_ring[b][self.delay_pos],
                        self.fast_env[b],
                    );
                    self.reverb_env[b] =
                        (self.reverb_decay[b] * self.reverb_env[b]).max(0.75 * delayed);

                    let target_gain = if amount <= 0.0 {
                        1.0
                    } else {
                        let ratio = self.reverb_env[b] / (self.fast_env[b] + 1.0e-8);
                        (1.0 - beta * ratio).clamp(g_min, 1.0)
                    };
                    let coeff =
                        if target_gain > self.gain[b] { attack_alpha } else { release_alpha };
                    self.gain[b] = coeff * self.gain[b] + (1.0 - coeff) * target_gain;
                }
                self.delay_pos = (self.delay_pos + 1) % Self::DELAY_MS;
            }
        }
    }
}

struct ResidualPostFilter {
    gain: f32,
    hold_frames: usize,
}

impl ResidualPostFilter {
    const HOLD_FRAMES: usize = 9;
    const SPEECH_LSNR_DB: f32 = 2.0;
    const SPAN_DB: f32 = 12.0;

    fn new() -> Self {
        Self { gain: 1.0, hold_frames: 0 }
    }

    fn process_frame(&mut self, snr: f32, strength: f32, frame: &mut [f32; FRAME_SIZE]) {
        let amount = strength.clamp(0.0, 1.0).powf(1.2);
        let target = if amount <= 0.0 {
            self.hold_frames = 0;
            1.0
        } else if snr >= Self::SPEECH_LSNR_DB {
            self.hold_frames = Self::HOLD_FRAMES;
            1.0
        } else if self.hold_frames > 0 {
            self.hold_frames -= 1;
            1.0
        } else {
            let depth = ((Self::SPEECH_LSNR_DB - snr) / Self::SPAN_DB).clamp(0.0, 1.0);
            let atten_db = 12.0 * amount * depth;
            10.0_f32.powf(-atten_db / 20.0)
        };

        let previous = self.gain;
        let coeff = if target > previous { 0.85 } else { 0.25 };
        let next = previous + coeff * (target - previous);
        let step = (next - previous) / FRAME_SIZE as f32;
        let mut g = previous;
        for sample in frame.iter_mut() {
            g += step;
            *sample *= g;
        }
        self.gain = next;
    }
}

struct HalfRate {
    phase: bool,
    taps: [f32; Self::HALF_TAPS],
    dec_buf: [f32; Self::DEC_LEN],
    dec_pos: usize,
    int_buf: [f32; Self::INT_LEN],
    int_pos: usize,
    pending_even: f32,
}

impl HalfRate {
    const HALF_TAPS: usize = 8;
    const CENTER: usize = Self::HALF_TAPS * 2 - 1;
    const DEC_LEN: usize = (Self::CENTER * 2 + 1).next_power_of_two();
    const INT_LEN: usize = Self::HALF_TAPS * 2;
    const DELAY_96K: usize = Self::CENTER * 2;

    fn new() -> Self {
        let beta = 6.2_f64;
        let denom = bessel_i0(beta);
        let mut taps = [0.0_f64; Self::HALF_TAPS];
        let mut sum = 0.0_f64;
        for (i, tap) in taps.iter_mut().enumerate() {
            let k = (2 * i + 1) as f64;
            let sign = if i % 2 == 0 { 1.0 } else { -1.0 };
            let sinc = sign / (std::f64::consts::PI * k);
            let r = k / Self::CENTER as f64;
            let window = bessel_i0(beta * (1.0 - r * r).max(0.0).sqrt()) / denom;
            *tap = sinc * window;
            sum += *tap;
        }
        let scale = 0.25 / sum;
        let taps = std::array::from_fn(|i| (taps[i] * scale) as f32);
        Self {
            phase: false,
            taps,
            dec_buf: [0.0; Self::DEC_LEN],
            dec_pos: 0,
            int_buf: [0.0; Self::INT_LEN],
            int_pos: 0,
            pending_even: 0.0,
        }
    }

    #[inline]
    fn push_dec(&mut self, sample: f32) {
        self.dec_buf[self.dec_pos] = sample;
        self.dec_pos = (self.dec_pos + 1) % Self::DEC_LEN;
    }

    #[inline]
    fn dec_at(&self, age: usize) -> f32 {
        let idx = (self.dec_pos + Self::DEC_LEN - 1 - age) % Self::DEC_LEN;
        self.dec_buf[idx]
    }

    #[inline]
    fn decimate(&self) -> f32 {
        let mut acc = 0.5 * self.dec_at(Self::CENTER);
        for (i, &c) in self.taps.iter().enumerate() {
            let offset = 2 * i + 1;
            acc += c * (self.dec_at(Self::CENTER - offset) + self.dec_at(Self::CENTER + offset));
        }
        acc
    }

    #[inline]
    fn push_int(&mut self, sample: f32) {
        self.int_buf[self.int_pos] = sample;
        self.int_pos = (self.int_pos + 1) % Self::INT_LEN;
    }

    #[inline]
    fn int_at(&self, age: usize) -> f32 {
        let idx = (self.int_pos + Self::INT_LEN - 1 - age) % Self::INT_LEN;
        self.int_buf[idx]
    }

    #[inline]
    fn process(&mut self, sample: f32, mut process_48k: impl FnMut(f32) -> f32) -> f32 {
        self.push_dec(sample);
        self.phase = !self.phase;
        if self.phase {
            return self.pending_even;
        }
        let decimated = self.decimate();
        self.interpolate(process_48k(decimated))
    }

    #[inline]
    fn interpolate(&mut self, processed: f32) -> f32 {
        self.push_int(processed);
        self.pending_even = self.int_at(Self::HALF_TAPS - 1);
        let mut odd = 0.0_f32;
        for (i, &c) in self.taps.iter().enumerate() {
            odd += c * (self.int_at(Self::HALF_TAPS - 1 - i) + self.int_at(Self::HALF_TAPS + i));
        }
        2.0 * odd
    }
}

fn bessel_i0(x: f64) -> f64 {
    let mut sum = 1.0_f64;
    let mut term = 1.0_f64;
    let half = 0.5 * x;
    for k in 1..=20 {
        term *= (half / k as f64).powi(2);
        sum += term;
        if term < 1.0e-15 * sum {
            break;
        }
    }
    sum
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn perceptual_strength_curve_is_progressive_and_monotonic() {
        let db0 = strength_to_attenuation_db(0.0);
        let db25 = strength_to_attenuation_db(0.25);
        let db50 = strength_to_attenuation_db(0.50);
        let db75 = strength_to_attenuation_db(0.75);
        let db100 = strength_to_attenuation_db(1.0);

        assert_eq!(db0, 0.0);
        assert!((6.0..=10.0).contains(&db25), "25% -> {db25} dB");
        assert!((16.0..=23.0).contains(&db50), "50% -> {db50} dB");
        assert!((30.0..=40.0).contains(&db75), "75% -> {db75} dB");
        assert!(db100 >= 60.0, "100% -> {db100} dB");
        assert!(db0 < db25 && db25 < db50 && db50 < db75 && db75 < db100);

        assert_eq!(strength_to_wet_mix(0.0), 0.0);
        assert_eq!(strength_to_wet_mix(1.0), 1.0);
        assert!(strength_to_wet_mix(0.50) > 0.85);
    }

    #[test]
    fn makeup_recovers_speech_level_without_boosting_noise_or_exceeding_the_input_peak() {
        let mut makeup = MakeupGain::new();
        let dry = [0.8; FRAME_SIZE];
        let mut speech = [0.4; FRAME_SIZE];
        let mut gain = 1.0;
        for _ in 0..6 {
            speech = [0.4; FRAME_SIZE];
            gain = makeup.apply(12.0, &dry, &mut speech);
        }
        assert!(speech[FRAME_SIZE - 1] > 0.65, "recovered {}", speech[FRAME_SIZE - 1]);

        let mut quiet_makeup = MakeupGain::new();
        let mut noise = [0.02; FRAME_SIZE];
        assert_eq!(quiet_makeup.apply(1.0, &dry, &mut noise), 1.0);
        assert_eq!(noise, [0.02; FRAME_SIZE]);
        assert_eq!(quiet_makeup.apply(-15.0, &dry, &mut noise), 1.0);
        assert_eq!(noise, [0.02; FRAME_SIZE]);

        let mut peak = [0.4; FRAME_SIZE];
        peak[FRAME_SIZE / 2] = 0.7;
        makeup.apply(12.0, &dry, &mut peak);
        assert!(peak.iter().all(|sample| sample.abs() <= 0.8 + 1.0e-6));
        assert!(gain <= MakeupGain::MAX_GAIN + 1.0e-6);
    }

    #[test]
    fn makeup_does_not_pump_noise_on_speech_to_silence_transitions() {
        let mut makeup = MakeupGain::new();
        let dry_speech = [0.8; FRAME_SIZE];
        for _ in 0..8 {
            let mut wet = [0.4; FRAME_SIZE];
            makeup.apply(14.0, &dry_speech, &mut wet);
        }
        assert!(makeup.gain > 1.7);

        let dry_noise = [0.02; FRAME_SIZE];
        let mut first_silence = [0.01; FRAME_SIZE];
        makeup.apply(-5.0, &dry_noise, &mut first_silence);
        assert!(
            first_silence[FRAME_SIZE - 1] <= 0.013,
            "first silence frame pumped to {}",
            first_silence[FRAME_SIZE - 1]
        );
        let mut second_silence = [0.01; FRAME_SIZE];
        makeup.apply(-5.0, &dry_noise, &mut second_silence);
        assert!(
            second_silence[FRAME_SIZE - 1] <= 0.0108,
            "second silence frame pumped to {}",
            second_silence[FRAME_SIZE - 1]
        );
    }

    #[test]
    fn multiband_dereverb_reduces_synthetic_rir_tail_energy_and_is_transparent_at_zero() {
        let total = 48_000;
        let mut state = 42u32;
        let mut dry = vec![0.0_f32; total];
        for (i, sample) in dry.iter_mut().enumerate().take(7_200) {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let noise = state as i32 as f32 / i32::MAX as f32;
            let tone = (std::f32::consts::TAU * 420.0 * i as f32 / SAMPLE_RATE_48K).sin();
            *sample = 0.25 * tone + 0.15 * noise;
        }
        let rir_len = 16_800;
        let mut rir = vec![0.0_f32; rir_len];
        rir[0] = 1.0;
        for (k, tap) in rir.iter_mut().enumerate().skip(1) {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let n = state as i32 as f32 / i32::MAX as f32;
            let decay = (-6.907755 * k as f32 / rir_len as f32).exp();
            *tap = 0.025 * n * decay;
        }
        let mut reverberant = vec![0.0_f32; total];
        for i in 0..total {
            let mut sum = dry[i];
            for k in (1..rir_len.min(i + 1)).step_by(24) {
                sum += dry[i - k] * rir[k] * 4.0;
            }
            reverberant[i] = sum;
        }

        let mut bypass = MultiBandDereverb::new();
        let mut bypassed = reverberant.clone();
        for frame in bypassed.as_chunks_mut::<FRAME_SIZE>().0 {
            bypass.process_frame(frame, 0.0);
        }
        let max_err =
            reverberant.iter().zip(&bypassed).map(|(a, b)| (a - b).abs()).fold(0.0_f32, f32::max);
        assert!(max_err < 1.0e-5, "bypass error {max_err}");

        let mut dereverb = MultiBandDereverb::new();
        let mut cleaned = reverberant.clone();
        for frame in cleaned.as_chunks_mut::<FRAME_SIZE>().0 {
            dereverb.process_frame(frame, 1.0);
        }
        let tail_start = 10_560;
        let tail_end = 28_800;
        let before: f64 =
            reverberant[tail_start..tail_end].iter().map(|&s| f64::from(s) * f64::from(s)).sum();
        let after: f64 =
            cleaned[tail_start..tail_end].iter().map(|&s| f64::from(s) * f64::from(s)).sum();
        let reduction_db = 10.0 * (before / after.max(1.0e-12)).log10();
        assert!(
            reduction_db > 6.0,
            "expected >6 dB reverb tail reduction, got {reduction_db:.2} dB"
        );
    }

    #[test]
    fn strength_changes_ramp_smoothly_without_zipper_clicks() {
        let mut enhancer = SpeechEnhancer::new(48_000, 0.0);
        let mut prev = 0.0_f32;
        let mut max_step_during_ramp = 0.0_f32;
        for i in 0..4_800 {
            let sample = 0.3 * (std::f32::consts::TAU * 300.0 * i as f32 / SAMPLE_RATE_48K).sin();
            if i == 2_400 {
                enhancer.set_strength(1.0);
            }
            let out = enhancer.process(sample);
            assert!(out.is_finite());
            if (2_400..2_600).contains(&i) {
                max_step_during_ramp = max_step_during_ramp.max((out - prev).abs());
            }
            prev = out;
        }
        assert!(max_step_during_ramp < 0.08, "step click detected: {max_step_during_ramp}");
    }

    #[test]
    fn half_rate_fir_rejects_30khz_aliasing_by_more_than_50db_and_preserves_passband() {
        let mut resampler = HalfRate::new();
        let rate = 96_000.0_f32;
        let samples = 9_600;
        let mut stopband_in = 0.0_f64;
        let mut stopband_out = 0.0_f64;
        for i in 0..samples {
            let x = (std::f32::consts::TAU * 30_000.0 * i as f32 / rate).sin();
            let y = resampler.process(x, |s| s);
            if i >= 1_000 {
                stopband_in += f64::from(x) * f64::from(x);
                stopband_out += f64::from(y) * f64::from(y);
            }
        }
        let rejection_db = 10.0 * (stopband_in / stopband_out.max(1.0e-18)).log10();
        assert!(
            rejection_db > 50.0,
            "expected >50 dB alias rejection at 30 kHz, got {rejection_db:.2} dB"
        );

        let mut pass = HalfRate::new();
        let mut pass_in = 0.0_f64;
        let mut pass_out = 0.0_f64;
        for i in 0..samples {
            let x = (std::f32::consts::TAU * 1_000.0 * i as f32 / rate).sin();
            let y = pass.process(x, |s| s);
            if i >= 1_000 {
                pass_in += f64::from(x) * f64::from(x);
                pass_out += f64::from(y) * f64::from(y);
            }
        }
        let pass_gain_db = 10.0 * (pass_out / pass_in).log10();
        assert!(pass_gain_db.abs() < 0.2, "expected flat 1 kHz passband, got {pass_gain_db:.3} dB");
    }

    #[test]
    fn live_strength_ramps_keep_the_denoiser_until_worker_teardown() {
        let strength = AtomicStrength::new(0.5);
        let mut enhancer = SpeechEnhancer::new(48_000, strength.load());
        let model = std::ptr::from_ref(enhancer.model.as_deref().unwrap());
        for value in [0.0, 0.9, 0.0, 0.3] {
            strength.store(value);
            enhancer.sync_strength(&strength);
            for _ in 0..1_000 {
                enhancer.step_wet_mix();
            }
            assert_eq!(enhancer.current_strength, value);
            assert_eq!(std::ptr::from_ref(enhancer.model.as_deref().unwrap()), model);
        }
    }

    #[test]
    fn cached_wet_mix_tracks_ramps_and_releases_the_model() {
        let mut enhancer = SpeechEnhancer::new(48_000, 0.45);
        for strength in [0.45, 0.8, 0.0, 0.3] {
            enhancer.set_strength(strength);
            for _ in 0..1_000 {
                let wet = enhancer.step_wet_mix();
                assert_eq!(wet, strength_to_wet_mix(enhancer.current_strength));
            }
            assert_eq!(enhancer.current_strength, strength);
            assert_eq!(enhancer.model.is_some(), strength > 0.0);
        }
    }

    #[test]
    fn fixed_blocks_align_impulses_at_both_sample_rates() {
        for (rate, sizes) in [
            (48_000, [(64, 1888), (96, 1824), (240, 1680), (512, 1888), (960, 1440)]),
            (96_000, [(64, 3806), (96, 3774), (240, 3630), (512, 3806), (960, 2910)]),
        ] {
            for (size, delay) in sizes {
                for position in [32, 33] {
                    let mut processor = SpeechEnhancer::new(rate, 0.0);
                    let mut input = vec![0.0; size * 5000usize.div_ceil(size)];
                    input[position] = 1.0;
                    let mut out = vec![0.0; input.len()];
                    for (src, dst) in input.chunks(size).zip(out.chunks_mut(size)) {
                        processor.process_block(src, dst);
                    }
                    let peak = out
                        .iter()
                        .enumerate()
                        .max_by(|a, b| a.1.abs().total_cmp(&b.1.abs()))
                        .unwrap()
                        .0;
                    assert_eq!(peak - position, delay, "{rate} Hz, {size} samples");
                    assert_eq!(processor.latency_samples(), delay);
                }
            }
        }
    }

    #[test]
    fn fixed_blocks_match_denoised_stream_after_alignment() {
        for rate in [48_000, 96_000] {
            let input: Vec<_> = (0..15_360).map(|i| (i as f32 * 0.031).sin() * 0.15).collect();
            let mut reference = SpeechEnhancer::new(rate, 0.7);
            let samples: Vec<_> = input.iter().map(|&s| reference.process(s)).collect();
            for size in [128, 480, 960] {
                let mut processor = SpeechEnhancer::new(rate, 0.7);
                let mut output = vec![0.0; input.len()];
                for (src, dst) in input.chunks(size).zip(output.chunks_mut(size)) {
                    processor.process_block(src, dst);
                }
                let shift = reference.latency_samples() - processor.latency_samples();
                let error = samples[shift..]
                    .iter()
                    .zip(output)
                    .map(|(a, b)| (a - b).abs())
                    .fold(0.0f32, f32::max);
                assert!(error < 1e-6, "{rate} Hz, {size} samples, error {error}");
            }
        }
    }

    #[test]
    fn block_aligned_processing_reduces_latency_to_30ms() {
        let mut block_enhancer = SpeechEnhancer::new(48_000, 0.0);
        let shared = AtomicStrength::new(0.0);
        block_enhancer.sync_strength(&shared);

        let input: Vec<_> = (0..FRAME_SIZE * 12).map(|index| (index + 1) as f32).collect();
        let mut output = vec![0.0_f32; input.len()];
        for (samples, result) in input.chunks(FRAME_SIZE * 2).zip(output.chunks_mut(FRAME_SIZE * 2))
        {
            block_enhancer.process_block(samples, result);
        }

        assert_eq!(block_enhancer.latency_samples(), ALGORITHM_DELAY);
        assert_eq!(output[ALGORITHM_DELAY..], input[..input.len() - ALGORITHM_DELAY]);
        assert!(output[..ALGORITHM_DELAY].iter().all(|&s| s == 0.0));
    }

    #[test]
    fn dry_delay_and_background_attenuation_are_stable_across_frames() {
        let mut dry = SpeechEnhancer::new(48_000, 0.0);
        let mut wet = SpeechEnhancer::new(48_000, 1.0);
        let mut state = 17u32;
        let mut samples = [0.0; 48_000];
        let mut dry_energy = 0.0;
        let mut wet_energy = 0.0;
        for index in 0..samples.len() {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let sample = (state as i32 as f32 / i32::MAX as f32) * 0.05;
            samples[index] = sample;
            let bypass = dry.process(sample);
            let enhanced = wet.process(sample);
            assert!(enhanced.is_finite());
            if index >= DELAY {
                assert_eq!(bypass, samples[index - DELAY]);
            }
            if index >= 24_000 {
                dry_energy += bypass * bypass;
                wet_energy += enhanced * enhanced;
            }
        }
        assert!(wet_energy < 0.1 * dry_energy);
    }

    #[test]
    #[ignore = "set OPENWAVE_TEST_SPEECH to a 48 kHz mono little-endian f32 speech fixture"]
    fn measures_speech_improvement_against_a_clean_reference()
    -> Result<(), Box<dyn std::error::Error>> {
        let fixture =
            std::env::var_os("OPENWAVE_TEST_SPEECH").ok_or("Missing clean speech fixture")?;
        let bytes = std::fs::read(fixture)?;
        let clean: Vec<f32> =
            bytes.as_chunks::<4>().0.iter().copied().map(f32::from_le_bytes).collect();
        assert!(clean.len() >= 48_000 && clean.iter().all(|sample| sample.is_finite()));
        let power = clean.iter().map(|sample| sample * sample).sum::<f32>() / clean.len() as f32;
        let amplitude = (3.0 * power).sqrt();
        let mut state = 17u32;
        let noisy: Vec<_> = clean
            .iter()
            .enumerate()
            .map(|(index, sample)| {
                state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let noise = (state as i32 as f32 / i32::MAX as f32) * amplitude;
                let echo = index.checked_sub(4800).map_or(0.0, |previous| 0.35 * clean[previous]);
                sample + noise + echo
            })
            .collect();
        for rate in [48_000, 96_000] {
            let repeats = (rate / 48_000) as usize;
            let clean: Vec<_> =
                clean.iter().flat_map(|&sample| std::iter::repeat_n(sample, repeats)).collect();
            let noisy: Vec<_> =
                noisy.iter().flat_map(|&sample| std::iter::repeat_n(sample, repeats)).collect();
            let start = std::time::Instant::now();
            let enhanced: Vec<_> =
                SpeechEnhancer::render(rate, 1.0, noisy.iter().copied()).collect();
            let realtime = start.elapsed().as_secs_f64() / (clean.len() as f64 / f64::from(rate));
            let baseline = si_sdr(&noisy, &clean);
            let result = si_sdr(&enhanced, &clean);
            println!(
                "{rate} Hz reference score {baseline:.2} dB before, {result:.2} dB after, {:.2}% of audio duration",
                realtime * 100.0
            );
            assert!(result > baseline + 3.0);
        }
        Ok(())
    }

    fn si_sdr(signal: &[f32], reference: &[f32]) -> f64 {
        let dot = signal
            .iter()
            .zip(reference)
            .map(|(&actual, &clean)| f64::from(actual) * f64::from(clean))
            .sum::<f64>();
        let power = reference.iter().map(|&sample| f64::from(sample).powi(2)).sum::<f64>();
        let scale = dot / power;
        let residual = signal
            .iter()
            .zip(reference)
            .map(|(&actual, &clean)| (f64::from(actual) - scale * f64::from(clean)).powi(2))
            .sum::<f64>();
        10.0 * (scale * scale * power / residual).log10()
    }
}
