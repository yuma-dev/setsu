// engine without the slint ui, driven by setsu over a localhost socket.
// one json object per line. the first line from a client must be {"token": "..."},
// the token and port are in control.json beside config.json.
// the deck plugin uses "deck" (wl3 methods), "route", "effect" (virtual rack on/off), "wave" (the mic's own mute, gain, headphone
// volume and pc mix) and "wait", which answers once the deck model differs from the rev it was given

use crate::wave_hid::WaveHid;
use crate::{Bus, Level, Mixer};
use serde_json::{Value, json};
use std::collections::hash_map::RandomState;
use std::collections::HashMap;
use std::hash::{BuildHasher, Hasher};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::Arc;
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
// a "wait" for deck changes is answered at the latest after this, under the plugin's own timeout
const WAIT_MAX: Duration = Duration::from_secs(20);

struct Request {
    body: Value,
    reply: Sender<Value>,
}

// peaks are held per reader until it reads them, so the panel and the deck plugin polling at
// their own rates both see every peak instead of taking them from each other
#[derive(Default)]
struct MeterHold {
    sources: Vec<(String, Option<usize>, [f32; 2])>,
    mixes: Vec<(Arc<str>, [f32; 2])>,
    master: [[f32; 2]; 2],
    until: Option<Instant>,
}

fn max2(held: &mut [f32; 2], peak: [f32; 2]) {
    for (held, peak) in held.iter_mut().zip(peak) {
        *held = held.max(peak);
    }
}

impl MeterHold {
    fn fold(&mut self, levels: &crate::audio::Levels) {
        if self.sources.len() != levels.sources.len()
            || self.sources.iter().zip(&levels.sources).any(|(held, r)| held.0 != r.name || held.1 != r.channel)
        {
            self.sources = levels.sources.iter().map(|r| (r.name.to_string(), r.channel, [0.0; 2])).collect();
        }
        for (held, r) in self.sources.iter_mut().zip(&levels.sources) {
            max2(&mut held.2, r.stereo_peak);
        }
        if self.mixes.len() != levels.virtual_readings.len()
            || self.mixes.iter().zip(&levels.virtual_readings).any(|(held, r)| held.0 != r.id)
        {
            self.mixes = levels.virtual_readings.iter().map(|r| (r.id.clone(), [0.0; 2])).collect();
        }
        for (held, r) in self.mixes.iter_mut().zip(&levels.virtual_readings) {
            max2(&mut held.1, r.peak);
        }
        for (held, peak) in self.master.iter_mut().zip(levels.mix_peak) {
            max2(held, peak);
        }
    }

    fn take(&mut self) -> Value {
        let sources: Vec<Value> = self
            .sources
            .iter_mut()
            .map(|(name, channel, peak)| {
                // the deck plugin knows strips by their wl3 id
                let id = channel.map(|c| crate::stream_deck::deck_id(crate::driver_mix::CHANNELS[c]));
                json!({ "name": name, "channel": channel, "id": id, "peak": std::mem::take(peak) })
            })
            .collect();
        let mixes: Vec<Value> = self
            .mixes
            .iter_mut()
            .map(|(id, peak)| json!({ "id": &**id, "peak": std::mem::take(peak) }))
            .collect();
        json!({ "ok": true, "sources": sources, "mixes": mixes, "master": std::mem::take(&mut self.master) })
    }
}

struct Waiter {
    rev: Option<u64>,
    until: Instant,
    reply: Sender<Value>,
}

fn deck_rev(model: &Value) -> u64 {
    let mut h = std::hash::DefaultHasher::new();
    h.write(model.to_string().as_bytes());
    // it goes to javascript and back, past 2^53 it would never compare equal and wait would spin
    h.finish() & ((1 << 53) - 1)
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

pub fn run(mut mixer: Mixer, devices: VirtualDevices) -> Result<(), Box<dyn std::error::Error>> {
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

    let result = event_loop(&mut mixer, &rx, devices);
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

fn event_loop(
    mixer: &mut Mixer,
    rx: &Receiver<Request>,
    mut devices: VirtualDevices,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut last_save = Instant::now();
    let mut health = Health::new();
    let mut next_tick = Instant::now();
    let mut meters_until: Option<Instant> = None;
    let mut meter_readers: HashMap<String, MeterHold> = HashMap::new();
    // the deck plugin long polls so its keys follow changes made anywhere without a poll loop
    let mut waiters: Vec<Waiter> = Vec::new();
    let mut deck_checked = Instant::now();
    // with OW_UNIVERSAL the hardware controller is a noop and nothing else opens the mic
    let wave = std::env::var_os("OW_UNIVERSAL").is_some().then(WaveHid::start);
    loop {
        let wait = next_tick.saturating_duration_since(Instant::now());
        match rx.recv_timeout(wait) {
            Ok(request) => {
                if request.body["cmd"] == "meters" {
                    if meters_until.is_none() {
                        mixer.controls.set_ui_interval(Some(METER_TICK), snapshot_ready);
                    }
                    meters_until = Some(Instant::now() + METERS_HOLD);
                    let reader = request.body["reader"].as_str().unwrap_or_default();
                    let hold = meter_readers.entry(reader.to_owned()).or_default();
                    hold.until = Some(Instant::now() + METERS_HOLD);
                    fold_meters(mixer, &mut meter_readers);
                    let reply = meter_readers.get_mut(reader).map(MeterHold::take).unwrap_or_default();
                    let _ = request.reply.send(reply);
                    continue;
                }
                if request.body["cmd"] == "wait" {
                    waiters.push(Waiter {
                        rev: request.body["rev"].as_u64(),
                        until: Instant::now() + WAIT_MAX,
                        reply: request.reply,
                    });
                    continue;
                }
                let quit = request.body["cmd"] == "quit";
                let reply = handle(mixer, &request.body, wave.as_ref());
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
            meter_readers.clear();
            mixer.controls.set_ui_interval(None, snapshot_ready);
        }
        if !meter_readers.is_empty() {
            let now = Instant::now();
            meter_readers.retain(|_, hold| hold.until.is_some_and(|t| now < t));
            fold_meters(mixer, &mut meter_readers);
        }
        // the meter tick runs at 60 hz, deck keys do not need that
        if !waiters.is_empty() && deck_checked.elapsed() >= IDLE_TICK {
            deck_checked = Instant::now();
            let model = deck_model(mixer, wave.as_ref());
            let rev = deck_rev(&model);
            let now = Instant::now();
            waiters.retain(|waiter| {
                if waiter.rev == Some(rev) && now < waiter.until {
                    return true;
                }
                let _ = waiter.reply.send(json!({ "ok": true, "rev": rev, "model": model }));
                false
            });
        }
        if let Some(wave) = &wave {
            wave.set_fast(!waiters.is_empty());
        }
        devices.poll(mixer);
        write_glitches();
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
        // routing talks to windows' audio policy, keep that off the event loop
        if body["cmd"] == "route" {
            let reply = match crate::stream_deck::route_foreground(body["channel"].as_str().unwrap_or_default()) {
                Ok(()) => json!({ "ok": true, "id": id }),
                Err(error) => json!({ "error": error, "id": id }),
            };
            if writeln!(writer, "{reply}").is_err() {
                return;
            }
            continue;
        }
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

fn deck_model(mixer: &mut Mixer, wave: Option<&WaveHid>) -> Value {
    let mut model = mixer.deck_model();
    let state = wave.and_then(WaveHid::state);
    if let Some(state) = &state {
        model["micMuted"] = json!(state.muted);
    }
    model["wave"] = state.map_or(Value::Null, |s| s.json());
    model
}

fn mic_muted(mixer: &Mixer, wave: Option<&WaveHid>) -> bool {
    wave.and_then(WaveHid::state).map_or_else(|| mixer.mic_muted(), |s| s.muted)
}

fn handle(mixer: &mut Mixer, body: &Value, wave: Option<&WaveHid>) -> Value {
    match body["cmd"].as_str().unwrap_or_default() {
        "state" => state(mixer, wave),
        "quit" => json!({ "ok": true }),
        "stats" => json!({ "ok": true, "stats": Health::new().sample(mixer, None) }),
        "deck" => {
            let method = body["method"].as_str().unwrap_or_default();
            match mixer.control_deck(method, &body["params"]) {
                Ok(result) => json!({ "ok": true, "result": result }),
                Err((code, message)) => json!({ "error": message, "code": code }),
            }
        }
        // the mic's own mute when there is one, its ring goes red like with wave link
        "mic_mute" => {
            let was = mic_muted(mixer, wave);
            let want = body["muted"].as_bool().unwrap_or(!was);
            if let Some(wave) = wave.filter(|w| w.state().is_some()) {
                return match wave.set(&json!({ "muted": want })) {
                    Ok(s) => json!({ "ok": true, "muted": s.muted, "hardware": true }),
                    Err(error) => json!({ "error": error }),
                };
            }
            if want != was {
                mixer.toggle_mic_mute();
            }
            json!({ "ok": true, "muted": mixer.mic_muted(), "hardware": false })
        }
        "effect" => {
            let (channel, effect) = (body["channel"].as_str().unwrap_or_default(), body["effect"].as_str().unwrap_or_default());
            match mixer.set_deck_effect(channel, effect, body["enabled"].as_bool().unwrap_or(true)) {
                Ok(()) => json!({ "ok": true }),
                Err(error) => json!({ "error": error }),
            }
        }
        "wave" => match wave.map_or(Err("No Wave microphone found".into()), |w| w.set(body)) {
            Ok(s) => json!({ "ok": true, "wave": s.json() }),
            Err(error) => json!({ "error": error }),
        },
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

fn state(mixer: &Mixer, wave: Option<&WaveHid>) -> Value {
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
        "mic_muted": mic_muted(mixer, wave),
        "stream_deck": mixer.deck.is_some(),
        "stream_deck_error": mixer.deck_error,
    })
}

fn fold_meters(mixer: &mut Mixer, readers: &mut HashMap<String, MeterHold>) {
    let Some(Ok(levels)) = &mut mixer.snapshot else { return };
    for hold in readers.values_mut() {
        hold.fold(levels);
    }
    // the snapshot holds peaks until read, same as the ui does after each frame
    for reading in &mut levels.sources {
        reading.peak = 0.0;
        reading.stereo_peak = [0.0; 2];
    }
    for reading in &mut levels.virtual_readings {
        reading.peak = [0.0; 2];
    }
    levels.mix_peak = [[0.0; 2]; 2];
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
        let [glitches, cushion] = openwave::health::playback();
        let render_underflows =
            openwave::health::RENDER_UNDERFLOWS.load(std::sync::atomic::Ordering::Relaxed);
        let cpu = wall.map(|wall| {
            let used = process_cpu().saturating_sub(self.cpu);
            (used.as_secs_f64() / wall.as_secs_f64().max(0.001) * 1000.0).round() / 10.0
        });
        let unix = std::time::UNIX_EPOCH.elapsed().map_or(0, |d| d.as_secs());
        let late = openwave::vdev::host::lateness(
            mixer.virtual_graph.iter().flat_map(|graph| graph.pcm.iter().map(|(_, pcm)| &**pcm)),
        );
        json!({
            "t": unix,
            "uptime_s": STARTED.get().map_or(0, |t| t.elapsed().as_secs()),
            "cpu_pct": cpu,
            "ws_mb": (working_set_mb() * 10.0).round() / 10.0,
            "drift_underruns": underruns,
            "chain_misses": misses,
            "chain_overruns": overruns,
            "playback_glitches": glitches,
            "cushion_ms": cushion,
            "render_underflows": render_underflows,
            // from the rings, the service serves the urbs once devices are hosted there
            "usbip_late": late.0,
            "usbip_late_max_ms": late.1 / 1000,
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
        let keep = text.ceil_char_boundary(keep);
        let cut = text[keep..].find('\n').map_or(text.len(), |i| keep + i + 1);
        let _ = std::fs::write(&path, &text[cut..]);
    }
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "{line}");
    }
}

// the ui version of this lives in vdev/ui.rs on_sync_virtual_devices, this is the same
// request and reply cycle without the settings page
pub struct VirtualDevices {
    controller: crate::vdev_controller::Controller,
    // what was sent last, a config change sends again once the worker is idle
    sent: Option<(crate::vdev_mixer::Config, bool)>,
    busy: bool,
    pub status: Option<String>,
    // a quick restart can race the old devices going away, so failures retry a few times
    retry_at: Option<Instant>,
    retries: u32,
}

const DEVICE_RETRIES: u32 = 5;
const DEVICE_RETRY_DELAY: Duration = Duration::from_secs(3);

impl VirtualDevices {
    // called before the mic chain loads its plugins, so attaching overlaps with that
    pub fn start(config: &crate::config::MixerConfig) -> std::io::Result<Self> {
        let controller = crate::vdev_controller::Controller::start(|| {})?;
        let mut devices = Self {
            controller,
            sent: None,
            busy: false,
            status: None,
            retry_at: None,
            retries: 0,
        };
        devices.send(config);
        Ok(devices)
    }

    fn send(&mut self, config: &crate::config::MixerConfig) {
        if self.busy
            || self.sent.as_ref().is_some_and(|(sent, restore)| {
                *restore == config.restore_virtual_default && *sent == config.virtual_mixer
            })
        {
            return;
        }
        let want = (config.virtual_mixer.clone(), config.restore_virtual_default);
        if self.sent.is_none() && want.0.devices.is_empty() {
            self.sent = Some(want);
            return;
        }
        let lock = [config.lock_playback.clone(), config.lock_capture.clone()];
        let request = crate::vdev_controller::Request {
            config: want.0.clone(),
            restore_default: want.1,
            lock,
        };
        match self.controller.send(request) {
            Ok(()) => {
                self.busy = true;
                self.sent = Some(want);
            }
            Err(error) => self.status = Some(error),
        }
    }

    fn poll(&mut self, m: &mut Mixer) {
        use crate::vdev_controller::Response;
        if let Ok(result) = self.controller.read.try_recv() {
            self.busy = false;
            let current = self.sent.as_ref().is_some_and(|(c, _)| *c == m.config.virtual_mixer);
            match result {
                Ok(Response::Active(mut graph)) => {
                    self.retries = 0;
                    if current {
                        m.config.virtual_channel_mix.retain(|id, _| {
                            graph.config.devices.iter().any(|device| &device.spec.id == id)
                        });
                        m.config
                            .virtual_racks
                            .retain(|id, _| graph.config.devices.iter().any(|d| &d.spec.id == id));
                        m.virtual_hosts.retain(|id, _| graph.pcm.iter().any(|(key, _)| key == id));
                    } else {
                        graph.restore(&m.config.settings);
                    }
                    graph.effects = m
                        .virtual_hosts
                        .iter()
                        .filter(|(id, _)| graph.pcm.iter().any(|(key, _)| key == *id))
                        .map(|(id, host)| (id.clone(), host.shared.clone()))
                        .collect();
                    graph.channel_mix = m.config.virtual_channel_mix.clone();
                    let _ = m.controls.send(crate::audio::Control::VirtualGraph(graph.clone()));
                    m.virtual_graph = Some(graph);
                    self.status = None;
                    append_health(
                        &json!({ "event": "devices", "ok": true, "ready_ms": process_age_ms() }),
                    );
                }
                Ok(Response::RestartRequired(_, error)) => {
                    self.status =
                        Some(error.unwrap_or_else(|| "restart windows to finish setup".into()));
                    append_health(
                        &json!({ "event": "devices", "ok": false, "error": self.status }),
                    );
                }
                Err(error) => {
                    append_health(&json!({ "event": "devices", "ok": false, "error": error }));
                    self.status = Some(error);
                    if self.retries < DEVICE_RETRIES {
                        self.retries += 1;
                        self.sent = None;
                        self.retry_at = Some(Instant::now() + DEVICE_RETRY_DELAY);
                    }
                }
            }
        }
        // The mixer already applied fader, route and playback edits in place.
        // Reinstalling the graph here resets its buffers during a Deck adjustment.
        if !self.busy
            && self.status.is_none()
            && let Some((sent, restore)) = &mut self.sent
            && *restore == m.config.restore_virtual_default
            && let Some(graph) = &m.virtual_graph
            && graph.config == m.config.virtual_mixer
        {
            if *sent != graph.config {
                sent.clone_from(&graph.config);
            }
            return;
        }
        if self.retry_at.is_some_and(|at| Instant::now() < at) {
            return;
        }
        self.retry_at = None;
        self.send(&m.config);
    }
}

fn write_glitches() {
    let glitches = openwave::health::take_glitches();
    if glitches.is_empty() {
        return;
    }
    let Some(path) = control_path().map(|p| p.with_file_name("glitches.jsonl")) else { return };
    let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) else {
        return;
    };
    for g in glitches {
        let line = json!({
            "t": g.unix_ms,
            "path": &*g.path,
            "kind": g.kind,
            "gap_ms": g.gap_ms,
            "fill": g.fill,
            "target": g.target,
            "want": g.want,
        });
        let _ = writeln!(file, "{line}");
    }
}
