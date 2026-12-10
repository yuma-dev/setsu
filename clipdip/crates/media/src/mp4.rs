//! one pass mp4 with moov in front: every sample size is known before the first mdat byte,
//! so the chunk offsets are planned up front and nothing gets shifted afterwards like
//! ffmpeg's +faststart does. box layout follows what ffmpeg wrote for the same clips

pub enum Codec {
    Avc { avcc: Vec<u8>, width: u16, height: u16 },
    Av1 { av1c: Vec<u8>, width: u16, height: u16 },
    Aac { asc: Vec<u8>, rate: u32, channels: u16, bitrate_bps: u32 },
}

impl Codec {
    pub(crate) fn is_video(&self) -> bool {
        !matches!(self, Codec::Aac { .. })
    }
}

pub struct Track {
    pub codec: Codec,
    pub timescale: u32,
    /// every sample lasts this long, cfr video and aac frames both are
    pub delta: u32,
    pub sizes: Vec<u32>,
    /// 1-based sync sample numbers; None when every sample is one
    pub sync: Option<Vec<u32>>,
    /// hdlr name, plus a udta name box when set
    pub name: Option<String>,
    pub enabled: bool,
    pub alternate_group: u16,
}

impl Track {
    fn duration(&self) -> u64 {
        self.sizes.len() as u64 * self.delta as u64
    }

    fn secs(&self) -> f64 {
        self.duration() as f64 / self.timescale as f64
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Chunk {
    pub track: usize,
    pub first: usize,
    pub count: usize,
    pub offset: u64,
}

pub struct Plan {
    /// ftyp, moov and the mdat header, written as is before the samples
    pub head: Vec<u8>,
    /// in file order
    pub chunks: Vec<Chunk>,
    pub total_bytes: u64,
}

/// seconds of each track per chunk; small enough that a player reading from the front
/// never has to buffer much of one track to reach the other
const CHUNK_SECS: f64 = 0.5;

/// `encoder` lands in the moov as the ilst tool tag, what ffprobe shows as `encoder`
pub fn plan(tracks: &[Track], encoder: &str) -> Plan {
    // chunk order and sizes do not depend on where mdat starts
    let mut chunks = Vec::new();
    let mut next = vec![0usize; tracks.len()];
    let longest = tracks.iter().map(Track::secs).fold(0.0, f64::max);
    let windows = (longest / CHUNK_SECS).ceil().max(1.0) as u64;
    for w in 1..=windows {
        let until = w as f64 * CHUNK_SECS;
        for (ti, t) in tracks.iter().enumerate() {
            let start = next[ti];
            let mut end = start;
            // samples starting before the window ends; the last window takes the rest
            while end < t.sizes.len() && (w == windows || (end as f64 * t.delta as f64 / t.timescale as f64) < until) {
                end += 1;
            }
            if end > start {
                chunks.push(Chunk { track: ti, first: start, count: end - start, offset: 0 });
                next[ti] = end;
            }
        }
    }
    let data: u64 = tracks.iter().flat_map(|t| t.sizes.iter()).map(|&s| s as u64).sum();

    let ftyp = ftyp(tracks);
    // the moov's size does not depend on the offset values, so build it once to measure
    let co64 = ftyp.len() as u64 + moov(tracks, &chunks, false, encoder).len() as u64 + 16 + data > u32::MAX as u64;
    let moov_len = moov(tracks, &chunks, co64, encoder).len() as u64;
    let mdat_header = if co64 { 16 } else { 8 };
    let mut at = ftyp.len() as u64 + moov_len + mdat_header;
    for c in &mut chunks {
        c.offset = at;
        let t = &tracks[c.track];
        at += t.sizes[c.first..c.first + c.count].iter().map(|&s| s as u64).sum::<u64>();
    }
    let mut head = ftyp;
    head.extend(moov(tracks, &chunks, co64, encoder));
    if co64 {
        head.extend(1u32.to_be_bytes());
        head.extend(b"mdat");
        head.extend((16 + data).to_be_bytes());
    } else {
        head.extend((8 + data as u32).to_be_bytes());
        head.extend(b"mdat");
    }
    Plan { head, chunks, total_bytes: at }
}

/// a box: size, type, then whatever `f` writes
fn bx(out: &mut Vec<u8>, kind: &[u8; 4], f: impl FnOnce(&mut Vec<u8>)) {
    let at = out.len();
    out.extend([0; 4]);
    out.extend(kind);
    f(out);
    let size = (out.len() - at) as u32;
    out[at..at + 4].copy_from_slice(&size.to_be_bytes());
}

fn full(out: &mut Vec<u8>, kind: &[u8; 4], version: u8, flags: u32, f: impl FnOnce(&mut Vec<u8>)) {
    bx(out, kind, |o| {
        o.extend(((version as u32) << 24 | flags).to_be_bytes());
        f(o);
    });
}

fn u16be(o: &mut Vec<u8>, v: u16) {
    o.extend(v.to_be_bytes());
}

fn u32be(o: &mut Vec<u8>, v: u32) {
    o.extend(v.to_be_bytes());
}

const MATRIX: [u32; 9] = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x4000_0000];

fn ftyp(tracks: &[Track]) -> Vec<u8> {
    let av1 = tracks.iter().any(|t| matches!(t.codec, Codec::Av1 { .. }));
    let mut o = Vec::new();
    bx(&mut o, b"ftyp", |o| {
        o.extend(b"isom");
        u32be(o, 0x200);
        if av1 {
            o.extend(b"isomav01iso2mp41");
        } else {
            o.extend(b"isomiso2avc1mp41");
        }
    });
    o
}

fn moov(tracks: &[Track], chunks: &[Chunk], co64: bool, encoder: &str) -> Vec<u8> {
    let movie_ms = tracks.iter().map(|t| ms(t.duration(), t.timescale)).max().unwrap_or(0);
    let mut o = Vec::new();
    bx(&mut o, b"moov", |o| {
        let v1 = movie_ms > u32::MAX as u64;
        full(o, b"mvhd", v1 as u8, 0, |o| {
            times(o, v1);
            u32be(o, 1000);
            dur(o, v1, movie_ms);
            u32be(o, 0x10000); // rate 1.0
            u16be(o, 0x100); // volume 1.0
            o.extend([0; 10]);
            MATRIX.iter().for_each(|&m| u32be(o, m));
            o.extend([0; 24]);
            u32be(o, tracks.len() as u32 + 1);
        });
        for (i, t) in tracks.iter().enumerate() {
            let mine: Vec<&Chunk> = chunks.iter().filter(|c| c.track == i).collect();
            trak(o, t, i as u32 + 1, ms(t.duration(), t.timescale), &mine, co64);
        }
        // same udta/meta/ilst/\xa9too layout ffmpeg writes its Lavf tag in
        bx(o, b"udta", |o| {
            full(o, b"meta", 0, 0, |o| {
                full(o, b"hdlr", 0, 0, |o| {
                    u32be(o, 0);
                    o.extend(b"mdirappl");
                    o.extend([0; 9]);
                });
                bx(o, b"ilst", |o| {
                    bx(o, b"\xa9too", |o| {
                        bx(o, b"data", |o| {
                            u32be(o, 1); // utf-8
                            u32be(o, 0);
                            o.extend(encoder.as_bytes());
                        });
                    });
                });
            });
        });
    });
    o
}

fn ms(d: u64, timescale: u32) -> u64 {
    (d * 1000 + timescale as u64 / 2) / timescale as u64
}

fn times(o: &mut Vec<u8>, v1: bool) {
    // creation and modification time left at 0, as ffmpeg does without -metadata creation_time
    o.extend(if v1 { &[0u8; 16][..] } else { &[0u8; 8][..] });
}

fn dur(o: &mut Vec<u8>, v1: bool, d: u64) {
    if v1 {
        o.extend(d.to_be_bytes());
    } else {
        u32be(o, d as u32);
    }
}

fn trak(o: &mut Vec<u8>, t: &Track, id: u32, movie_dur: u64, chunks: &[&Chunk], co64: bool) {
    bx(o, b"trak", |o| {
        let v1 = movie_dur > u32::MAX as u64;
        full(o, b"tkhd", v1 as u8, if t.enabled { 3 } else { 2 }, |o| {
            times(o, v1);
            u32be(o, id);
            u32be(o, 0);
            dur(o, v1, movie_dur);
            o.extend([0; 8]);
            u16be(o, 0); // layer
            u16be(o, t.alternate_group);
            u16be(o, if t.codec.is_video() { 0 } else { 0x100 });
            u16be(o, 0);
            MATRIX.iter().for_each(|&m| u32be(o, m));
            let (w, h) = match &t.codec {
                Codec::Avc { width, height, .. } | Codec::Av1 { width, height, .. } => (*width, *height),
                Codec::Aac { .. } => (0, 0),
            };
            u32be(o, (w as u32) << 16);
            u32be(o, (h as u32) << 16);
        });
        bx(o, b"mdia", |o| {
            let d = t.duration();
            let v1 = d > u32::MAX as u64;
            full(o, b"mdhd", v1 as u8, 0, |o| {
                times(o, v1);
                u32be(o, t.timescale);
                dur(o, v1, d);
                u16be(o, 0x55c4); // "und"
                u16be(o, 0);
            });
            let (handler, default_name) = if t.codec.is_video() {
                (b"vide", "VideoHandler")
            } else {
                (b"soun", "SoundHandler")
            };
            full(o, b"hdlr", 0, 0, |o| {
                u32be(o, 0);
                o.extend(handler);
                o.extend([0; 12]);
                o.extend(t.name.as_deref().unwrap_or(default_name).as_bytes());
                o.push(0);
            });
            bx(o, b"minf", |o| {
                if t.codec.is_video() {
                    full(o, b"vmhd", 0, 1, |o| o.extend([0; 8]));
                } else {
                    full(o, b"smhd", 0, 0, |o| o.extend([0; 4]));
                }
                bx(o, b"dinf", |o| {
                    full(o, b"dref", 0, 0, |o| {
                        u32be(o, 1);
                        full(o, b"url ", 0, 1, |_| {});
                    });
                });
                stbl(o, t, id, chunks, co64);
            });
        });
        if let Some(name) = &t.name {
            if !t.codec.is_video() {
                bx(o, b"udta", |o| bx(o, b"name", |o| o.extend(name.as_bytes())));
            }
        }
    });
}

fn stbl(o: &mut Vec<u8>, t: &Track, id: u32, chunks: &[&Chunk], co64: bool) {
    let bytes: u64 = t.sizes.iter().map(|&s| s as u64).sum();
    let secs = t.secs();
    let avg = if secs > 0.0 { (bytes as f64 * 8.0 / secs) as u32 } else { 0 };
    bx(o, b"stbl", |o| {
        full(o, b"stsd", 0, 0, |o| {
            u32be(o, 1);
            match &t.codec {
                Codec::Avc { avcc, width, height } => visual(o, b"avc1", *width, *height, b"avcC", avcc, avg),
                Codec::Av1 { av1c, width, height } => visual(o, b"av01", *width, *height, b"av1C", av1c, avg),
                Codec::Aac { asc, rate, channels, bitrate_bps } => bx(o, b"mp4a", |o| {
                    o.extend([0; 6]);
                    u16be(o, 1); // data_reference_index
                    o.extend([0; 8]);
                    u16be(o, *channels);
                    u16be(o, 16);
                    u32be(o, 0);
                    u32be(o, rate << 16);
                    esds(o, id, asc, *bitrate_bps);
                    btrt(o, *bitrate_bps);
                }),
            }
        });
        full(o, b"stts", 0, 0, |o| {
            if t.sizes.is_empty() {
                u32be(o, 0);
            } else {
                u32be(o, 1);
                u32be(o, t.sizes.len() as u32);
                u32be(o, t.delta);
            }
        });
        if let Some(sync) = &t.sync {
            full(o, b"stss", 0, 0, |o| {
                u32be(o, sync.len() as u32);
                sync.iter().for_each(|&s| u32be(o, s));
            });
        }
        full(o, b"stsc", 0, 0, |o| {
            let mut runs: Vec<(u32, u32)> = Vec::new();
            for (i, c) in chunks.iter().enumerate() {
                if runs.last().map(|r| r.1) != Some(c.count as u32) {
                    runs.push((i as u32 + 1, c.count as u32));
                }
            }
            u32be(o, runs.len() as u32);
            for (first, n) in runs {
                u32be(o, first);
                u32be(o, n);
                u32be(o, 1);
            }
        });
        full(o, b"stsz", 0, 0, |o| {
            u32be(o, 0);
            u32be(o, t.sizes.len() as u32);
            t.sizes.iter().for_each(|&s| u32be(o, s));
        });
        if co64 {
            full(o, b"co64", 0, 0, |o| {
                u32be(o, chunks.len() as u32);
                chunks.iter().for_each(|c| o.extend(c.offset.to_be_bytes()));
            });
        } else {
            full(o, b"stco", 0, 0, |o| {
                u32be(o, chunks.len() as u32);
                chunks.iter().for_each(|c| u32be(o, c.offset as u32));
            });
        }
        if !t.codec.is_video() && !t.sizes.is_empty() {
            // aac frames each need the one before to decode clean, so seeking prerolls a frame
            full(o, b"sgpd", 1, 0, |o| {
                o.extend(b"roll");
                u32be(o, 2);
                u32be(o, 1);
                o.extend((-1i16).to_be_bytes());
            });
            full(o, b"sbgp", 0, 0, |o| {
                o.extend(b"roll");
                u32be(o, 1);
                u32be(o, t.sizes.len() as u32);
                u32be(o, 1);
            });
        }
    });
}

#[allow(clippy::too_many_arguments)]
fn visual(o: &mut Vec<u8>, kind: &[u8; 4], w: u16, h: u16, cfg_kind: &[u8; 4], cfg: &[u8], avg: u32) {
    bx(o, kind, |o| {
        o.extend([0; 6]);
        u16be(o, 1); // data_reference_index
        o.extend([0; 16]);
        u16be(o, w);
        u16be(o, h);
        u32be(o, 0x48_0000); // 72 dpi
        u32be(o, 0x48_0000);
        u32be(o, 0);
        u16be(o, 1); // frame_count
        o.extend([0; 32]); // compressorname
        u16be(o, 0x18);
        o.extend((-1i16).to_be_bytes());
        bx(o, cfg_kind, |o| o.extend_from_slice(cfg));
        bx(o, b"pasp", |o| {
            u32be(o, 1);
            u32be(o, 1);
        });
        btrt(o, avg);
    });
}

fn btrt(o: &mut Vec<u8>, bps: u32) {
    bx(o, b"btrt", |o| {
        u32be(o, 0);
        u32be(o, bps);
        u32be(o, bps);
    });
}

fn esds(o: &mut Vec<u8>, id: u32, asc: &[u8], bps: u32) {
    // descriptor lengths in the 4 byte form ffmpeg uses
    fn desc(o: &mut Vec<u8>, tag: u8, len: usize) {
        o.push(tag);
        let l = len as u32;
        o.extend([0x80 | (l >> 21) as u8 & 0x7f, 0x80 | (l >> 14) as u8 & 0x7f, 0x80 | (l >> 7) as u8 & 0x7f, l as u8 & 0x7f]);
    }
    full(o, b"esds", 0, 0, |o| {
        let dsi = 5 + asc.len();
        let dcd = 13 + dsi;
        let sl = 5 + 1;
        desc(o, 0x03, 3 + 5 + dcd + sl);
        u16be(o, id as u16);
        o.push(0);
        desc(o, 0x04, dcd);
        o.push(0x40); // mpeg-4 audio
        o.push(0x15); // audio stream, upstream 0, reserved 1
        o.extend([0; 3]); // bufferSizeDB
        u32be(o, bps);
        u32be(o, bps);
        desc(o, 0x05, asc.len());
        o.extend_from_slice(asc);
        desc(o, 0x06, 1);
        o.push(2);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn track(codec: Codec, timescale: u32, delta: u32, n: usize) -> Track {
        Track {
            codec,
            timescale,
            delta,
            sizes: vec![100; n],
            sync: None,
            name: None,
            enabled: true,
            alternate_group: 0,
        }
    }

    #[test]
    fn plans_interleaved_chunks_behind_the_moov() {
        let v = track(Codec::Av1 { av1c: vec![0x81, 0, 0, 0], width: 1920, height: 1080 }, 60_000, 1000, 120);
        let a = track(Codec::Aac { asc: vec![0x11, 0x90], rate: 48_000, channels: 2, bitrate_bps: 192_000 }, 48_000, 1024, 93);
        let p = plan(&[v, a], "test");
        // 2 s in 0.5 s windows, video and audio alternating
        assert_eq!(p.chunks.len(), 8);
        assert_eq!(p.chunks[0].track, 0);
        assert_eq!(p.chunks[0].count, 30);
        assert_eq!(p.chunks[1].track, 1);
        assert_eq!(p.chunks[0].offset, p.head.len() as u64);
        assert_eq!(p.total_bytes, p.head.len() as u64 + 213 * 100);
        assert_eq!(p.chunks.iter().map(|c| c.count).sum::<usize>(), 213);
        let last = p.chunks.last().unwrap();
        assert_eq!(last.offset + last.count as u64 * 100, p.total_bytes);
    }

    #[test]
    fn esds_matches_ffmpeg() {
        let mut o = Vec::new();
        esds(&mut o, 2, &[0x11, 0x90], 192_000);
        let want: &[u8] = &[
            0, 0, 0, 0x33, b'e', b's', b'd', b's', 0, 0, 0, 0, //
            3, 0x80, 0x80, 0x80, 0x22, 0, 2, 0, //
            4, 0x80, 0x80, 0x80, 0x14, 0x40, 0x15, 0, 0, 0, 0, 2, 0xee, 0, 0, 2, 0xee, 0, //
            5, 0x80, 0x80, 0x80, 2, 0x11, 0x90, //
            6, 0x80, 0x80, 0x80, 1, 2,
        ];
        assert_eq!(o, want);
    }
}
