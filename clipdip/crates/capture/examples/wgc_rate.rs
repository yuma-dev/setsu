//! How often WGC really hands us a new frame on output 0, and how many repeats the
//! recorder's 60 Hz tick + drain gets out of that. Run it with a game moving on screen:
//! `cargo run --release -p clipdip-capture --example wgc_rate -- [secs per phase]`
//! Phases: recorder pattern and 1 ms polling, each with the default MinUpdateInterval
//! and with it set to 1 ms.

use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use windows::core::Interface;
use windows::Foundation::TimeSpan;
use windows::Graphics::Capture::{
    Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Win32::Foundation::HMODULE;
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION,
};
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
use windows::Win32::System::WinRT::Direct3D11::CreateDirect3D11DeviceFromDXGIDevice;
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};

struct Cap {
    pool: Direct3D11CaptureFramePool,
    session: GraphicsCaptureSession,
    _item: GraphicsCaptureItem,
}

impl Drop for Cap {
    fn drop(&mut self) {
        let _ = self.session.Close();
        let _ = self.pool.Close();
    }
}

fn open(device: &ID3D11Device, min_interval_100ns: Option<i64>) -> Result<Cap> {
    unsafe {
        let dxgi: IDXGIDevice = device.cast()?;
        let output = dxgi.GetAdapter()?.EnumOutputs(0).context("no output 0")?;
        let desc = output.GetDesc()?;
        let name = String::from_utf16_lossy(&desc.DeviceName);
        let interop = windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?;
        let item: GraphicsCaptureItem = interop.CreateForMonitor(desc.Monitor)?;
        let winrt: IDirect3DDevice = CreateDirect3D11DeviceFromDXGIDevice(&dxgi)?.cast()?;
        // same pool shape as wgc.rs
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &winrt,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            2,
            item.Size()?,
        )?;
        let session = pool.CreateCaptureSession(&item)?;
        let _ = session.SetIsCursorCaptureEnabled(true);
        let _ = session.SetIsBorderRequired(false);
        let before = session.MinUpdateInterval().map(|t| t.Duration);
        if let Some(v) = min_interval_100ns {
            if let Err(e) = session.SetMinUpdateInterval(TimeSpan { Duration: v }) {
                println!("  SetMinUpdateInterval failed: {e}");
            }
        }
        let after = session.MinUpdateInterval().map(|t| t.Duration);
        println!(
            "  output 0 = {}  MinUpdateInterval default {:?} now {:?} (100ns units)",
            name.trim_end_matches('\0'),
            before,
            after
        );
        session.StartCapture()?;
        Ok(Cap {
            pool,
            session,
            _item: item,
        })
    }
}

/// drains the pool, returns how many frames came out and their SystemRelativeTime
fn drain(cap: &Cap, stamps: &mut Vec<i64>) -> usize {
    let mut n = 0;
    while let Ok(f) = cap.pool.TryGetNextFrame() {
        if let Ok(t) = f.SystemRelativeTime() {
            stamps.push(t.Duration);
        }
        let _ = f.Close();
        n += 1;
    }
    n
}

fn report(label: &str, stamps: &[i64], ticks: Option<(u32, u32, [u32; 4])>, secs: f64) {
    println!("{label}");
    if stamps.len() > 1 {
        let mut gaps: Vec<f64> = stamps
            .windows(2)
            .map(|w| (w[1] - w[0]) as f64 / 1e4)
            .collect();
        let n = gaps.len();
        gaps.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let pct = |p: f64| gaps[((n as f64 * p) as usize).min(n - 1)];
        let over = |ms: f64| gaps.iter().filter(|&&g| g > ms).count();
        println!(
            "  frames {}  = {:.1}/s   gap ms p10 {:.2} p50 {:.2} p90 {:.2} p99 {:.2} max {:.2}",
            stamps.len(),
            stamps.len() as f64 / secs,
            pct(0.10),
            pct(0.50),
            pct(0.90),
            pct(0.99),
            gaps[n - 1]
        );
        println!(
            "  gaps > 7 ms {}  > 12 ms {}  > 17 ms {}  > 34 ms {}",
            over(7.0),
            over(12.0),
            over(17.0),
            over(34.0)
        );
    } else {
        println!("  frames {} (nothing moving on screen?)", stamps.len());
    }
    if let Some((total, repeats, per)) = ticks {
        println!(
            "  60 Hz ticks {total}  repeats {repeats} ({:.1}%)  drained per tick: 0={} 1={} 2={} 3+={}",
            repeats as f64 * 100.0 / total.max(1) as f64,
            per[0],
            per[1],
            per[2],
            per[3]
        );
    }
}

/// the recorder loop from pipeline.rs: fixed 60 Hz tick, take newest, repeat if none
fn recorder_pattern(cap: &Cap, secs: f64) -> (Vec<i64>, (u32, u32, [u32; 4])) {
    let interval = Duration::from_secs_f64(1.0 / 60.0);
    let end = Instant::now() + Duration::from_secs_f64(secs);
    let mut next_at = Instant::now();
    let mut stamps = Vec::new();
    let (mut total, mut repeats, mut per) = (0u32, 0u32, [0u32; 4]);
    // let the first frame in before counting
    std::thread::sleep(Duration::from_millis(200));
    drain(cap, &mut Vec::new());
    while Instant::now() < end {
        let now = Instant::now();
        if now < next_at {
            std::thread::sleep(next_at - now);
        }
        next_at = next_at.max(now) + interval;
        let n = drain(cap, &mut stamps);
        total += 1;
        if n == 0 {
            repeats += 1;
        }
        per[n.min(3)] += 1;
    }
    (stamps, (total, repeats, per))
}

fn fast_poll(cap: &Cap, secs: f64) -> Vec<i64> {
    let end = Instant::now() + Duration::from_secs_f64(secs);
    let mut stamps = Vec::new();
    std::thread::sleep(Duration::from_millis(200));
    drain(cap, &mut Vec::new());
    while Instant::now() < end {
        drain(cap, &mut stamps);
        std::thread::sleep(Duration::from_millis(1));
    }
    stamps
}

/// the shipped capturer from src/wgc.rs on the pipeline's tick, counting was_repeat
fn real_capturer(secs: f64) -> Result<()> {
    let (mut cap, _device, _ctx) =
        clipdip_capture::Capturer::create(clipdip_capture::CaptureBackend::Wgc, 0, true)?;
    let interval = Duration::from_secs_f64(1.0 / 60.0);
    std::thread::sleep(Duration::from_millis(200));
    let _ = cap.acquire_frame(0)?;
    let end = Instant::now() + Duration::from_secs_f64(secs);
    let mut next_at = Instant::now();
    let (mut total, mut repeats) = (0u32, 0u32);
    while Instant::now() < end {
        let now = Instant::now();
        if now < next_at {
            std::thread::sleep(next_at - now);
        }
        next_at = next_at.max(now) + interval;
        if let Some(f) = cap.acquire_frame(0)? {
            total += 1;
            if f.was_repeat {
                repeats += 1;
            }
        }
    }
    println!(
        "real WgcCapturer: ticks {total}  repeats {repeats} ({:.1}%)",
        repeats as f64 * 100.0 / total.max(1) as f64
    );
    Ok(())
}

fn main() -> Result<()> {
    let secs: f64 = std::env::args()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(10.0);
    if std::env::args().any(|a| a == "--real") {
        return real_capturer(secs);
    }
    unsafe {
        let _ = RoInitialize(RO_INIT_MULTITHREADED);
    }
    let mut device = None;
    unsafe {
        D3D11CreateDevice(
            None,
            D3D_DRIVER_TYPE_HARDWARE,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            None,
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            None,
        )?;
    }
    let device = device.context("no d3d11 device")?;

    for (name, min) in [
        ("default MinUpdateInterval", None),
        ("MinUpdateInterval 1 ms", Some(10_000)),
    ] {
        println!("\n== {name}");
        let cap = open(&device, min)?;
        let (stamps, ticks) = recorder_pattern(&cap, secs);
        report(
            "recorder pattern (60 Hz tick, drain to newest)",
            &stamps,
            Some(ticks),
            secs,
        );
        drop(cap);

        let cap = open(&device, min)?;
        let stamps = fast_poll(&cap, secs);
        report("1 ms polling (true arrival rate)", &stamps, None, secs);
    }
    Ok(())
}
