//! aac-lc out of an mp4 into f32 pcm, priming skipped the way ffmpeg's mov demuxer does. anything symphonia can't take (he-aac, more than two channels, mp3, opus) is NotSupported
//! and the caller goes to ffmpeg

use crate::analysis::Pcm;
use crate::demux::{self, Kind, Track};
use anyhow::{Context, Result};
use std::path::Path;
use symphonia_codec_aac::AacDecoder;
use symphonia_core::audio::SampleBuffer;
use symphonia_core::codecs::{CodecParameters, Decoder, DecoderOptions, CODEC_TYPE_AAC};
use symphonia_core::formats::Packet;

#[derive(Debug)]
pub struct NotSupported(pub String);

impl std::fmt::Display for NotSupported {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "not supported natively: {}", self.0)
    }
}

impl std::error::Error for NotSupported {}

fn unsupported(msg: impl Into<String>) -> anyhow::Error {
    NotSupported(msg.into()).into()
}

/// one stream's audio and where its first sample sits on the file's timeline
pub struct Decoded {
    pub index: usize,
    pub pcm: Pcm,
    pub start_secs: f64,
}

const FRAME: u64 = 1024;
// aac frames overlap their neighbour, so a window starts decoding two frames early
const PREROLL_FRAMES: u64 = 2;

fn check(t: &Track) -> Result<()> {
    if t.kind != Kind::Audio {
        return Err(unsupported(format!("stream {} is not audio", t.index)));
    }
    if &t.fourcc != b"mp4a" || t.object_type != 0x40 || t.asc.len() < 2 {
        let fourcc = String::from_utf8_lossy(&t.fourcc).into_owned();
        return Err(unsupported(format!("stream {} is {fourcc} oti {:#x}", t.index, t.object_type)));
    }
    // audio object type 2 is lc; 5 and 29 are sbr and ps, which symphonia doesn't do
    let aot = t.asc[0] >> 3;
    if aot != 2 {
        return Err(unsupported(format!("stream {} aac object type {aot}", t.index)));
    }
    if t.timescale == 0 || t.sample_rate == 0 {
        return Err(unsupported(format!("stream {} without a timescale", t.index)));
    }
    Ok(())
}

/// windows' background mode lowers cpu and io priority together; per thread, new threads don't
/// inherit it
pub fn background_thread() {
    use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_MODE_BACKGROUND_BEGIN};
    // SAFETY: the pseudo handle of the calling thread, nothing to close
    unsafe {
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_MODE_BACKGROUND_BEGIN);
    }
}

/// decodes the given streams of `path`, all of them or the part around `window` (seconds on the
/// file timeline), one thread per stream. background jobs stay on the calling thread: the library
/// runs one per core in a backlog, a thread per track made that 40 threads on 8 cores
pub fn decode(path: &Path, streams: &[usize], window: Option<(f64, f64)>, background: bool) -> Result<Vec<Decoded>> {
    let movie = demux::read(path)?;
    let mut tracks = Vec::with_capacity(streams.len());
    for &s in streams {
        let t = movie.tracks.get(s).with_context(|| format!("no stream {s}"))?;
        check(t)?;
        tracks.push(t);
    }
    let ranges: Vec<(usize, usize)> = tracks.iter().map(|t| packet_range(t, window)).collect();
    let packets = demux::read_samples(path, &tracks, &ranges)?;
    if background {
        background_thread();
        return tracks.iter().zip(packets).zip(&ranges).map(|((t, p), &(from, _))| decode_track(t, &p, from)).collect();
    }
    std::thread::scope(|scope| {
        let jobs: Vec<_> = tracks
            .iter()
            .zip(packets)
            .zip(&ranges)
            .map(|((t, p), &(from, _))| {
                scope.spawn(move || {
                    if background {
                        background_thread();
                    }
                    decode_track(t, &p, from)
                })
            })
            .collect();
        jobs.into_iter().map(|j| j.join().map_err(|_| anyhow::anyhow!("decode thread panicked"))?).collect()
    })
}

/// ticks of the track timescale to samples
fn to_samples(t: &Track, ticks: u64) -> u64 {
    if t.timescale == t.sample_rate {
        ticks
    } else {
        (ticks as u128 * t.sample_rate as u128 / t.timescale as u128) as u64
    }
}

fn packet_range(t: &Track, window: Option<(f64, f64)>) -> (usize, usize) {
    let n = t.samples.len();
    let Some((start, end)) = window else {
        return (0, n);
    };
    let rate = t.sample_rate as f64;
    let skip = to_samples(t, t.skip) as f64;
    // seconds on the timeline to a position in the track's own samples, priming included
    let pos = |sec: f64| ((sec - t.delay_secs) * rate + skip).max(0.0) as u64;
    let lo = pos(start).saturating_sub(PREROLL_FRAMES * FRAME);
    let hi = pos(end) + FRAME;
    let from = t.samples.partition_point(|s| to_samples(t, s.dts) + FRAME <= lo);
    let to = t.samples.partition_point(|s| to_samples(t, s.dts) < hi);
    (from.min(n), to.clamp(from.min(n), n))
}

fn decode_track(t: &Track, packets: &[Vec<u8>], first: usize) -> Result<Decoded> {
    let mut params = CodecParameters::new();
    params.for_codec(CODEC_TYPE_AAC).with_sample_rate(t.sample_rate).with_extra_data(t.asc.clone().into_boxed_slice());
    let mut dec = AacDecoder::try_new(&params, &DecoderOptions::default())
        .map_err(|e| unsupported(format!("stream {}: {e}", t.index)))?;
    let mut samples: Vec<f32> = Vec::new();
    let mut channels = 0usize;
    let mut rate = 0u32;
    let mut buf: Option<SampleBuffer<f32>> = None;
    for (i, data) in packets.iter().enumerate() {
        let s = &t.samples[first + i];
        let packet = Packet::new_from_slice(0, s.dts, FRAME, data);
        let decoded = match dec.decode(&packet) {
            Ok(d) => d,
            // a damaged frame: ffmpeg logs and goes on, the gap stays as silence
            Err(symphonia_core::errors::Error::DecodeError(_)) => {
                samples.resize(samples.len() + FRAME as usize * channels.max(1), 0.0);
                continue;
            }
            Err(e) => return Err(anyhow::anyhow!("stream {} packet {}: {e}", t.index, first + i)),
        };
        let spec = *decoded.spec();
        channels = spec.channels.count();
        rate = spec.rate;
        let b = buf.get_or_insert_with(|| SampleBuffer::new(decoded.capacity() as u64, spec));
        if b.capacity() < decoded.capacity() {
            *b = SampleBuffer::new(decoded.capacity() as u64, spec);
        }
        b.copy_interleaved_ref(decoded);
        samples.extend_from_slice(b.samples());
    }
    if channels == 0 {
        channels = (t.channels as usize).clamp(1, 2);
        rate = t.sample_rate;
    }
    // where the decoded run starts in the track's samples, then drop the priming. the tail past the
    // edit stays: ffmpeg keeps it too, and the sidecars from both should line up
    let pos0 = packets.first().map_or(0, |_| to_samples(t, t.samples[first].dts));
    let skip = to_samples(t, t.skip);
    let drop = skip.saturating_sub(pos0) as usize;
    let drop = drop.min(samples.len() / channels) * channels;
    samples.drain(..drop);
    let kept_from = pos0.max(skip) - skip;
    Ok(Decoded {
        index: t.index,
        start_secs: t.delay_secs + kept_from as f64 / rate.max(1) as f64,
        pcm: Pcm { rate, channels, samples },
    })
}
