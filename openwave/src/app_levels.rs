// which app makes sound right now, and on which speaker. windows keeps a meter per session, and
// reading those catches what the routes cannot say: an app that picked its own device, or one that
// holds a stream open and plays nothing. the thread only runs while somebody looks
//
// an app that records a speaker (room, tv view, obs) has a session there too, windows marks it in no way
// and its meter shows what everybody else plays. but it follows that exactly, two players never do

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
    ears: Vec<Ear>,
}

/// an app that records one of our speakers, or a mix as its mic
#[derive(Clone, PartialEq)]
struct Ear {
    path: String,
    at: String,
}

// by speaker and lowercase path. kept while nobody looks, an app that listens still does later
static JUDGED: Mutex<Vec<Judged>> = Mutex::new(Vec::new());
// under this the ratio of two meters is mostly rounding
const LOUD: f32 = 0.0005;
const SURE: i32 = 8;
const MOST: i32 = 40;

struct Judged {
    device: String,
    path: String,
    ratio: f32,
    /// goes up while it only follows another app, down while it is loud on its own
    score: i32,
    listens: bool,
    /// looks at it open and silent, listeners collect these all day
    silent: u32,
}

/// takes one look at a speaker into account, `rank` is how likely an app is to be the one that plays
fn judge(judged: &mut Vec<Judged>, device: &str, apps: &[(&str, f32)], rank: impl Fn(&str) -> u8) {
    let top = apps.iter().fold(0.0f32, |top, (_, peak)| top.max(*peak));
    let mut follow = Vec::new();
    for (path, peak) in apps {
        let path = path.to_lowercase();
        let at = judged.iter().position(|j| j.device == device && j.path == path).unwrap_or_else(|| {
            judged.push(Judged { device: device.into(), path, ratio: 0.0, score: 0, listens: false, silent: 0 });
            judged.len() - 1
        });
        let j = &mut judged[at];
        if *peak < LOUD {
            j.silent += u32::from(*peak == 0.0);
            continue;
        }
        let ratio = peak / top;
        if (ratio - j.ratio).abs() < 0.004 {
            follow.push(at);
        } else {
            j.score -= 2;
        }
        j.ratio = ratio;
    }
    let first = follow.iter().copied().min_by_key(|&at| (rank(&judged[at].path), judged[at].silent));
    for at in follow {
        judged[at].score += if Some(at) == first { -1 } else { 1 };
    }
    for j in judged.iter_mut().filter(|j| j.device == device) {
        j.score = j.score.clamp(-MOST, MOST);
        j.listens = if j.listens { j.score > 0 } else { j.score >= SURE };
    }
}

// ours is every mix that plays somewhere, so it never only listens
fn rank(path: &str) -> u8 {
    if path.is_empty() || path.eq_ignore_ascii_case(WINDOWS) {
        return 0;
    }
    match crate::auto_apps::plays(path) {
        Some(true) => 0,
        None => 1,
        Some(false) => 2,
    }
}

/// it only records what others play, as far as anybody saw
pub fn listens(path: &str) -> bool {
    if crate::auto_apps::recorder(path) {
        return true;
    }
    let path = path.to_lowercase();
    let Ok(judged) = JUDGED.lock() else { return false };
    let mut all = judged.iter().filter(|j| j.path == path).peekable();
    all.peek().is_some() && all.clone().any(|j| j.listens) && !all.any(|j| !j.listens && j.score < -SURE)
}

static WATCH: Mutex<Watch> = Mutex::new(Watch { asked: None, running: false, now: Vec::new(), ears: Vec::new() });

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

/// who listens to what, as of the last `now`
pub fn ears() -> Value {
    let Ok(watch) = WATCH.lock() else { return json!([]) };
    watch.ears.iter().map(|e| json!({ "path": e.path, "at": e.at })).collect()
}

struct Speaker {
    manager: IAudioSessionManager2,
    /// one of our mixes. who has that open records it, there is no doubt like with a speaker
    mic: bool,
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
        let mut ears = Vec::new();
        for s in sessions.iter().filter(|s: &&Session| speakers[s.speaker].mic && !s.path.is_empty()) {
            let at = speakers[s.speaker].source.clone().unwrap_or_default();
            ears.push(Ear { path: s.path.clone(), at });
        }
        let now = merge(sessions.iter().filter(|s| !speakers[s.speaker].mic).map(|s| {
            let speaker = &speakers[s.speaker];
            Heard {
                path: s.path.clone(),
                source: speaker.source.clone(),
                device: speaker.name.clone(),
                peak: unsafe { s.meter.GetPeakValue() }.unwrap_or(0.0),
            }
        }));
        let now = players(now, &mut ears);
        let Ok(mut watch) = WATCH.lock() else { return };
        if watch.asked.is_none_or(|t| t.elapsed() > IDLE) {
            *watch = Watch::default();
            return;
        }
        watch.now = now;
        watch.ears = ears;
        drop(watch);
        std::thread::sleep(SAMPLE);
    }
}

fn players(all: Vec<Heard>, ears: &mut Vec<Ear>) -> Vec<Heard> {
    let Ok(mut judged) = JUDGED.lock() else { return all };
    let mut devices: Vec<&str> = all.iter().map(|h| h.device.as_str()).collect();
    devices.dedup();
    for device in devices {
        let apps: Vec<_> = all.iter().filter(|h| h.device == device).map(|h| (h.path.as_str(), h.peak)).collect();
        judge(&mut judged, device, &apps, rank);
    }
    let listens = |h: &Heard| {
        let path = h.path.to_lowercase();
        crate::auto_apps::recorder(&path) || judged.iter().any(|j| j.listens && j.path == path && j.device == h.device)
    };
    let (listen, play): (Vec<_>, Vec<_>) = all.into_iter().filter(|h| !h.path.is_empty()).partition(listens);
    ears.extend(listen.into_iter().filter_map(|h| Some(Ear { at: h.source?, path: h.path })));
    play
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
    let mut out = Vec::new();
    for direction in [Direction::Render, Direction::Capture] {
        let mic = matches!(direction, Direction::Capture);
        let Ok(all) = DeviceEnumerator::new().and_then(|e| e.get_device_collection(direction)) else { continue };
        out.extend((&all).into_iter().flatten().filter_map(|device| {
            let source = crate::wave_endpoints::virtual_serial_from_id(&device.get_id().ok()?);
            if mic && source.is_none() {
                return None;
            }
            let manager = unsafe { device.as_immdevice().Activate(CLSCTX_ALL, None) }.ok()?;
            Some(Speaker { manager, mic, source, name: device.get_friendlyname().unwrap_or_default() })
        }));
    }
    out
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
                    // some run as another user and do not tell their path, they still make sound
                    if pid == std::process::id() {
                        return Some(Session { meter: session.cast().ok()?, path: String::new(), speaker: index });
                    }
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

    #[test]
    fn who_only_follows_is_not_a_player() {
        let mut judged = Vec::new();
        let rank = |path: &str| u8::from(path != "spotify.exe");
        let hears = |judged: &[Judged], path: &str| judged.iter().any(|j| j.path == path && j.listens);
        // waits for music all day
        for _ in 0..20 {
            judge(&mut judged, "a", &[("Room.exe", 0.0)], rank);
        }
        let music = |i: i32| 0.2 + 0.1 * (i as f32 * 0.7).sin();
        for i in 0..12 {
            let p = music(i);
            judge(&mut judged, "a", &[("Room.exe", p), ("Spotify.exe", p), ("tv.exe", p * 0.8)], rank);
        }
        assert!(hears(&judged, "room.exe") && hears(&judged, "tv.exe") && !hears(&judged, "spotify.exe"));
        // nobody has heard of either, the one that was silent all along is the listener
        for _ in 0..12 {
            judge(&mut judged, "b", &[("Room.exe", 0.0)], rank);
        }
        for i in 0..12 {
            judge(&mut judged, "b", &[("Room.exe", music(i)), ("song.exe", music(i))], rank);
        }
        assert_eq!(judged.iter().filter(|j| j.device == "b" && j.listens).count(), 1);
        assert!(!judged.iter().any(|j| j.device == "b" && j.path == "song.exe" && j.listens));
        // it starts to play something itself
        for i in 0..60 {
            judge(&mut judged, "a", &[("Room.exe", music(i * 3)), ("Spotify.exe", music(i))], rank);
        }
        assert!(!judged.iter().any(|j| j.device == "a" && j.path == "room.exe" && j.listens));
        // two players at once stay two players
        for i in 0..60 {
            judge(&mut judged, "c", &[("Spotify.exe", music(i)), ("game.exe", music(i * 5 + 2) * 0.6)], rank);
        }
        assert!(!judged.iter().any(|j| j.device == "c" && j.listens));
    }

    // reads the real pc, plays nothing. cargo test app_levels -- --ignored --nocapture
    #[test]
    #[ignore = "reads the real devices"]
    fn what_plays_now() {
        now();
        for _ in 0..4 {
            std::thread::sleep(Duration::from_millis(700));
            println!("{}\nears {}", now(), ears());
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
