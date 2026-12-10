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
use clipdip_media::analysis::{envelope, loudness, sum, Pcm, RATE};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

const VERSION: u32 = 1;
const DIR: &str = "analysis_v1";

/// one wav sidecar as the mux sees it
pub struct TrackInput<'a> {
    pub wav: &'a Path,
    /// adelay the mux bakes in front of the track
    pub offset_secs: f64,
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

/// None when the tracks don't sum cleanly (mixed rates or layouts): ClipLib then runs its own listen
pub fn analyze(inputs: &[TrackInput<'_>], with_mix: bool) -> Result<Option<Analysis>> {
    let pcms = inputs
        .iter()
        .map(|t| read_wav(t.wav, t.offset_secs))
        .collect::<Result<Vec<_>>>()?;
    let mix = if with_mix && pcms.len() >= 2 {
        match sum(&pcms.iter().collect::<Vec<_>>()) {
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
        match sum(&pcms.iter().collect::<Vec<_>>()) {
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
