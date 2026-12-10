//! the numbers behind ClipLib's `analysis_v1` sidecar (main/audio-analysis.js): a level envelope
//! per stream and an integrated loudness. the recorder runs it on its wav sidecars at save, the
//! setsu-media helper on decoded aac for every other clip.
//!
//! matches what ClipLib's ffmpeg graph measures: mono is (L+R)*0.707 like swresample's downmix,
//! 100 ms windows, peak and rms in dBFS at 0.1 dB, floor -90; loudness is BS.1770 integrated with
//! the sample peak

pub const RATE: u32 = 10;
pub const SILENCE_DB: f64 = -90.0;

pub struct Pcm {
    pub rate: u32,
    pub channels: usize,
    /// interleaved
    pub samples: Vec<f32>,
}

impl Pcm {
    pub fn frames(&self) -> usize {
        self.samples.len() / self.channels.max(1)
    }

    /// swresample's downmix to mono: each side of a stereo pair at -3 dB
    pub fn mono(&self) -> Vec<f32> {
        let ch = self.channels.max(1);
        if ch == 1 {
            return self.samples.clone();
        }
        let gain = std::f32::consts::FRAC_1_SQRT_2;
        self.samples.chunks_exact(ch).map(|f| f.iter().sum::<f32>() * gain).collect()
    }

    /// amix's input format for a sum: mono goes to both sides at -3 dB, like swresample's upmix
    pub fn stereo(&self) -> Option<Pcm> {
        match self.channels {
            2 => Some(Pcm { rate: self.rate, channels: 2, samples: self.samples.clone() }),
            1 => {
                let g = std::f32::consts::FRAC_1_SQRT_2;
                Some(Pcm { rate: self.rate, channels: 2, samples: self.samples.iter().flat_map(|&s| [s * g, s * g]).collect() })
            }
            _ => None,
        }
    }
}

pub fn db(linear: f64) -> f64 {
    if linear <= 0.0 {
        return SILENCE_DB;
    }
    let v = (20.0 * linear.log10() * 10.0).round() / 10.0;
    v.max(SILENCE_DB)
}

/// peak and rms in dBFS per 100 ms window of the mono downmix
pub fn envelope(pcm: &Pcm) -> (Vec<f64>, Vec<f64>) {
    let win = (pcm.rate / RATE).max(1) as usize;
    let frames = pcm.frames();
    let windows = frames.div_ceil(win);
    let ch = pcm.channels;
    let gain = if ch == 1 { 1.0 } else { std::f64::consts::FRAC_1_SQRT_2 };
    let mut peak = Vec::with_capacity(windows);
    let mut rms = Vec::with_capacity(windows);
    for w in 0..windows {
        let start = w * win;
        let end = (start + win).min(frames);
        let mut max = 0f64;
        let mut sum = 0f64;
        for f in start..end {
            let frame = &pcm.samples[f * ch..f * ch + ch];
            let m = frame.iter().map(|&s| s as f64).sum::<f64>() * gain;
            let a = m.abs();
            if a > max {
                max = a;
            }
            sum += m * m;
        }
        peak.push(db(max));
        rms.push(db((sum / (end - start).max(1) as f64).sqrt()));
    }
    (peak, rms)
}

struct Biquad {
    b: [f64; 3],
    a: [f64; 2],
}

/// BS.1770 k-weighting for any rate, the coefficients libebur128 derives
fn k_weighting(rate: f64) -> (Biquad, Biquad) {
    let f0 = 1681.974_450_955_533;
    let g = 3.999_843_853_973_347;
    let q = 0.707_175_236_955_419_6;
    let k = (std::f64::consts::PI * f0 / rate).tan();
    let vh = 10f64.powf(g / 20.0);
    let vb = vh.powf(0.499_666_774_154_541_6);
    let a0 = 1.0 + k / q + k * k;
    let shelf = Biquad {
        b: [(vh + vb * k / q + k * k) / a0, 2.0 * (k * k - vh) / a0, (vh - vb * k / q + k * k) / a0],
        a: [2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0],
    };
    let f0 = 38.135_470_876_024_44;
    let q = 0.500_327_037_323_877_3;
    let k = (std::f64::consts::PI * f0 / rate).tan();
    let a0 = 1.0 + k / q + k * k;
    let high = Biquad {
        b: [1.0, -2.0, 1.0],
        a: [2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0],
    };
    (shelf, high)
}

/// integrated loudness (LUFS) and sample peak (dBFS) of mono or stereo pcm
pub fn loudness(pcm: &Pcm) -> (Option<f64>, Option<f64>) {
    let (shelf, high) = k_weighting(pcm.rate as f64);
    let ch = pcm.channels;
    let sub = (pcm.rate / 10).max(1) as usize;
    let frames = pcm.frames();
    let subs = frames / sub;
    // mean square per 100 ms, summed over channels at weight 1 (left, right, mono)
    let mut ms = vec![0f64; subs];
    let mut peak = 0f64;
    for c in 0..ch {
        let (mut x1, mut x2, mut y1, mut y2, mut z1, mut z2) = (0f64, 0f64, 0f64, 0f64, 0f64, 0f64);
        for (k, slot) in ms.iter_mut().enumerate() {
            let mut acc = 0f64;
            for f in k * sub..(k + 1) * sub {
                let x = pcm.samples[f * ch + c] as f64;
                if x.abs() > peak {
                    peak = x.abs();
                }
                let y = shelf.b[0] * x + shelf.b[1] * x1 + shelf.b[2] * x2 - shelf.a[0] * y1 - shelf.a[1] * y2;
                x2 = x1;
                x1 = x;
                let z = high.b[0] * y + high.b[1] * y1 + high.b[2] * y2 - high.a[0] * z1 - high.a[1] * z2;
                y2 = y1;
                y1 = y;
                z2 = z1;
                z1 = z;
                acc += z * z;
            }
            *slot += acc / sub as f64;
        }
        // the tail past the last whole 100 ms still counts for the peak
        for f in subs * sub..frames {
            let x = (pcm.samples[f * ch + c] as f64).abs();
            if x > peak {
                peak = x;
            }
        }
    }
    // 400 ms blocks, 75% overlap, absolute gate -70 then relative gate -10
    let blocks: Vec<f64> = ms.windows(4).map(|w| w.iter().sum::<f64>() / 4.0).collect();
    let lufs = |z: f64| -0.691 + 10.0 * z.log10();
    let gated: Vec<f64> = blocks.iter().copied().filter(|&z| z > 0.0 && lufs(z) > -70.0).collect();
    let integrated = if gated.is_empty() {
        // what ffmpeg's ebur128 prints for silence
        -70.0
    } else {
        let rel = lufs(gated.iter().sum::<f64>() / gated.len() as f64) - 10.0;
        let kept: Vec<f64> = gated.iter().copied().filter(|&z| lufs(z) > rel).collect();
        if kept.is_empty() {
            -70.0
        } else {
            lufs(kept.iter().sum::<f64>() / kept.len() as f64)
        }
    };
    let round1 = |v: f64| (v * 10.0).round() / 10.0;
    let peak_db = if peak > 0.0 { Some(round1(20.0 * peak.log10())) } else { None };
    (Some(round1(integrated)), peak_db)
}

/// amix normalize=0: a plain sum, as long as the longest. None on mixed rates or layouts
pub fn sum(tracks: &[&Pcm]) -> Option<Pcm> {
    let first = tracks.first()?;
    if tracks.iter().any(|t| t.rate != first.rate || t.channels != first.channels) {
        return None;
    }
    let len = tracks.iter().map(|t| t.samples.len()).max().unwrap_or(0);
    let mut samples = vec![0f32; len];
    for t in tracks {
        for (o, s) in samples.iter_mut().zip(&t.samples) {
            *o += *s;
        }
    }
    Some(Pcm { rate: first.rate, channels: first.channels, samples })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(rate: u32, secs: f64, amp: f32, channels: usize) -> Pcm {
        let n = (rate as f64 * secs) as usize;
        let mut samples = Vec::with_capacity(n * channels);
        for i in 0..n {
            let v = amp * (2.0 * std::f32::consts::PI * 1000.0 * i as f32 / rate as f32).sin();
            for _ in 0..channels {
                samples.push(v);
            }
        }
        Pcm { rate, channels, samples }
    }

    #[test]
    fn full_scale_1k_stereo_reads_about_zero_lufs() {
        // mean square 0.5 per channel, two channels sum to 1.0; k-weighting's ~+0.69 dB at 1 kHz
        // and the -0.691 offset cancel, so about 0 LUFS
        let (lufs, peak) = loudness(&tone(48000, 5.0, 1.0, 2));
        let lufs = lufs.unwrap();
        assert!((lufs - 0.0).abs() < 0.2, "{lufs}");
        assert!(peak.unwrap().abs() < 0.1);
    }

    #[test]
    fn silence_is_gated_out() {
        let (lufs, peak) = loudness(&Pcm { rate: 48000, channels: 2, samples: vec![0.0; 96000] });
        assert_eq!(lufs, Some(-70.0));
        assert_eq!(peak, None);
    }

    #[test]
    fn envelope_windows_and_floor() {
        let pcm = tone(48000, 1.05, 0.5, 2);
        let (peak, rms) = envelope(&pcm);
        // 1.05 s is ten whole windows and a partial one
        assert_eq!(peak.len(), 11);
        // (0.5 + 0.5) * 0.707 = 0.707 peak, about -3 dB
        assert!((peak[0] + 3.0).abs() < 0.2, "{}", peak[0]);
        assert!((rms[0] + 6.0).abs() < 0.2, "{}", rms[0]);
        let quiet = Pcm { rate: 48000, channels: 1, samples: vec![0.0; 4800] };
        assert_eq!(envelope(&quiet).0, vec![SILENCE_DB]);
    }
}
