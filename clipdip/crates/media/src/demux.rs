//! reads the sample tables of a plain (non fragmented) mp4, enough to pull aac packets out for
//! decoding. same box walk as ClipLib's player-legacy/mp4.js

use anyhow::{bail, Context, Result};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Audio,
    Video,
    Other,
}

#[derive(Debug, Clone, Copy)]
pub struct Sample {
    pub offset: u64,
    pub size: u32,
    /// decode time in track ticks
    pub dts: u64,
}

#[derive(Debug)]
pub struct Track {
    /// ffprobe's stream index: trak order
    pub index: usize,
    pub kind: Kind,
    pub fourcc: [u8; 4],
    /// esds object type indication, 0x40 for mpeg-4 audio
    pub object_type: u8,
    /// AudioSpecificConfig
    pub asc: Vec<u8>,
    pub channels: u16,
    pub sample_rate: u32,
    pub timescale: u32,
    pub samples: Vec<Sample>,
    /// leading empty edits, seconds
    pub delay_secs: f64,
    /// media time the first real edit starts at, track ticks (aac priming)
    pub skip: u64,
}

pub struct Movie {
    pub timescale: u32,
    pub tracks: Vec<Track>,
}

#[derive(Clone, Copy)]
struct Box {
    kind: [u8; 4],
    start: usize,
    end: usize,
}

fn u16_at(b: &[u8], p: usize) -> u16 {
    u16::from_be_bytes([b[p], b[p + 1]])
}

fn u32_at(b: &[u8], p: usize) -> u32 {
    u32::from_be_bytes(b[p..p + 4].try_into().unwrap())
}

fn u64_at(b: &[u8], p: usize) -> u64 {
    u64::from_be_bytes(b[p..p + 8].try_into().unwrap())
}

fn boxes(b: &[u8], start: usize, end: usize) -> Vec<Box> {
    let mut out = Vec::new();
    let mut p = start;
    while p + 8 <= end {
        let mut size = u32_at(b, p) as usize;
        let mut header = 8;
        if size == 1 {
            if p + 16 > end {
                break;
            }
            size = u64_at(b, p + 8) as usize;
            header = 16;
        } else if size == 0 {
            size = end - p;
        }
        if size < header || p + size > end {
            break;
        }
        out.push(Box { kind: b[p + 4..p + 8].try_into().unwrap(), start: p + header, end: p + size });
        p += size;
    }
    out
}

fn child(b: &[u8], parent: Box, path: &[&[u8; 4]]) -> Option<Box> {
    let mut cur = parent;
    for kind in path {
        cur = boxes(b, cur.start, cur.end).into_iter().find(|x| &x.kind == *kind)?;
    }
    Some(cur)
}

fn read_moov(f: &mut File) -> Result<Vec<u8>> {
    let len = f.metadata()?.len();
    let mut pos = 0u64;
    let mut head = [0u8; 16];
    while pos + 8 <= len {
        f.seek(SeekFrom::Start(pos))?;
        let n = (len - pos).min(16) as usize;
        f.read_exact(&mut head[..n])?;
        let mut size = u32::from_be_bytes(head[0..4].try_into().unwrap()) as u64;
        let mut header = 8u64;
        if size == 1 {
            size = u64::from_be_bytes(head[8..16].try_into().unwrap());
            header = 16;
        } else if size == 0 {
            size = len - pos;
        }
        if size < header {
            bail!("bad box at {pos}");
        }
        if &head[4..8] == b"moov" {
            if size > 256 << 20 {
                bail!("moov of {size} bytes");
            }
            let mut buf = vec![0u8; size as usize];
            f.seek(SeekFrom::Start(pos))?;
            f.read_exact(&mut buf)?;
            // keep the box header out so offsets inside line up with a box starting at header
            buf.drain(..header as usize);
            return Ok(buf);
        }
        pos += size;
    }
    bail!("no moov box")
}

/// mpeg-4 descriptor: tag, then a length in up to four 7-bit groups
fn descriptor(b: &[u8], mut p: usize) -> Option<(u8, usize, usize)> {
    let tag = *b.get(p)?;
    p += 1;
    let mut len = 0usize;
    for _ in 0..4 {
        let x = *b.get(p)?;
        p += 1;
        len = (len << 7) | (x & 0x7f) as usize;
        if x & 0x80 == 0 {
            break;
        }
    }
    Some((tag, p, p + len))
}

/// object type and AudioSpecificConfig out of an esds box
fn esds(b: &[u8], e: Box) -> Option<(u8, Vec<u8>)> {
    let (tag, start, _) = descriptor(b, e.start + 4)?;
    if tag != 0x03 {
        return None;
    }
    let mut p = start + 2;
    let flags = *b.get(p)?;
    p += 1;
    if flags & 0x80 != 0 {
        p += 2;
    }
    if flags & 0x40 != 0 {
        p += 1 + *b.get(p)? as usize;
    }
    if flags & 0x20 != 0 {
        p += 2;
    }
    let (tag, dc_start, dc_end) = descriptor(b, p)?;
    if tag != 0x04 {
        return None;
    }
    let oti = *b.get(dc_start)?;
    let asc = match descriptor(b, dc_start + 13) {
        Some((0x05, s, e)) if e <= dc_end && e <= b.len() => b[s..e].to_vec(),
        _ => Vec::new(),
    };
    Some((oti, asc))
}

fn parse_track(b: &[u8], trak: Box, index: usize, movie_timescale: u32) -> Result<Track> {
    let hdlr = child(b, trak, &[b"mdia", b"hdlr"]);
    let kind = match hdlr.map(|h| &b[h.start + 8..h.start + 12]) {
        Some(b"soun") => Kind::Audio,
        Some(b"vide") => Kind::Video,
        _ => Kind::Other,
    };
    let mut t = Track {
        index,
        kind,
        fourcc: *b"    ",
        object_type: 0,
        asc: Vec::new(),
        channels: 0,
        sample_rate: 0,
        timescale: 0,
        samples: Vec::new(),
        delay_secs: 0.0,
        skip: 0,
    };
    let (Some(mdhd), Some(stbl)) = (child(b, trak, &[b"mdia", b"mdhd"]), child(b, trak, &[b"mdia", b"minf", b"stbl"])) else {
        return Ok(t);
    };
    t.timescale = if b[mdhd.start] == 1 { u32_at(b, mdhd.start + 20) } else { u32_at(b, mdhd.start + 12) };
    if let Some(entry) = child(b, stbl, &[b"stsd"]).and_then(|s| boxes(b, s.start + 8, s.end).into_iter().next()) {
        t.fourcc = entry.kind;
        if kind == Kind::Audio && entry.start + 28 <= entry.end {
            // sound sample entry: 28 bytes, quicktime v1 adds 16 and v2 adds 36
            let qt = u16_at(b, entry.start + 8);
            let extra = match qt {
                1 => 16,
                2 => 36,
                _ => 0,
            };
            t.channels = u16_at(b, entry.start + 16);
            t.sample_rate = u32_at(b, entry.start + 24) >> 16;
            if qt != 0 {
                // lpcm in .mov keeps rate and channels elsewhere
                t.fourcc = *b"qtv1";
            }
            if &entry.kind == b"mp4a" && entry.start + 28 + extra <= entry.end {
                let inner = Box { kind: *b"    ", start: entry.start + 28 + extra, end: entry.end };
                if let Some((oti, asc)) = child(b, inner, &[b"esds"]).and_then(|e| esds(b, e)) {
                    t.object_type = oti;
                    t.asc = asc;
                }
            }
        }
    }

    let stsz = child(b, stbl, &[b"stsz"]).context("no stsz")?;
    let stsc = child(b, stbl, &[b"stsc"]).context("no stsc")?;
    let stts = child(b, stbl, &[b"stts"]).context("no stts")?;
    let stco = child(b, stbl, &[b"stco"]);
    let co64 = child(b, stbl, &[b"co64"]);
    let (chunks, wide) = match (stco, co64) {
        (Some(c), _) => (c, false),
        (None, Some(c)) => (c, true),
        _ => bail!("no stco"),
    };
    let fixed = u32_at(b, stsz.start + 4);
    let count = u32_at(b, stsz.start + 8) as usize;
    if fixed == 0 && stsz.start + 12 + count * 4 > stsz.end {
        bail!("short stsz");
    }
    let size_of = |i: usize| if fixed != 0 { fixed } else { u32_at(b, stsz.start + 12 + i * 4) };
    let chunk_count = u32_at(b, chunks.start + 4) as usize;
    let step = if wide { 8 } else { 4 };
    if chunks.start + 8 + chunk_count * step > chunks.end {
        bail!("short stco");
    }
    let chunk_offset = |i: usize| {
        if wide {
            u64_at(b, chunks.start + 8 + i * 8)
        } else {
            u32_at(b, chunks.start + 8 + i * 4) as u64
        }
    };
    let runs = u32_at(b, stsc.start + 4) as usize;
    if stsc.start + 8 + runs * 12 > stsc.end {
        bail!("short stsc");
    }
    t.samples.reserve(count);
    for r in 0..runs {
        let at = stsc.start + 8 + r * 12;
        let first = (u32_at(b, at) as usize).saturating_sub(1);
        let per_chunk = u32_at(b, at + 4) as usize;
        let last = if r + 1 < runs { (u32_at(b, at + 12) as usize).saturating_sub(1) } else { chunk_count };
        for c in first..last.min(chunk_count) {
            let mut p = chunk_offset(c);
            for _ in 0..per_chunk {
                if t.samples.len() >= count {
                    break;
                }
                let size = size_of(t.samples.len());
                t.samples.push(Sample { offset: p, size, dts: 0 });
                p += size as u64;
            }
        }
    }
    let stts_runs = u32_at(b, stts.start + 4) as usize;
    if stts.start + 8 + stts_runs * 8 > stts.end {
        bail!("short stts");
    }
    let mut dts = 0u64;
    let mut s = 0usize;
    for r in 0..stts_runs {
        let n = u32_at(b, stts.start + 8 + r * 8) as usize;
        let delta = u32_at(b, stts.start + 12 + r * 8) as u64;
        for _ in 0..n {
            if s >= t.samples.len() {
                break;
            }
            t.samples[s].dts = dts;
            dts += delta;
            s += 1;
        }
    }

    // leading empty edits delay the track, the first real one skips encoder priming
    if let Some(elst) = child(b, trak, &[b"edts", b"elst"]) {
        let v1 = b[elst.start] == 1;
        let n = u32_at(b, elst.start + 4) as usize;
        let mut p = elst.start + 8;
        for _ in 0..n {
            if p + if v1 { 20 } else { 12 } > elst.end {
                break;
            }
            let dur = if v1 { u64_at(b, p) } else { u32_at(b, p) as u64 };
            let media_time = if v1 { u64_at(b, p + 8) as i64 } else { u32_at(b, p + 4) as i32 as i64 };
            p += if v1 { 20 } else { 12 };
            if media_time == -1 {
                if movie_timescale > 0 {
                    t.delay_secs += dur as f64 / movie_timescale as f64;
                }
            } else {
                t.skip = media_time.max(0) as u64;
                break;
            }
        }
    }
    Ok(t)
}

pub fn read(path: &Path) -> Result<Movie> {
    let mut f = File::open(path).with_context(|| format!("open {}", path.display()))?;
    let moov = read_moov(&mut f)?;
    let root = Box { kind: *b"moov", start: 0, end: moov.len() };
    if child(&moov, root, &[b"mvex"]).is_some() {
        bail!("fragmented mp4");
    }
    let mvhd = child(&moov, root, &[b"mvhd"]).context("no mvhd")?;
    let timescale = if moov[mvhd.start] == 1 { u32_at(&moov, mvhd.start + 20) } else { u32_at(&moov, mvhd.start + 12) };
    let mut tracks = Vec::new();
    for trak in boxes(&moov, root.start, root.end).into_iter().filter(|x| &x.kind == b"trak") {
        let index = tracks.len();
        tracks.push(parse_track(&moov, trak, index, timescale)?);
    }
    Ok(Movie { timescale, tracks })
}

/// the bytes of every sample of the given tracks, read in a few large spans. a recorder writes
/// one chunk per track per step back to back, so the audio of all tracks shares reads
pub fn read_samples(path: &Path, tracks: &[&Track], range: &[(usize, usize)]) -> Result<Vec<Vec<Vec<u8>>>> {
    let mut f = File::open(path).with_context(|| format!("open {}", path.display()))?;
    let mut all: Vec<(u64, u32, usize, usize)> = Vec::new();
    for (ti, t) in tracks.iter().enumerate() {
        let (from, to) = range[ti];
        for (si, s) in t.samples[from..to].iter().enumerate() {
            all.push((s.offset, s.size, ti, si));
        }
    }
    all.sort_unstable_by_key(|x| x.0);
    let mut out: Vec<Vec<Vec<u8>>> = tracks.iter().enumerate().map(|(i, _)| vec![Vec::new(); range[i].1 - range[i].0]).collect();
    // a small gap is cheaper to read through than to seek over
    const GAP: u64 = 64 * 1024;
    let mut i = 0;
    let mut buf = Vec::new();
    while i < all.len() {
        let start = all[i].0;
        let mut end = start + all[i].1 as u64;
        let mut j = i + 1;
        while j < all.len() && all[j].0 <= end + GAP && all[j].0 + all[j].1 as u64 - start <= 8 << 20 {
            end = end.max(all[j].0 + all[j].1 as u64);
            j += 1;
        }
        buf.resize((end - start) as usize, 0);
        f.seek(SeekFrom::Start(start))?;
        f.read_exact(&mut buf).with_context(|| format!("read {} bytes at {start}", end - start))?;
        for &(off, size, ti, si) in &all[i..j] {
            let p = (off - start) as usize;
            out[ti][si] = buf[p..p + size as usize].to_vec();
        }
        i = j;
    }
    Ok(out)
}
