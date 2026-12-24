// what the recorder needs to know about a source: how loud the user has it in My Mix, so a clip sounds
// like what they heard. it records the device, before any slider of ours. a named section and not the
// socket, the recorder reads it on every audio packet and keeps the last values when the engine restarts.
// the other end is clipdip/crates/audio/src/mix_gain.rs
use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError};

use windows::Win32::Foundation::HANDLE;
use windows::Win32::System::Memory::{CreateFileMappingW, FILE_MAP_ALL_ACCESS, MapViewOfFile, PAGE_READWRITE};
use windows::core::w;

const MAX: usize = 63;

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

pub(crate) struct ClipGains {
    table: &'static Table,
    last: Vec<(u64, f32)>,
}

static ENDPOINTS: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

/// windows endpoint id by source id, told by the thread that has the devices open
pub(crate) fn endpoints(found: impl Iterator<Item = (String, String)>) {
    *ENDPOINTS.lock().unwrap_or_else(PoisonError::into_inner) = Some(found.collect());
}

fn hash(endpoint: &str) -> u64 {
    endpoint.bytes().fold(0xcbf2_9ce4_8422_2325, |h, b| {
        (h ^ u64::from(b.to_ascii_lowercase())).wrapping_mul(0x0100_0000_01b3)
    })
}

impl ClipGains {
    pub(crate) fn open() -> Option<Self> {
        // the handle stays open as long as the engine runs. one the recorder still holds is taken over
        let view = unsafe {
            let handle = CreateFileMappingW(
                HANDLE(-1_isize as _),
                None,
                PAGE_READWRITE,
                0,
                size_of::<Table>() as u32,
                w!("Local\\SetsuMixClipGain"),
            )
            .inspect_err(|error| eprintln!("clip gain: {error}"))
            .ok()?;
            MapViewOfFile(handle, FILE_MAP_ALL_ACCESS, 0, 0, size_of::<Table>())
        };
        if view.Value.is_null() {
            return None;
        }
        Some(Self { table: unsafe { &*view.Value.cast::<Table>() }, last: vec![(0, -1.0)] })
    }

    pub(crate) fn set(&mut self, gain: impl Fn(&str) -> f32) {
        let endpoints = ENDPOINTS.lock().unwrap_or_else(PoisonError::into_inner);
        let Some(endpoints) = &*endpoints else { return };
        let mut now: Vec<_> = endpoints.iter().take(MAX).map(|(id, endpoint)| (hash(endpoint), gain(id))).collect();
        now.sort_by_key(|(endpoint, _)| *endpoint);
        if now == self.last {
            return;
        }
        let moved = now.len() != self.last.len() || now.iter().zip(&self.last).any(|(a, b)| a.0 != b.0);
        if moved {
            self.table.count.store(0, Ordering::Release);
        }
        for (entry, (endpoint, gain)) in self.table.entries.iter().zip(&now) {
            entry.endpoint.store(*endpoint, Ordering::Relaxed);
            entry.gain.store(gain.to_bits(), Ordering::Relaxed);
        }
        self.table.count.store(now.len() as u32, Ordering::Release);
        self.last = now;
    }
}
