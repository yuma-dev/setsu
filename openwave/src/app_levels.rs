// which app makes sound right now, and on which speaker. windows keeps a meter per session, and
// reading those catches what the routes cannot say: an app that picked its own device, or one that
// holds a stream open and plays nothing. the thread only runs while somebody looks

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use wasapi::{DeviceEnumerator, Direction};
use windows::Win32::Media::Audio::Endpoints::IAudioMeterInformation;
use windows::Win32::Media::Audio::{AudioSessionStateActive, IAudioSessionControl2, IAudioSessionManager2};
use windows::Win32::System::Com::{CLSCTX_ALL, CoUninitialize};
use windows::Win32::Foundation::S_OK;
use windows::core::Interface;

const SAMPLE: Duration = Duration::from_millis(33);
// a ding is over after a third of a second, 5 ms a look
const SESSIONS: Duration = Duration::from_millis(150);
// not a file, the page shows the name as it is
const WINDOWS: &str = "Windows sounds";
const DEVICES: Duration = Duration::from_secs(10);
const IDLE: Duration = Duration::from_secs(3);

#[derive(Clone, PartialEq)]
struct Heard {
    path: String,
    /// source id, none for a speaker that is not ours
    source: Option<String>,
    device: String,
    peak: f32,
}

#[derive(Default)]
struct Watch {
    asked: Option<Instant>,
    running: bool,
    now: Vec<Heard>,
}

static WATCH: Mutex<Watch> = Mutex::new(Watch { asked: None, running: false, now: Vec::new() });

/// every app that is playing, silence included. the first ask only starts the thread
pub fn now() -> Value {
    let Ok(mut watch) = WATCH.lock() else { return json!([]) };
    watch.asked = Some(Instant::now());
    if !watch.running {
        watch.running = std::thread::Builder::new().name("app-levels".into()).spawn(run).is_ok();
    }
    watch
        .now
        .iter()
        .map(|h| json!({ "path": h.path, "source": h.source, "device": h.device, "peak": h.peak }))
        .collect()
}

struct Speaker {
    manager: IAudioSessionManager2,
    source: Option<String>,
    name: String,
}

struct Session {
    meter: IAudioMeterInformation,
    path: String,
    speaker: usize,
}

fn run() {
    let com = wasapi::initialize_mta().is_ok();
    watch();
    if com {
        unsafe { CoUninitialize() };
    }
}

fn watch() {
    let mut speakers = Vec::new();
    let mut sessions = Vec::new();
    let mut paths = HashMap::new();
    let (mut devices_at, mut sessions_at) = (None::<Instant>, None::<Instant>);
    let due = |at: Option<Instant>, every| at.is_none_or(|t| t.elapsed() >= every);
    loop {
        if due(devices_at, DEVICES) {
            speakers = open_speakers();
            paths.clear();
            devices_at = Some(Instant::now());
            sessions_at = None;
        }
        if due(sessions_at, SESSIONS) {
            sessions = open_sessions(&speakers, &mut paths);
            sessions_at = Some(Instant::now());
        }
        let now = merge(sessions.iter().map(|s: &Session| {
            let speaker = &speakers[s.speaker];
            Heard {
                path: s.path.clone(),
                source: speaker.source.clone(),
                device: speaker.name.clone(),
                peak: unsafe { s.meter.GetPeakValue() }.unwrap_or(0.0),
            }
        }));
        let Ok(mut watch) = WATCH.lock() else { return };
        if watch.asked.is_none_or(|t| t.elapsed() > IDLE) {
            *watch = Watch::default();
            return;
        }
        watch.now = now;
        drop(watch);
        std::thread::sleep(SAMPLE);
    }
}

// a browser has a session per tab group, that is still one app on one speaker
fn merge(all: impl Iterator<Item = Heard>) -> Vec<Heard> {
    let mut out: Vec<Heard> = Vec::new();
    for h in all {
        match out.iter_mut().find(|o| o.device == h.device && o.path.eq_ignore_ascii_case(&h.path)) {
            Some(o) => o.peak = o.peak.max(h.peak),
            None => out.push(h),
        }
    }
    out
}

fn open_speakers() -> Vec<Speaker> {
    let Ok(all) = DeviceEnumerator::new().and_then(|e| e.get_device_collection(Direction::Render)) else {
        return Vec::new();
    };
    (&all)
        .into_iter()
        .flatten()
        .filter_map(|device| {
            let manager = unsafe { device.as_immdevice().Activate(CLSCTX_ALL, None) }.ok()?;
            let source = crate::wave_endpoints::virtual_serial_from_id(&device.get_id().ok()?);
            Some(Speaker { manager, source, name: device.get_friendlyname().unwrap_or_default() })
        })
        .collect()
}

fn open_sessions(speakers: &[Speaker], paths: &mut HashMap<u32, String>) -> Vec<Session> {
    let mut out = Vec::new();
    for (index, speaker) in speakers.iter().enumerate() {
        let Ok(list) = (unsafe { speaker.manager.GetSessionEnumerator() }) else { continue };
        for i in 0..unsafe { list.GetCount() }.unwrap_or(0) {
            let mut open = || unsafe {
                let session = list.GetSession(i).ok()?;
                if session.GetState().ok()? != AudioSessionStateActive {
                    return None;
                }
                let control = session.cast::<IAudioSessionControl2>().ok()?;
                let path = if control.IsSystemSoundsSession() == S_OK {
                    WINDOWS.to_owned()
                } else {
                    let pid = control.GetProcessId().ok()?;
                    // ours is every mix that plays somewhere
                    if pid == std::process::id() {
                        return None;
                    }
                    // some run as another user and do not tell their path, they still make sound
                    let name = || crate::app_routing::process_path(pid).unwrap_or_else(|| "Unknown app".into());
                    paths.entry(pid).or_insert_with(name).clone()
                };
                Some(Session { meter: session.cast().ok()?, path, speaker: index })
            };
            out.extend(open());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_tabs_are_one_app_and_two_speakers_are_two() {
        let heard = |path: &str, device: &str, peak| Heard { path: path.into(), source: None, device: device.into(), peak };
        let got = merge([heard(r"C:\zen.exe", "a", 0.2), heard(r"c:\Zen.exe", "a", 0.5), heard(r"C:\zen.exe", "b", 0.1)].into_iter());
        assert!(got == [heard(r"C:\zen.exe", "a", 0.5), heard(r"C:\zen.exe", "b", 0.1)]);
    }

    // reads the real pc, plays nothing. cargo test app_levels -- --ignored --nocapture
    #[test]
    #[ignore = "reads the real devices"]
    fn what_plays_now() {
        now();
        for _ in 0..4 {
            std::thread::sleep(Duration::from_millis(700));
            println!("{}", now());
        }
        let _com = wasapi::initialize_mta();
        let t = Instant::now();
        let speakers = open_speakers();
        println!("{} speakers {:?}", speakers.len(), t.elapsed());
        let (t, mut paths) = (Instant::now(), HashMap::new());
        let sessions = open_sessions(&speakers, &mut paths);
        println!("{} playing {:?}", sessions.len(), t.elapsed());
        let t = Instant::now();
        for s in &sessions {
            let _ = unsafe { s.meter.GetPeakValue() };
        }
        println!("one look {:?}", t.elapsed());
    }
}
