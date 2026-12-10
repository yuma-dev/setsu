//! streams the recorder's wav sidecars as f32, with the track's start delay in front as silence

use anyhow::{bail, Context, Result};
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SampleFormat {
    F32,
    I16,
    I24,
    I32,
}

impl SampleFormat {
    fn bytes(self) -> usize {
        match self {
            SampleFormat::I16 => 2,
            SampleFormat::I24 => 3,
            SampleFormat::F32 | SampleFormat::I32 => 4,
        }
    }
}

pub struct WavReader {
    file: BufReader<File>,
    pub rate: u32,
    pub channels: u16,
    pub format: SampleFormat,
    /// silence frames still to hand out before the data
    lead: u64,
    data_left: u64,
    raw: Vec<u8>,
}

impl WavReader {
    /// `delay_frames` of silence come first, what the ffmpeg path did with adelay
    pub fn open(path: &Path, delay_frames: u64) -> Result<Self> {
        let f = File::open(path).with_context(|| format!("open {}", path.display()))?;
        let mut file = BufReader::with_capacity(1 << 20, f);
        let mut riff = [0u8; 12];
        file.read_exact(&mut riff).context("wav header")?;
        if &riff[0..4] != b"RIFF" || &riff[8..12] != b"WAVE" {
            bail!("not a wav: {}", path.display());
        }
        let mut fmt: Option<(u16, u16, u32, u16)> = None;
        let len = file.get_ref().metadata()?.len();
        let mut pos = 12u64;
        loop {
            let mut ch = [0u8; 8];
            if file.read_exact(&mut ch).is_err() {
                bail!("wav without data chunk");
            }
            let size = u32::from_le_bytes([ch[4], ch[5], ch[6], ch[7]]) as u64;
            pos += 8;
            match &ch[0..4] {
                b"fmt " if size >= 16 => {
                    let mut body = vec![0u8; size as usize];
                    file.read_exact(&mut body)?;
                    let u16_at = |p: usize| u16::from_le_bytes([body[p], body[p + 1]]);
                    let mut tag = u16_at(0);
                    // WAVE_FORMAT_EXTENSIBLE keeps the real tag at the start of its subformat guid
                    if tag == 0xfffe && size >= 40 {
                        tag = u16_at(24);
                    }
                    let rate = u32::from_le_bytes([body[4], body[5], body[6], body[7]]);
                    fmt = Some((tag, u16_at(2), rate, u16_at(14)));
                    if size & 1 == 1 {
                        file.seek_relative(1)?;
                    }
                    pos += size + (size & 1);
                }
                b"data" => {
                    // the recorder patches the size at the end; a 0 or oversized one means
                    // the write stopped early, so read to the end of the file instead
                    let rest = len.saturating_sub(pos);
                    let data_left = if size == 0 || size > rest { rest } else { size };
                    let Some((tag, channels, rate, bits)) = fmt else {
                        bail!("wav data before fmt");
                    };
                    let format = match (tag, bits) {
                        (3, 32) => SampleFormat::F32,
                        (1, 16) => SampleFormat::I16,
                        (1, 24) => SampleFormat::I24,
                        (1, 32) => SampleFormat::I32,
                        _ => bail!("wav format {tag} at {bits} bits"),
                    };
                    if channels == 0 || rate == 0 {
                        bail!("wav without channels or rate");
                    }
                    return Ok(Self {
                        file,
                        rate,
                        channels,
                        format,
                        lead: delay_frames,
                        data_left,
                        raw: Vec::new(),
                    });
                }
                _ => {
                    file.seek(SeekFrom::Current((size + (size & 1)) as i64))?;
                    pos += size + (size & 1);
                }
            }
        }
    }

    /// frames left including the delay
    pub fn frames_left(&self) -> u64 {
        self.lead + self.data_left / (self.format.bytes() * self.channels as usize) as u64
    }

    /// appends up to `frames` interleaved frames to `out`, 0 once the track is done
    pub fn read(&mut self, out: &mut Vec<f32>, frames: usize) -> Result<usize> {
        let ch = self.channels as usize;
        let silent = (self.lead as usize).min(frames);
        if silent > 0 {
            out.resize(out.len() + silent * ch, 0.0);
            self.lead -= silent as u64;
            return Ok(silent);
        }
        let frame_bytes = self.format.bytes() * ch;
        let want = ((frames * frame_bytes) as u64).min(self.data_left - self.data_left % frame_bytes as u64);
        if want == 0 {
            return Ok(0);
        }
        self.raw.resize(want as usize, 0);
        self.file.read_exact(&mut self.raw).context("wav data")?;
        self.data_left -= want;
        let raw = &self.raw;
        match self.format {
            SampleFormat::F32 => out.extend(raw.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))),
            SampleFormat::I16 => out.extend(raw.chunks_exact(2).map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0)),
            SampleFormat::I24 => out.extend(
                raw.chunks_exact(3)
                    .map(|c| (i32::from_le_bytes([0, c[0], c[1], c[2]]) >> 8) as f32 / 8_388_608.0),
            ),
            SampleFormat::I32 => out.extend(
                raw.chunks_exact(4)
                    .map(|c| i32::from_le_bytes([c[0], c[1], c[2], c[3]]) as f32 / 2_147_483_648.0),
            ),
        }
        Ok(want as usize / frame_bytes)
    }
}

/// what swresample does for flt to s16: lrintf (ties to even) then clip
pub fn to_i16(x: f32) -> i16 {
    (x * 32768.0).round_ties_even().clamp(-32768.0, 32767.0) as i16
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_delay_then_data() {
        let dir = std::env::temp_dir().join(format!("clipdip-media-wav-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("t.wav");
        let mut b = Vec::new();
        b.extend(b"RIFF");
        b.extend(0u32.to_le_bytes());
        b.extend(b"WAVEfmt ");
        b.extend(16u32.to_le_bytes());
        b.extend(1u16.to_le_bytes());
        b.extend(2u16.to_le_bytes());
        b.extend(48000u32.to_le_bytes());
        b.extend((48000u32 * 4).to_le_bytes());
        b.extend(4u16.to_le_bytes());
        b.extend(16u16.to_le_bytes());
        b.extend(b"data");
        b.extend(0u32.to_le_bytes()); // never patched
        for s in [16384i16, -16384, 32767, -32768] {
            b.extend(s.to_le_bytes());
        }
        std::fs::write(&p, &b).unwrap();
        let mut r = WavReader::open(&p, 3).unwrap();
        assert_eq!(r.frames_left(), 5);
        let mut out = Vec::new();
        while r.read(&mut out, 2).unwrap() > 0 {}
        assert_eq!(out.len(), 10);
        assert_eq!(&out[..6], &[0.0; 6]);
        assert_eq!(out[6], 0.5);
        assert_eq!(to_i16(out[8]), 32767);
        assert_eq!(to_i16(out[9]), -32768);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn s16_rounds_like_swresample() {
        assert_eq!(to_i16(1.0), 32767);
        assert_eq!(to_i16(-1.5), -32768);
        assert_eq!(to_i16(0.5 / 32768.0), 0);
        assert_eq!(to_i16(1.5 / 32768.0), 2);
    }
}
