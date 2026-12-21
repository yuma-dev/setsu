// glitch counters the engine logs for the stability log, bumped from the audio threads
use std::sync::atomic::{AtomicU64, Ordering};

// a drift buffer ran dry and faded out. a source that just stopped sending counts too
pub static DRIFT_UNDERRUNS: AtomicU64 = AtomicU64::new(0);
// the mic chain block was not back in time, that block is smoothed silence
pub static CHAIN_MISSES: AtomicU64 = AtomicU64::new(0);
// the mic chain worker fell so far behind the send queue was full
pub static CHAIN_OVERRUNS: AtomicU64 = AtomicU64::new(0);

// an app path ran dry and its source was back within 300 ms, so this was heard
pub static PLAYBACK_GLITCHES: AtomicU64 = AtomicU64::new(0);
// biggest extra buffering any app path grew to after glitches, ms
pub static MAX_CUSHION_MS: AtomicU64 = AtomicU64::new(0);

// a usbip urb went out a full period or more behind its schedule, the stream catches up after
pub static USBIP_LATE: AtomicU64 = AtomicU64::new(0);
pub static USBIP_LATE_MAX_US: AtomicU64 = AtomicU64::new(0);

pub fn raise(counter: &AtomicU64, value: u64) {
    counter.fetch_max(value, Ordering::Relaxed);
}

pub fn bump(counter: &AtomicU64) {
    counter.fetch_add(1, Ordering::Relaxed);
}

pub fn snapshot() -> [u64; 3] {
    [&DRIFT_UNDERRUNS, &CHAIN_MISSES, &CHAIN_OVERRUNS].map(|c| c.load(Ordering::Relaxed))
}

pub fn playback() -> [u64; 2] {
    [&PLAYBACK_GLITCHES, &MAX_CUSHION_MS].map(|c| c.load(Ordering::Relaxed))
}

// one line per glitch for glitches.jsonl, filled from the audio threads with try_lock so a
// busy reader never blocks audio. a full queue drops events, the counters above still count
pub struct Glitch {
    pub unix_ms: u64,
    pub path: std::sync::Arc<str>,
    pub kind: &'static str,
    // how long the source was gone, ms. none for a render underflow
    pub gap_ms: Option<u32>,
    pub fill: u32,
    pub target: u32,
    pub want: u32,
}

static GLITCHES: std::sync::Mutex<Vec<Glitch>> = std::sync::Mutex::new(Vec::new());
pub static RENDER_UNDERFLOWS: AtomicU64 = AtomicU64::new(0);
const MAX_QUEUED: usize = 512;

pub fn record(glitch: Glitch) {
    if let Ok(mut queue) = GLITCHES.try_lock()
        && queue.len() < MAX_QUEUED
    {
        queue.push(glitch);
    }
}

pub fn take_glitches() -> Vec<Glitch> {
    GLITCHES.lock().map(|mut q| std::mem::take(&mut *q)).unwrap_or_default()
}

pub fn unix_ms() -> u64 {
    std::time::UNIX_EPOCH.elapsed().map_or(0, |d| d.as_millis() as u64)
}
