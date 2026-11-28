//! The listen ClipLib does once per clip (main/audio-analysis.js, `analysis_v1`): a level envelope
//! per audio stream and the integrated loudness of what its player mixes by default. ClipLib gets
//! it by decoding every track of the finished mp4 with ffmpeg, ~2.5 s of cpu for a 60 s five-track
//! clip at launch. Here it comes from the wav sidecars the save already wrote, ~0.05 s, and the
//! sidecar lands before the clip is announced so ClipLib finds it and decodes nothing.
//!
//! Matches what ClipLib's ffmpeg graph measures: mono is (L+R)*0.707 like swresample's downmix,
//! 100 ms windows, peak and rms in dBFS at 0.1 dB, floor -90; loudness is BS.1770 integrated with
//! the sample peak, on the Mix stream when the clip has one, else the lone track or the sum.

use anyhow::{bail, Context, Result};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

const VERSION: u32 = 1;
const DIR: &str = "analysis_v1";
const RATE: u32 = 10;
const SILENCE_DB: f64 = -90.0;

/// one wav sidecar as the mux sees it
pub struct TrackInput<'a> {
    pub wav: &'a Path,
    /// adelay the mux bakes in front of the track
    pub offset_secs: f64,
}

struct Pcm {
    rate: u32,
    channels: usize,
    /// interleaved, delay already in front as silence
    samples: Vec<f32>,
}

impl Pcm {
    fn frames(&self) -> usize {
        self.samples.len() / self.channels.max(1)
    }
}

/// the sidecar's json minus the stat of the mp4, which only exists after the mux
pub struct Analysis {
    tracks: Vec<serde_json::Value>,
    loudness: serde_json::Value,
}

fn read_wav(path: &Path, offset_secs: f64) -> Result<Pcm> {
    let bytes = std::fs::read(path).with_context(|| format!("read {}", path.display()))?;
    if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        bail!("not a wav: {}", path.display());
    }
    let u16_at = |p: usize| u16::from_le_bytes([bytes[p], bytes[p + 1]]);
    let u32_at = |p: usize| u32::from_le_bytes([bytes[p], bytes[p + 1], bytes[p + 2], bytes[p + 3]]);
    // pipeline::write_wav writes fmt then data, other writers add chunks and the extensible fmt
    let (mut fmt, mut data) = (None, None);
    let mut p = 12;
    while p + 8 <= bytes.len() {
        let size = u32_at(p + 4) as usize;
        let body = p + 8;
        let end = (body + size).min(bytes.len());
        match &bytes[p..p + 4] {
            b"fmt " if size >= 16 => fmt = Some(body),
            b"data" => data = Some(&bytes[body..end]),
            _ => {}
        }
        p = body + size + (size & 1);
    }
    let (Some(f), Some(data)) = (fmt, data) else {
        bail!("wav without fmt or data: {}", path.display());
    };
    let mut format = u16_at(f);
    // WAVE_FORMAT_EXTENSIBLE keeps the real tag at the start of its subformat guid
    if format == 0xFFFE && u32_at(f - 4) >= 40 {
        format = u16_at(f + 24);
    }
    let channels = u16_at(f + 2) as usize;
    let rate = u32_at(f + 4);
    let bits = u16_at(f + 14);
    if channels == 0 || rate == 0 {
        bail!("wav without channels or rate");
    }
    let delay = ((offset_secs.max(0.0) * rate as f64).round() as usize) * channels;
    let mut samples = vec![0f32; delay];
    match (format, bits) {
        (3, 32) => samples.extend(data.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))),
        (1, 16) => samples.extend(data.chunks_exact(2).map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0)),
        (1, 24) => samples.extend(
            data.chunks_exact(3)
                .map(|c| (i32::from_le_bytes([0, c[0], c[1], c[2]]) >> 8) as f32 / 8_388_608.0),
        ),
        (1, 32) => samples.extend(
            data.chunks_exact(4)
                .map(|c| i32::from_le_bytes([c[0], c[1], c[2], c[3]]) as f32 / 2_147_483_648.0),
        ),
        _ => bail!("wav format {format} at {bits} bits"),
    }
    let whole = samples.len() - samples.len() % channels;
    samples.truncate(whole);
    Ok(Pcm { rate, channels, samples })
}

fn db(linear: f64) -> f64 {
    if linear <= 0.0 {
        return SILENCE_DB;
    }
    let v = (20.0 * linear.log10() * 10.0).round() / 10.0;
    v.max(SILENCE_DB)
}

fn envelope(pcm: &Pcm) -> (Vec<f64>, Vec<f64>) {
    let win = (pcm.rate / RATE).max(1) as usize;
    let frames = pcm.frames();
    let windows = frames.div_ceil(win);
    let ch = pcm.channels;
    // swresample's stereo to mono: each side at -3 dB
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

/// integrated loudness (LUFS) and sample peak (dBFS) of interleaved pcm
fn loudness(pcm: &Pcm) -> (Option<f64>, Option<f64>) {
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

/// amix normalize=0 of the delayed tracks: a plain sum, as long as the longest
fn sum(tracks: &[Pcm]) -> Option<Pcm> {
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

/// None when the tracks don't sum cleanly (mixed rates or layouts): ClipLib then runs its own listen
pub fn analyze(inputs: &[TrackInput<'_>], with_mix: bool) -> Result<Option<Analysis>> {
    let pcms = inputs
        .iter()
        .map(|t| read_wav(t.wav, t.offset_secs))
        .collect::<Result<Vec<_>>>()?;
    let mix = if with_mix && pcms.len() >= 2 {
        match sum(&pcms) {
            Some(m) => Some(m),
            None => return Ok(None),
        }
    } else {
        None
    };
    // stream 0 is the video, then the mix, then each source, the order the mux maps them in
    let mut streams: Vec<&Pcm> = Vec::new();
    if let Some(m) = mix.as_ref() {
        streams.push(m);
    }
    streams.extend(pcms.iter());
    let tracks = streams
        .iter()
        .enumerate()
        .map(|(ordinal, pcm)| {
            let (peak, rms) = envelope(pcm);
            serde_json::json!({ "ordinal": ordinal, "streamIndex": ordinal + 1, "peak": peak, "rms": rms })
        })
        .collect();
    let loudness = if let Some(m) = mix.as_ref() {
        let (lufs, peak) = loudness(m);
        serde_json::json!({ "lufs": lufs, "peak": peak, "mode": "mix" })
    } else if pcms.len() == 1 {
        let (lufs, peak) = loudness(&pcms[0]);
        serde_json::json!({ "lufs": lufs, "peak": peak, "mode": "single" })
    } else if pcms.is_empty() {
        serde_json::json!({ "lufs": null, "peak": null, "mode": "none" })
    } else {
        match sum(&pcms) {
            Some(s) => {
                let (lufs, peak) = loudness(&s);
                serde_json::json!({ "lufs": lufs, "peak": peak, "mode": "sum" })
            }
            None => return Ok(None),
        }
    };
    Ok(Some(Analysis { tracks, loudness }))
}

/// ClipLib's sidecar path: `.clip_metadata` beside the clip, like the .gameinfo
fn sidecar_path(mp4: &Path) -> Option<PathBuf> {
    let dir = mp4.parent()?;
    let name = mp4.file_name()?.to_string_lossy().into_owned();
    Some(dir.join(".clip_metadata").join(DIR).join(format!("{name}.json")))
}

/// writes the sidecar for the finished mp4. mtimeMs is built the way node builds it, seconds * 1e3
/// plus nanoseconds / 1e6, since ClipLib compares it to its own stat
pub fn write(mp4: &Path, analysis: Analysis) -> Result<PathBuf> {
    let meta = std::fs::metadata(mp4).with_context(|| format!("stat {}", mp4.display()))?;
    let since = meta.modified()?.duration_since(UNIX_EPOCH)?;
    let mtime_ms = since.as_secs() as f64 * 1e3 + since.subsec_nanos() as f64 / 1e6;
    let entry = serde_json::json!({
        "v": VERSION,
        "mtimeMs": mtime_ms,
        "size": meta.len(),
        "rate": RATE,
        "tracks": analysis.tracks,
        "loudness": analysis.loudness,
        "by": "recorder",
    });
    let path = sidecar_path(mp4).context("clip path has no parent")?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    }
    // tmp then rename, like ClipLib's own writer, so a half file is never read
    let tmp = path.with_extension("json.tmp");
    {
        let mut f = std::fs::File::create(&tmp).with_context(|| format!("create {}", tmp.display()))?;
        f.write_all(serde_json::to_string(&entry)?.as_bytes())?;
    }
    std::fs::rename(&tmp, &path).with_context(|| format!("rename to {}", path.display()))?;
    Ok(path)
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
