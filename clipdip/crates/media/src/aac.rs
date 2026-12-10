//! aac through the Media Foundation encoder windows ships (the one ffmpeg's aac_mf wraps).
//! it takes 16 bit pcm at 44.1 or 48 kHz, 1, 2 or 6 channels, and 96/128/160/192 kbps only

use anyhow::{bail, Context, Result};
use std::mem::ManuallyDrop;
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};

pub const RATES: [u32; 2] = [44_100, 48_000];
pub const CHANNELS: [u16; 3] = [1, 2, 6];
const AVG_BYTES: [u32; 4] = [12_000, 16_000, 20_000, 24_000];
/// samples per aac frame
pub const FRAME: u32 = 1024;

/// com (mta) and MFStartup for the calling thread, undone on drop
pub struct MfThread {
    com: bool,
}

impl MfThread {
    pub fn enter() -> Result<Self> {
        // S_FALSE (already initialised) is fine, RPC_E_CHANGED_MODE means an sta thread,
        // which works for an in-proc mft too, it just must not be uninitialised by us
        let com = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok();
        if let Err(e) = unsafe { MFStartup(MF_VERSION, MFSTARTUP_LITE) } {
            if com {
                unsafe { CoUninitialize() };
            }
            return Err(e).context("MFStartup");
        }
        Ok(Self { com })
    }
}

impl Drop for MfThread {
    fn drop(&mut self) {
        unsafe {
            let _ = MFShutdown();
            if self.com {
                CoUninitialize();
            }
        }
    }
}

pub fn supported(rate: u32, channels: u16) -> bool {
    RATES.contains(&rate) && CHANNELS.contains(&channels)
}

/// the encoder's bitrates in order of preference for `bps`: nearest first, the higher of a tie
fn bitrate_order(bps: u32) -> [u32; 4] {
    let want = bps as i64 / 8;
    let mut v = AVG_BYTES;
    v.sort_by_key(|&b| ((b as i64 - want).abs(), -(b as i64)));
    v
}

pub struct AacEncoder {
    mft: IMFTransform,
    rate: u32,
    channels: u16,
    provides_samples: bool,
    out_size: u32,
    frames_in: u64,
    /// AudioSpecificConfig for esds
    pub asc: Vec<u8>,
    pub bitrate_bps: u32,
}

impl AacEncoder {
    /// call on a thread inside an [`MfThread`]
    pub fn new(rate: u32, channels: u16, bitrate_bps: u32) -> Result<Self> {
        if !supported(rate, channels) {
            bail!("aac encoder takes 44.1/48 kHz at 1, 2 or 6 channels, not {rate} Hz x {channels}");
        }
        let mft: IMFTransform = unsafe { CoCreateInstance(&AACMFTEncoder, None, CLSCTX_INPROC_SERVER) }
            .context("create the Media Foundation aac encoder")?;

        let input = unsafe { MFCreateMediaType()? };
        unsafe {
            input.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio)?;
            input.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_PCM)?;
            input.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16)?;
            input.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, rate)?;
            input.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, channels as u32)?;
            input.SetUINT32(&MF_MT_AUDIO_BLOCK_ALIGNMENT, 2 * channels as u32)?;
            input.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, rate * 2 * channels as u32)?;
        }

        // the encoder wants the output type before the input type
        let mut chosen = None;
        let mut last_err = None;
        for avg in bitrate_order(bitrate_bps) {
            let out = unsafe { MFCreateMediaType()? };
            unsafe {
                out.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio)?;
                out.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_AAC)?;
                out.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16)?;
                out.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, rate)?;
                out.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, channels as u32)?;
                out.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, avg)?;
                // raw frames, no adts headers
                out.SetUINT32(&MF_MT_AAC_PAYLOAD_TYPE, 0)?;
                // aac lc, level 2
                out.SetUINT32(&MF_MT_AAC_AUDIO_PROFILE_LEVEL_INDICATION, 0x29)?;
            }
            match unsafe { mft.SetOutputType(0, &out, 0) } {
                Ok(()) => {
                    chosen = Some(avg);
                    break;
                }
                Err(e) => last_err = Some(e),
            }
        }
        let Some(avg) = chosen else {
            return Err(last_err.map(anyhow::Error::from).unwrap_or_else(|| anyhow::anyhow!("no output type")))
                .context("aac encoder output type");
        };
        unsafe { mft.SetInputType(0, &input, 0) }.context("aac encoder input type")?;

        let asc = unsafe { mft.GetOutputCurrentType(0) }
            .ok()
            .and_then(|t| user_data_asc(&t))
            .unwrap_or_else(|| build_asc(rate, channels));
        let info = unsafe { mft.GetOutputStreamInfo(0) }.context("aac encoder stream info")?;
        let provides_samples = info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32 != 0;
        unsafe {
            let _ = mft.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
            let _ = mft.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
        }
        Ok(Self {
            mft,
            rate,
            channels,
            provides_samples,
            out_size: info.cbSize.max(8192),
            frames_in: 0,
            asc,
            bitrate_bps: avg * 8,
        })
    }

    /// interleaved s16; finished aac frames are appended to `out`
    pub fn push(&mut self, pcm: &[i16], out: &mut Frames) -> Result<()> {
        if pcm.is_empty() {
            return Ok(());
        }
        let frames = (pcm.len() / self.channels as usize) as u64;
        let bytes = std::mem::size_of_val(pcm) as u32;
        let sample = unsafe {
            let buf = MFCreateMemoryBuffer(bytes)?;
            let mut ptr = std::ptr::null_mut();
            buf.Lock(&mut ptr, None, None)?;
            std::ptr::copy_nonoverlapping(pcm.as_ptr() as *const u8, ptr, bytes as usize);
            buf.Unlock()?;
            buf.SetCurrentLength(bytes)?;
            let s = MFCreateSample()?;
            s.AddBuffer(&buf)?;
            s.SetSampleTime((self.frames_in * 10_000_000 / self.rate as u64) as i64)?;
            s.SetSampleDuration((frames * 10_000_000 / self.rate as u64) as i64)?;
            s
        };
        self.frames_in += frames;
        loop {
            match unsafe { self.mft.ProcessInput(0, &sample, 0) } {
                Ok(()) => break,
                Err(e) if e.code() == MF_E_NOTACCEPTING => self.drain(out)?,
                Err(e) => return Err(e).context("aac encoder input"),
            }
        }
        self.drain(out)
    }

    pub fn finish(&mut self, out: &mut Frames) -> Result<()> {
        unsafe {
            let _ = self.mft.ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
            self.mft.ProcessMessage(MFT_MESSAGE_COMMAND_DRAIN, 0).context("aac encoder drain")?;
        }
        self.drain(out)
    }

    fn drain(&mut self, out: &mut Frames) -> Result<()> {
        loop {
            let sample = if self.provides_samples {
                None
            } else {
                unsafe {
                    let s = MFCreateSample()?;
                    s.AddBuffer(&MFCreateMemoryBuffer(self.out_size)?)?;
                    Some(s)
                }
            };
            let mut db = [MFT_OUTPUT_DATA_BUFFER {
                dwStreamID: 0,
                pSample: ManuallyDrop::new(sample),
                dwStatus: 0,
                pEvents: ManuallyDrop::new(None),
            }];
            let mut status = 0u32;
            let r = unsafe { self.mft.ProcessOutput(0, &mut db, &mut status) };
            let [db] = db;
            let sample = ManuallyDrop::into_inner(db.pSample);
            drop(ManuallyDrop::into_inner(db.pEvents));
            match r {
                Ok(()) => {
                    if let Some(s) = sample {
                        out.push_sample(&s)?;
                    }
                }
                Err(e) if e.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => return Ok(()),
                Err(e) => return Err(e).context("aac encoder output"),
            }
        }
    }
}

/// encoded frames packed into one buffer
#[derive(Default)]
pub struct Frames {
    pub data: Vec<u8>,
    pub sizes: Vec<u32>,
}

impl Frames {
    fn push_sample(&mut self, s: &IMFSample) -> Result<()> {
        unsafe {
            let buf = s.ConvertToContiguousBuffer()?;
            let mut ptr = std::ptr::null_mut();
            let mut len = 0u32;
            buf.Lock(&mut ptr, None, Some(&mut len))?;
            if len > 0 {
                self.data.extend_from_slice(std::slice::from_raw_parts(ptr, len as usize));
                self.sizes.push(len);
            }
            buf.Unlock()?;
        }
        Ok(())
    }
}

/// MF_MT_USER_DATA is HEAACWAVEINFO's 12 bytes after the WAVEFORMATEX, then the AudioSpecificConfig
fn user_data_asc(t: &IMFMediaType) -> Option<Vec<u8>> {
    let size = unsafe { t.GetBlobSize(&MF_MT_USER_DATA) }.ok()? as usize;
    if size <= 12 {
        return None;
    }
    let mut buf = vec![0u8; size];
    unsafe { t.GetBlob(&MF_MT_USER_DATA, &mut buf, None) }.ok()?;
    Some(buf[12..].to_vec())
}

/// aac lc AudioSpecificConfig: object type 2, frequency index, channel configuration
pub fn build_asc(rate: u32, channels: u16) -> Vec<u8> {
    const RATES: [u32; 13] = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
    let idx = RATES.iter().position(|&r| r == rate).unwrap_or(3) as u16;
    let ch = if channels == 8 { 7 } else { channels.min(7) };
    let v: u16 = (2 << 11) | (idx << 7) | (ch << 3);
    v.to_be_bytes().to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn asc_48k_stereo() {
        assert_eq!(build_asc(48000, 2), [0x11, 0x90]);
        assert_eq!(build_asc(44100, 1), [0x12, 0x08]);
    }

    #[test]
    fn picks_nearest_bitrate() {
        assert_eq!(bitrate_order(192_000)[0], 24_000);
        assert_eq!(bitrate_order(320_000)[0], 24_000);
        assert_eq!(bitrate_order(64_000)[0], 12_000);
        assert_eq!(bitrate_order(112_000)[0], 16_000);
    }

    #[test]
    fn encodes_a_second_of_stereo() {
        let _mf = MfThread::enter().unwrap();
        let mut enc = AacEncoder::new(48_000, 2, 192_000).unwrap();
        assert_eq!(enc.asc, [0x11, 0x90]);
        let pcm: Vec<i16> = (0..48_000 * 2).map(|i| ((i as f32 * 0.05).sin() * 8000.0) as i16).collect();
        let mut out = Frames::default();
        for chunk in pcm.chunks(4096 * 2) {
            enc.push(chunk, &mut out).unwrap();
        }
        enc.finish(&mut out).unwrap();
        // 48000 samples plus the encoder's priming, 1024 per frame
        assert!((47..=50).contains(&out.sizes.len()), "{} frames", out.sizes.len());
        assert_eq!(out.data.len() as u32, out.sizes.iter().sum::<u32>());
    }
}
