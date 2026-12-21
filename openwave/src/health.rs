// glitch counters the engine logs for the stability log, bumped from the audio threads
use std::sync::atomic::{AtomicU64, Ordering};

// a drift buffer ran dry and faded out. a source that just stopped sending counts too
pub static DRIFT_UNDERRUNS: AtomicU64 = AtomicU64::new(0);
// the mic chain block was not back in time, that block is smoothed silence
pub static CHAIN_MISSES: AtomicU64 = AtomicU64::new(0);
// the mic chain worker fell so far behind the send queue was full
pub static CHAIN_OVERRUNS: AtomicU64 = AtomicU64::new(0);

pub fn bump(counter: &AtomicU64) {
    counter.fetch_add(1, Ordering::Relaxed);
}

pub fn snapshot() -> [u64; 3] {
    [&DRIFT_UNDERRUNS, &CHAIN_MISSES, &CHAIN_OVERRUNS].map(|c| c.load(Ordering::Relaxed))
}
