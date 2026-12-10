//! low overhead obu streams (what NVENC hands out) to mp4 per av1-isobmff: samples without
//! temporal delimiters, every obu sized, the sequence header in av1C

use crate::bits::Bits;
use anyhow::{bail, Context, Result};

pub const OBU_SEQUENCE_HEADER: u8 = 1;
pub const OBU_TEMPORAL_DELIMITER: u8 = 2;
pub const OBU_FRAME_HEADER: u8 = 3;
pub const OBU_FRAME: u8 = 6;
pub const OBU_TILE_LIST: u8 = 8;
pub const OBU_PADDING: u8 = 15;

#[derive(Clone, Copy, Debug)]
pub struct Obu {
    pub kind: u8,
    /// header bytes, 1 or 2 with the extension byte
    pub header: (usize, usize),
    pub payload: (usize, usize),
    pub sized: bool,
}

fn leb128(data: &[u8], at: &mut usize) -> Result<u64> {
    let mut v = 0u64;
    for i in 0..8 {
        let b = *data.get(*at).context("leb128 past the end")?;
        *at += 1;
        v |= ((b & 0x7f) as u64) << (i * 7);
        if b & 0x80 == 0 {
            return Ok(v);
        }
    }
    bail!("leb128 longer than 8 bytes")
}

pub fn write_leb128(mut v: u64, out: &mut Vec<u8>) {
    loop {
        let b = (v & 0x7f) as u8;
        v >>= 7;
        if v == 0 {
            out.push(b);
            return;
        }
        out.push(b | 0x80);
    }
}

pub fn obus(data: &[u8]) -> Result<Vec<Obu>> {
    let mut out = Vec::new();
    let mut at = 0;
    while at < data.len() {
        let start = at;
        let h = data[at];
        if h & 0x80 != 0 {
            bail!("obu forbidden bit set at {at}");
        }
        let kind = (h >> 3) & 0xf;
        let ext = h & 0x04 != 0;
        let sized = h & 0x02 != 0;
        at += 1 + ext as usize;
        if at > data.len() {
            bail!("obu header past the end");
        }
        let header = (start, at);
        let len = if sized { leb128(data, &mut at)? as usize } else { data.len() - at };
        let end = at.checked_add(len).filter(|&e| e <= data.len()).context("obu past the end")?;
        out.push(Obu { kind, header, payload: (at, end), sized });
        at = end;
    }
    Ok(out)
}

/// the obus an mp4 sample keeps; temporal delimiters, padding and tile lists go, like ffmpeg's
/// ff_av1_filter_obus
pub fn keep_in_sample(kind: u8) -> bool {
    !matches!(kind, OBU_TEMPORAL_DELIMITER | OBU_PADDING | OBU_TILE_LIST)
}

/// header with obu_has_size_field set plus the leb128 size, for an obu that came without one
pub fn sized_header(data: &[u8], obu: &Obu, out: &mut Vec<u8>) {
    out.push(data[obu.header.0] | 0x02);
    out.extend_from_slice(&data[obu.header.0 + 1..obu.header.1]);
    write_leb128((obu.payload.1 - obu.payload.0) as u64, out);
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SeqHeader {
    pub profile: u8,
    pub level: u8,
    pub tier: u8,
    pub high_bitdepth: bool,
    pub twelve_bit: bool,
    pub mono: bool,
    pub subsampling_x: bool,
    pub subsampling_y: bool,
    pub chroma_sample_position: u8,
    pub reduced_still_picture_header: bool,
    pub width: u32,
    pub height: u32,
}

pub fn parse_seq_header(payload: &[u8]) -> Result<SeqHeader> {
    let mut b = Bits::new(payload);
    let profile = b.u(3)? as u8;
    b.flag()?; // still_picture
    let reduced = b.flag()?;
    let (level, tier);
    if reduced {
        level = b.u(5)? as u8;
        tier = 0;
    } else {
        let mut decoder_model_info = false;
        let mut buffer_delay_len = 0;
        if b.flag()? {
            // timing_info
            b.u(32)?;
            b.u(32)?;
            if b.flag()? {
                b.uvlc()?;
            }
            decoder_model_info = b.flag()?;
            if decoder_model_info {
                buffer_delay_len = b.u(5)? + 1;
                b.u(32)?;
                b.u(5)?;
                b.u(5)?;
            }
        }
        let initial_display_delay = b.flag()?;
        let ops = b.u(5)? + 1;
        let (mut level0, mut tier0) = (0, 0);
        for i in 0..ops {
            b.u(12)?; // operating_point_idc
            let l = b.u(5)? as u8;
            let t = if l > 7 { b.u(1)? as u8 } else { 0 };
            if i == 0 {
                (level0, tier0) = (l, t);
            }
            if decoder_model_info && b.flag()? {
                b.u(buffer_delay_len)?;
                b.u(buffer_delay_len)?;
                b.flag()?;
            }
            if initial_display_delay && b.flag()? {
                b.u(4)?;
            }
        }
        (level, tier) = (level0, tier0);
    }
    let wbits = b.u(4)? + 1;
    let hbits = b.u(4)? + 1;
    let width = b.u(wbits)? + 1;
    let height = b.u(hbits)? + 1;
    if !reduced && b.flag()? {
        // frame_id_numbers_present
        b.u(4)?;
        b.u(3)?;
    }
    b.u(3)?; // use_128x128_superblock, enable_filter_intra, enable_intra_edge
    if !reduced {
        b.u(4)?; // interintra_compound, masked_compound, warped_motion, dual_filter
        let order_hint = b.flag()?;
        if order_hint {
            b.u(2)?; // jnt_comp, ref_frame_mvs
        }
        let force_screen_content = if b.flag()? { 2 } else { b.u(1)? };
        if force_screen_content > 0 && !b.flag()? {
            b.u(1)?; // seq_force_integer_mv
        }
        if order_hint {
            b.u(3)?;
        }
    }
    b.u(3)?; // superres, cdef, restoration

    let high_bitdepth = b.flag()?;
    let twelve_bit = profile == 2 && high_bitdepth && b.flag()?;
    let mono = profile != 1 && b.flag()?;
    let (mut cp, mut tc, mut mc) = (2, 2, 2);
    if b.flag()? {
        cp = b.u(8)?;
        tc = b.u(8)?;
        mc = b.u(8)?;
    }
    let (mut ssx, mut ssy, mut csp) = (true, true, 0);
    if mono {
        b.flag()?; // color_range
    } else if cp == 1 && tc == 13 && mc == 0 {
        (ssx, ssy) = (false, false);
    } else {
        b.flag()?; // color_range
        match profile {
            0 => {}
            1 => (ssx, ssy) = (false, false),
            _ => {
                if twelve_bit {
                    ssx = b.flag()?;
                    ssy = ssx && b.flag()?;
                } else {
                    (ssx, ssy) = (true, false);
                }
            }
        }
        if ssx && ssy {
            csp = b.u(2)? as u8;
        }
    }
    Ok(SeqHeader {
        profile,
        level,
        tier,
        high_bitdepth,
        twelve_bit,
        mono,
        subsampling_x: ssx,
        subsampling_y: ssy,
        chroma_sample_position: csp,
        reduced_still_picture_header: reduced,
        width,
        height,
    })
}

/// the sequence header obu in `data` (NVENC's bare SEQ_HDR or a key frame's temporal unit):
/// parsed fields plus the obu itself with a size field, for av1C
pub fn find_seq_header(data: &[u8]) -> Result<Option<(SeqHeader, Vec<u8>)>> {
    for o in obus(data)? {
        if o.kind != OBU_SEQUENCE_HEADER {
            continue;
        }
        let sh = parse_seq_header(&data[o.payload.0..o.payload.1])?;
        let mut obu = Vec::new();
        sized_header(data, &o, &mut obu);
        obu.extend_from_slice(&data[o.payload.0..o.payload.1]);
        return Ok(Some((sh, obu)));
    }
    Ok(None)
}

pub fn av1c(sh: &SeqHeader, seq_obu: &[u8]) -> Vec<u8> {
    let mut out = vec![
        0x81,
        (sh.profile << 5) | (sh.level & 0x1f),
        (sh.tier << 7)
            | ((sh.high_bitdepth as u8) << 6)
            | ((sh.twelve_bit as u8) << 5)
            | ((sh.mono as u8) << 4)
            | ((sh.subsampling_x as u8) << 3)
            | ((sh.subsampling_y as u8) << 2)
            | (sh.chroma_sample_position & 3),
        0,
    ];
    out.extend_from_slice(seq_obu);
    out
}

/// whether a temporal unit carries a shown key frame (frame_type 0 in its first frame header)
pub fn is_key_frame(tu: &[u8], reduced_still_picture_header: bool) -> bool {
    let Ok(list) = obus(tu) else { return false };
    for o in list {
        if o.kind != OBU_FRAME && o.kind != OBU_FRAME_HEADER {
            continue;
        }
        if reduced_still_picture_header {
            return true;
        }
        let mut b = Bits::new(&tu[o.payload.0..o.payload.1]);
        return matches!((b.flag(), b.u(2)), (Ok(false), Ok(0)));
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leb128_round_trip() {
        for v in [0u64, 1, 127, 128, 300, 1 << 20, (1 << 35) + 7] {
            let mut buf = Vec::new();
            write_leb128(v, &mut buf);
            let mut at = 0;
            assert_eq!(leb128(&buf, &mut at).unwrap(), v);
            assert_eq!(at, buf.len());
        }
    }

    #[test]
    fn walks_obus() {
        // td, then an unsized padding obu running to the end
        let data = [0x12, 0x00, 0x78, 1, 2, 3];
        let list = obus(&data).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].kind, OBU_TEMPORAL_DELIMITER);
        assert_eq!(list[1].kind, OBU_PADDING);
        assert!(!list[1].sized);
        assert_eq!(list[1].payload, (3, 6));
        let mut h = Vec::new();
        sized_header(&data, &list[1], &mut h);
        assert_eq!(h, [0x7a, 3]);
    }
}
