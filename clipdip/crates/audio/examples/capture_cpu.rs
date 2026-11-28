//! cpu of the capture loop on its own: default output loopback plus default mic for N seconds
//! (`cargo run --release -p clipdip-audio --example capture_cpu -- 20`). play something so the
//! loopback has packets, the recorder spends most of its day like that

use clipdip_audio::{AudioCapture, AudioKind};
use clipdip_ringbuf::{MediaClock, PacketRing};
use std::sync::Arc;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::FILETIME;
use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};

fn cpu_ms() -> f64 {
    let (mut a, mut b, mut k, mut u) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
    unsafe { GetProcessTimes(GetCurrentProcess(), &mut a, &mut b, &mut k, &mut u) }.unwrap();
    let t = |f: FILETIME| ((f.dwHighDateTime as u64) << 32 | f.dwLowDateTime as u64) as f64 / 10_000.0;
    t(k) + t(u)
}

fn main() -> anyhow::Result<()> {
    let secs: u64 = std::env::args().nth(1).and_then(|s| s.parse().ok()).unwrap_or(20);
    let ring = Arc::new(PacketRing::new(512 << 20));
    let clock = Arc::new(MediaClock::new());
    let a = AudioCapture::start(AudioKind::SystemLoopback, 1, None, Arc::clone(&ring), Arc::clone(&clock))?;
    let b = AudioCapture::start(AudioKind::Microphone, 2, None, Arc::clone(&ring), Arc::clone(&clock))?;
    std::thread::sleep(Duration::from_secs(1));
    let (c0, t0) = (cpu_ms(), Instant::now());
    std::thread::sleep(Duration::from_secs(secs));
    let (c1, wall) = (cpu_ms(), t0.elapsed().as_secs_f64() * 1000.0);
    println!(
        "{:.0} ms cpu over {:.0} ms = {:.2}% of a core, ring {:?}",
        c1 - c0,
        wall,
        100.0 * (c1 - c0) / wall,
        ring.stats()
    );
    a.stop();
    b.stop();
    Ok(())
}
