//! a recorder clip straight to mp4: video frames from memory, each wav sidecar (and the mix
//! of them) through the windows aac encoder on its own thread, one pass write

use crate::{aac, av1, demux, h264, mp4, wav};
use anyhow::{bail, Context, Result};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::time::Instant;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VideoCodec {
    H264,
    Av1,
}

pub struct Frame<'a> {
    pub data: &'a [u8],
    pub key: bool,
}

pub struct ClipVideo<'a> {
    pub codec: VideoCodec,
    /// NVENC's sequence params: annex b sps/pps, or the av1 sequence header obu
    pub header: &'a [u8],
    pub frames: Vec<Frame<'a>>,
    pub fps: f64,
}

pub struct ClipAudio<'a> {
    pub wav: &'a Path,
    pub title: &'a str,
    pub bitrate_bps: u32,
    /// start relative to the first video frame, written as leading silence
    pub offset_secs: f64,
}

#[derive(Debug, Default)]
pub struct WriteStats {
    pub audio_streams: usize,
    pub aac_bitrate_bps: u32,
    pub encode_ms: u64,
    pub write_ms: u64,
    pub bytes: u64,
}

/// input this writer does not take (odd sample rate, a mix of different formats); the
/// caller goes to ffmpeg for these
#[derive(Debug)]
pub struct Unsupported(pub String);

impl std::fmt::Display for Unsupported {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "native mux does not take this clip: {}", self.0)
    }
}

impl std::error::Error for Unsupported {}

/// the mp4 read back from disk does not match what was planned. a bug in this writer, the
/// caller muxes the clip again through ffmpeg and counts it against the experiment
#[derive(Debug)]
pub struct VerifyFailed(pub String);

impl std::fmt::Display for VerifyFailed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "native mux wrote a bad mp4: {}", self.0)
    }
}

impl std::error::Error for VerifyFailed {}

/// in every native mp4 so clips from a writer version found broken later can be told apart.
/// bump the number with any change to what gets written
pub const ENCODER_TAG: &str = "setsu native mux 1";

const MIX_TITLE: &str = "Mix";
/// share of the progress bar the audio encode covers, the write is the rest
const ENCODE_SHARE: f32 = 0.4;
const READ_FRAMES: usize = 4096;

pub fn write_clip(
    video: &ClipVideo,
    audio: &[ClipAudio],
    include_mix: bool,
    out: &Path,
    progress: Option<&(dyn Fn(f32) + Sync)>,
) -> Result<WriteStats> {
    if video.frames.is_empty() {
        bail!("no video frames");
    }
    if !(video.fps > 0.0) {
        bail!("bad fps {}", video.fps);
    }
    let progress = Progress { f: progress, last: AtomicU32::new(0) };

    // the adelay ms rounding the ffmpeg path used, so both put the audio at the same spot
    let delays: Vec<u64> = audio.iter().map(|a| (a.offset_secs.max(0.0) * 1000.0).round() as u64).collect();
    let mut readers = Vec::with_capacity(audio.len());
    for (a, &ms) in audio.iter().zip(&delays) {
        let probe = wav::WavReader::open(a.wav, 0)?;
        if !aac::supported(probe.rate, probe.channels) {
            return Err(Unsupported(format!("{} Hz x {} channels", probe.rate, probe.channels)).into());
        }
        let delay = (ms as f64 * probe.rate as f64 / 1000.0).round() as u64;
        readers.push(wav::WavReader::open(a.wav, delay)?);
    }
    let do_mix = include_mix && audio.len() >= 2;
    if do_mix && readers.iter().any(|r| (r.rate, r.channels) != (readers[0].rate, readers[0].channels)) {
        return Err(Unsupported("mix of tracks with different rates or layouts".into()).into());
    }

    struct Job<'a> {
        title: &'a str,
        bitrate_bps: u32,
        sources: Vec<wav::WavReader>,
    }
    let mut jobs = Vec::new();
    if do_mix {
        let mut sources = Vec::new();
        for (a, &ms) in audio.iter().zip(&delays) {
            let rate = readers[0].rate as f64;
            sources.push(wav::WavReader::open(a.wav, (ms as f64 * rate / 1000.0).round() as u64)?);
        }
        jobs.push(Job { title: MIX_TITLE, bitrate_bps: audio[0].bitrate_bps, sources });
    }
    for (a, r) in audio.iter().zip(readers) {
        jobs.push(Job { title: a.title, bitrate_bps: a.bitrate_bps, sources: vec![r] });
    }
    let total_frames: u64 = jobs
        .iter()
        .map(|j| j.sources.iter().map(|s| s.frames_left()).max().unwrap_or(0))
        .sum::<u64>()
        .max(1);
    let encoded = AtomicU64::new(0);

    let started = Instant::now();
    let (video_track, encodes) = std::thread::scope(|s| {
        let handles: Vec<_> = jobs
            .into_iter()
            .map(|job| {
                let (encoded, progress) = (&encoded, &progress);
                s.spawn(move || {
                    encode(job.sources, job.bitrate_bps, |n| {
                        let done = encoded.fetch_add(n, Ordering::Relaxed) + n;
                        progress.report(ENCODE_SHARE * done as f32 / total_frames as f32);
                    })
                    .map(|enc| (job.title, enc))
                })
            })
            .collect();
        let v = VideoSamples::new(video);
        let encodes: Vec<Result<(&str, Encoded)>> = handles
            .into_iter()
            .map(|h| h.join().unwrap_or_else(|_| Err(anyhow::anyhow!("aac encode thread panicked"))))
            .collect();
        (v, encodes)
    });
    let mut video_samples = video_track?;
    let mut encoded_tracks = Vec::with_capacity(encodes.len());
    for e in encodes {
        encoded_tracks.push(e?);
    }
    let encode_ms = started.elapsed().as_millis() as u64;

    let mut tracks = Vec::with_capacity(1 + encoded_tracks.len());
    let timescale = ((video.fps * 1000.0).round() as u32).max(1);
    let all_key = video.frames.iter().all(|f| f.key);
    tracks.push(mp4::Track {
        codec: video_samples.codec.take().context("video codec config")?,
        timescale,
        delta: 1000,
        sizes: std::mem::take(&mut video_samples.sizes),
        sync: (!all_key).then(|| {
            video.frames.iter().enumerate().filter(|(_, f)| f.key).map(|(i, _)| i as u32 + 1).collect()
        }),
        name: None,
        enabled: true,
        alternate_group: 0,
    });
    for (i, (title, enc)) in encoded_tracks.iter().enumerate() {
        tracks.push(mp4::Track {
            codec: mp4::Codec::Aac {
                asc: enc.asc.clone(),
                rate: enc.rate,
                channels: enc.channels,
                bitrate_bps: enc.bitrate_bps,
            },
            timescale: enc.rate,
            delta: aac::FRAME,
            sizes: enc.frames.sizes.clone(),
            sync: None,
            name: Some(title.to_string()),
            // players pick the first enabled audio track, the mix when there is one
            enabled: i == 0,
            alternate_group: 1,
        });
    }

    let write_started = Instant::now();
    let plan = mp4::plan(&tracks, ENCODER_TAG);
    let audio_offsets: Vec<Vec<usize>> = encoded_tracks
        .iter()
        .map(|(_, e)| {
            let mut at = 0usize;
            let mut v = Vec::with_capacity(e.frames.sizes.len() + 1);
            v.push(0);
            for &s in &e.frames.sizes {
                at += s as usize;
                v.push(at);
            }
            v
        })
        .collect();
    let mut file = File::create(out).with_context(|| format!("create {}", out.display()))?;
    file.write_all(&plan.head).context("write mp4 header")?;
    let mut written = plan.head.len() as u64;
    let mut buf = Vec::with_capacity(8 << 20);
    for c in &plan.chunks {
        buf.clear();
        if c.track == 0 {
            for i in c.first..c.first + c.count {
                video_samples.write(video, i, &mut buf);
            }
        } else {
            let (_, enc) = &encoded_tracks[c.track - 1];
            let offs = &audio_offsets[c.track - 1];
            buf.extend_from_slice(&enc.frames.data[offs[c.first]..offs[c.first + c.count]]);
        }
        if written != c.offset {
            bail!("mp4 chunk at {written}, planned at {}", c.offset);
        }
        file.write_all(&buf).context("write mp4 samples")?;
        written += buf.len() as u64;
        progress.report(ENCODE_SHARE + (1.0 - ENCODE_SHARE) * written as f32 / plan.total_bytes as f32);
    }
    if written != plan.total_bytes {
        bail!("mp4 came out {written} bytes, planned {}", plan.total_bytes);
    }
    drop(file);
    verify(out, &tracks, &plan, |ti, i, buf| {
        if ti == 0 {
            video_samples.write(video, i, buf);
        } else {
            let offs = &audio_offsets[ti - 1];
            buf.extend_from_slice(&encoded_tracks[ti - 1].1.frames.data[offs[i]..offs[i + 1]]);
        }
    })?;
    progress.report(1.0);
    Ok(WriteStats {
        audio_streams: encoded_tracks.len(),
        aac_bitrate_bps: encoded_tracks.first().map_or(0, |(_, e)| e.bitrate_bps),
        encode_ms,
        write_ms: write_started.elapsed().as_millis() as u64,
        bytes: written,
    })
}

/// the file's own moov against the plan, every sample's offset, size and time, then the first
/// and last sample of each track byte for byte. a few ms on a 60 s clip
fn verify(out: &Path, tracks: &[mp4::Track], plan: &mp4::Plan, sample: impl Fn(usize, usize, &mut Vec<u8>)) -> Result<()> {
    let fail = |m: String| -> anyhow::Error { VerifyFailed(m).into() };
    let len = std::fs::metadata(out).map_err(|e| fail(format!("stat: {e}")))?.len();
    if len != plan.total_bytes {
        return Err(fail(format!("{len} bytes on disk, planned {}", plan.total_bytes)));
    }
    let movie = demux::read(out).map_err(|e| fail(format!("read back: {e:#}")))?;
    if movie.tracks.len() != tracks.len() {
        return Err(fail(format!("{} tracks, wrote {}", movie.tracks.len(), tracks.len())));
    }
    for (ti, (got, want)) in movie.tracks.iter().zip(tracks).enumerate() {
        let kind = if want.codec.is_video() { demux::Kind::Video } else { demux::Kind::Audio };
        if got.kind != kind || got.timescale != want.timescale || got.samples.len() != want.sizes.len() {
            return Err(fail(format!(
                "track {ti}: {:?} {} Hz {} samples, wrote {kind:?} {} Hz {}",
                got.kind,
                got.timescale,
                got.samples.len(),
                want.timescale,
                want.sizes.len()
            )));
        }
    }
    for c in &plan.chunks {
        let (got, want) = (&movie.tracks[c.track], &tracks[c.track]);
        let mut at = c.offset;
        for i in c.first..c.first + c.count {
            let s = got.samples[i];
            if s.offset != at || s.size != want.sizes[i] || s.dts != i as u64 * want.delta as u64 {
                return Err(fail(format!("track {} sample {i} at {} size {} dts {}", c.track, s.offset, s.size, s.dts)));
            }
            at += s.size as u64;
        }
    }
    let mut f = File::open(out).map_err(|e| fail(format!("open: {e}")))?;
    let (mut got, mut want) = (Vec::new(), Vec::new());
    for (ti, t) in movie.tracks.iter().enumerate() {
        let Some(last) = t.samples.len().checked_sub(1) else { continue };
        for i in if last == 0 { vec![0] } else { vec![0, last] } {
            let s = t.samples[i];
            got.resize(s.size as usize, 0);
            f.seek(SeekFrom::Start(s.offset))
                .and_then(|_| f.read_exact(&mut got))
                .map_err(|e| fail(format!("track {ti} sample {i}: {e}")))?;
            want.clear();
            sample(ti, i, &mut want);
            if got != want {
                return Err(fail(format!("track {ti} sample {i} bytes differ")));
            }
        }
    }
    Ok(())
}

struct Progress<'a> {
    f: Option<&'a (dyn Fn(f32) + Sync)>,
    /// highest fraction sent so far as f32 bits, encode threads report out of step
    last: AtomicU32,
}

impl Progress<'_> {
    fn report(&self, frac: f32) {
        let Some(f) = self.f else { return };
        let frac = frac.clamp(0.0, 1.0);
        let prev = f32::from_bits(self.last.load(Ordering::Relaxed));
        // whole percent steps only
        if frac < prev + 0.01 && frac < 1.0 || frac <= prev {
            return;
        }
        if self
            .last
            .compare_exchange(prev.to_bits(), frac.to_bits(), Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
        {
            f(frac);
        }
    }
}

struct Encoded {
    rate: u32,
    channels: u16,
    asc: Vec<u8>,
    bitrate_bps: u32,
    frames: aac::Frames,
}

/// one wav, or several summed at full gain like amix normalize=0 duration=longest
fn encode(mut sources: Vec<wav::WavReader>, bitrate_bps: u32, on_frames: impl Fn(u64)) -> Result<Encoded> {
    let (rate, channels) = (sources[0].rate, sources[0].channels);
    let _mf = aac::MfThread::enter()?;
    let mut enc = aac::AacEncoder::new(rate, channels, bitrate_bps)?;
    let ch = channels as usize;
    let mut frames = aac::Frames::default();
    let mut f32buf = Vec::with_capacity(READ_FRAMES * ch);
    let mut sum = vec![0f32; READ_FRAMES * ch];
    let mut pcm = Vec::with_capacity(READ_FRAMES * ch);
    loop {
        let mut got = 0;
        if let [one] = &mut sources[..] {
            f32buf.clear();
            got = fill(one, &mut f32buf, READ_FRAMES)?;
            pcm.clear();
            pcm.extend(f32buf.iter().map(|&x| wav::to_i16(x)));
        } else {
            sum.fill(0.0);
            for s in &mut sources {
                f32buf.clear();
                let n = fill(s, &mut f32buf, READ_FRAMES)?;
                got = got.max(n);
                for (acc, &x) in sum.iter_mut().zip(&f32buf) {
                    *acc += x;
                }
            }
            pcm.clear();
            pcm.extend(sum[..got * ch].iter().map(|&x| wav::to_i16(x)));
        }
        if got == 0 {
            break;
        }
        enc.push(&pcm, &mut frames)?;
        on_frames(got as u64);
    }
    enc.finish(&mut frames)?;
    Ok(Encoded { rate, channels, asc: enc.asc.clone(), bitrate_bps: enc.bitrate_bps, frames })
}

/// up to `n` frames; fewer only at the end of the track
fn fill(r: &mut wav::WavReader, out: &mut Vec<f32>, n: usize) -> Result<usize> {
    let mut got = 0;
    while got < n {
        let k = r.read(out, n - got)?;
        if k == 0 {
            break;
        }
        got += k;
    }
    Ok(got)
}

/// where each sample's bytes come from; ranges index the frame's own data
enum Piece {
    /// h264: 4 byte length, then the nal
    Nal(u32, u32),
    /// av1 obu that already has a size field, copied whole
    Sized(u32, u32),
    /// av1 obu without one: header with the size added, then the payload
    Unsized { header: (u32, u32), payload: (u32, u32) },
    /// the sequence header from NVENC's params, for key frames that came without one
    SeqHeader,
}

struct VideoSamples {
    codec: Option<mp4::Codec>,
    pieces: Vec<Piece>,
    /// pieces[ends[i - 1]..ends[i]] make sample i
    ends: Vec<u32>,
    sizes: Vec<u32>,
    seq_obu: Vec<u8>,
}

impl VideoSamples {
    fn new(v: &ClipVideo) -> Result<Self> {
        let mut pieces = Vec::new();
        let mut ends = Vec::with_capacity(v.frames.len());
        let mut sizes = Vec::with_capacity(v.frames.len());
        let mut seq_obu = Vec::new();
        let codec = match v.codec {
            VideoCodec::H264 => {
                let (sps, pps) = match h264::parameter_sets(v.header) {
                    (Some(s), Some(p)) => (s, p),
                    _ => match h264::parameter_sets(v.frames[0].data) {
                        (Some(s), Some(p)) => (s, p),
                        _ => bail!("no sps/pps in the encoder header or the first frame"),
                    },
                };
                let info = h264::parse_sps(sps)?;
                let mut ranges = Vec::new();
                for f in &v.frames {
                    h264::nal_ranges(f.data, &mut ranges);
                    let mut size = 0u32;
                    for &(s, e) in &ranges {
                        size += 4 + (e - s) as u32;
                        pieces.push(Piece::Nal(s as u32, e as u32));
                    }
                    ends.push(pieces.len() as u32);
                    sizes.push(size);
                }
                mp4::Codec::Avc { avcc: h264::avcc(&[sps], &[pps])?, width: info.width as u16, height: info.height as u16 }
            }
            VideoCodec::Av1 => {
                let (sh, obu) = match av1::find_seq_header(v.header)? {
                    Some(x) => x,
                    None => av1::find_seq_header(v.frames[0].data)?
                        .context("no av1 sequence header in the encoder header or the first frame")?,
                };
                seq_obu = obu;
                let mut hdr = Vec::new();
                for (i, f) in v.frames.iter().enumerate() {
                    let obus = av1::obus(f.data).with_context(|| format!("av1 frame {i}"))?;
                    let mut size = 0u32;
                    if f.key && !obus.iter().any(|o| o.kind == av1::OBU_SEQUENCE_HEADER) {
                        pieces.push(Piece::SeqHeader);
                        size += seq_obu.len() as u32;
                    }
                    for o in obus.iter().filter(|o| av1::keep_in_sample(o.kind)) {
                        if o.sized {
                            pieces.push(Piece::Sized(o.header.0 as u32, o.payload.1 as u32));
                            size += (o.payload.1 - o.header.0) as u32;
                        } else {
                            hdr.clear();
                            av1::sized_header(f.data, o, &mut hdr);
                            pieces.push(Piece::Unsized {
                                header: (o.header.0 as u32, o.header.1 as u32),
                                payload: (o.payload.0 as u32, o.payload.1 as u32),
                            });
                            size += (hdr.len() + o.payload.1 - o.payload.0) as u32;
                        }
                    }
                    ends.push(pieces.len() as u32);
                    sizes.push(size);
                }
                mp4::Codec::Av1 { av1c: av1::av1c(&sh, &seq_obu), width: sh.width as u16, height: sh.height as u16 }
            }
        };
        Ok(Self { codec: Some(codec), pieces, ends, sizes, seq_obu })
    }

    fn write(&self, v: &ClipVideo, i: usize, out: &mut Vec<u8>) {
        let data = v.frames[i].data;
        let from = if i == 0 { 0 } else { self.ends[i - 1] as usize };
        for p in &self.pieces[from..self.ends[i] as usize] {
            match *p {
                Piece::Nal(s, e) => {
                    out.extend((e - s).to_be_bytes());
                    out.extend_from_slice(&data[s as usize..e as usize]);
                }
                Piece::Sized(s, e) => out.extend_from_slice(&data[s as usize..e as usize]),
                Piece::Unsized { header, payload } => {
                    out.push(data[header.0 as usize] | 0x02);
                    out.extend_from_slice(&data[header.0 as usize + 1..header.1 as usize]);
                    av1::write_leb128((payload.1 - payload.0) as u64, out);
                    out.extend_from_slice(&data[payload.0 as usize..payload.1 as usize]);
                }
                Piece::SeqHeader => out.extend_from_slice(&self.seq_obu),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // h264_nvenc high 1080p, same as h264.rs
    const SPS: [u8; 36] = [
        0x67, 0x64, 0x00, 0x2a, 0xac, 0x2c, 0xa5, 0x01, 0xe0, 0x08, 0x9f, 0x97, 0x01, 0x10, 0x00, 0x00, 0x3e,
        0x80, 0x00, 0x1d, 0x4c, 0x0e, 0x00, 0x00, 0x03, 0x01, 0x6e, 0x36, 0x00, 0x00, 0x7a, 0x12, 0x0b, 0xbc,
        0xb8, 0x28,
    ];
    const PPS: [u8; 5] = [0x68, 0xeb, 0x8f, 0x2c, 0x00];

    #[test]
    fn read_back_catches_a_bad_write() {
        let mut header = vec![0, 0, 0, 1];
        header.extend(SPS);
        header.extend([0, 0, 0, 1]);
        header.extend(PPS);
        // slice payloads are never decoded here, only moved
        let frames: Vec<Vec<u8>> = (0..6u8)
            .map(|i| {
                let mut f = vec![0, 0, 0, 1, if i == 0 { 0x65 } else { 0x41 }];
                f.extend(std::iter::repeat(i + 1).take(200 + i as usize * 7));
                f
            })
            .collect();
        let v = ClipVideo {
            codec: VideoCodec::H264,
            header: &header,
            frames: frames.iter().enumerate().map(|(i, f)| Frame { data: f, key: i == 0 }).collect(),
            fps: 60.0,
        };
        let out = std::env::temp_dir().join(format!("clipdip-verify-{}.mp4", std::process::id()));
        write_clip(&v, &[], false, &out, None).unwrap();

        // the same tracks and plan write_clip used
        let mut vs = VideoSamples::new(&v).unwrap();
        let tracks = vec![mp4::Track {
            codec: vs.codec.take().unwrap(),
            timescale: 60000,
            delta: 1000,
            sizes: std::mem::take(&mut vs.sizes),
            sync: Some(vec![1]),
            name: None,
            enabled: true,
            alternate_group: 0,
        }];
        let plan = mp4::plan(&tracks, ENCODER_TAG);
        let check = || verify(&out, &tracks, &plan, |_, i, buf| vs.write(&v, i, buf));
        check().unwrap();

        // last byte of the file is the last video sample
        let mut bytes = std::fs::read(&out).unwrap();
        *bytes.last_mut().unwrap() ^= 0xff;
        std::fs::write(&out, &bytes).unwrap();
        let e = check().unwrap_err();
        assert!(e.is::<VerifyFailed>() && e.to_string().contains("bytes differ"), "{e:#}");

        bytes.truncate(bytes.len() - 10);
        std::fs::write(&out, &bytes).unwrap();
        let e = check().unwrap_err();
        assert!(e.is::<VerifyFailed>() && e.to_string().contains("bytes on disk"), "{e:#}");
        let _ = std::fs::remove_file(&out);
    }
}
