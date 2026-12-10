//! mono sample rate conversion for the helper's pcm: kaiser windowed sinc, a table of 512 phases.
//! ~90 dB down in the stopband, plenty for a waveform, scrubbing and whisper

const PHASES: usize = 512;
// zero crossings each side at the lower of the two rates
const HALF: usize = 16;
const BETA: f64 = 8.6;

fn bessel_i0(x: f64) -> f64 {
    let mut sum = 1.0;
    let mut term = 1.0;
    let q = x * x / 4.0;
    for k in 1..50 {
        term *= q / (k * k) as f64;
        sum += term;
        if term < sum * 1e-12 {
            break;
        }
    }
    sum
}

pub fn resample(input: &[f32], from: u32, to: u32) -> Vec<f32> {
    if from == to || input.is_empty() {
        return input.to_vec();
    }
    let ratio = to as f64 / from as f64;
    // cutoff a little under the lower nyquist, taps measured in input samples
    let cutoff = ratio.min(1.0) * 0.94;
    let half = ((HALF as f64) / ratio.min(1.0)).ceil() as usize;
    let taps = 2 * half;
    let norm = bessel_i0(BETA);
    // table[phase][k]: weight of input sample (floor(t) - half + 1 + k) at fraction phase/PHASES
    let mut table = vec![0f32; (PHASES + 1) * taps];
    for ph in 0..=PHASES {
        let frac = ph as f64 / PHASES as f64;
        let row = &mut table[ph * taps..(ph + 1) * taps];
        for (k, w) in row.iter_mut().enumerate() {
            let x = (k as f64 - half as f64 + 1.0) - frac;
            let r = x / half as f64;
            if r.abs() > 1.0 {
                continue;
            }
            // lowpass at cutoff with unity gain at dc
            let sinc = if x == 0.0 { cutoff } else { (std::f64::consts::PI * cutoff * x).sin() / (std::f64::consts::PI * x) };
            *w = (sinc * bessel_i0(BETA * (1.0 - r * r).sqrt()) / norm) as f32;
        }
    }
    let out_len = ((input.len() as f64) * ratio).round() as usize;
    let mut out = Vec::with_capacity(out_len);
    let step = from as f64 / to as f64;
    for n in 0..out_len {
        let t = n as f64 * step;
        let base = t.floor() as isize;
        let ph = (((t - base as f64) * PHASES as f64).round() as usize).min(PHASES);
        let row = &table[ph * taps..(ph + 1) * taps];
        let first = base - half as isize + 1;
        let mut acc = 0f32;
        if first >= 0 && (first as usize + taps) <= input.len() {
            let src = &input[first as usize..first as usize + taps];
            for (a, b) in src.iter().zip(row) {
                acc += a * b;
            }
        } else {
            for (k, w) in row.iter().enumerate() {
                let i = first + k as isize;
                if i >= 0 && (i as usize) < input.len() {
                    acc += input[i as usize] * w;
                }
            }
        }
        out.push(acc);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(rate: u32, hz: f64, secs: f64) -> Vec<f32> {
        (0..(rate as f64 * secs) as usize).map(|i| (2.0 * std::f64::consts::PI * hz * i as f64 / rate as f64).sin() as f32 * 0.5).collect()
    }

    fn rms(v: &[f32]) -> f64 {
        (v.iter().map(|&x| (x as f64).powi(2)).sum::<f64>() / v.len() as f64).sqrt()
    }

    #[test]
    fn passband_keeps_level() {
        for (from, to) in [(48000, 8000), (48000, 24000), (44100, 16000), (16000, 48000)] {
            let out = resample(&sine(from, 1000.0, 1.0), from, to);
            assert_eq!(out.len(), to as usize);
            let mid = &out[out.len() / 4..out.len() * 3 / 4];
            let got = rms(mid);
            assert!((got - 0.5 / 2f64.sqrt()).abs() < 0.005, "{from}->{to}: {got}");
        }
    }

    #[test]
    fn stopband_is_gone() {
        // 6 kHz folds to 2 kHz at 8 kHz without a filter
        let out = resample(&sine(48000, 6000.0, 1.0), 48000, 8000);
        let mid = &out[out.len() / 4..out.len() * 3 / 4];
        assert!(rms(mid) < 0.001, "{}", rms(mid));
    }
}
