//! native mux against the ffmpeg path on a real clip. splits a clipdip mp4 back into the
//! frames and wavs a save would have (the Mix stream is skipped), then times both.
//!
//!   cargo run --release -p clipdip-muxer --example native_mux -- --clip <mp4> [--ffmpeg <exe>] [--runs 3]
//!
//! outputs land in %TEMP%\clipdip-native-mux\<clip stem>\ as native.mp4 and ffmpeg.mp4

use anyhow::{anyhow, bail, Context, Result};
use clipdip_media::{av1, h264};
use clipdip_muxer::{
    mux_native, mux_with_options, resolve_ffmpeg_path, AudioTrack, ClipVideo, Frame, MuxOptions, VideoBitstream,
    VideoCodec,
};
use std::path::PathBuf;
use std::process::Command;
use std::time::Instant;

fn main() -> Result<()> {
    let mut clip = None;
    let mut ffmpeg = None;
    let mut runs = 3usize;
    let mut offset = 0.008f64;
    let mut sources = usize::MAX;
    let mut mix = true;
    let mut native_only = false;
    let mut it = std::env::args().skip(1);
    while let Some(a) = it.next() {
        match a.as_str() {
            "--clip" => clip = it.next().map(PathBuf::from),
            "--ffmpeg" => ffmpeg = it.next().map(PathBuf::from),
            "--runs" => runs = it.next().and_then(|s| s.parse().ok()).unwrap_or(3).max(1),
            "--offset" => offset = it.next().and_then(|s| s.parse().ok()).unwrap_or(offset),
            "--sources" => sources = it.next().and_then(|s| s.parse().ok()).unwrap_or(sources),
            "--no-mix" => mix = false,
            "--native-only" => native_only = true,
            other => bail!("unknown arg {other}"),
        }
    }
    // RUST_LOG=info shows the encode and write split of each native run
    tracing_subscriber::fmt().with_env_filter(tracing_subscriber::EnvFilter::from_default_env()).init();
    let clip = clip.ok_or_else(|| anyhow!("--clip <mp4> is required"))?;
    let ffmpeg = ffmpeg.unwrap_or_else(|| resolve_ffmpeg_path(None));
    let ffprobe = ffmpeg.with_file_name(if cfg!(windows) { "ffprobe.exe" } else { "ffprobe" });
    let ffprobe = if ffprobe.is_file() { ffprobe } else { PathBuf::from("ffprobe") };

    let stem = clip.file_stem().context("clip name")?.to_string_lossy().into_owned();
    let dir = std::env::temp_dir().join("clipdip-native-mux").join(&stem);
    std::fs::create_dir_all(&dir)?;

    let probe = |args: &[&str]| -> Result<String> {
        let o = Command::new(&ffprobe).args(["-v", "error"]).args(args).arg(&clip).output()?;
        Ok(String::from_utf8_lossy(&o.stdout).trim().to_string())
    };
    let codec = probe(&["-select_streams", "v:0", "-show_entries", "stream=codec_name", "-of", "csv=p=0"])?;
    let rate = probe(&["-select_streams", "v:0", "-show_entries", "stream=avg_frame_rate", "-of", "csv=p=0"])?;
    let fps = match rate.split_once('/') {
        Some((n, d)) => n.parse::<f64>()? / d.parse::<f64>()?,
        None => rate.parse()?,
    };
    let titles: Vec<String> = probe(&["-select_streams", "a", "-show_entries", "stream_tags=handler_name", "-of", "csv=p=0"])?
        .lines()
        .map(|l| l.trim().to_string())
        .collect();
    // with a mix the first audio stream is it, the sources follow
    let first_source = if titles.len() >= 2 { 1 } else { 0 };
    println!("{stem}: {codec} at {fps:.3} fps, {} audio streams", titles.len());

    let (vcodec, bitstream, video_path) = match codec.as_str() {
        "av1" => (VideoCodec::Av1, VideoBitstream::Av1, dir.join("video.obu")),
        "h264" => (VideoCodec::H264, VideoBitstream::H264, dir.join("video.h264")),
        other => bail!("codec {other}"),
    };
    let mut wavs = Vec::new();
    for (i, title) in titles.iter().enumerate().skip(first_source) {
        wavs.push((dir.join(format!("track{i}.wav")), title.clone()));
    }
    if !video_path.exists() {
        let mut cmd = Command::new(&ffmpeg);
        cmd.args(["-v", "error", "-y", "-i"]).arg(&clip).args(["-map", "0:v:0", "-c", "copy"]);
        if vcodec == VideoCodec::H264 {
            // an aud in front of every access unit is what the split below keys on
            cmd.args(["-bsf:v", "h264_mp4toannexb,h264_metadata=aud=insert", "-f", "h264"]);
        } else {
            cmd.args(["-f", "obu"]);
        }
        run(cmd.arg(&video_path))?;
        for (i, (wav, _)) in wavs.iter().enumerate() {
            let mut cmd = Command::new(&ffmpeg);
            cmd.args(["-v", "error", "-y", "-i"]).arg(&clip);
            cmd.args(["-map", &format!("0:a:{}", i + first_source), "-c:a", "pcm_f32le"]);
            run(cmd.arg(wav))?;
        }
    }

    let raw = std::fs::read(&video_path)?;
    let (frames, header) = split(vcodec, &raw)?;
    let keys = frames.iter().filter(|f| f.key).count();
    println!("{} frames, {keys} key, header {} bytes, video {:.1} MB", frames.len(), header.len(), raw.len() as f64 / 1e6);
    let clip_video = ClipVideo {
        codec: vcodec,
        header: &header,
        frames: frames.iter().map(|f| Frame { data: &f.data, key: f.key }).collect(),
        fps,
    };
    let tracks: Vec<AudioTrack> = wavs
        .iter()
        .take(sources)
        .map(|(path, title)| AudioTrack { path: path.clone(), title: title.clone(), bitrate_bps: 192_000, offset_secs: offset })
        .collect();

    let native_out = dir.join("native.mp4");
    let ffmpeg_out = dir.join("ffmpeg.mp4");
    let sidecar = dir.join(format!("sidecar.{}", if vcodec == VideoCodec::Av1 { "obu" } else { "h264" }));
    let (mut native_ms, mut ffmpeg_ms, mut sidecar_ms) = (Vec::new(), Vec::new(), Vec::new());
    for r in 0..runs {
        let t = Instant::now();
        mux_native(&clip_video, &tracks, mix, &native_out, None)?;
        native_ms.push(t.elapsed().as_millis() as u64);
        if native_only {
            println!("run {r}: native {} ms", native_ms[r]);
            continue;
        }

        // what a save did before: write the raw video, then ffmpeg reads it back
        let t = Instant::now();
        std::fs::write(&sidecar, &raw)?;
        sidecar_ms.push(t.elapsed().as_millis() as u64);
        let t = Instant::now();
        mux_with_options(&ffmpeg, &sidecar, bitstream, fps, &tracks, mix, &ffmpeg_out, MuxOptions::default())?;
        ffmpeg_ms.push(t.elapsed().as_millis() as u64);
        println!("run {r}: native {} ms, ffmpeg {} ms (+{} ms sidecar)", native_ms[r], ffmpeg_ms[r], sidecar_ms[r]);
    }
    let _ = std::fs::remove_file(&sidecar);
    let med = |v: &mut Vec<u64>| {
        v.sort();
        v.get(v.len() / 2).copied().unwrap_or(0)
    };
    println!(
        "median: native {} ms, ffmpeg {} ms + {} ms sidecar",
        med(&mut native_ms),
        med(&mut ffmpeg_ms),
        med(&mut sidecar_ms)
    );
    println!("{}\n{}", native_out.display(), ffmpeg_out.display());
    Ok(())
}

fn run(cmd: &mut Command) -> Result<()> {
    let o = cmd.output()?;
    if !o.status.success() {
        bail!("{:?} failed: {}", cmd, String::from_utf8_lossy(&o.stderr));
    }
    Ok(())
}

struct OwnedFrame {
    data: Vec<u8>,
    key: bool,
}

/// frames as NVENC hands them out, plus its sequence params
fn split(codec: VideoCodec, raw: &[u8]) -> Result<(Vec<OwnedFrame>, Vec<u8>)> {
    let mut frames = Vec::new();
    match codec {
        VideoCodec::Av1 => {
            let (sh, obu) = av1::find_seq_header(raw)?.context("no sequence header")?;
            let mut start = 0;
            let obus = av1::obus(raw)?;
            for i in 0..obus.len() {
                let end = obus.get(i + 1).map_or(raw.len(), |n| n.header.0);
                if obus.get(i + 1).is_none_or(|n| n.kind == av1::OBU_TEMPORAL_DELIMITER) {
                    let tu = &raw[start..end];
                    frames.push(OwnedFrame { data: tu.to_vec(), key: av1::is_key_frame(tu, sh.reduced_still_picture_header) });
                    start = end;
                }
            }
            Ok((frames, obu))
        }
        VideoCodec::H264 => {
            let mut ranges = Vec::new();
            h264::nal_ranges(raw, &mut ranges);
            let mut cur: Option<OwnedFrame> = None;
            for &(s, e) in &ranges {
                let nal = &raw[s..e];
                let kind = h264::nal_type(nal);
                if kind == 9 {
                    frames.extend(cur.take());
                    cur = Some(OwnedFrame { data: Vec::new(), key: false });
                    continue;
                }
                let f = cur.get_or_insert(OwnedFrame { data: Vec::new(), key: false });
                f.data.extend([0, 0, 0, 1]);
                f.data.extend_from_slice(nal);
                f.key |= kind == h264::NAL_IDR;
            }
            frames.extend(cur.take());
            let (Some(sps), Some(pps)) = h264::parameter_sets(&frames[0].data) else {
                bail!("no sps/pps in the first frame");
            };
            let header = [&[0, 0, 0, 1][..], sps, &[0, 0, 0, 1], pps].concat();
            Ok((frames, header))
        }
    }
}
