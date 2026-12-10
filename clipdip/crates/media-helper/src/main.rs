//! ClipLib's media helper (main/media-helper.js): one long lived process for the audio work the
//! library used to spawn ffmpeg for. Defender scans an exe on every start, so one start per
//! session instead of one per clip.
//!
//! json lines on stdin, one per job, answered on stdout in whatever order they finish:
//!   {"id":1,"op":"analyze","file":"..","streams":[1,2],"mix":1,"low":true}
//!   {"id":2,"op":"pcm","file":"..","streams":[{"index":1,"volume":1}],"rate":24000,"format":"s16"}
//! an answer is {"id":1,"ok":true,"result":{..}} and, when "bytes" is set, that many bytes of raw
//! pcm right after its newline. {"ok":false,"unsupported":true} means ffmpeg should do this one

use anyhow::{bail, Context, Result};
use clipdip_media::analysis::{self, Pcm};
use clipdip_media::decode::{self, Decoded, NotSupported};
use clipdip_media::resample::resample;
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};

#[derive(Deserialize)]
struct Job {
    id: Value,
    op: String,
    #[serde(default)]
    file: String,
    #[serde(default)]
    low: bool,
    #[serde(default)]
    streams: Vec<Value>,
    mix: Option<usize>,
    rate: Option<u32>,
    format: Option<String>,
    start: Option<f64>,
    dur: Option<f64>,
    out: Option<String>,
}

fn main() {
    let out = Arc::new(Mutex::new(std::io::stdout()));
    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let out = out.clone();
        std::thread::spawn(move || {
            let (head, bytes) = match serde_json::from_str::<Job>(&line) {
                Ok(job) => {
                    if job.low {
                        decode::background_thread();
                    }
                    let id = job.id.clone();
                    match run(&job) {
                        Ok((result, bytes)) => {
                            let mut head = json!({ "id": id, "ok": true, "result": result });
                            if let Some(b) = &bytes {
                                head["bytes"] = json!(b.len());
                            }
                            (head, bytes)
                        }
                        Err(e) => {
                            let unsupported = e.downcast_ref::<NotSupported>().is_some();
                            (json!({ "id": id, "ok": false, "unsupported": unsupported, "error": format!("{e:#}") }), None)
                        }
                    }
                }
                Err(e) => (json!({ "id": null, "ok": false, "error": format!("bad job: {e}") }), None),
            };
            let mut w = out.lock().unwrap_or_else(|p| p.into_inner());
            let _ = serde_json::to_writer(&mut *w, &head);
            let _ = w.write_all(b"\n");
            if let Some(b) = bytes {
                let _ = w.write_all(&b);
            }
            let _ = w.flush();
        });
    }
    // stdin closed: ClipLib quit or died, nothing left to answer to
    std::process::exit(0);
}

fn run(job: &Job) -> Result<(Value, Option<Vec<u8>>)> {
    match job.op.as_str() {
        "ping" => Ok((json!({ "version": env!("CARGO_PKG_VERSION") }), None)),
        "analyze" => analyze(job).map(|v| (v, None)),
        "pcm" => pcm(job),
        // ClipLib's __experiments.crash, a real abort so the strike path gets tested
        "crash" => std::process::abort(),
        other => bail!("unknown op {other}"),
    }
}

fn stream_indices(job: &Job) -> Result<Vec<usize>> {
    job.streams
        .iter()
        .map(|s| s.as_u64().or_else(|| s.get("index").and_then(Value::as_u64)).map(|v| v as usize).context("stream index"))
        .collect()
}

/// main/audio-analysis.js measure(): an envelope per stream and the loudness of the Mix stream,
/// the lone stream or the sum of all
fn analyze(job: &Job) -> Result<Value> {
    let streams = stream_indices(job)?;
    let decoded = decode::decode(Path::new(&job.file), &streams, None, job.low)?;
    let tracks: Vec<Value> = decoded
        .iter()
        .map(|d| {
            let (peak, rms) = analysis::envelope(&d.pcm);
            json!({ "streamIndex": d.index, "peak": peak, "rms": rms })
        })
        .collect();
    let mix = job.mix.and_then(|m| decoded.iter().find(|d| d.index == m));
    let (mode, (lufs, peak)) = if let Some(m) = mix {
        ("mix", analysis::loudness(&m.pcm))
    } else if decoded.len() == 1 {
        ("single", analysis::loudness(&decoded[0].pcm))
    } else if decoded.is_empty() {
        ("none", (None, None))
    } else {
        // the ffmpeg graph's aformat=sample_rates=48000:channel_layouts=stereo, then amix. tracks
        // that share a rate sum at it: ebur128 reads the same either way, and resampling five
        // 44.1 kHz tracks was most of a 1 s job
        let same_rate = decoded.iter().all(|d| d.pcm.rate == decoded[0].pcm.rate);
        let mut legs = Vec::with_capacity(decoded.len());
        for d in &decoded {
            let st = d.pcm.stereo().ok_or_else(|| NotSupported(format!("{} channels in a sum", d.pcm.channels)))?;
            legs.push(if same_rate || st.rate == 48000 { st } else { stereo_at(&st, 48000) });
        }
        let s = analysis::sum(&legs.iter().collect::<Vec<_>>()).context("sum")?;
        ("sum", analysis::loudness(&s))
    };
    Ok(json!({ "tracks": tracks, "loudness": { "lufs": lufs, "peak": peak, "mode": mode } }))
}

fn stereo_at(p: &Pcm, rate: u32) -> Pcm {
    let left: Vec<f32> = p.samples.iter().step_by(2).copied().collect();
    let right: Vec<f32> = p.samples.iter().skip(1).step_by(2).copied().collect();
    let (l, r) = (resample(&left, p.rate, rate), resample(&right, p.rate, rate));
    Pcm { rate, channels: 2, samples: l.iter().zip(&r).flat_map(|(a, b)| [*a, *b]).collect() }
}

/// mono pcm of the given streams at their volumes, summed, on the file's timeline: the scrub,
/// align and subtitle extracts of clip-media.js and subtitles.js
fn pcm(job: &Job) -> Result<(Value, Option<Vec<u8>>)> {
    let rate = job.rate.filter(|r| (1000..=192_000).contains(r)).context("rate")?;
    let streams = stream_indices(job)?;
    let volumes: Vec<f32> = job.streams.iter().map(|s| s.get("volume").and_then(Value::as_f64).unwrap_or(1.0).max(0.0) as f32).collect();
    let window = match (job.start, job.dur) {
        (Some(s), Some(d)) if d > 0.0 => Some((s.max(0.0), s.max(0.0) + d)),
        _ => None,
    };
    let decoded = decode::decode(Path::new(&job.file), &streams, window, job.low)?;
    let origin = window.map_or(0.0, |w| w.0);
    let mut mixed: Vec<f32> = Vec::new();
    for (d, vol) in decoded.iter().zip(&volumes) {
        let mono = mono_at(d, rate);
        let at = ((d.start_secs - origin) * rate as f64).round() as i64;
        // a stream that starts before the window is cut, one that starts later is padded
        let (src, dst) = if at < 0 { ((-at) as usize, 0usize) } else { (0usize, at as usize) };
        if src >= mono.len() {
            continue;
        }
        let part = &mono[src..];
        if mixed.len() < dst + part.len() {
            mixed.resize(dst + part.len(), 0.0);
        }
        for (o, s) in mixed[dst..].iter_mut().zip(part) {
            *o += s * vol;
        }
    }
    if let Some((s, e)) = window {
        mixed.truncate(((e - s) * rate as f64).round() as usize);
    }
    let format = job.format.as_deref().unwrap_or("f32");
    let bytes: Vec<u8> = match format {
        "f32" => mixed.iter().flat_map(|s| s.to_le_bytes()).collect(),
        "s16" => mixed.iter().flat_map(|s| ((s * 32768.0).round().clamp(-32768.0, 32767.0) as i16).to_le_bytes()).collect(),
        other => bail!("format {other}"),
    };
    let result = json!({ "rate": rate, "samples": mixed.len(), "format": format });
    if let Some(out) = &job.out {
        write_wav(Path::new(out), rate, format, &bytes)?;
        return Ok((result, None));
    }
    Ok((result, Some(bytes)))
}

fn mono_at(d: &Decoded, rate: u32) -> Vec<f32> {
    resample(&d.pcm.mono(), d.pcm.rate, rate)
}

fn write_wav(path: &Path, rate: u32, format: &str, data: &[u8]) -> Result<()> {
    let (tag, bits) = if format == "s16" { (1u16, 16u16) } else { (3u16, 32u16) };
    let block = bits / 8;
    let mut f = Vec::with_capacity(44 + data.len());
    f.extend_from_slice(b"RIFF");
    f.extend_from_slice(&(36 + data.len() as u32).to_le_bytes());
    f.extend_from_slice(b"WAVEfmt ");
    f.extend_from_slice(&16u32.to_le_bytes());
    f.extend_from_slice(&tag.to_le_bytes());
    f.extend_from_slice(&1u16.to_le_bytes());
    f.extend_from_slice(&rate.to_le_bytes());
    f.extend_from_slice(&(rate * block as u32).to_le_bytes());
    f.extend_from_slice(&block.to_le_bytes());
    f.extend_from_slice(&bits.to_le_bytes());
    f.extend_from_slice(b"data");
    f.extend_from_slice(&(data.len() as u32).to_le_bytes());
    f.extend_from_slice(data);
    std::fs::write(path, f).with_context(|| format!("write {}", path.display()))
}
