// engine without the slint ui, driven by setsu over a localhost socket.
// one json object per line. the first line from a client must be {"token": "..."},
// the token and port are in control.json beside config.json

use crate::{Bus, Level, Mixer};
use serde_json::{Value, json};
use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

const IDLE_TICK: Duration = Duration::from_millis(50);
// setsu polls meters at ~30 hz while the audio tab is open
const METER_TICK: Duration = Duration::from_millis(16);
const METERS_HOLD: Duration = Duration::from_secs(1);
const MAX_LINE: usize = 64 * 1024;
const HEALTH_EVERY: Duration = Duration::from_secs(60);
// keeps a few weeks of minutes, then starts over with the last half
const HEALTH_MAX_BYTES: u64 = 4 * 1024 * 1024;

struct Request {
    body: Value,
    reply: Sender<Value>,
}

pub fn control_path() -> Option<PathBuf> {
    crate::config::config_path().map(|path| path.with_file_name("control.json"))
}

fn token() -> String {
    // RandomState keys come from the os rng, two of them give 128 bits
    let part = || {
        let mut h = RandomState::new().build_hasher();
        h.write_u128(std::time::UNIX_EPOCH.elapsed().map_or(0, |d| d.as_nanos()));
        h.finish()
    };
    format!("{:016x}{:016x}", part(), part())
}

pub fn run(mut mixer: Mixer) -> Result<(), Box<dyn std::error::Error>> {
    mixer.apply_config();
    mixer.pending_effects_restore = true;

    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    let port = listener.local_addr()?.port();
    let token = token();
    let (tx, rx) = mpsc::channel::<Request>();
    {
        let token = token.clone();
        std::thread::Builder::new().name("control".into()).spawn(move || {
            for stream in listener.incoming().flatten() {
                let tx = tx.clone();
                let token = token.clone();
                let _ = std::thread::Builder::new()
                    .name("control-client".into())
                    .spawn(move || serve_client(stream, &token, &tx));
            }
        })?;
    }
    let control = control_path().ok_or("APPDATA is not set")?;
    if let Some(dir) = control.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let info = json!({ "port": port, "token": token, "pid": std::process::id() });
    std::fs::write(&control, serde_json::to_vec(&info)?)?;
    append_health(&json!({
        "t": std::time::UNIX_EPOCH.elapsed().map_or(0, |d| d.as_secs()),
        "event": "start",
        "version": env!("CARGO_PKG_VERSION"),
        // from process creation, so it includes loading the exe and config
        "ready_ms": process_age_ms(),
    }));

    let result = event_loop(&mut mixer, &rx);
    mixer.persist_config();
    mixer.hardware.stop();
    mixer.finish_autosave();
    // only remove it if it is still ours, a newer engine may have replaced it
    if std::fs::read(&control)
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .is_some_and(|v| v["pid"] == std::process::id())
    {
        let _ = std::fs::remove_file(&control);
    }
    result
}

fn event_loop(mixer: &mut Mixer, rx: &Receiver<Request>) -> Result<(), Box<dyn std::error::Error>> {
    let mut last_save = Instant::now();
    let mut health = Health::new();
    let mut next_tick = Instant::now();
    let mut meters_until: Option<Instant> = None;
    loop {
        let wait = next_tick.saturating_duration_since(Instant::now());
        match rx.recv_timeout(wait) {
            Ok(request) => {
                if request.body["cmd"] == "meters" {
                    if meters_until.is_none() {
                        mixer.controls.set_ui_interval(Some(METER_TICK), snapshot_ready);
                    }
                    meters_until = Some(Instant::now() + METERS_HOLD);
                }
                let quit = request.body["cmd"] == "quit";
                let reply = handle(mixer, &request.body);
                let _ = request.reply.send(reply);
                if quit {
                    return Ok(());
                }
                continue;
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return Ok(()),
        }

        if meters_until.is_some_and(|t| Instant::now() >= t) {
            meters_until = None;
            mixer.controls.set_ui_interval(None, snapshot_ready);
        }
        mixer.tick_backend();
        if health.last.elapsed() >= HEALTH_EVERY {
            health.log(mixer);
        }
        if last_save.elapsed() >= Duration::from_secs(10) {
            mixer.persist_config();
            last_save = Instant::now();
        }
        next_tick = Instant::now() + if meters_until.is_some() { METER_TICK } else { IDLE_TICK };
    }
}

// the event loop polls on its own cadence, nothing to wake
fn snapshot_ready() {}

fn serve_client(stream: TcpStream, token: &str, tx: &Sender<Request>) {
    let _ = stream.set_nodelay(true);
    let Ok(mut writer) = stream.try_clone() else { return };
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    let mut authed = false;
    loop {
        line.clear();
        match (&mut reader).take(MAX_LINE as u64).read_line(&mut line) {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        let Ok(body) = serde_json::from_str::<Value>(&line) else {
            let _ = writeln!(writer, "{}", json!({ "error": "bad json" }));
            continue;
        };
        if !authed {
            if body["token"].as_str() != Some(token) {
                let _ = writeln!(writer, "{}", json!({ "error": "bad token" }));
                return;
            }
            authed = true;
            let hello = json!({ "ok": true, "version": env!("CARGO_PKG_VERSION"), "pid": std::process::id() });
            let _ = writeln!(writer, "{hello}");
            continue;
        }
        let id = body.get("id").cloned().unwrap_or(Value::Null);
        let (reply_tx, reply_rx) = mpsc::channel();
        if tx.send(Request { body, reply: reply_tx }).is_err() {
            return;
        }
        let Ok(mut reply) = reply_rx.recv() else { return };
        reply["id"] = id;
        if writeln!(writer, "{reply}").is_err() {
            return;
        }
    }
}

fn bus(value: &Value) -> Option<Bus> {
    match value.as_str()? {
        "monitor" => Some(Bus::Monitor),
        "stream" => Some(Bus::Stream),
        _ => None,
    }
}

fn edit_level(level: &mut Level, body: &Value) {
    if let Some(gain) = body["gain"].as_f64() {
        level.gain = gain as f32;
    }
    if let Some(muted) = body["muted"].as_bool() {
        level.muted = muted;
    }
    *level = level.sanitize();
}

fn handle(mixer: &mut Mixer, body: &Value) -> Value {
    match body["cmd"].as_str().unwrap_or_default() {
        "state" => state(mixer),
        "meters" => meters(mixer),
        "quit" => json!({ "ok": true }),
        "stats" => json!({ "ok": true, "stats": Health::new().sample(mixer, None) }),
        "mic_mute" => {
            let want = body["muted"].as_bool().unwrap_or(!mixer.mic_muted());
            if want != mixer.mic_muted() {
                mixer.toggle_mic_mute();
            }
            json!({ "ok": true, "muted": mixer.mic_muted() })
        }
        "master" => {
            let Some(bus) = bus(&body["bus"]) else { return json!({ "error": "bus" }) };
            edit_level(&mut mixer.config.masters[bus as usize], body);
            mixer.apply_master(bus);
            json!({ "ok": true })
        }
        "channel" => {
            let Some(bus) = bus(&body["bus"]) else { return json!({ "error": "bus" }) };
            let index = body["index"].as_i64().unwrap_or(-1) as i32;
            let id = body["mix"].as_str().unwrap_or_default();
            crate::sl_ui::edit_channel_level(mixer, index, id, bus == Bus::Stream, true, |level| {
                edit_level(level, body)
            });
            json!({ "ok": true })
        }
        other => json!({ "error": format!("unknown cmd {other:?}") }),
    }
}

fn state(mixer: &Mixer) -> Value {
    let Ok(mut settings) = serde_json::to_value(&*mixer.config) else {
        return json!({ "error": "config does not serialize" });
    };
    // plugin state blobs are large and setsu has no use for them
    if let Some(map) = settings.as_object_mut() {
        map.remove("virtual_racks");
        if let Some(strips) = map.get_mut("strips").and_then(Value::as_array_mut) {
            for strip in strips {
                if let Some(rack) = strip.get_mut("rack").and_then(Value::as_array_mut) {
                    for effect in rack {
                        if let Some(effect) = effect.as_object_mut() {
                            effect.remove("state");
                        }
                    }
                }
            }
        }
    }
    json!({
        "ok": true,
        "settings": settings,
        "mic_muted": mixer.mic_muted(),
        "stream_deck": mixer.deck.is_some(),
        "stream_deck_error": mixer.deck_error,
    })
}

fn meters(mixer: &mut Mixer) -> Value {
    let Some(Ok(levels)) = &mut mixer.snapshot else {
        return json!({ "ok": true, "sources": [], "mixes": [] });
    };
    let sources: Vec<Value> = levels
        .sources
        .iter()
        .map(|r| json!({ "name": r.name, "channel": r.channel, "peak": r.stereo_peak }))
        .collect();
    let mixes: Vec<Value> =
        levels.virtual_readings.iter().map(|r| json!({ "id": &*r.id, "peak": r.peak })).collect();
    let reply =
        json!({ "ok": true, "sources": sources, "mixes": mixes, "master": levels.mix_peak });
    // peaks are held until read, same as the ui does after each frame
    for reading in &mut levels.sources {
        reading.peak = 0.0;
        reading.stereo_peak = [0.0; 2];
    }
    for reading in &mut levels.virtual_readings {
        reading.peak = [0.0; 2];
    }
    levels.mix_peak = [[0.0; 2]; 2];
    reply
}

fn process_cpu() -> Duration {
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};
    let (mut a, mut b, mut kernel, mut user) =
        (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
    if unsafe { GetProcessTimes(GetCurrentProcess(), &mut a, &mut b, &mut kernel, &mut user) }
        .is_err()
    {
        return Duration::ZERO;
    }
    let ticks = |t: FILETIME| (u64::from(t.dwHighDateTime) << 32) | u64::from(t.dwLowDateTime);
    Duration::from_nanos((ticks(kernel) + ticks(user)) * 100)
}

fn process_age_ms() -> u64 {
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::SystemInformation::GetSystemTimeAsFileTime;
    use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};
    let (mut created, mut a, mut b, mut c) =
        (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
    if unsafe { GetProcessTimes(GetCurrentProcess(), &mut created, &mut a, &mut b, &mut c) }
        .is_err()
    {
        return 0;
    }
    let now = unsafe { GetSystemTimeAsFileTime() };
    let ticks = |t: FILETIME| (u64::from(t.dwHighDateTime) << 32) | u64::from(t.dwLowDateTime);
    ticks(now).saturating_sub(ticks(created)) / 10_000
}

fn working_set_mb() -> f64 {
    use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
    use windows::Win32::System::Threading::GetCurrentProcess;
    let mut counters = PROCESS_MEMORY_COUNTERS::default();
    let size = size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
    if unsafe { GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, size) }.is_err() {
        return 0.0;
    }
    counters.WorkingSetSize as f64 / (1024.0 * 1024.0)
}

static STARTED: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();

struct Health {
    last: Instant,
    cpu: Duration,
}

impl Health {
    fn new() -> Self {
        STARTED.get_or_init(Instant::now);
        Self { last: Instant::now(), cpu: process_cpu() }
    }

    // cpu is percent of one core since the previous line, the same unit task manager details uses times cores
    fn sample(&self, mixer: &Mixer, wall: Option<Duration>) -> Value {
        let [underruns, misses, overruns] = openwave::health::snapshot();
        let cpu = wall.map(|wall| {
            let used = process_cpu().saturating_sub(self.cpu);
            (used.as_secs_f64() / wall.as_secs_f64().max(0.001) * 1000.0).round() / 10.0
        });
        let unix = std::time::UNIX_EPOCH.elapsed().map_or(0, |d| d.as_secs());
        json!({
            "t": unix,
            "uptime_s": STARTED.get().map_or(0, |t| t.elapsed().as_secs()),
            "cpu_pct": cpu,
            "ws_mb": (working_set_mb() * 10.0).round() / 10.0,
            "drift_underruns": underruns,
            "chain_misses": misses,
            "chain_overruns": overruns,
            "mic_chains": mixer.capture_hosts.len(),
            "stream_deck": mixer.deck.is_some(),
        })
    }

    fn log(&mut self, mixer: &Mixer) {
        let line = self.sample(mixer, Some(self.last.elapsed()));
        self.last = Instant::now();
        self.cpu = process_cpu();
        append_health(&line);
    }
}

fn append_health(line: &Value) {
    let Some(path) = control_path().map(|p| p.with_file_name("health.jsonl")) else { return };
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > HEALTH_MAX_BYTES)
        && let Ok(text) = std::fs::read_to_string(&path)
    {
        let keep = text.len() / 2;
        let cut = text[keep..].find('\n').map_or(text.len(), |i| keep + i + 1);
        let _ = std::fs::write(&path, &text[cut..]);
    }
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "{line}");
    }
}
