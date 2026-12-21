pub struct LowCut {
    rate: f64,
    pub hz80: bool,
    b0: f64,
    a1: f64,
    a2: f64,
    z1: f64,
    z2: f64,
}

impl LowCut {
    pub fn new(sample_rate: f64) -> Self {
        Self::at(sample_rate, false)
    }

    pub fn select(&mut self, hz80: bool) {
        if self.hz80 != hz80 {
            *self = Self::at(self.rate, hz80);
        }
    }

    pub fn at(sample_rate: f64, hz80: bool) -> Self {
        let frequency = if hz80 { 80. } else { 120. };
        let k = (std::f64::consts::PI * frequency / sample_rate).tan();
        let damping = std::f64::consts::SQRT_2 * k;
        let square = k * k;
        let b0 = 1.0 / (1.0 + damping + square);
        Self {
            rate: sample_rate,
            hz80,
            b0,
            a1: 2.0 * (square - 1.0) * b0,
            a2: (1.0 - damping + square) * b0,
            z1: 0.0,
            z2: 0.0,
        }
    }

    pub fn reset(&mut self) {
        self.z1 = 0.0;
        self.z2 = 0.0;
    }

    pub fn process(&mut self, input: f64) -> f64 {
        let input = if input.is_finite() { input } else { 0.0 };
        let output = self.b0 * input + self.z1;
        let z1 = -2.0 * self.b0 * input - self.a1 * output + self.z2;
        let z2 = self.b0 * input - self.a2 * output;
        self.z1 = if z1.is_finite() && z1.abs() >= 1e-24 { z1 } else { 0.0 };
        self.z2 = if z2.is_finite() && z2.abs() >= 1e-24 { z2 } else { 0.0 };
        if output.is_finite() { output } else { 0.0 }
    }
}

#[cfg(test)]
mod tests {
    use super::LowCut;

    #[test]
    fn attenuates_bass_and_preserves_a_voice_band_tone() {
        for rate in [48_000.0, 96_000.0] {
            let amplitude = |frequency: f64, hz80| {
                let mut filter = LowCut::at(rate, hz80);
                (0..rate as usize)
                    .map(|i| {
                        filter.process((std::f64::consts::TAU * frequency * i as f64 / rate).sin())
                    })
                    .skip(rate as usize / 2)
                    .map(f64::abs)
                    .fold(0.0, f64::max)
            };
            assert!(amplitude(30.0, false) < 0.07);
            assert!((amplitude(120.0, false) - std::f64::consts::FRAC_1_SQRT_2).abs() < 0.01);
            assert!(amplitude(1_000.0, false) > 0.99);
            assert!((amplitude(80.0, true) - std::f64::consts::FRAC_1_SQRT_2).abs() < 0.01);
        }
    }
}
