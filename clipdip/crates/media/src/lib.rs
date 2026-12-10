//! media work without an ffmpeg process: mp4 writing, h264/av1 bitstream parsing and aac through
//! the Media Foundation encoder windows ships. the recorder muxes its saves with it; each ffmpeg
//! spawn costs ~125 ms warm and over a second when Defender scans the exe first

pub mod aac;
pub mod analysis;
pub mod av1;
mod bits;
mod clip;
#[cfg(feature = "decode")]
pub mod decode;
pub mod demux;
pub mod h264;
pub mod mp4;
pub mod resample;
pub mod wav;

pub use clip::{write_clip, ClipAudio, ClipVideo, Frame, Unsupported, VerifyFailed, VideoCodec, WriteStats, ENCODER_TAG};
