//! How loud the user has a Setsu Mix source in My Mix, so its track sounds like what they heard.
//! The loopback is taken before the mixer's sliders. The engine writes this section,
//! openwave/src/clip_gain.rs, same layout there.

use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::time::{Duration, Instant};
use windows::core::w;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::System::Memory::{
    MapViewOfFile, OpenFileMappingW, UnmapViewOfFile, FILE_MAP_READ, MEMORY_MAPPED_VIEW_ADDRESS,
};

const MAX: usize = 63;
// a pc without Setsu Mix looks for it this often
const LOOK_AGAIN: Duration = Duration::from_secs(5);

#[repr(C)]
struct Entry {
    endpoint: AtomicU64,
    gain: AtomicU32,
    _pad: u32,
}

#[repr(C)]
struct Table {
    count: AtomicU32,
    _pad: [u32; 3],
    entries: [Entry; MAX],
}

struct View(HANDLE, MEMORY_MAPPED_VIEW_ADDRESS);

impl View {
    fn open() -> Option<Self> {
        unsafe {
            let handle = OpenFileMappingW(FILE_MAP_READ.0, false, w!("Local\\SetsuMixClipGain")).ok()?;
            let view = MapViewOfFile(handle, FILE_MAP_READ, 0, 0, std::mem::size_of::<Table>());
            if view.Value.is_null() {
                let _ = CloseHandle(handle);
                return None;
            }
            Some(Self(handle, view))
        }
    }

    fn table(&self) -> &Table {
        // SAFETY: mapped for size_of::<Table>() as long as self lives, only atomics inside
        unsafe { &*self.1.Value.cast::<Table>() }
    }
}

impl Drop for View {
    fn drop(&mut self) {
        unsafe {
            let _ = UnmapViewOfFile(self.1);
            let _ = CloseHandle(self.0);
        }
    }
}

pub struct MixGain {
    endpoint: u64,
    view: Option<View>,
    looked: Option<Instant>,
}

fn hash(endpoint: &str) -> u64 {
    endpoint.bytes().fold(0xcbf2_9ce4_8422_2325, |h, b| {
        (h ^ u64::from(b.to_ascii_lowercase())).wrapping_mul(0x0100_0000_01b3)
    })
}

fn find(table: &Table, endpoint: u64) -> Option<f32> {
    let count = (table.count.load(Ordering::Acquire) as usize).min(MAX);
    let entry = table.entries[..count].iter().find(|e| e.endpoint.load(Ordering::Relaxed) == endpoint)?;
    let gain = f32::from_bits(entry.gain.load(Ordering::Relaxed));
    gain.is_finite().then_some(gain.clamp(0.0, 1.0))
}

impl MixGain {
    pub fn new(endpoint: &str) -> Self {
        Self { endpoint: hash(endpoint), view: None, looked: None }
    }

    /// None for a device that is no source of the mixer
    pub fn now(&mut self) -> Option<f32> {
        if self.view.is_none() && self.looked.map_or(true, |at| at.elapsed() > LOOK_AGAIN) {
            self.looked = Some(Instant::now());
            self.view = View::open();
        }
        find(self.view.as_ref()?.table(), self.endpoint)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_device_finds_its_own_gain_in_any_case() {
        // SAFETY: all zero is a valid table
        let table: Table = unsafe { std::mem::zeroed() };
        table.entries[0].endpoint.store(hash("{0.0.0}.{AB}"), Ordering::Relaxed);
        table.entries[0].gain.store(0.25_f32.to_bits(), Ordering::Relaxed);
        assert_eq!(find(&table, hash("{0.0.0}.{ab}")), None);
        table.count.store(1, Ordering::Relaxed);
        assert_eq!(find(&table, hash("{0.0.0}.{ab}")), Some(0.25));
        assert_eq!(find(&table, hash("{0.0.0}.{cd}")), None);
        assert_eq!(std::mem::size_of::<Table>(), 1024);
    }
}
