//! annex b (what NVENC hands out) to mp4: 4 byte length prefixed nals and the avcC box

use crate::bits::{unescape, Bits};
use anyhow::{bail, Result};

pub const NAL_IDR: u8 = 5;
pub const NAL_SPS: u8 = 7;
pub const NAL_PPS: u8 = 8;

pub fn nal_type(nal: &[u8]) -> u8 {
    nal.first().map_or(0, |b| b & 0x1f)
}

/// (start, end) of every nal in an annex b buffer, start codes and trailing zeros left out
pub fn nal_ranges(data: &[u8], out: &mut Vec<(usize, usize)>) {
    out.clear();
    let mut start = None;
    let mut i = 0;
    // classic skip scan: a start code ends in 1 preceded by two zeros, so a byte > 1 at i+2
    // rules out three positions at once
    while i + 2 < data.len() {
        let b = data[i + 2];
        if b > 1 {
            i += 3;
        } else if b == 0 {
            i += 1;
        } else if data[i] == 0 && data[i + 1] == 0 {
            if let Some(s) = start {
                push_trimmed(data, s, i, out);
            }
            start = Some(i + 3);
            i += 3;
        } else {
            i += 3;
        }
    }
    if let Some(s) = start {
        push_trimmed(data, s, data.len(), out);
    }
}

fn push_trimmed(data: &[u8], start: usize, mut end: usize, out: &mut Vec<(usize, usize)>) {
    // the leading zero of a 4 byte start code, or trailing_zero_8bits
    while end > start && data[end - 1] == 0 {
        end -= 1;
    }
    if end > start {
        out.push((start, end));
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Sps {
    pub profile_idc: u8,
    pub level_idc: u8,
    pub chroma_format_idc: u32,
    pub bit_depth_luma: u32,
    pub bit_depth_chroma: u32,
    pub width: u32,
    pub height: u32,
}

/// `nal` starts at the nal header byte
pub fn parse_sps(nal: &[u8]) -> Result<Sps> {
    if nal_type(nal) != NAL_SPS || nal.len() < 4 {
        bail!("not an sps");
    }
    let rbsp = unescape(&nal[1..]);
    let mut b = Bits::new(&rbsp);
    let profile_idc = b.u(8)? as u8;
    b.u(8)?; // constraint flags
    let level_idc = b.u(8)? as u8;
    b.ue()?; // seq_parameter_set_id
    let (mut chroma_format_idc, mut bit_depth_luma, mut bit_depth_chroma) = (1, 8, 8);
    let mut separate_colour_plane = false;
    if matches!(profile_idc, 100 | 110 | 122 | 244 | 44 | 83 | 86 | 118 | 128 | 138 | 139 | 134 | 135) {
        chroma_format_idc = b.ue()?;
        if chroma_format_idc == 3 {
            separate_colour_plane = b.flag()?;
        }
        bit_depth_luma = b.ue()? + 8;
        bit_depth_chroma = b.ue()? + 8;
        b.flag()?; // qpprime_y_zero_transform_bypass_flag
        if b.flag()? {
            let lists = if chroma_format_idc == 3 { 12 } else { 8 };
            for i in 0..lists {
                if b.flag()? {
                    skip_scaling_list(&mut b, if i < 6 { 16 } else { 64 })?;
                }
            }
        }
    }
    b.ue()?; // log2_max_frame_num_minus4
    match b.ue()? {
        0 => {
            b.ue()?; // log2_max_pic_order_cnt_lsb_minus4
        }
        1 => {
            b.flag()?;
            b.se()?;
            b.se()?;
            for _ in 0..b.ue()? {
                b.se()?;
            }
        }
        _ => {}
    }
    b.ue()?; // max_num_ref_frames
    b.flag()?; // gaps_in_frame_num_value_allowed_flag
    let width_mbs = b.ue()? + 1;
    let height_units = b.ue()? + 1;
    let frame_mbs_only = b.flag()?;
    if !frame_mbs_only {
        b.flag()?; // mb_adaptive_frame_field_flag
    }
    b.flag()?; // direct_8x8_inference_flag
    let (mut left, mut right, mut top, mut bottom) = (0, 0, 0, 0);
    if b.flag()? {
        left = b.ue()?;
        right = b.ue()?;
        top = b.ue()?;
        bottom = b.ue()?;
    }
    let field = if frame_mbs_only { 1 } else { 2 };
    let array_type = if separate_colour_plane { 0 } else { chroma_format_idc };
    let (crop_x, crop_y) = match array_type {
        0 => (1, field),
        1 => (2, 2 * field),
        2 => (2, field),
        _ => (1, field),
    };
    let width = (width_mbs * 16).saturating_sub(crop_x * (left + right));
    let height = (height_units * 16 * field).saturating_sub(crop_y * (top + bottom));
    Ok(Sps {
        profile_idc,
        level_idc,
        chroma_format_idc,
        bit_depth_luma,
        bit_depth_chroma,
        width,
        height,
    })
}

fn skip_scaling_list(b: &mut Bits, size: usize) -> Result<()> {
    let (mut last, mut next) = (8i32, 8i32);
    for _ in 0..size {
        if next != 0 {
            next = (last + b.se()? + 256) % 256;
        }
        last = if next == 0 { last } else { next };
    }
    Ok(())
}

/// avcC from the parameter sets, with the high profile tail ffmpeg also writes
pub fn avcc(sps: &[&[u8]], pps: &[&[u8]]) -> Result<Vec<u8>> {
    let Some(first) = sps.first() else {
        bail!("no sps for avcC");
    };
    if pps.is_empty() {
        bail!("no pps for avcC");
    }
    let info = parse_sps(first)?;
    let mut out = vec![1, first[1], first[2], first[3], 0xff, 0xe0 | sps.len() as u8];
    for s in sps {
        out.extend((s.len() as u16).to_be_bytes());
        out.extend_from_slice(s);
    }
    out.push(pps.len() as u8);
    for p in pps {
        out.extend((p.len() as u16).to_be_bytes());
        out.extend_from_slice(p);
    }
    if !matches!(info.profile_idc, 66 | 77 | 88) {
        out.push(0xfc | info.chroma_format_idc as u8);
        out.push(0xf8 | (info.bit_depth_luma - 8) as u8);
        out.push(0xf8 | (info.bit_depth_chroma - 8) as u8);
        out.push(0);
    }
    Ok(out)
}

/// the first sps and pps found in `data` (NVENC's sequence params, else the first idr)
pub fn parameter_sets(data: &[u8]) -> (Option<&[u8]>, Option<&[u8]>) {
    let mut ranges = Vec::new();
    nal_ranges(data, &mut ranges);
    let mut sps = None;
    let mut pps = None;
    for (s, e) in ranges {
        let nal = &data[s..e];
        match nal_type(nal) {
            NAL_SPS if sps.is_none() => sps = Some(nal),
            NAL_PPS if pps.is_none() => pps = Some(nal),
            _ => {}
        }
    }
    (sps, pps)
}

#[cfg(test)]
mod tests {
    use super::*;

    // h264_nvenc -profile:v high at 1920x1080 (coded 1088, cropped)
    const SPS_1080: [u8; 36] = [
        0x67, 0x64, 0x00, 0x2a, 0xac, 0x2c, 0xa5, 0x01, 0xe0, 0x08, 0x9f, 0x97, 0x01, 0x10, 0x00, 0x00, 0x3e,
        0x80, 0x00, 0x1d, 0x4c, 0x0e, 0x00, 0x00, 0x03, 0x01, 0x6e, 0x36, 0x00, 0x00, 0x7a, 0x12, 0x0b, 0xbc,
        0xb8, 0x28,
    ];
    const PPS: [u8; 5] = [0x68, 0xeb, 0x8f, 0x2c, 0x00];

    #[test]
    fn splits_annex_b() {
        let data = [0, 0, 0, 1, 0x67, 1, 2, 0, 0, 1, 0x68, 3, 0, 0, 0, 1, 0x65, 4, 5];
        let mut r = Vec::new();
        nal_ranges(&data, &mut r);
        let nals: Vec<&[u8]> = r.iter().map(|&(s, e)| &data[s..e]).collect();
        assert_eq!(nals, [&[0x67, 1, 2][..], &[0x68, 3], &[0x65, 4, 5]]);
    }

    #[test]
    fn sps_1080p() {
        let s = parse_sps(&SPS_1080).unwrap();
        assert_eq!((s.profile_idc, s.level_idc), (100, 42));
        assert_eq!((s.width, s.height), (1920, 1080));
        assert_eq!((s.chroma_format_idc, s.bit_depth_luma), (1, 8));
    }

    #[test]
    fn avcc_matches_ffmpeg() {
        // what ffmpeg -c copy wrote for the same stream, high profile tail included
        let want = "0164002affe100246764002aac2ca501e0089f97011000003e80001d4c0e000003016e3600007a120bbcb82801000568eb8f2c00fdf8f800";
        let got: String = avcc(&[&SPS_1080], &[&PPS]).unwrap().iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(got, want);
    }
}
