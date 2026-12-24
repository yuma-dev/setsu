use std::f64::consts::{FRAC_1_SQRT_2, TAU};

use serde::{Deserialize, Serialize};

const MIN_SAMPLE_RATE: f64 = 8_000.0;
const MAX_SAMPLE_RATE: f64 = 384_000.0;
const DEFAULT_SAMPLE_RATE: f64 = 48_000.0;
const MIN_DB: f64 = -120.0;
const MIN_LINEAR: f64 = 1e-6;
const DENORMAL_FLOOR: f64 = 1e-24;
const COEFF_SMOOTH_SEC: f64 = 0.005;
const COEFF_SNAP_EPSILON: f64 = 1e-9;

#[inline]
fn sanitize_sample_rate(sample_rate: f64) -> f64 {
    if sample_rate.is_finite() {
        sample_rate.clamp(MIN_SAMPLE_RATE, MAX_SAMPLE_RATE)
    } else {
        DEFAULT_SAMPLE_RATE
    }
}

#[inline]
fn sanitize_f32(value: f32, default: f32, min: f32, max: f32) -> f32 {
    if value.is_finite() { value.clamp(min, max) } else { default }
}

#[inline]
fn sanitize_sample(sample: f32) -> f64 {
    if sample.is_finite() { f64::from(sample) } else { 0.0 }
}

#[inline]
fn flush_denormal(value: f64) -> f64 {
    if value.abs() < DENORMAL_FLOOR || !value.is_finite() { 0.0 } else { value }
}

#[inline]
fn db_to_linear(db: f64) -> f64 {
    10.0_f64.powf(db / 20.0)
}

#[inline]
fn linear_to_db(linear: f64) -> f64 {
    if linear <= MIN_LINEAR { MIN_DB } else { 20.0 * linear.log10() }
}

#[inline]
fn time_constant_coeff(time_seconds: f64, sample_rate: f64) -> f64 {
    let samples = (time_seconds * sample_rate).max(1.0);
    (-1.0 / samples).exp()
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct BiquadCoeffs {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
}

impl BiquadCoeffs {
    const IDENTITY: Self = Self { b0: 1.0, b1: 0.0, b2: 0.0, a1: 0.0, a2: 0.0 };

    fn normalize(b0: f64, b1: f64, b2: f64, a0: f64, a1: f64, a2: f64) -> Self {
        if !a0.is_finite() || a0.abs() < 1e-18 {
            return Self::IDENTITY;
        }
        let inv_a0 = 1.0 / a0;
        Self {
            b0: b0 * inv_a0,
            b1: b1 * inv_a0,
            b2: b2 * inv_a0,
            a1: a1 * inv_a0,
            a2: a2 * inv_a0,
        }
    }

    fn high_pass(sample_rate: f64, freq_hz: f64, q: f64) -> Self {
        let f0 = freq_hz.clamp(10.0, sample_rate * 0.45);
        let q = q.clamp(0.1, 18.0);
        let omega = TAU * f0 / sample_rate;
        let sin_w = omega.sin();
        let cos_w = omega.cos();
        let alpha = sin_w / (2.0 * q);

        let b0 = (1.0 + cos_w) * 0.5;
        let b1 = -(1.0 + cos_w);
        let b2 = (1.0 + cos_w) * 0.5;
        let a0 = 1.0 + alpha;
        let a1 = -2.0 * cos_w;
        let a2 = 1.0 - alpha;

        Self::normalize(b0, b1, b2, a0, a1, a2)
    }

    fn low_shelf(sample_rate: f64, freq_hz: f64, q: f64, gain_db: f64) -> Self {
        if gain_db.abs() < 1e-4 {
            return Self::IDENTITY;
        }
        let f0 = freq_hz.clamp(10.0, sample_rate * 0.45);
        let q = q.clamp(0.1, 18.0);
        let a = 10.0_f64.powf(gain_db / 40.0);
        let omega = TAU * f0 / sample_rate;
        let sin_w = omega.sin();
        let cos_w = omega.cos();
        let alpha = sin_w / (2.0 * q);
        let two_sqrt_a_alpha = 2.0 * a.sqrt() * alpha;

        let b0 = a * ((a + 1.0) - (a - 1.0) * cos_w + two_sqrt_a_alpha);
        let b1 = 2.0 * a * ((a - 1.0) - (a + 1.0) * cos_w);
        let b2 = a * ((a + 1.0) - (a - 1.0) * cos_w - two_sqrt_a_alpha);
        let a0 = (a + 1.0) + (a - 1.0) * cos_w + two_sqrt_a_alpha;
        let a1 = -2.0 * ((a - 1.0) + (a + 1.0) * cos_w);
        let a2 = (a + 1.0) + (a - 1.0) * cos_w - two_sqrt_a_alpha;

        Self::normalize(b0, b1, b2, a0, a1, a2)
    }

    fn peaking_bell(sample_rate: f64, freq_hz: f64, q: f64, gain_db: f64) -> Self {
        if gain_db.abs() < 1e-4 {
            return Self::IDENTITY;
        }
        let f0 = freq_hz.clamp(10.0, sample_rate * 0.45);
        let q = q.clamp(0.1, 18.0);
        let a = 10.0_f64.powf(gain_db / 40.0);
        let omega = TAU * f0 / sample_rate;
        let sin_w = omega.sin();
        let cos_w = omega.cos();
        let alpha = sin_w / (2.0 * q);

        let b0 = 1.0 + alpha * a;
        let b1 = -2.0 * cos_w;
        let b2 = 1.0 - alpha * a;
        let a0 = 1.0 + alpha / a;
        let a1 = -2.0 * cos_w;
        let a2 = 1.0 - alpha / a;

        Self::normalize(b0, b1, b2, a0, a1, a2)
    }

    fn high_shelf(sample_rate: f64, freq_hz: f64, q: f64, gain_db: f64) -> Self {
        if gain_db.abs() < 1e-4 {
            return Self::IDENTITY;
        }
        let f0 = freq_hz.clamp(10.0, sample_rate * 0.45);
        let q = q.clamp(0.1, 18.0);
        let a = 10.0_f64.powf(gain_db / 40.0);
        let omega = TAU * f0 / sample_rate;
        let sin_w = omega.sin();
        let cos_w = omega.cos();
        let alpha = sin_w / (2.0 * q);
        let two_sqrt_a_alpha = 2.0 * a.sqrt() * alpha;

        let b0 = a * ((a + 1.0) + (a - 1.0) * cos_w + two_sqrt_a_alpha);
        let b1 = -2.0 * a * ((a - 1.0) + (a + 1.0) * cos_w);
        let b2 = a * ((a + 1.0) + (a - 1.0) * cos_w - two_sqrt_a_alpha);
        let a0 = (a + 1.0) - (a - 1.0) * cos_w + two_sqrt_a_alpha;
        let a1 = 2.0 * ((a - 1.0) - (a + 1.0) * cos_w);
        let a2 = (a + 1.0) - (a - 1.0) * cos_w - two_sqrt_a_alpha;

        Self::normalize(b0, b1, b2, a0, a1, a2)
    }

    #[inline]
    fn max_diff(self, other: Self) -> f64 {
        (self.b0 - other.b0)
            .abs()
            .max((self.b1 - other.b1).abs())
            .max((self.b2 - other.b2).abs())
            .max((self.a1 - other.a1).abs())
            .max((self.a2 - other.a2).abs())
    }

    #[inline]
    fn step_toward(&mut self, target: Self, alpha: f64) -> bool {
        if self.max_diff(target) <= COEFF_SNAP_EPSILON {
            *self = target;
            return false;
        }
        self.b0 += alpha * (target.b0 - self.b0);
        self.b1 += alpha * (target.b1 - self.b1);
        self.b2 += alpha * (target.b2 - self.b2);
        self.a1 += alpha * (target.a1 - self.a1);
        self.a2 += alpha * (target.a2 - self.a2);
        true
    }
}

#[derive(Clone, Copy, Debug)]
struct StereoBiquad {
    current: BiquadCoeffs,
    target: BiquadCoeffs,
    smoothing: bool,
    z1: [f64; 2],
    z2: [f64; 2],
}

impl StereoBiquad {
    fn new(coeffs: BiquadCoeffs) -> Self {
        Self {
            current: coeffs,
            target: coeffs,
            smoothing: false,
            z1: [0.0; 2],
            z2: [0.0; 2],
        }
    }

    fn set_target(&mut self, coeffs: BiquadCoeffs) {
        self.target = coeffs;
        self.smoothing = self.current.max_diff(coeffs) > COEFF_SNAP_EPSILON;
    }

    fn snap_to_target(&mut self) {
        self.current = self.target;
        self.smoothing = false;
    }

    fn reset(&mut self) {
        self.current = self.target;
        self.smoothing = false;
        self.z1 = [0.0; 2];
        self.z2 = [0.0; 2];
    }

    #[inline]
    fn process_frame(&mut self, left: f64, right: f64, smooth_alpha: f64) -> (f64, f64) {
        if self.smoothing {
            self.smoothing = self.current.step_toward(self.target, smooth_alpha);
        }
        let c = self.current;

        let out_l = c.b0 * left + self.z1[0];
        self.z1[0] = flush_denormal(c.b1 * left - c.a1 * out_l + self.z2[0]);
        self.z2[0] = flush_denormal(c.b2 * left - c.a2 * out_l);

        let out_r = c.b0 * right + self.z1[1];
        self.z1[1] = flush_denormal(c.b1 * right - c.a1 * out_r + self.z2[1]);
        self.z2[1] = flush_denormal(c.b2 * right - c.a2 * out_r);

        (out_l, out_r)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum EqPreset {
    Flat,
    BroadcastVoice,
    Warmth,
    Presence,
    CrispPodcast,
}

impl EqPreset {
    pub const ALL: [Self; 5] =
        [Self::Flat, Self::BroadcastVoice, Self::Warmth, Self::Presence, Self::CrispPodcast];

    pub const fn name(self) -> &'static str {
        match self {
            Self::Flat => "Flat",
            Self::BroadcastVoice => "Broadcast Voice",
            Self::Warmth => "Warmth",
            Self::Presence => "Presence",
            Self::CrispPodcast => "Crisp Podcast",
        }
    }

    pub fn config(self) -> EqConfig {
        match self {
            Self::Flat => EqConfig { enabled: true, ..EqConfig::default() },
            Self::BroadcastVoice => EqConfig {
                enabled: true,
                hpf_enabled: true,
                hpf_freq_hz: 80.0,
                low_freq_hz: 150.0,
                low_gain_db: 2.5,
                mid_freq_hz: 450.0,
                mid_gain_db: -2.0,
                mid_q: 1.2,
                high_freq_hz: 6_000.0,
                high_gain_db: 3.5,
            },
            Self::Warmth => EqConfig {
                enabled: true,
                hpf_enabled: true,
                hpf_freq_hz: 60.0,
                low_freq_hz: 180.0,
                low_gain_db: 3.5,
                mid_freq_hz: 350.0,
                mid_gain_db: 1.0,
                mid_q: 0.9,
                high_freq_hz: 8_000.0,
                high_gain_db: -1.5,
            },
            Self::Presence => EqConfig {
                enabled: true,
                hpf_enabled: true,
                hpf_freq_hz: 80.0,
                low_freq_hz: 120.0,
                low_gain_db: -1.0,
                mid_freq_hz: 3_000.0,
                mid_gain_db: 3.5,
                mid_q: 1.4,
                high_freq_hz: 9_000.0,
                high_gain_db: 2.5,
            },
            Self::CrispPodcast => EqConfig {
                enabled: true,
                hpf_enabled: true,
                hpf_freq_hz: 90.0,
                low_freq_hz: 140.0,
                low_gain_db: 1.5,
                mid_freq_hz: 2_800.0,
                mid_gain_db: 2.0,
                mid_q: 1.2,
                high_freq_hz: 8_500.0,
                high_gain_db: 3.0,
            },
        }
    }
}

fn default_hpf_freq() -> f32 {
    80.0
}
fn default_low_freq() -> f32 {
    120.0
}
fn default_mid_freq() -> f32 {
    1_000.0
}
fn default_mid_q() -> f32 {
    1.0
}
fn default_high_freq() -> f32 {
    8_000.0
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EqConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub hpf_enabled: bool,
    #[serde(default = "default_hpf_freq")]
    pub hpf_freq_hz: f32,
    #[serde(default = "default_low_freq")]
    pub low_freq_hz: f32,
    #[serde(default)]
    pub low_gain_db: f32,
    #[serde(default = "default_mid_freq")]
    pub mid_freq_hz: f32,
    #[serde(default)]
    pub mid_gain_db: f32,
    #[serde(default = "default_mid_q")]
    pub mid_q: f32,
    #[serde(default = "default_high_freq")]
    pub high_freq_hz: f32,
    #[serde(default)]
    pub high_gain_db: f32,
}

impl Default for EqConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            hpf_enabled: false,
            hpf_freq_hz: default_hpf_freq(),
            low_freq_hz: default_low_freq(),
            low_gain_db: 0.0,
            mid_freq_hz: default_mid_freq(),
            mid_gain_db: 0.0,
            mid_q: default_mid_q(),
            high_freq_hz: default_high_freq(),
            high_gain_db: 0.0,
        }
    }
}

impl EqConfig {
    pub fn sanitize(&self) -> Self {
        Self {
            enabled: self.enabled,
            hpf_enabled: self.hpf_enabled,
            hpf_freq_hz: sanitize_f32(self.hpf_freq_hz, default_hpf_freq(), 20.0, 500.0),
            low_freq_hz: sanitize_f32(self.low_freq_hz, default_low_freq(), 30.0, 600.0),
            low_gain_db: sanitize_f32(self.low_gain_db, 0.0, -18.0, 18.0),
            mid_freq_hz: sanitize_f32(self.mid_freq_hz, default_mid_freq(), 150.0, 10_000.0),
            mid_gain_db: sanitize_f32(self.mid_gain_db, 0.0, -18.0, 18.0),
            mid_q: sanitize_f32(self.mid_q, default_mid_q(), 0.25, 10.0),
            high_freq_hz: sanitize_f32(self.high_freq_hz, default_high_freq(), 1_500.0, 18_000.0),
            high_gain_db: sanitize_f32(self.high_gain_db, 0.0, -18.0, 18.0),
        }
    }
}

pub struct BuiltinEq {
    sample_rate: f64,
    smooth_alpha: f64,
    config: EqConfig,
    hpf: StereoBiquad,
    low_shelf: StereoBiquad,
    mid_bell: StereoBiquad,
    high_shelf: StereoBiquad,
}

impl BuiltinEq {
    pub fn new(sample_rate: f64, config: EqConfig) -> Self {
        let sample_rate = sanitize_sample_rate(sample_rate);
        let config = config.sanitize();
        let (hpf, low, mid, high) = Self::compute_coeffs(sample_rate, &config);
        Self {
            sample_rate,
            smooth_alpha: 1.0 - time_constant_coeff(COEFF_SMOOTH_SEC, sample_rate),
            config,
            hpf: StereoBiquad::new(hpf),
            low_shelf: StereoBiquad::new(low),
            mid_bell: StereoBiquad::new(mid),
            high_shelf: StereoBiquad::new(high),
        }
    }

    pub fn config(&self) -> &EqConfig {
        &self.config
    }

    pub fn is_bypassed(&self) -> bool {
        !self.config.enabled
    }

    pub fn set_bypass(&mut self, bypassed: bool) {
        self.config.enabled = !bypassed;
    }

    pub fn set_config(&mut self, config: EqConfig) {
        let config = config.sanitize();
        if config == self.config {
            return;
        }
        self.config = config;
        self.update_targets();
    }

    pub fn apply_preset(&mut self, preset: EqPreset) {
        self.set_config(preset.config());
    }

    pub fn set_sample_rate(&mut self, sample_rate: f64) {
        let sample_rate = sanitize_sample_rate(sample_rate);
        if (sample_rate - self.sample_rate).abs() < 1e-6 {
            return;
        }
        self.sample_rate = sample_rate;
        self.smooth_alpha = 1.0 - time_constant_coeff(COEFF_SMOOTH_SEC, sample_rate);
        self.update_targets();
        self.hpf.snap_to_target();
        self.low_shelf.snap_to_target();
        self.mid_bell.snap_to_target();
        self.high_shelf.snap_to_target();
    }

    pub fn reset(&mut self) {
        self.hpf.reset();
        self.low_shelf.reset();
        self.mid_bell.reset();
        self.high_shelf.reset();
    }

    #[inline]
    pub fn process_frame(&mut self, left: f32, right: f32) -> (f32, f32) {
        if !self.config.enabled {
            return (sanitize_sample(left) as f32, sanitize_sample(right) as f32);
        }
        let alpha = self.smooth_alpha;
        let (l, r) = (sanitize_sample(left), sanitize_sample(right));
        let (l, r) = self.hpf.process_frame(l, r, alpha);
        let (l, r) = self.low_shelf.process_frame(l, r, alpha);
        let (l, r) = self.mid_bell.process_frame(l, r, alpha);
        let (l, r) = self.high_shelf.process_frame(l, r, alpha);
        (l as f32, r as f32)
    }

    pub fn process_stereo(&mut self, left: &mut [f32], right: &mut [f32]) {
        let len = left.len().min(right.len());
        if !self.config.enabled {
            return;
        }
        for i in 0..len {
            let (l, r) = self.process_frame(left[i], right[i]);
            left[i] = l;
            right[i] = r;
        }
    }

    fn update_targets(&mut self) {
        let (hpf, low, mid, high) = Self::compute_coeffs(self.sample_rate, &self.config);
        self.hpf.set_target(hpf);
        self.low_shelf.set_target(low);
        self.mid_bell.set_target(mid);
        self.high_shelf.set_target(high);
    }

    fn compute_coeffs(
        sample_rate: f64,
        config: &EqConfig,
    ) -> (BiquadCoeffs, BiquadCoeffs, BiquadCoeffs, BiquadCoeffs) {
        let hpf = if config.hpf_enabled {
            BiquadCoeffs::high_pass(sample_rate, f64::from(config.hpf_freq_hz), FRAC_1_SQRT_2)
        } else {
            BiquadCoeffs::IDENTITY
        };
        let low = BiquadCoeffs::low_shelf(
            sample_rate,
            f64::from(config.low_freq_hz),
            FRAC_1_SQRT_2,
            f64::from(config.low_gain_db),
        );
        let mid = BiquadCoeffs::peaking_bell(
            sample_rate,
            f64::from(config.mid_freq_hz),
            f64::from(config.mid_q),
            f64::from(config.mid_gain_db),
        );
        let high = BiquadCoeffs::high_shelf(
            sample_rate,
            f64::from(config.high_freq_hz),
            FRAC_1_SQRT_2,
            f64::from(config.high_gain_db),
        );
        (hpf, low, mid, high)
    }
}

fn default_comp_threshold() -> f32 {
    -18.0
}
fn default_comp_ratio() -> f32 {
    3.0
}
fn default_comp_attack() -> f32 {
    10.0
}
fn default_comp_release() -> f32 {
    120.0
}
fn default_comp_knee() -> f32 {
    6.0
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CompressorConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_comp_threshold")]
    pub threshold_db: f32,
    #[serde(default = "default_comp_ratio")]
    pub ratio: f32,
    #[serde(default = "default_comp_attack")]
    pub attack_ms: f32,
    #[serde(default = "default_comp_release")]
    pub release_ms: f32,
    #[serde(default = "default_comp_knee")]
    pub knee_db: f32,
    #[serde(default)]
    pub makeup_gain_db: f32,
}

impl Default for CompressorConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            threshold_db: default_comp_threshold(),
            ratio: default_comp_ratio(),
            attack_ms: default_comp_attack(),
            release_ms: default_comp_release(),
            knee_db: default_comp_knee(),
            makeup_gain_db: 0.0,
        }
    }
}

impl CompressorConfig {
    pub fn sanitize(&self) -> Self {
        Self {
            enabled: self.enabled,
            threshold_db: sanitize_f32(self.threshold_db, default_comp_threshold(), -60.0, 0.0),
            ratio: sanitize_f32(self.ratio, default_comp_ratio(), 1.0, 20.0),
            attack_ms: sanitize_f32(self.attack_ms, default_comp_attack(), 0.1, 200.0),
            release_ms: sanitize_f32(self.release_ms, default_comp_release(), 5.0, 2_000.0),
            knee_db: sanitize_f32(self.knee_db, default_comp_knee(), 0.0, 24.0),
            makeup_gain_db: sanitize_f32(self.makeup_gain_db, 0.0, -12.0, 24.0),
        }
    }
}

/// follows the peaks through a 20 hz low cut, the curve is read off the followed level, so the
/// release is a straight line in db. measured against the user's RoughRider3 with tones, steps and
/// two speech takes: gain within 0.07 db rms at threshold -20.8, 4:1, 10 / 250 ms, knee 0.8, +5
pub struct BuiltinCompressor {
    sample_rate: f64,
    config: CompressorConfig,
    attack_coeff: f64,
    release_coeff: f64,
    low_cut_coeff: f64,
    smooth_alpha: f64,
    low_cut: [(f64, f64); 2],
    level: f64,
    gr_db: f64,
    // the settings as heard, they glide so a dragged slider does not crackle
    threshold_db: f64,
    slope: f64,
    makeup_db: f64,
}

impl BuiltinCompressor {
    const LOW_CUT_HZ: f64 = 20.0;

    pub fn new(sample_rate: f64, config: CompressorConfig) -> Self {
        let mut comp = Self {
            sample_rate: sanitize_sample_rate(sample_rate),
            config: config.sanitize(),
            attack_coeff: 0.0,
            release_coeff: 0.0,
            low_cut_coeff: 0.0,
            smooth_alpha: 0.0,
            low_cut: [(0.0, 0.0); 2],
            level: 0.0,
            gr_db: 0.0,
            threshold_db: 0.0,
            slope: 0.0,
            makeup_db: 0.0,
        };
        comp.recompute_coeffs();
        comp.reset();
        comp
    }

    pub fn config(&self) -> &CompressorConfig {
        &self.config
    }

    pub fn is_bypassed(&self) -> bool {
        !self.config.enabled
    }

    pub fn set_bypass(&mut self, bypassed: bool) {
        self.config.enabled = !bypassed;
        if bypassed {
            self.reset();
        }
    }

    pub fn set_config(&mut self, config: CompressorConfig) {
        let config = config.sanitize();
        if config == self.config {
            return;
        }
        let was_on = self.config.enabled;
        self.config = config;
        self.recompute_coeffs();
        // nothing to glide from while it was off
        if !was_on || !self.config.enabled {
            self.reset();
        }
    }

    pub fn set_sample_rate(&mut self, sample_rate: f64) {
        let sample_rate = sanitize_sample_rate(sample_rate);
        if (sample_rate - self.sample_rate).abs() < 1e-6 {
            return;
        }
        self.sample_rate = sample_rate;
        self.recompute_coeffs();
    }

    pub fn reset(&mut self) {
        self.low_cut = [(0.0, 0.0); 2];
        self.level = 0.0;
        self.gr_db = 0.0;
        self.threshold_db = f64::from(self.config.threshold_db);
        self.slope = self.target_slope();
        self.makeup_db = f64::from(self.config.makeup_gain_db);
    }

    pub fn gain_reduction_db(&self) -> f32 {
        if !self.config.enabled { 0.0 } else { self.gr_db as f32 }
    }

    fn level_db(&self) -> f32 {
        linear_to_db(self.level) as f32
    }

    #[inline]
    pub fn process_frame(&mut self, left: f32, right: f32) -> (f32, f32) {
        let l = sanitize_sample(left);
        let r = sanitize_sample(right);
        if !self.config.enabled {
            return (l as f32, r as f32);
        }

        let mut peak = 0.0_f64;
        for ((input, output), sample) in self.low_cut.iter_mut().zip([l, r]) {
            *output = flush_denormal(self.low_cut_coeff * (*output + sample - *input));
            *input = sample;
            peak = peak.max(output.abs());
        }
        self.level = if peak > self.level {
            self.attack_coeff * self.level + (1.0 - self.attack_coeff) * peak
        } else {
            flush_denormal((self.release_coeff * self.level).max(peak))
        };

        let glide = self.smooth_alpha;
        self.threshold_db += glide * (f64::from(self.config.threshold_db) - self.threshold_db);
        self.slope += glide * (self.target_slope() - self.slope);
        self.makeup_db += glide * (f64::from(self.config.makeup_gain_db) - self.makeup_db);

        self.gr_db = self.compute_gain_reduction_db(linear_to_db(self.level));
        let gain = db_to_linear(self.makeup_db - self.gr_db);
        ((l * gain) as f32, (r * gain) as f32)
    }

    pub fn process_stereo(&mut self, left: &mut [f32], right: &mut [f32]) {
        let len = left.len().min(right.len());
        if !self.config.enabled {
            return;
        }
        for i in 0..len {
            let (l, r) = self.process_frame(left[i], right[i]);
            left[i] = l;
            right[i] = r;
        }
    }

    #[inline]
    fn compute_gain_reduction_db(&self, input_db: f64) -> f64 {
        let knee = f64::from(self.config.knee_db);
        let overshoot = input_db - self.threshold_db;

        if knee > 1e-4 && 2.0 * overshoot < knee {
            let delta = (overshoot + 0.5 * knee).max(0.0);
            self.slope * (delta * delta) / (2.0 * knee)
        } else {
            overshoot.max(0.0) * self.slope
        }
    }

    fn target_slope(&self) -> f64 {
        1.0 - 1.0 / f64::from(self.config.ratio)
    }

    fn recompute_coeffs(&mut self) {
        let coeff = |ms: f32| time_constant_coeff(f64::from(ms) * 0.001, self.sample_rate);
        self.attack_coeff = coeff(self.config.attack_ms);
        self.release_coeff = coeff(self.config.release_ms);
        self.low_cut_coeff = time_constant_coeff(1.0 / (TAU * Self::LOW_CUT_HZ), self.sample_rate);
        self.smooth_alpha = 1.0 - time_constant_coeff(COEFF_SMOOTH_SEC, self.sample_rate);
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum GateState {
    #[default]
    Closed,
    Open,
    Hold,
}

fn default_gate_open_threshold() -> f32 {
    -40.0
}
fn default_gate_hysteresis() -> f32 {
    6.0
}
fn default_gate_attack() -> f32 {
    2.0
}
fn default_gate_hold() -> f32 {
    80.0
}
fn default_gate_release() -> f32 {
    150.0
}
fn default_gate_range() -> f32 {
    -60.0
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct NoiseGateConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_gate_open_threshold")]
    pub open_threshold_db: f32,
    #[serde(default = "default_gate_hysteresis")]
    pub hysteresis_db: f32,
    #[serde(default = "default_gate_attack")]
    pub attack_ms: f32,
    #[serde(default = "default_gate_hold")]
    pub hold_ms: f32,
    #[serde(default = "default_gate_release")]
    pub release_ms: f32,
    #[serde(default = "default_gate_range")]
    pub range_db: f32,
}

impl Default for NoiseGateConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            open_threshold_db: default_gate_open_threshold(),
            hysteresis_db: default_gate_hysteresis(),
            attack_ms: default_gate_attack(),
            hold_ms: default_gate_hold(),
            release_ms: default_gate_release(),
            range_db: default_gate_range(),
        }
    }
}

impl NoiseGateConfig {
    pub fn sanitize(&self) -> Self {
        Self {
            enabled: self.enabled,
            open_threshold_db: sanitize_f32(
                self.open_threshold_db,
                default_gate_open_threshold(),
                -80.0,
                0.0,
            ),
            hysteresis_db: sanitize_f32(self.hysteresis_db, default_gate_hysteresis(), 0.0, 24.0),
            attack_ms: sanitize_f32(self.attack_ms, default_gate_attack(), 0.1, 100.0),
            hold_ms: sanitize_f32(self.hold_ms, default_gate_hold(), 0.0, 1_000.0),
            release_ms: sanitize_f32(self.release_ms, default_gate_release(), 5.0, 2_000.0),
            range_db: sanitize_f32(self.range_db, default_gate_range(), -90.0, 0.0),
        }
    }

    pub fn close_threshold_db(&self) -> f32 {
        (self.open_threshold_db - self.hysteresis_db).clamp(-96.0, self.open_threshold_db)
    }
}

/// reads rms and fades in a straight line. measured against the user's DeeGate, which is this at
/// -32.2 db with no hysteresis, no hold, 1.5 ms in and 200 ms out, down to silence
pub struct BuiltinNoiseGate {
    sample_rate: f64,
    config: NoiseGateConfig,
    detector_coeff: f64,
    open_level: f64,
    close_level: f64,
    closed_gain: f64,
    attack_step: f64,
    release_step: f64,
    hold_samples: usize,
    hold_remaining: usize,
    // mean square
    level: f64,
    state: GateState,
    gain: f64,
}

impl BuiltinNoiseGate {
    const DETECTOR_SEC: f64 = 0.004;
    /// at the bottom of the slider closed means silent, not just very quiet
    const SILENT_DB: f32 = -80.0;

    pub fn new(sample_rate: f64, config: NoiseGateConfig) -> Self {
        let mut gate = Self {
            sample_rate: sanitize_sample_rate(sample_rate),
            config: config.sanitize(),
            detector_coeff: 0.0,
            open_level: 0.0,
            close_level: 0.0,
            closed_gain: 0.0,
            attack_step: 0.0,
            release_step: 0.0,
            hold_samples: 0,
            hold_remaining: 0,
            level: 0.0,
            state: GateState::Closed,
            gain: 0.0,
        };
        gate.recompute_coeffs();
        gate.reset();
        gate
    }

    pub fn config(&self) -> &NoiseGateConfig {
        &self.config
    }

    pub fn is_bypassed(&self) -> bool {
        !self.config.enabled
    }

    pub fn set_bypass(&mut self, bypassed: bool) {
        self.config.enabled = !bypassed;
    }

    pub fn set_config(&mut self, config: NoiseGateConfig) {
        let config = config.sanitize();
        if config == self.config {
            return;
        }
        self.config = config;
        self.recompute_coeffs();
    }

    pub fn set_sample_rate(&mut self, sample_rate: f64) {
        let sample_rate = sanitize_sample_rate(sample_rate);
        if (sample_rate - self.sample_rate).abs() < 1e-6 {
            return;
        }
        self.sample_rate = sample_rate;
        self.recompute_coeffs();
    }

    pub fn reset(&mut self) {
        self.level = 0.0;
        self.hold_remaining = 0;
        self.state = GateState::Closed;
        self.gain = self.closed_gain;
    }

    pub fn is_open(&self) -> bool {
        if !self.config.enabled {
            true
        } else {
            matches!(self.state, GateState::Open | GateState::Hold)
        }
    }

    pub fn state(&self) -> GateState {
        self.state
    }

    pub fn attenuation_db(&self) -> f32 {
        if !self.config.enabled { 0.0 } else { -linear_to_db(self.gain) as f32 }
    }

    /// what it compares against the threshold
    pub fn level_db(&self) -> f32 {
        linear_to_db(self.level.sqrt()) as f32
    }

    #[inline]
    pub fn process_frame(&mut self, left: f32, right: f32) -> (f32, f32) {
        let l = sanitize_sample(left);
        let r = sanitize_sample(right);
        if !self.config.enabled {
            return (l as f32, r as f32);
        }

        let power = (l * l).max(r * r);
        self.level =
            flush_denormal(self.detector_coeff * self.level + (1.0 - self.detector_coeff) * power);

        match self.state {
            GateState::Closed if self.level >= self.open_level => {
                self.state = GateState::Open
            }
            GateState::Open if self.level < self.close_level => {
                self.hold_remaining = self.hold_samples;
                self.state =
                    if self.hold_remaining == 0 { GateState::Closed } else { GateState::Hold };
            }
            GateState::Hold if self.level >= self.close_level => {
                self.state = GateState::Open
            }
            GateState::Hold => {
                self.hold_remaining -= 1;
                if self.hold_remaining == 0 {
                    self.state = GateState::Closed;
                }
            }
            _ => {}
        }

        self.gain = match self.state {
            GateState::Open | GateState::Hold => (self.gain + self.attack_step).min(1.0),
            GateState::Closed => (self.gain - self.release_step).max(self.closed_gain),
        };
        ((l * self.gain) as f32, (r * self.gain) as f32)
    }

    pub fn process_stereo(&mut self, left: &mut [f32], right: &mut [f32]) {
        let len = left.len().min(right.len());
        if !self.config.enabled {
            return;
        }
        for i in 0..len {
            let (l, r) = self.process_frame(left[i], right[i]);
            left[i] = l;
            right[i] = r;
        }
    }

    fn recompute_coeffs(&mut self) {
        let power = |db: f32| db_to_linear(f64::from(db)).powi(2);
        let samples = |ms: f32| (f64::from(ms) * 0.001 * self.sample_rate).max(1.0);
        self.detector_coeff = time_constant_coeff(Self::DETECTOR_SEC, self.sample_rate);
        self.open_level = power(self.config.open_threshold_db);
        self.close_level = power(self.config.close_threshold_db());
        self.closed_gain = if self.config.range_db <= Self::SILENT_DB {
            0.0
        } else {
            db_to_linear(f64::from(self.config.range_db))
        };
        self.attack_step = (1.0 - self.closed_gain) / samples(self.config.attack_ms);
        self.release_step = (1.0 - self.closed_gain) / samples(self.config.release_ms);
        self.hold_samples =
            (f64::from(self.config.hold_ms) * 0.001 * self.sample_rate).round() as usize;
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BuiltinKind {
    Gate,
    Shape,
    Even,
}

impl BuiltinKind {
    pub const ALL: [Self; 3] = [Self::Gate, Self::Shape, Self::Even];
}

fn default_builtin_order() -> [BuiltinKind; 3] {
    BuiltinKind::ALL
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct BuiltinEffectConfig {
    #[serde(default)]
    pub bypass: bool,
    #[serde(default = "default_builtin_order")]
    pub order: [BuiltinKind; 3],
    /// setsu's eq, free bands. runs right after the fixed four band `eq` from wave link imports
    #[serde(default)]
    pub shape: ParametricEqConfig,
    #[serde(default)]
    pub noise_gate: NoiseGateConfig,
    #[serde(default)]
    pub eq: EqConfig,
    #[serde(default)]
    pub compressor: CompressorConfig,
}

impl Default for BuiltinEffectConfig {
    fn default() -> Self {
        Self {
            bypass: false,
            order: default_builtin_order(),
            shape: Default::default(),
            noise_gate: Default::default(),
            eq: Default::default(),
            compressor: Default::default(),
        }
    }
}

impl BuiltinEffectConfig {
    pub fn enabled(&self, kind: BuiltinKind) -> bool {
        match kind {
            BuiltinKind::Gate => self.noise_gate.enabled,
            BuiltinKind::Shape => self.eq.enabled || self.shape.enabled,
            BuiltinKind::Even => self.compressor.enabled,
        }
    }

    /// the same settings with only these kinds left on
    pub fn only(&self, kinds: &[BuiltinKind]) -> Self {
        let mut config = self.clone();
        config.noise_gate.enabled &= kinds.contains(&BuiltinKind::Gate);
        config.eq.enabled &= kinds.contains(&BuiltinKind::Shape);
        config.shape.enabled &= kinds.contains(&BuiltinKind::Shape);
        config.compressor.enabled &= kinds.contains(&BuiltinKind::Even);
        config
    }

    pub fn sanitize(&self) -> Self {
        let whole = BuiltinKind::ALL.iter().all(|kind| self.order.contains(kind));
        Self {
            bypass: self.bypass,
            order: if whole { self.order } else { default_builtin_order() },
            shape: self.shape.sanitize(),
            noise_gate: self.noise_gate.sanitize(),
            eq: self.eq.sanitize(),
            compressor: self.compressor.sanitize(),
        }
    }

    pub fn is_active(&self) -> bool {
        !self.bypass && BuiltinKind::ALL.iter().any(|kind| self.enabled(*kind))
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct BuiltinEffectMeters {
    pub gate_open: bool,
    pub gate_attenuation_db: f32,
    pub gate_level_db: f32,
    pub compressor_gain_reduction_db: f32,
    /// what it measures, the dot on its curve
    pub compressor_level_db: f32,
}

pub struct BuiltinEffectChain {
    sample_rate: f64,
    bypass: bool,
    bypass_wet: f64,
    bypass_step: f64,
    order: [BuiltinKind; 3],
    pub noise_gate: BuiltinNoiseGate,
    pub eq: BuiltinEq,
    pub shape: ParametricEq,
    pub compressor: BuiltinCompressor,
}

impl BuiltinEffectChain {
    pub fn new(sample_rate: f64, config: BuiltinEffectConfig) -> Self {
        let sample_rate = sanitize_sample_rate(sample_rate);
        let config = config.sanitize();
        let bypass_step = 1.0 / (0.005 * sample_rate).max(1.0);
        Self {
            sample_rate,
            bypass: config.bypass,
            bypass_wet: if config.bypass { 0.0 } else { 1.0 },
            bypass_step,
            order: config.order,
            shape: ParametricEq::new(sample_rate, config.shape),
            noise_gate: BuiltinNoiseGate::new(sample_rate, config.noise_gate),
            eq: BuiltinEq::new(sample_rate, config.eq),
            compressor: BuiltinCompressor::new(sample_rate, config.compressor),
        }
    }

    pub fn config(&self) -> BuiltinEffectConfig {
        BuiltinEffectConfig {
            bypass: self.bypass,
            order: self.order,
            shape: self.shape.config().clone(),
            noise_gate: self.noise_gate.config().clone(),
            eq: self.eq.config().clone(),
            compressor: self.compressor.config().clone(),
        }
    }

    pub fn apply_config(&mut self, config: &BuiltinEffectConfig) {
        let config = config.sanitize();
        self.bypass = config.bypass;
        self.order = config.order;
        if config.shape != *self.shape.config() {
            self.shape.set_config(config.shape);
        }
        self.noise_gate.set_config(config.noise_gate);
        self.eq.set_config(config.eq);
        self.compressor.set_config(config.compressor);
    }

    pub fn set_sample_rate(&mut self, sample_rate: f64) {
        let sample_rate = sanitize_sample_rate(sample_rate);
        if (sample_rate - self.sample_rate).abs() < 1e-6 {
            return;
        }
        self.sample_rate = sample_rate;
        self.bypass_step = 1.0 / (0.005 * sample_rate).max(1.0);
        self.noise_gate.set_sample_rate(sample_rate);
        self.eq.set_sample_rate(sample_rate);
        self.shape = ParametricEq::new(sample_rate, self.shape.config().clone());
        self.compressor.set_sample_rate(sample_rate);
    }

    pub fn reset(&mut self) {
        self.noise_gate.reset();
        self.eq.reset();
        self.shape.reset();
        self.compressor.reset();
    }

    pub fn is_active(&self) -> bool {
        !self.bypass
            && (!self.noise_gate.is_bypassed()
                || !self.eq.is_bypassed()
                || self.shape.config().enabled
                || !self.compressor.is_bypassed())
    }

    pub fn meters(&self) -> BuiltinEffectMeters {
        if self.bypass {
            BuiltinEffectMeters {
                gate_open: true,
                gate_attenuation_db: 0.0,
                gate_level_db: MIN_DB as f32,
                compressor_gain_reduction_db: 0.0,
                compressor_level_db: MIN_DB as f32,
            }
        } else {
            BuiltinEffectMeters {
                gate_open: self.noise_gate.is_open(),
                gate_attenuation_db: self.noise_gate.attenuation_db(),
                gate_level_db: self.noise_gate.level_db(),
                compressor_gain_reduction_db: self.compressor.gain_reduction_db(),
                compressor_level_db: self.compressor.level_db(),
            }
        }
    }

    #[inline]
    pub fn process_frame(&mut self, left: f32, right: f32) -> (f32, f32) {
        let dry_l = sanitize_sample(left) as f32;
        let dry_r = sanitize_sample(right) as f32;
        let target_wet = if self.is_active() { 1.0 } else { 0.0 };
        if self.bypass_wet == 0.0 && target_wet == 0.0 {
            return (dry_l, dry_r);
        }
        let diff = target_wet - self.bypass_wet;
        if diff.abs() <= self.bypass_step {
            self.bypass_wet = target_wet;
        } else {
            self.bypass_wet += diff.signum() * self.bypass_step;
        }
        let (mut wet_l, mut wet_r) = (dry_l, dry_r);
        for kind in self.order {
            (wet_l, wet_r) = match kind {
                BuiltinKind::Gate => self.noise_gate.process_frame(wet_l, wet_r),
                BuiltinKind::Shape => {
                    let (l, r) = self.eq.process_frame(wet_l, wet_r);
                    self.shape.process_frame(l, r)
                }
                BuiltinKind::Even => self.compressor.process_frame(wet_l, wet_r),
            };
        }
        let w = self.bypass_wet as f32;
        (dry_l + w * (wet_l - dry_l), dry_r + w * (wet_r - dry_r))
    }

    pub fn process_stereo(&mut self, left: &mut [f32], right: &mut [f32]) {
        if !self.is_active() && self.bypass_wet == 0.0 {
            return;
        }
        let len = left.len().min(right.len());
        for i in 0..len {
            let (l, r) = self.process_frame(left[i], right[i]);
            left[i] = l;
            right[i] = r;
        }
    }

    pub fn process_frames(&mut self, frames: &mut [[f32; 2]]) {
        if !self.is_active() && self.bypass_wet == 0.0 {
            return;
        }
        for frame in frames.iter_mut() {
            let (l, r) = self.process_frame(frame[0], frame[1]);
            frame[0] = l;
            frame[1] = r;
        }
    }
}

impl BiquadCoeffs {
    fn low_pass(sample_rate: f64, freq_hz: f64, q: f64) -> Self {
        let f0 = freq_hz.clamp(10.0, sample_rate * 0.45);
        let omega = TAU * f0 / sample_rate;
        let alpha = omega.sin() / (2.0 * q.clamp(0.1, 18.0));
        let cos_w = omega.cos();
        Self::normalize(
            (1.0 - cos_w) * 0.5,
            1.0 - cos_w,
            (1.0 - cos_w) * 0.5,
            1.0 + alpha,
            -2.0 * cos_w,
            1.0 - alpha,
        )
    }

    // Vicanek, "Matched Second Order Digital Filters" (2016): impulse invariant poles, zeros
    // chosen so |H| equals the analog bell at dc, f0 and nyquist. no cramping near 20 kHz,
    // which is what Pro-Q 3 does in zero latency mode. q is the analog q
    fn matched_bell(sample_rate: f64, freq_hz: f64, q: f64, gain_db: f64) -> Self {
        if gain_db.abs() < 1e-4 {
            return Self::IDENTITY;
        }
        let f0 = freq_hz.clamp(10.0, sample_rate * 0.49);
        let q = q.clamp(0.05, 40.0);
        let a = 10.0_f64.powf(gain_db / 40.0);
        let w0 = TAU * f0 / sample_rate;
        let zeta = 1.0 / (2.0 * q * a);
        let decay = (-zeta * w0).exp();
        let a1 = if zeta <= 1.0 {
            -2.0 * decay * ((1.0 - zeta * zeta).sqrt() * w0).cos()
        } else {
            -2.0 * decay * ((zeta * zeta - 1.0).sqrt() * w0).cosh()
        };
        let a2 = (-2.0 * zeta * w0).exp();
        let analog = |f: f64| {
            let w = f / f0;
            let re = 1.0 - w * w;
            let num = re * re + (w * a / q).powi(2);
            let den = re * re + (w / (a * q)).powi(2);
            num / den
        };
        let big_a0 = (1.0 + a1 + a2).powi(2);
        let big_a1 = (1.0 - a1 + a2).powi(2);
        let big_a2 = -4.0 * a2;
        let s = (w0 * 0.5).sin().powi(2);
        let (p0, p1, p2) = (1.0 - s, s, 4.0 * (1.0 - s) * s);
        let b0_sq = big_a0;
        let b1_sq = big_a1 * analog(sample_rate * 0.5);
        let b2_sq =
            (analog(f0) * (big_a0 * p0 + big_a1 * p1 + big_a2 * p2) - b0_sq * p0 - b1_sq * p1) / p2;
        let w = 0.5 * (b0_sq.sqrt() + b1_sq.sqrt());
        let b0 = 0.5 * (w + (w * w + b2_sq).max(0.0).sqrt());
        let b1 = 0.5 * (b0_sq.sqrt() - b1_sq.sqrt());
        let b2 = -b2_sq / (4.0 * b0);
        if ![b0, b1, b2, a1, a2].iter().all(|v| v.is_finite()) {
            return Self::IDENTITY;
        }
        Self { b0, b1, b2, a1, a2 }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum BandShape {
    #[default]
    Bell,
    LowShelf,
    HighShelf,
    LowCut,
    HighCut,
}

/// q is the number Pro-Q 3 shows, so imported curves keep their values. measured against the
/// user's Pro-Q 3 on a raw mic take: bells are the analog bell at q / sqrt(2), shelves are rbj
/// shelves at q * 0.841 (low) and q * 0.771 (high). full curve nulls at -52.9 dB
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct EqBand {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub shape: BandShape,
    pub freq_hz: f32,
    #[serde(default)]
    pub gain_db: f32,
    #[serde(default = "default_band_q")]
    pub q: f32,
}

fn default_true() -> bool {
    true
}
fn default_band_q() -> f32 {
    FRAC_1_SQRT_2 as f32
}

pub const MAX_EQ_BANDS: usize = 24;
const PROQ_LOW_SHELF_Q: f64 = 0.841;
const PROQ_HIGH_SHELF_Q: f64 = 0.771;

impl EqBand {
    fn sanitize(&self) -> Self {
        Self {
            enabled: self.enabled,
            shape: self.shape,
            freq_hz: sanitize_f32(self.freq_hz, 1_000.0, 10.0, 30_000.0),
            gain_db: sanitize_f32(self.gain_db, 0.0, -30.0, 30.0),
            q: sanitize_f32(self.q, default_band_q(), 0.025, 40.0),
        }
    }

    fn coeffs(&self, sample_rate: f64) -> BiquadCoeffs {
        if !self.enabled {
            return BiquadCoeffs::IDENTITY;
        }
        let (f, g, q) = (f64::from(self.freq_hz), f64::from(self.gain_db), f64::from(self.q));
        match self.shape {
            BandShape::Bell => BiquadCoeffs::matched_bell(sample_rate, f, q * FRAC_1_SQRT_2, g),
            BandShape::LowShelf => BiquadCoeffs::low_shelf(sample_rate, f, q * PROQ_LOW_SHELF_Q, g),
            BandShape::HighShelf => {
                BiquadCoeffs::high_shelf(sample_rate, f, q * PROQ_HIGH_SHELF_Q, g)
            }
            BandShape::LowCut => BiquadCoeffs::high_pass(sample_rate, f, q),
            BandShape::HighCut => BiquadCoeffs::low_pass(sample_rate, f, q),
        }
    }

    /// magnitude in dB at `freq_hz`, for drawing the curve
    pub fn response_db(&self, sample_rate: f64, freq_hz: f64) -> f64 {
        let c = self.coeffs(sanitize_sample_rate(sample_rate));
        let w = TAU * freq_hz / sanitize_sample_rate(sample_rate);
        let (c1, s1, c2, s2) = (w.cos(), w.sin(), (2.0 * w).cos(), (2.0 * w).sin());
        let num = (c.b0 + c.b1 * c1 + c.b2 * c2).powi(2) + (c.b1 * s1 + c.b2 * s2).powi(2);
        let den = (1.0 + c.a1 * c1 + c.a2 * c2).powi(2) + (c.a1 * s1 + c.a2 * s2).powi(2);
        10.0 * (num / den).max(1e-24).log10()
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ParametricEqConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub bands: Vec<EqBand>,
}

impl ParametricEqConfig {
    pub fn sanitize(&self) -> Self {
        Self {
            enabled: self.enabled,
            bands: self.bands.iter().take(MAX_EQ_BANDS).map(EqBand::sanitize).collect(),
        }
    }

    pub fn response_db(&self, sample_rate: f64, freq_hz: f64) -> f64 {
        self.bands.iter().map(|b| b.response_db(sample_rate, freq_hz)).sum()
    }
}

pub struct ParametricEq {
    sample_rate: f64,
    smooth_alpha: f64,
    config: ParametricEqConfig,
    // fixed size so a band count change never allocates on the audio thread
    stages: [StereoBiquad; MAX_EQ_BANDS],
    active: usize,
}

impl ParametricEq {
    pub fn new(sample_rate: f64, config: ParametricEqConfig) -> Self {
        let sample_rate = sanitize_sample_rate(sample_rate);
        let mut eq = Self {
            sample_rate,
            smooth_alpha: 1.0 - time_constant_coeff(COEFF_SMOOTH_SEC, sample_rate),
            config: ParametricEqConfig::default(),
            stages: [StereoBiquad::new(BiquadCoeffs::IDENTITY); MAX_EQ_BANDS],
            active: 0,
        };
        eq.set_config(config);
        for stage in &mut eq.stages {
            stage.snap_to_target();
        }
        eq
    }

    pub fn config(&self) -> &ParametricEqConfig {
        &self.config
    }

    pub fn set_config(&mut self, config: ParametricEqConfig) {
        let config = config.sanitize();
        let previous = self.active;
        self.active = config.bands.len();
        for (i, stage) in self.stages.iter_mut().enumerate() {
            let target = config
                .bands
                .get(i)
                .map_or(BiquadCoeffs::IDENTITY, |band| band.coeffs(self.sample_rate));
            stage.set_target(target);
            if i >= previous {
                stage.snap_to_target();
            }
        }
        // a removed band glides to flat before it stops being processed
        self.active = self.active.max(previous);
        self.config = config;
    }

    pub fn reset(&mut self) {
        for stage in &mut self.stages {
            stage.reset();
        }
        self.active = self.config.bands.len();
    }

    #[inline]
    pub fn process_frame(&mut self, left: f32, right: f32) -> (f32, f32) {
        let (mut l, mut r) = (sanitize_sample(left), sanitize_sample(right));
        if !self.config.enabled {
            return (l as f32, r as f32);
        }
        for stage in &mut self.stages[..self.active] {
            (l, r) = stage.process_frame(l, r, self.smooth_alpha);
        }
        // a removed band stays until it has glided to flat
        if self.active > self.config.bands.len() && !self.stages[self.active - 1].smoothing {
            self.active -= 1;
        }
        (l as f32, r as f32)
    }

    pub fn process_stereo(&mut self, left: &mut [f32], right: &mut [f32]) {
        if !self.config.enabled {
            return;
        }
        for (l, r) in left.iter_mut().zip(right.iter_mut()) {
            (*l, *r) = self.process_frame(*l, *r);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn measure_eq_gain_db(eq: &mut BuiltinEq, sample_rate: f64, freq_hz: f64) -> f64 {
        let total = (sample_rate * 0.5) as usize;
        let skip = total / 2;
        let mut peak = 0.0_f64;
        for i in 0..total {
            let s = (TAU * freq_hz * i as f64 / sample_rate).sin() as f32;
            let (l, r) = eq.process_frame(s, s);
            assert!((l - r).abs() < 1e-6, "stereo channels should match");
            if i >= skip {
                peak = peak.max(f64::from(l.abs()));
            }
        }
        linear_to_db(peak)
    }

    #[test]
    fn eq_frequency_response_boost_cut_and_hpf_at_48k_and_96k() {
        for sample_rate in [48_000.0, 96_000.0] {
            let flat = EqConfig { enabled: true, ..EqConfig::default() };
            let check = |config, points: &[(f64, f64, f64)]| {
                let mut eq = BuiltinEq::new(sample_rate, config);
                for &(hz, expected, tolerance) in points {
                    let gain = measure_eq_gain_db(&mut eq, sample_rate, hz);
                    assert!(
                        (gain - expected).abs() < tolerance,
                        "{sample_rate} Hz sample rate, {hz} Hz tone: expected {expected} dB, got {gain} dB"
                    );
                    eq.reset();
                }
            };
            let high_pass = EqConfig { hpf_enabled: true, hpf_freq_hz: 120.0, ..flat };
            let mut eq = BuiltinEq::new(sample_rate, high_pass.clone());
            let gain = measure_eq_gain_db(&mut eq, sample_rate, 30.0);
            assert!(gain < -20.0, "HPF @ {sample_rate}: 30 Hz gain was {gain} dB");
            check(high_pass, &[(120.0, -3.01, 0.25), (1_000.0, 0.0, 0.2)]);
            check(
                EqConfig { low_freq_hz: 200.0, low_gain_db: 6.0, ..flat },
                &[(40.0, 6.0, 0.4), (4_000.0, 0.0, 0.2)],
            );
            check(
                EqConfig { mid_freq_hz: 1_000.0, mid_gain_db: -6.0, mid_q: 1.5, ..flat },
                &[(1_000.0, -6.0, 0.25), (80.0, 0.0, 0.25)],
            );
            check(
                EqConfig { high_freq_hz: 6_000.0, high_gain_db: 6.0, ..flat },
                &[(14_000.0, 6.0, 0.8), (200.0, 0.0, 0.2)],
            );
        }
    }

    #[test]
    fn eq_presets_and_bypass_behave_as_expected() {
        let mut eq = BuiltinEq::new(48_000.0, EqPreset::BroadcastVoice.config());
        assert!(!eq.is_bypassed());
        let air_gain = measure_eq_gain_db(&mut eq, 48_000.0, 10_000.0);
        assert!(air_gain > 2.0, "Broadcast Voice should boost air band, got {air_gain} dB");

        eq.set_bypass(true);
        assert!(eq.is_bypassed());
        let (l, r) = eq.process_frame(0.42, -0.37);
        assert!((l - 0.42).abs() < 1e-6);
        assert!((r - (-0.37)).abs() < 1e-6);

        for preset in EqPreset::ALL {
            assert!(!preset.name().is_empty());
            let cfg = preset.config();
            assert_eq!(cfg, cfg.sanitize());
        }
    }

    #[test]
    fn compressor_ratio_gain_reduction_makeup_and_stereo_link() {
        for sample_rate in [48_000.0, 96_000.0] {
            let config = CompressorConfig {
                enabled: true,
                threshold_db: -20.0,
                ratio: 4.0,
                attack_ms: 1.0,
                release_ms: 50.0,
                knee_db: 0.0,
                makeup_gain_db: 0.0,
            };
            let mut comp = BuiltinCompressor::new(sample_rate, config.clone());
            let input_db = -4.0;
            let input_lin = db_to_linear(input_db) as f32;
            // dc does not get past the low cut
            let square = |i: usize| if i / 24 % 2 == 0 { 1.0_f32 } else { -1.0 };
            let mut last_l = 0.0;
            let mut last_r = 0.0;
            for i in 0..(sample_rate as usize / 10) {
                let s = square(i) * input_lin;
                (last_l, last_r) = comp.process_frame(s, s * 0.25);
            }

            let expected_gr = 12.0;
            assert!(
                (comp.gain_reduction_db() - expected_gr).abs() < 0.2,
                "@ {sample_rate}: expected ~{expected_gr} dB GR, got {}",
                comp.gain_reduction_db()
            );
            let out_l_db = linear_to_db(f64::from(last_l.abs()));
            assert!(
                (out_l_db - (-16.0)).abs() < 0.2,
                "@ {sample_rate}: expected -16 dB output, got {out_l_db} dB"
            );
            assert!(((last_r / last_l) - 0.25).abs() < 1e-4, "stereo balance must be preserved");

            comp.reset();
            let quiet = db_to_linear(-30.0) as f32;
            for _ in 0..(sample_rate as usize / 20) {
                let (l, _) = comp.process_frame(quiet, quiet);
                last_l = l;
            }
            assert!(comp.gain_reduction_db() < 0.01);
            assert!((last_l - quiet).abs() < 1e-5);

            let mut comp_makeup = BuiltinCompressor::new(
                sample_rate,
                CompressorConfig { makeup_gain_db: 6.0, ..config },
            );
            for i in 0..(sample_rate as usize / 10) {
                let s = square(i) * input_lin;
                let (l, _) = comp_makeup.process_frame(s, s);
                last_l = l;
            }
            let out_makeup_db = linear_to_db(f64::from(last_l.abs()));
            assert!(
                (out_makeup_db - (-10.0)).abs() < 0.2,
                "@ {sample_rate}: expected -10 dB with +6 dB makeup, got {out_makeup_db} dB"
            );
        }
    }

    #[test]
    fn compressor_soft_knee() {
        let mut comp = BuiltinCompressor::new(
            48_000.0,
            CompressorConfig {
                enabled: true,
                threshold_db: -20.0,
                ratio: 4.0,
                attack_ms: 2.0,
                release_ms: 80.0,
                knee_db: 12.0,
                makeup_gain_db: 0.0,
            },
        );

        let dc_at_thresh = db_to_linear(-20.0) as f32;
        for i in 0..9_600 {
            let s = if i / 24 % 2 == 0 { dc_at_thresh } else { -dc_at_thresh };
            comp.process_frame(s, s);
        }
        assert!(
            (comp.gain_reduction_db() - 1.125).abs() < 0.15,
            "soft knee at threshold expected ~1.125 dB GR, got {}",
            comp.gain_reduction_db()
        );

        comp.set_bypass(true);
        assert_eq!(comp.gain_reduction_db(), 0.0);
    }

    fn tone(db: f64, i: usize) -> f32 {
        (db_to_linear(db) * (TAU * 1000.0 * i as f64 / 48_000.0).sin()) as f32
    }

    // input rms, gain the plugin settled at, 1 khz through RoughRider3 at the user's settings
    #[test]
    fn compressor_lands_where_rough_rider_does() {
        let config = CompressorConfig {
            enabled: true,
            threshold_db: -20.8,
            ratio: 4.0,
            attack_ms: 10.0,
            release_ms: 250.0,
            knee_db: 0.8,
            makeup_gain_db: 5.0,
        };
        let mut comp = BuiltinCompressor::new(48_000.0, config);
        for (rms, want) in [(-40.94, 5.0), (-22.94, 5.0), (-16.94, 0.64), (-10.94, -3.82), (-4.94, -8.34)] {
            comp.reset();
            for i in 0..28_800 {
                comp.process_frame(tone(rms + 3.01, i), 0.0);
            }
            let got = 5.0 - comp.gain_reduction_db();
            assert!((got - want).abs() < 0.15, "{rms} dB: {got:.2} dB, RoughRider {want:.2} dB");
        }
        // from the loudest one, straight down in db
        let start = comp.gain_reduction_db();
        for i in 0..9_600 {
            comp.process_frame(tone(-60.0, i), 0.0);
        }
        assert!((start - comp.gain_reduction_db() - 5.21).abs() < 0.1);
    }

    #[test]
    fn gate_fades_like_deegate_down_to_silence() {
        let mut gate = BuiltinNoiseGate::new(
            48_000.0,
            NoiseGateConfig {
                enabled: true,
                open_threshold_db: -32.2,
                hysteresis_db: 0.0,
                attack_ms: 1.5,
                hold_ms: 0.0,
                release_ms: 200.0,
                range_db: -80.0,
            },
        );
        let mut run = |db: f64, ms: usize| {
            for i in 0..ms * 48 {
                gate.process_frame(tone(db, i), 0.0);
            }
            db_to_linear(-f64::from(gate.attenuation_db()))
        };
        assert!(run(-30.5, 100) < 1e-5);
        assert!(run(-12.0, 5) > 0.999);
        // half way 100 ms after the detector let go, DeeGate reads 0.52
        assert!((run(-90.0, 105) - 0.5).abs() < 0.06);
        assert!(run(-90.0, 125) < 1e-5);
        assert_eq!(gate.process_frame(0.001, 0.001), (0.0, 0.0));
    }

    #[test]
    fn gate_refreshes_thresholds_and_floor_on_reconfiguration() {
        let mut gate = BuiltinNoiseGate::new(48_000.0, NoiseGateConfig::default());
        let mut config = gate.config().clone();
        config.enabled = true;
        config.open_threshold_db = 0.0;
        config.range_db = -20.0;
        gate.set_config(config.clone());
        gate.reset();
        assert_eq!(gate.process_frame(0.5, -0.5), (0.05, -0.05));
        assert_eq!(gate.state(), GateState::Closed);
        config.open_threshold_db = -12.0;
        gate.set_config(config);
        for _ in 0..480 {
            gate.process_frame(0.5, -0.5);
        }
        assert_eq!(gate.state(), GateState::Open);
    }

    #[test]
    fn noise_gate_open_hysteresis_hold_and_close() {
        for sample_rate in [48_000.0, 96_000.0] {
            let mut gate = BuiltinNoiseGate::new(
                sample_rate,
                NoiseGateConfig {
                    enabled: true,
                    open_threshold_db: -30.0,
                    hysteresis_db: 10.0,
                    attack_ms: 1.0,
                    hold_ms: 40.0,
                    release_ms: 20.0,
                    range_db: -60.0,
                },
            );

            let mid = db_to_linear(-35.0) as f32;
            for _ in 0..(sample_rate as usize / 20) {
                gate.process_frame(mid, mid);
            }
            assert!(!gate.is_open(), "@ {sample_rate}: gate should remain closed at -35 dB");
            assert_eq!(gate.state(), GateState::Closed);
            assert!(gate.attenuation_db() > 59.0);

            let loud = db_to_linear(-20.0) as f32;
            for _ in 0..(sample_rate as usize / 20) {
                gate.process_frame(loud, loud);
            }
            assert!(gate.is_open(), "@ {sample_rate}: gate should open at -20 dB");
            assert_eq!(gate.state(), GateState::Open);
            assert!(gate.attenuation_db() < 0.5);

            for _ in 0..(sample_rate as usize / 10) {
                gate.process_frame(mid, mid);
            }
            assert!(gate.is_open(), "@ {sample_rate}: hysteresis should keep gate open at -35 dB");
            assert_eq!(gate.state(), GateState::Open);

            let mut saw_hold = false;
            for _ in 0..(sample_rate as usize / 5) {
                gate.process_frame(0.0, 0.0);
                if gate.state() == GateState::Hold {
                    saw_hold = true;
                    assert!(gate.is_open());
                }
            }
            assert!(saw_hold, "@ {sample_rate}: gate should pass through Hold state");

            for _ in 0..(sample_rate as usize / 2) {
                gate.process_frame(0.0, 0.0);
            }
            assert!(!gate.is_open(), "@ {sample_rate}: gate should be closed after hold+release");
            assert_eq!(gate.state(), GateState::Closed);
            assert!(
                (gate.attenuation_db() - 60.0).abs() < 1.0,
                "@ {sample_rate}: expected ~60 dB attenuation, got {}",
                gate.attenuation_db()
            );
        }
    }

    #[test]
    fn stability_under_extreme_inputs_and_parameter_jumps_48k_and_96k() {
        for sample_rate in [48_000.0, 96_000.0] {
            let mut chain = BuiltinEffectChain::new(
                sample_rate,
                BuiltinEffectConfig {
                    bypass: false,
                    noise_gate: NoiseGateConfig { enabled: true, ..NoiseGateConfig::default() },
                    eq: EqPreset::BroadcastVoice.config(),
                    compressor: CompressorConfig { enabled: true, ..CompressorConfig::default() },
                    ..Default::default()
                },
            );

            let mut left = vec![0.0_f32; 256];
            let mut right = vec![0.0_f32; 256];
            left[0] = 1.0;
            right[0] = -1.0;
            left[1] = f32::NAN;
            right[1] = f32::INFINITY;
            left[2] = f32::NEG_INFINITY;
            right[2] = 1e-40;

            chain.process_stereo(&mut left, &mut right);
            for (&l, &r) in left.iter().zip(right.iter()) {
                assert!(l.is_finite(), "left sample non-finite at {sample_rate}");
                assert!(r.is_finite(), "right sample non-finite at {sample_rate}");
            }

            chain.eq.apply_preset(EqPreset::Presence);
            chain.set_sample_rate(if sample_rate == 48_000.0 { 96_000.0 } else { 48_000.0 });
            let mut frames = [[0.25_f32, -0.25_f32]; 128];
            chain.process_frames(&mut frames);
            for [l, r] in frames {
                assert!(l.is_finite() && r.is_finite());
            }
        }
    }

    #[test]
    fn config_serde_round_trip_and_sanitization() {
        let original = BuiltinEffectConfig {
            bypass: false,
            noise_gate: NoiseGateConfig {
                enabled: true,
                open_threshold_db: -38.5,
                hysteresis_db: 7.5,
                attack_ms: 1.5,
                hold_ms: 95.0,
                release_ms: 180.0,
                range_db: -55.0,
            },
            eq: EqPreset::BroadcastVoice.config(),
            compressor: CompressorConfig {
                enabled: true,
                threshold_db: -16.0,
                ratio: 4.5,
                attack_ms: 8.0,
                release_ms: 110.0,
                knee_db: 4.0,
                makeup_gain_db: 3.5,
            },
            ..Default::default()
        };

        let json = serde_json::to_string(&original).expect("serialize BuiltinEffectConfig");
        let decoded: BuiltinEffectConfig =
            serde_json::from_str(&json).expect("deserialize BuiltinEffectConfig");
        assert_eq!(original, decoded);

        let from_empty: BuiltinEffectConfig =
            serde_json::from_str("{}").expect("empty json should use defaults");
        assert_eq!(from_empty, BuiltinEffectConfig::default());
        assert!(!from_empty.is_active());

        let broken = BuiltinEffectConfig {
            bypass: false,
            noise_gate: NoiseGateConfig {
                enabled: true,
                open_threshold_db: f32::NAN,
                hysteresis_db: -50.0,
                attack_ms: 0.0,
                hold_ms: 99_999.0,
                release_ms: f32::INFINITY,
                range_db: 20.0,
            },
            eq: EqConfig {
                enabled: true,
                hpf_enabled: true,
                hpf_freq_hz: f32::NAN,
                low_freq_hz: -10.0,
                low_gain_db: 999.0,
                mid_freq_hz: 1_000_000.0,
                mid_gain_db: -999.0,
                mid_q: 0.0,
                high_freq_hz: f32::NEG_INFINITY,
                high_gain_db: f32::NAN,
            },
            compressor: CompressorConfig {
                enabled: true,
                threshold_db: 50.0,
                ratio: 0.1,
                attack_ms: f32::NAN,
                release_ms: -5.0,
                knee_db: 500.0,
                makeup_gain_db: f32::INFINITY,
            },
            ..Default::default()
        };
        let sanitized = broken.sanitize();
        assert!(sanitized.eq.hpf_freq_hz.is_finite());
        assert_eq!(sanitized.eq.low_gain_db, 18.0);
        assert_eq!(sanitized.eq.mid_gain_db, -18.0);
        assert_eq!(sanitized.compressor.ratio, 1.0);
        assert_eq!(sanitized.noise_gate.range_db, 0.0);
    }

    #[test]
    fn chain_bypass_and_meters_work() {
        let mut chain = BuiltinEffectChain::new(48_000.0, BuiltinEffectConfig::default());
        assert!(!chain.is_active());
        let (l, r) = chain.process_frame(0.5, -0.5);
        assert_eq!((l, r), (0.5, -0.5));

        let active_cfg = BuiltinEffectConfig {
            bypass: false,
            noise_gate: NoiseGateConfig {
                enabled: true,
                open_threshold_db: -30.0,
                ..NoiseGateConfig::default()
            },
            eq: EqPreset::Warmth.config(),
            compressor: CompressorConfig {
                enabled: true,
                threshold_db: -24.0,
                ratio: 4.0,
                attack_ms: 1.0,
                ..CompressorConfig::default()
            },
            ..Default::default()
        };
        chain.apply_config(&active_cfg);
        assert!(chain.is_active());

        let mut left = vec![0.5_f32; 2_048];
        let mut right = vec![0.5_f32; 2_048];
        chain.process_stereo(&mut left, &mut right);

        let meters = chain.meters();
        assert!(meters.gate_open);
        assert!(meters.gate_attenuation_db < 1.0);
        assert!(meters.compressor_gain_reduction_db > 5.0);

        let mut bypassed = active_cfg;
        bypassed.bypass = true;
        chain.apply_config(&bypassed);
        assert!(!chain.is_active());
        let meters = chain.meters();
        assert!(meters.gate_open);
        assert_eq!(meters.gate_attenuation_db, 0.0);
        assert_eq!(meters.compressor_gain_reduction_db, 0.0);
    }
}

#[cfg(test)]
mod parametric_eq_tests {
    use super::*;

    fn bell(freq_hz: f32, gain_db: f32, q: f32) -> EqBand {
        EqBand { enabled: true, shape: BandShape::Bell, freq_hz, gain_db, q }
    }

    // band values read from the user's Pro-Q 3 state, targets measured from Pro-Q's own output
    fn users_proq_curve() -> ParametricEqConfig {
        let shelf =
            |shape, freq_hz, gain_db, q| EqBand { enabled: true, shape, freq_hz, gain_db, q };
        ParametricEqConfig {
            enabled: true,
            bands: vec![
                shelf(BandShape::LowShelf, 31.0, -12.0, 0.707),
                bell(62.7, 2.10, 0.707),
                bell(121.5, 4.43, 0.707),
                bell(288.5, 2.90, 0.707),
                bell(500.0, -3.0, 0.707),
                bell(1000.0, -2.0, 0.707),
                bell(2000.0, 0.0, 0.707),
                bell(3121.1, 3.08, 0.707),
                bell(5513.9, -3.35, 1.030),
                shelf(BandShape::HighShelf, 17941.2, 5.22, 0.3),
            ],
        }
    }

    #[test]
    fn matches_the_measured_pro_q_curve() {
        let eq = users_proq_curve();
        let measured = [
            (60.0, 3.17),
            (120.0, 6.18),
            (200.0, 4.90),
            (500.0, -0.77),
            (1000.0, -1.93),
            (3000.0, 0.69),
            (6000.0, -0.63),
            (12000.0, 1.32),
            (16000.0, 2.13),
            (20000.0, 2.68),
        ];
        for (freq, want) in measured {
            let got = eq.response_db(48_000.0, freq);
            // below 100 Hz the take has little energy, the measurement itself wobbles there
            let tolerance = if freq < 100.0 { 0.2 } else { 0.12 };
            assert!((got - want).abs() < tolerance, "{freq} Hz: {got:.2} dB, Pro-Q {want:.2} dB");
        }
    }

    #[test]
    fn bell_keeps_its_analog_shape_near_nyquist() {
        let band = bell(10_000.0, 6.0, 1.0);
        let q = f64::from(band.q) * FRAC_1_SQRT_2;
        let a = 10.0_f64.powf(6.0 / 40.0);
        for freq in [5_000.0, 10_000.0, 15_000.0] {
            let w: f64 = freq / 10_000.0;
            let re = 1.0 - w * w;
            let analog = 10.0
                * ((re * re + (w * a / q).powi(2)) / (re * re + (w / (a * q)).powi(2))).log10();
            let got = band.response_db(48_000.0, freq);
            // matched design is exact at dc, f0 and nyquist, within 0.4 dB between
            assert!((got - analog).abs() < 0.4, "{freq} Hz: {got:.2} vs analog {analog:.2}");
        }
    }

    #[test]
    fn processes_a_sine_at_the_curve_gain() {
        let config = users_proq_curve();
        let want = config.response_db(48_000.0, 120.0);
        let mut eq = ParametricEq::new(48_000.0, config);
        let mut peak: f32 = 0.0;
        for i in 0..48_000 {
            let x = (TAU * 120.0 * i as f64 / 48_000.0).sin() as f32 * 0.1;
            let (l, _) = eq.process_frame(x, x);
            if i > 24_000 {
                peak = peak.max(l.abs());
            }
        }
        let got = 20.0 * (f64::from(peak) / 0.1).log10();
        assert!((got - want).abs() < 0.05, "{got:.3} vs {want:.3}");
    }

    #[test]
    fn removing_bands_never_produces_non_finite_output() {
        let mut eq = ParametricEq::new(48_000.0, users_proq_curve());
        let (mut l, mut r) = (vec![0.25_f32; 512], vec![-0.25_f32; 512]);
        eq.process_stereo(&mut l, &mut r);
        eq.set_config(ParametricEqConfig { enabled: true, bands: vec![bell(1000.0, 3.0, 1.0)] });
        for _ in 0..50 {
            eq.process_stereo(&mut l, &mut r);
        }
        assert!(l.iter().chain(&r).all(|v| v.is_finite()));
        assert_eq!(eq.active, 1);
    }

    #[test]
    fn effects_run_in_the_picked_order() {
        let tone: Vec<_> = (0..9600).map(|i| [0.5 * (i as f32 * 0.05).sin(); 2]).collect();
        let level = |order| {
            let mut chain = BuiltinEffectChain::new(
                48_000.0,
                BuiltinEffectConfig {
                    order,
                    // quiet enough after the eq that the gate shuts, loud enough before it
                    shape: ParametricEqConfig { enabled: true, bands: vec![bell(380.0, -24.0, 0.3)] },
                    noise_gate: NoiseGateConfig {
                        enabled: true,
                        open_threshold_db: -20.0,
                        ..Default::default()
                    },
                    ..Default::default()
                },
            );
            let mut frames = tone.clone();
            chain.process_frames(&mut frames);
            frames[4800..].iter().fold(0.0_f32, |peak, f| peak.max(f[0].abs()))
        };
        use BuiltinKind::{Even, Gate, Shape};
        assert!(level([Gate, Shape, Even]) > 0.01);
        assert!(level([Shape, Gate, Even]) < 0.001);
    }

    #[test]
    fn a_broken_order_falls_back_and_only_keeps_the_rest_off() {
        let mut config = BuiltinEffectConfig { order: [BuiltinKind::Gate; 3], ..Default::default() };
        config.noise_gate.enabled = true;
        config.compressor.enabled = true;
        assert_eq!(config.sanitize().order, BuiltinKind::ALL);
        let lead = config.only(&[BuiltinKind::Gate]);
        assert!(lead.enabled(BuiltinKind::Gate) && !lead.enabled(BuiltinKind::Even));
    }
}
