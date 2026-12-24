// the engine has no window of its own, setsu drives it over a localhost socket.
// one json object per line. the first line from a client must be {"token": "..."},
// the token and port are in control.json beside config.json.
// the deck plugin uses "deck" (wl3 methods), "route", "effect" (virtual rack on/off), "wave" (the mic's own mute, gain, headphone
// volume and pc mix) and "wait", which answers once the deck model differs from the rev it was given
// a source's page uses "mic_effect" (strip for a mic, source for the rest. add, remove, enable, move, rename, set, window) and "plugins", the vst scan
// "auto_apps" is the switch per kind of app (auto_apps.rs), "auto_found" what this pc has of each,
// "starter" the onboarding's setup (starter.rs),
// "mic_input" adds or removes a hardware mic or puts another one into a source, "inputs" lists them, "eq_preset" saves or removes one
// "mic_file" saves one mic to a file or loads one, on another mic only its effects (mic_file.rs)
// "keys" hands the volume keys to this connection until it closes, one line per press (keys.rs)
// "backup" saves the setup to a file or restores one, a restore and mic_input end the engine so it starts on the new config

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
    sources: Vec<(String, Option<usize>, [[f32; 2]; 2])>,
    mixes: Vec<(Arc<str>, [[f32; 2]; 2])>,
    outs: Vec<(String, [f32; 2])>,
    master: [[f32; 2]; 2],
    until: Option<Instant>,
}

// how loud each source has been lately, for the volume keys. a pause between two words is not silence
#[derive(Default)]
struct Loud(HashMap<String, f32>);

const FORGET_AFTER: f32 = 2.5;

impl Loud {
    fn fold(&mut self, levels: &crate::audio::Levels, passed: Duration) {
        let fade = (-passed.as_secs_f32() / FORGET_AFTER).exp();
        self.0.values_mut().for_each(|loud| *loud *= fade);
        let strips = levels.sources.iter().filter_map(|r| {
            Some((crate::stream_deck::deck_id(crate::driver_mix::CHANNELS[r.channel?]), r.after))
        });
        let sources = levels.virtual_readings.iter().map(|r| (r.id.to_string(), r.after));
        for (id, [left, right]) in strips.chain(sources) {
            let loud = self.0.entry(id).or_default();
            *loud = loud.max(left).max(right);
        }
    }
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
            self.sources = levels.sources.iter().map(|r| (r.name.to_string(), r.channel, [[0.0; 2]; 2])).collect();
        }
        for (held, r) in self.sources.iter_mut().zip(&levels.sources) {
            max2(&mut held.2[0], r.stereo_peak);
            max2(&mut held.2[1], r.after);
        }
        if self.mixes.len() != levels.virtual_readings.len()
            || self.mixes.iter().zip(&levels.virtual_readings).any(|(held, r)| held.0 != r.id)
        {
            self.mixes = levels.virtual_readings.iter().map(|r| (r.id.clone(), [[0.0; 2]; 2])).collect();
        }
        for (held, r) in self.mixes.iter_mut().zip(&levels.virtual_readings) {
            max2(&mut held.1[0], r.peak);
            max2(&mut held.1[1], r.after);
        }
        if self.outs.len() != levels.custom_peak.len()
            || self.outs.iter().zip(&levels.custom_peak).any(|(held, r)| held.0 != r.0)
        {
            self.outs = levels.custom_peak.iter().map(|r| (r.0.clone(), [0.0; 2])).collect();
        }
        for (held, r) in self.outs.iter_mut().zip(&levels.custom_peak) {
            max2(&mut held.1, r.1);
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
                let [peak, after] = std::mem::take(peak);
                json!({ "name": name, "channel": channel, "id": id, "peak": peak, "after": after })
            })
            .collect();
        let mixes: Vec<Value> = self
            .mixes
            .iter_mut()
            .map(|(id, peak)| {
                let [peak, after] = std::mem::take(peak);
                json!({ "id": &**id, "peak": peak, "after": after })
            })
            .collect();
        // "mixes" are the virtual sources, older pages read them there. these are the mixes
        let outs: Vec<Value> = self
            .outs
            .iter_mut()
            .map(|(id, peak)| json!({ "id": id, "peak": std::mem::take(peak) }))
            .collect();
        json!({ "ok": true, "sources": sources, "mixes": mixes, "outs": outs, "master": std::mem::take(&mut self.master) })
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

    recent::watch();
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
    let (mut loud, mut loud_at) = (Loud::default(), Instant::now());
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
                    fold_meters(mixer, &mut meter_readers, (&mut loud, &mut loud_at));
                    let mut reply = meter_readers.get_mut(reader).map(MeterHold::take).unwrap_or_default();
                    // only the mic page asks, it also starts the cpu sampling
                    if request.body["mics"] == true {
                        reply["mics"] = mixer.mic_meters();
                    }
                    if request.body["apps"] == true {
                        reply["apps"] = crate::app_levels::now();
                        reply["ears"] = crate::app_levels::ears();
                    }
                    if !request.body["spectrum"].is_null() {
                        reply["spectrum"] = json!(mixer.chain_spectrum(&request.body["spectrum"]));
                    }
                    let _ = request.reply.send(reply);
                    continue;
                }
                if request.body["cmd"] == "loud" {
                    let _ = request.reply.send(json!(loud.0));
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
                let restart = reply["restart"] == true;
                let _ = request.reply.send(reply);
                if restart {
                    // the reply goes out on the client's thread. no release and no saving on the way
                    // out: the service keeps the devices and relaunches, config.json is already the new one
                    std::thread::sleep(Duration::from_millis(200));
                    std::process::exit(0);
                }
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
        if !meter_readers.is_empty() || crate::keys::held() {
            let now = Instant::now();
            meter_readers.retain(|_, hold| hold.until.is_some_and(|t| now < t));
            fold_meters(mixer, &mut meter_readers, (&mut loud, &mut loud_at));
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
        mixer.follow_source_volumes();
        mixer.tell_recorder();
        adopt_groups(mixer);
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

// a source the user calls Games, Music, ... fills itself from then on
fn adopt_groups(mixer: &mut Mixer) {
    let settings = &mut *mixer.config;
    let sources = settings
        .virtual_mixer
        .devices
        .iter()
        .filter(|d| d.spec.direction == openwave::vdev::VirtualDirection::Input)
        .map(|d| (d.spec.id.as_str(), d.spec.name.as_str()));
    if crate::auto_apps::adopt(&mut settings.auto_apps, sources) {
        mixer.persist_config();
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
        if body["cmd"] == "keys" {
            let loud = || {
                let (reply, answer) = mpsc::channel();
                let _ = tx.send(Request { body: json!({ "cmd": "loud" }), reply });
                answer.recv().unwrap_or(Value::Null)
            };
            return crate::keys::serve(reader, writer, &id, loud);
        }
        // routing talks to windows' audio policy, keep that off the event loop
        if body["cmd"] == "route" {
            let reply = match crate::stream_deck::route_foreground(body["channel"].as_str().unwrap_or_default()) {
                Ok(()) => json!({ "ok": true }),
                Err(error) => json!({ "error": error }),
            };
            let reply = answer_to(id, reply);
            if writeln!(writer, "{reply}").is_err() {
                return;
            }
            continue;
        }
        // the app list and app moves talk to windows too, only the remembered rule goes to the loop
        if body["cmd"] == "app_icons" {
            let reply = answer_to(id, app_icons(&body));
            if writeln!(writer, "{reply}").is_err() {
                return;
            }
            continue;
        }
        if ["plugins", "inputs", "auto_found", "defaults"].iter().any(|cmd| body["cmd"] == *cmd) {
            let reply = match body["cmd"].as_str() {
                Some("inputs") => crate::mic_effects::inputs(),
                Some("defaults") => crate::vdev_failsafe::now(),
                Some("auto_found") => json!({ "ok": true, "found": crate::auto_apps::found(recent::paths()) }),
                _ => crate::mic_effects::installed(),
            };
            let reply = answer_to(id, reply);
            if writeln!(writer, "{reply}").is_err() {
                return;
            }
            continue;
        }
        if body["cmd"] == "apps" || body["cmd"] == "app_route" {
            let reply = match apps_command(&body) {
                Ok(Some(remember)) => {
                    let (reply_tx, reply_rx) = mpsc::channel();
                    let _ = tx.send(Request { body: remember, reply: reply_tx });
                    reply_rx.recv().unwrap_or_else(|_| json!({ "error": "engine stopped" }))
                }
                Ok(None) => list_apps().unwrap_or_else(|error| json!({ "error": error })),
                Err(error) => json!({ "error": error }),
            };
            let reply = answer_to(id, reply);
            if writeln!(writer, "{reply}").is_err() {
                return;
            }
            continue;
        }
        let (reply_tx, reply_rx) = mpsc::channel();
        if tx.send(Request { body, reply: reply_tx }).is_err() {
            return;
        }
        let Ok(reply) = reply_rx.recv() else { return };
        let reply = answer_to(id, reply);
        if writeln!(writer, "{reply}").is_err() {
            return;
        }
    }
}

// the page numbers nothing, and "devices add" answers with the id of the new one. a null written over that
// was the error "id" on every new mix and source
fn answer_to(id: Value, mut reply: Value) -> Value {
    if !id.is_null() {
        reply["id"] = id;
    }
    reply
}

fn wait_apps(update: &crate::app_routing::Update) -> Result<crate::app_routing::State, String> {
    update.result.recv_timeout(Duration::from_secs(5)).map_err(|_| "Windows did not list the apps in time".to_string())?
}

// apps with an audio session, grouped by exe, with the source each one plays into (a source id, a
// wave channel name, "Other Windows device", or null for the windows default). `active` = playing
// now, `played` = unix seconds it was last heard. apps heard in the last hour that have closed come
// along with pid null, so the sidebar can still sort them for their next start
fn list_apps() -> Result<Value, String> {
    let state = wait_apps(&crate::app_routing::update(None))?;
    let heard = recent::note(&state.applications);
    let mut running = std::collections::HashSet::new();
    let mut apps: Vec<Value> = state
        .applications
        .iter()
        .map(|app| {
            let key = app.exe_path().to_string_lossy().to_lowercase();
            let listens = crate::app_levels::listens(&key);
            let played = heard.get(&key).map(|(_, at)| *at).filter(|_| !listens);
            running.insert(key);
            json!({ "name": app.name, "path": app.exe_path(), "pid": app.pid, "route": app.route, "active": app.active && !listens, "played": played })
        })
        .collect();
    for (key, (path, at)) in &heard {
        if running.contains(key) || crate::app_levels::listens(key) {
            continue;
        }
        let name = std::path::Path::new(path).file_stem().and_then(|n| n.to_str()).unwrap_or("Application");
        apps.push(json!({ "name": name, "path": path, "pid": null, "route": null, "active": false, "played": at }));
    }
    Ok(json!({ "ok": true, "apps": apps }))
}

// when each app was last heard. windows only says which sessions are playing right now, so a
// thread asks every 10 s. kept for an hour and in recent_apps.json, so an engine update keeps it
mod recent {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    const KEEP_SECS: u64 = 3600;
    type Heard = HashMap<String, (String, u64)>;
    static HEARD: OnceLock<Mutex<(Heard, Option<Instant>)>> = OnceLock::new();

    fn file() -> Option<std::path::PathBuf> {
        crate::config::config_path().map(|p| p.with_file_name("recent_apps.json"))
    }
    fn now() -> u64 {
        SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
    }
    fn heard() -> &'static Mutex<(Heard, Option<Instant>)> {
        HEARD.get_or_init(|| {
            let saved: Heard = file()
                .and_then(|f| std::fs::read(f).ok())
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                .unwrap_or_default();
            Mutex::new((saved, None))
        })
    }

    /// marks the playing ones, drops what is older than an hour, gives back the rest
    pub(super) fn note(apps: &[crate::app_routing::Application]) -> Heard {
        let now = now();
        let Ok(mut guard) = heard().lock() else { return Heard::new() };
        let (map, saved_at) = &mut *guard;
        let before = map.len();
        for app in apps.iter().filter(|a| a.active) {
            let path = app.exe_path().to_string_lossy().into_owned();
            // open all day, it only records what others play
            if crate::app_levels::listens(&path) {
                continue;
            }
            map.insert(path.to_lowercase(), (path, now));
        }
        map.retain(|_, (_, at)| now.saturating_sub(*at) <= KEEP_SECS);
        // a write a minute at most, only the set of apps changing goes out at once
        if map.len() != before || saved_at.is_none_or(|t| t.elapsed() > Duration::from_secs(60)) {
            *saved_at = Some(Instant::now());
            if let Some(f) = file() {
                let _ = std::fs::write(&f, serde_json::to_vec(map).unwrap_or_default());
            }
        }
        map.clone()
    }

    pub(super) fn paths() -> Vec<(u32, String)> {
        let Ok(guard) = heard().lock() else { return Vec::new() };
        guard.0.values().map(|(path, _)| (0, path.clone())).collect()
    }

    pub(super) fn watch() {
        let _ = std::thread::Builder::new().name("recent-apps".into()).spawn(|| loop {
            std::thread::sleep(Duration::from_secs(10));
            if let Ok(state) = super::wait_apps(&crate::app_routing::update(None)) {
                note(&state.applications);
            }
        });
    }
}

// exe icons for the mix page. electron's getFileIcon hands back the generic window icon for many
// exes (hynite, helium, tv view), the shell lookup the panel uses does not
fn app_icons(body: &Value) -> Value {
    use base64::Engine as _;
    let asked = body["paths"].as_array().into_iter().flatten().filter_map(|p| p.as_str());
    let asked: Vec<&str> = asked.filter(|p| p.to_ascii_lowercase().ends_with(".exe")).take(64).collect();
    let file = |path: &str| path.rsplit(['\\', '/']).next().unwrap_or(path).to_owned();
    let gone = |path: &str| !path.contains(['\\', '/']) || !std::path::Path::new(path).is_file();
    let lost: Vec<String> = asked.iter().filter(|p| gone(p)).map(|p| file(p)).collect();
    let found = if lost.is_empty() { Default::default() } else { crate::auto_apps::locate(&lost, &recent::paths()) };
    // what the page asked for, and where it is
    let paths: Vec<(String, String)> = asked
        .into_iter()
        .filter_map(|p| Some((p.to_owned(), if gone(p) { found.get(&file(p))?.clone() } else { p.to_owned() })))
        .collect();
    let icons = std::thread::spawn(move || {
        use windows::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx, CoUninitialize};
        let com = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok();
        let mut icons = serde_json::Map::new();
        for (asked, path) in paths {
            if let Some((w, h, rgba)) = crate::app_icons::rgba(std::path::Path::new(&path)) {
                let data = base64::engine::general_purpose::STANDARD.encode(rgba);
                icons.insert(asked, json!({ "w": w, "h": h, "rgba": data }));
            }
        }
        if com {
            unsafe { CoUninitialize() };
        }
        icons
    })
    .join()
    .unwrap_or_default();
    json!({ "ok": true, "icons": icons })
}

// app_route {path, channel}: moves every running copy of that exe, channel null sends it back to the
// windows default, auto true lets its group sort it again. answers with the remember request for the
// event loop, so the next start does it too
fn apps_command(body: &Value) -> Result<Option<Value>, String> {
    if body["cmd"] == "apps" {
        return Ok(None);
    }
    let path = body["path"].as_str().filter(|p| !p.is_empty()).ok_or("path")?;
    let channel = body["channel"].as_str().map(str::to_owned);
    let state = wait_apps(&crate::app_routing::update(None))?;
    // an app that closed is only remembered, its next start plays into the source
    if let Some(app) = state
        .applications
        .into_iter()
        .find(|app| app.exe_path().to_string_lossy().eq_ignore_ascii_case(path))
    {
        let moved = wait_apps(&crate::app_routing::update(Some((app, channel.clone()))));
        // a source made a second ago has no speaker in windows yet, and an app can close in between.
        // the rule is kept and the next pass of restore_saved does it, no reason to lose the drop
        if channel.is_none() {
            moved?;
        }
    } else if !std::path::Path::new(path).is_file() {
        return Err("That app is not on this PC anymore".into());
    }
    Ok(Some(json!({ "cmd": "remember_route", "path": path, "channel": channel, "auto": body["auto"] })))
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
    for list in ["channels", "mixes"] {
        add_looks(&mut model[list], &mixer.config.looks);
    }
    let state = wave.and_then(WaveHid::state);
    if let Some(state) = &state {
        model["micMuted"] = json!(state.muted);
    }
    model["mics"] = mixer.mic_model();
    model["chains"] = mixer.source_model();
    model["sourceOrder"] = json!(mixer.config.source_order);
    // in here and not only in the state, so the page notices when an app was sorted
    model["autoApps"] = json!(mixer.config.auto_apps);
    model["autoMoved"] = json!(mixer.config.auto_moved);
    model["wave"] = state.map_or(Value::Null, |s| s.json());
    model
}

// every key and strip draws the colour and icon the user picked, whatever it is
fn add_looks(list: &mut Value, looks: &HashMap<String, crate::config::Look>) {
    for item in list.as_array_mut().into_iter().flatten() {
        if let Some(look) = item["id"].as_str().and_then(|id| looks.get(id)) {
            item["look"] = json!(look);
        }
    }
}

fn eq_preset(presets: &mut Vec<crate::config::EqPreset>, body: &Value) -> Result<(), String> {
    use openwave::builtin_dsp::ParametricEqConfig;
    let name: String = body["name"].as_str().unwrap_or_default().trim().chars().take(40).collect();
    if name.is_empty() {
        return Err("The preset needs a name".into());
    }
    let at = presets.iter().position(|p| p.name == name);
    if body["op"] == "remove" {
        presets.remove(at.ok_or("That preset is gone")?);
        return Ok(());
    }
    let bands = serde_json::from_value(body["bands"].clone()).map_err(|e| e.to_string())?;
    let bands = ParametricEqConfig { enabled: true, bands }.sanitize().bands;
    match at {
        Some(at) => presets[at].bands = bands,
        None if presets.len() >= 50 => return Err("50 presets is the most".into()),
        None => presets.push(crate::config::EqPreset { name, bands }),
    }
    Ok(())
}

fn backup(mixer: &mut Mixer, body: &Value) -> Result<Value, String> {
    let path = PathBuf::from(body["path"].as_str().unwrap_or_default());
    let known = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("setsumix") || e.eq_ignore_ascii_case("openwave"));
    if !path.is_absolute() || !known {
        return Err("Not a Setsu Mix backup file".into());
    }
    if body["op"] == "restore" {
        let (before, blocked) = mixer.restore_backup_from(&path)?;
        return Ok(json!({ "ok": true, "restart": true, "before": before, "blocked": blocked }));
    }
    mixer.save_backup_to(&path)?;
    Ok(json!({ "ok": true }))
}

// what the onboarding picked. a mic opens at start only, so the engine restarts after this
/// set_defaults {speaker: source id | null, mic: mix id | null, keep}, what is not there stays.
/// null leaves that one to windows
fn set_defaults(config: &mut crate::config::Settings, body: &Value) -> Result<(), String> {
    use openwave::vdev::VirtualDirection;
    let mut next = [config.lock_playback.clone(), config.lock_capture.clone()];
    for (slot, key, direction) in [(0, "speaker", VirtualDirection::Input), (1, "mic", VirtualDirection::Output)] {
        let Some(id) = body.get(key) else { continue };
        next[slot] = match id.as_str() {
            Some(id) => {
                let device = config.virtual_mixer.devices.iter().find(|d| d.spec.id == id && d.spec.direction == direction);
                Some(device.ok_or(key)?.spec.name.clone())
            }
            None => None,
        };
    }
    [config.lock_playback, config.lock_capture] = next;
    if let Some(keep) = body["keep"].as_bool() {
        config.lock_defaults = keep;
    }
    Ok(())
}

#[test]
fn the_defaults_are_set_by_id_and_let_go_with_null() {
    let mut config = crate::config::Settings::default();
    crate::starter::apply(&mut config, &json!({ "mic": null, "sources": { "music": true }, "auto": {} })).unwrap();
    let music = config.virtual_mixer.devices.iter().find(|d| d.spec.name == "Music").unwrap().spec.id.clone();
    set_defaults(&mut config, &json!({ "speaker": music, "keep": false })).unwrap();
    assert_eq!((config.lock_playback.as_deref(), config.lock_defaults), (Some("Music"), false));
    // a source is no mic, and a mistake changes nothing
    assert!(set_defaults(&mut config, &json!({ "speaker": null, "mic": music })).is_err());
    assert_eq!(config.lock_playback.as_deref(), Some("Music"));
    set_defaults(&mut config, &json!({ "speaker": null })).unwrap();
    assert_eq!((config.lock_playback, config.lock_defaults), (None, false));
}

fn starter(mixer: &mut Mixer, body: &Value) -> Result<Value, String> {
    if let Some(output) = body["output"].as_str().filter(|id| !id.is_empty()) {
        // a device unplugged since the list was made leaves the windows default
        let _ = mixer.control_deck("setOutputDevice", &json!({ "id": output }));
    }
    let mut next = mixer.config.settings.clone();
    crate::starter::apply(&mut next, body)?;
    let mic = next.strips.iter().position(|s| s.external_input.is_some() && s.external_input.as_deref() == body["mic"]["id"].as_str());
    let mut dress = |id: &str, from: &Value| {
        let icon = from["look"].as_str().filter(|look| !look.is_empty()).map(|look| format!("mic-{look}"));
        set_look(&mut next.looks, &json!({ "id": id, "icon": icon, "color": from["color"] }))
    };
    if let Some(strip) = mic {
        dress(&crate::stream_deck::deck_id(crate::driver_mix::CHANNELS[strip]), &body["mic"])?;
    }
    dress(crate::stream_deck::DECK_LOCAL, &body["phones"])?;
    mixer.config.settings = next;
    mixer.persist_config();
    mixer.finish_autosave();
    Ok(json!({ "ok": true, "restart": true }))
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
                Ok(mut result) => {
                    for list in ["channels", "mixes"] {
                        add_looks(&mut result[list], &mixer.config.looks);
                    }
                    json!({ "ok": true, "result": result })
                }
                Err((code, message)) => json!({ "error": message, "code": code }),
            }
        }
        // the mic's own mute when there is one, its ring goes red like with wave link
        "press" => crate::keys::press(body),
        "mic_mute" => {
            if let Some(strip) = body["strip"].as_u64().filter(|strip| *strip > 0) {
                let Some(was) = mixer.config.strips.get(strip as usize).map(|s| s.mic.muted) else {
                    return json!({ "error": "unknown strip" });
                };
                let want = body["muted"].as_bool().unwrap_or(!was);
                mixer.mute_strip(strip as usize, want);
                return json!({ "ok": true, "muted": want, "hardware": false });
            }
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
        "mic_file" => crate::mic_file::command(mixer, body, wave)
            .unwrap_or_else(|error| json!({ "error": error })),
        "backup" => backup(mixer, body).unwrap_or_else(|error| json!({ "error": error })),
        "mic_effect" => mixer.mic_effect(body).unwrap_or_else(|error| json!({ "error": error })),
        "mic_take" => mixer.mic_take(body).unwrap_or_else(|error| json!({ "error": error })),
        "mic_input" => mixer.mic_input(body).unwrap_or_else(|error| json!({ "error": error })),
        "source_order" => match serde_json::from_value::<Vec<String>>(body["ids"].clone()) {
            Ok(ids) if ids.len() <= 100 && ids.iter().all(|id| id.len() <= 200) => {
                mixer.config.source_order = ids;
                mixer.persist_config();
                json!({ "ok": true })
            }
            _ => json!({ "error": "ids" }),
        },
        "eq_preset" => match eq_preset(&mut mixer.config.eq_presets, body) {
            Ok(()) => {
                mixer.persist_config();
                json!({ "ok": true })
            }
            Err(error) => json!({ "error": error }),
        },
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
        "remember_route" => {
            let path = body["path"].as_str().unwrap_or_default();
            let settings = &mut *mixer.config;
            let routes = &mut settings.auto_app_routes;
            if body["auto"] == true {
                routes.retain(|rule| !rule.is_for(path));
            } else {
                crate::app_routing::set_rule(routes, path, body["channel"].as_str().unwrap_or_default());
            }
            crate::auto_apps::forget(&mut settings.auto_moved, path);
            mixer.next_route_restore = Instant::now() + Duration::from_millis(500);
            mixer.persist_config();
            json!({ "ok": true })
        }
        "auto_apps" => {
            let settings = &mut *mixer.config;
            let devices = &settings.virtual_mixer.devices;
            let is_source = |id: &str| {
                devices.iter().any(|d| d.spec.id == id && d.spec.direction == openwave::vdev::VirtualDirection::Input)
            };
            match crate::auto_apps::edit(&mut settings.auto_apps, body, is_source) {
                Ok(()) => {
                    mixer.next_route_restore = Instant::now();
                    mixer.persist_config();
                    json!({ "ok": true })
                }
                Err(error) => json!({ "error": error }),
            }
        }
        "set_defaults" => match set_defaults(&mut mixer.config.settings, body) {
            Ok(()) => {
                mixer.persist_config();
                json!({ "ok": true })
            }
            Err(error) => json!({ "error": error }),
        },
        "starter" => starter(mixer, body).unwrap_or_else(|error| json!({ "error": error })),
        "look" => match set_look(&mut mixer.config.looks, body) {
            Ok(()) => {
                mixer.persist_config();
                json!({ "ok": true })
            }
            Err(error) => json!({ "error": error }),
        },
        "devices" => match edit_devices(&mixer.config.virtual_mixer, body) {
            Ok((config, id)) => {
                if body["op"] == "remove" {
                    mixer.config.looks.remove(&id);
                    // apps sent there by hand are free again, their group may take them
                    mixer.config.auto_app_routes.retain(|route| route.channel != id);
                }
                // the default device lock goes by name, a rename has to take it along
                let name = |c: &crate::vdev_mixer::Config| {
                    c.devices.iter().find(|d| d.spec.id == id).map(|d| d.spec.name.clone())
                };
                if let (Some(old), Some(new)) = (name(&mixer.config.virtual_mixer), name(&config)) {
                    let settings = &mut *mixer.config;
                    for lock in [&mut settings.lock_playback, &mut settings.lock_capture] {
                        if lock.as_deref() == Some(old.as_str()) {
                            *lock = Some(new.clone());
                        }
                    }
                }
                // VirtualDevices::poll sees the new config and applies it, the service keeps the
                // devices that did not change so nothing else drops out
                mixer.config.virtual_mixer = config;
                mixer.persist_config();
                json!({ "ok": true, "id": id })
            }
            Err(error) => json!({ "error": error }),
        },
        "channel" => {
            let Some(bus) = bus(&body["bus"]) else { return json!({ "error": "bus" }) };
            let index = body["index"].as_i64().unwrap_or(-1) as i32;
            let id = body["mix"].as_str().unwrap_or_default();
            edit_channel_level(mixer, index, id, bus, |level| edit_level(level, body));
            json!({ "ok": true })
        }
        other => json!({ "error": format!("unknown cmd {other:?}") }),
    }
}

fn edit_channel_level(
    mixer: &mut Mixer,
    index: i32,
    id: &str,
    bus: Bus,
    edit: impl FnOnce(&mut Level),
) {
    if !id.is_empty() {
        crate::edit_virtual_channel(mixer, id, |mix| mix.edit_level(bus, edit));
        return;
    }
    let index = index as usize;
    let Some(strip) = mixer.config.strips.get_mut(index) else {
        return;
    };
    let (level, other) = if bus == Bus::Stream {
        (&mut strip.stream, &mut strip.monitor)
    } else {
        (&mut strip.monitor, &mut strip.stream)
    };
    let previous = *level;
    edit(level);
    *level = level.sanitize();
    crate::apply_channel_level(&mixer.controls, &mixer.hardware, bus, index, *level);
    if strip.link_faders {
        let other_bus = if bus == Bus::Stream { Bus::Monitor } else { Bus::Stream };
        *other = other.follow(previous, *level);
        crate::apply_channel_level(&mixer.controls, &mixer.hardware, other_bus, index, *other);
    }
}

fn set_look(looks: &mut HashMap<String, crate::config::Look>, body: &Value) -> Result<(), String> {
    let id = body["id"].as_str().filter(|id| !id.is_empty() && id.len() <= 128).ok_or("id")?;
    let mut look = looks.get(id).cloned().unwrap_or_default();
    if let Some(color) = body["color"].as_str() {
        let hex = color.strip_prefix('#').unwrap_or("x");
        if !color.is_empty() && (hex.len() != 6 || !hex.bytes().all(|b| b.is_ascii_hexdigit())) {
            return Err("color must be #rrggbb".into());
        }
        look.color = color.to_ascii_lowercase();
    }
    if let Some(icon) = body["icon"].as_str() {
        if icon.len() > 32 || !icon.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
            return Err("icon must be a short name".into());
        }
        look.icon = icon.into();
    }
    if let Some(name) = body["name"].as_str() {
        look.name = name.trim().chars().take(64).collect();
    }
    if let Some(linked) = body["linked"].as_bool() {
        look.linked = linked;
    }
    if let Some(link) = body["link"].as_object() {
        look.linked = false;
        look.link = link
            .iter()
            .filter(|(id, _)| id.len() <= 128)
            .filter_map(|(id, at)| Some((id.clone(), (at.as_f64()? as f32).clamp(0.01, 1.0))))
            .take(64)
            .collect();
    }
    if look == crate::config::Look::default() {
        looks.remove(id);
    } else {
        looks.insert(id.into(), look);
    }
    Ok(())
}

// sources are virtual inputs (a speaker in windows), mixes are virtual outputs (a mic in windows)
fn edit_devices(
    current: &crate::vdev_mixer::Config,
    body: &Value,
) -> Result<(crate::vdev_mixer::Config, String), String> {
    use openwave::vdev::VirtualDirection;
    let mut config = current.clone();
    let name = || {
        let name = body["name"].as_str().unwrap_or_default().trim();
        if name.is_empty() || name.chars().count() > 40 {
            return Err::<_, String>("name must be 1 to 40 characters".into());
        }
        Ok(name.to_owned())
    };
    let index = || {
        let id = body["id"].as_str().unwrap_or_default();
        config.devices.iter().position(|d| d.spec.id == id).ok_or_else(|| "unknown device".to_string())
    };
    let id = match body["op"].as_str().unwrap_or_default() {
        "add" => {
            let (direction, bus) = match body["kind"].as_str() {
                Some("source") => (VirtualDirection::Input, None),
                Some("mix") => (VirtualDirection::Output, None),
                // the one the onboarding leaves out for someone who does not stream
                Some("stream") if config.without_stream() => (VirtualDirection::Output, Some(Bus::Stream)),
                _ => return Err("kind must be source or mix".into()),
            };
            let endpoint = crate::vdev_controller::new_endpoint(&name()?, direction, bus)?;
            let id = endpoint.spec.id.clone();
            config.devices.push(endpoint);
            config.setup_finished = true;
            id
        }
        "rename" => {
            let (index, name) = (index()?, name()?);
            config.devices[index].spec.name = name;
            config.devices[index].spec.id.clone()
        }
        "remove" => {
            let index = index()?;
            // headphones and stream carry the hardware mic path, they stay
            if config.devices[index].bus.is_some() {
                return Err("Headphones and Stream cannot be removed".into());
            }
            let removed = config.devices.remove(index);
            let id = removed.spec.id;
            config.routes.retain(|route| route.input != id && route.output != id);
            id
        }
        // before: the id it goes in front of, none or unknown puts it last
        "move" => {
            let device = config.devices.remove(index()?);
            let id = device.spec.id.clone();
            let before = body["before"].as_str().unwrap_or_default();
            let at = config.devices.iter().position(|d| d.spec.id == before).unwrap_or(config.devices.len());
            config.devices.insert(at, device);
            id
        }
        other => return Err(format!("unknown op {other:?}")),
    };
    config.validate()?;
    Ok((config, id))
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

fn fold_meters(mixer: &mut Mixer, readers: &mut HashMap<String, MeterHold>, (loud, loud_at): (&mut Loud, &mut Instant)) {
    let Some(Ok(levels)) = &mut mixer.snapshot else { return };
    loud.fold(levels, loud_at.elapsed());
    *loud_at = Instant::now();
    for hold in readers.values_mut() {
        hold.fold(levels);
    }
    // the snapshot holds peaks until read, same as the ui does after each frame
    for reading in &mut levels.sources {
        reading.peak = 0.0;
        reading.stereo_peak = [0.0; 2];
        reading.after = [0.0; 2];
    }
    for reading in &mut levels.virtual_readings {
        reading.peak = [0.0; 2];
        reading.after = [0.0; 2];
    }
    for (_, peak) in &mut levels.custom_peak {
        *peak = [0.0; 2];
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
            "mic_chains": mixer.capture_hosts.values().filter(|host| host.status.active()).count(),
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

/// when windows had a new device up, to see what the order brings at boot
pub(crate) fn log_device(name: &str) {
    append_health(&json!({ "event": "device", "name": name, "ready_ms": process_age_ms() }));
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
    // the windows defaults that go with it, those change without touching the devices
    held: ([Option<String>; 2], bool),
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
            held: Default::default(),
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
        let held = held(config);
        let request = crate::vdev_controller::Request {
            config: want.0.clone(),
            restore_default: want.1,
            lock: held.0.clone(),
            keep: held.1,
            only_lock: false,
        };
        self.held = held;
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
        while let Ok(result) = self.controller.read.try_recv() {
            self.busy = matches!(result, Ok(Response::Attached(_)));
            let current = self.sent.as_ref().is_some_and(|(c, _)| *c == m.config.virtual_mixer);
            match result {
                // the rings are there, so sound flows the moment windows has a device up
                Ok(Response::Attached(mut graph)) => {
                    if !current {
                        graph.restore(&m.config.settings);
                    }
                    install(m, graph);
                    append_health(
                        &json!({ "event": "attached", "ready_ms": process_age_ms() }),
                    );
                }
                Ok(Response::Active(mut graph)) => {
                    self.retries = 0;
                    if current {
                        m.config.virtual_channel_mix.retain(|id, _| {
                            graph.config.devices.iter().any(|device| &device.spec.id == id)
                        });
                        m.config
                            .virtual_racks
                            .retain(|id, _| graph.config.devices.iter().any(|d| &d.spec.id == id));
                        m.config
                            .source_volumes
                            .retain(|id, _| graph.config.devices.iter().any(|d| &d.spec.id == id));
                        m.virtual_hosts.retain(|id, _| graph.pcm.iter().any(|(key, _)| key == id));
                    } else {
                        graph.restore(&m.config.settings);
                    }
                    install(m, graph);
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
            let want = held(&m.config);
            if want != self.held {
                let _ = self.controller.send(crate::vdev_controller::Request {
                    config: sent.clone(),
                    restore_default: *restore,
                    lock: want.0.clone(),
                    keep: want.1,
                    only_lock: true,
                });
                self.held = want;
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

fn held(config: &crate::config::MixerConfig) -> ([Option<String>; 2], bool) {
    ([config.lock_playback.clone(), config.lock_capture.clone()], config.lock_defaults)
}

fn install(m: &mut Mixer, mut graph: crate::vdev_mixer::Graph) {
    graph.effects = m
        .virtual_hosts
        .iter()
        .filter(|(id, _)| graph.pcm.iter().any(|(key, _)| key == *id))
        .map(|(id, host)| (id.clone(), host.shared.clone()))
        .collect();
    graph.channel_mix = m.config.virtual_channel_mix.clone();
    let _ = m.controls.send(crate::audio::Control::VirtualGraph(graph.clone()));
    m.virtual_graph = Some(graph);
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

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> crate::vdev_mixer::Config {
        let mut config = crate::vdev_mixer::Config::default();
        crate::vdev_controller::add_preset(&mut config, 0).unwrap();
        config
    }

    #[test]
    fn devices_add_rename_move_remove() {
        let config = base();
        let (config, id) = edit_devices(&config, &json!({"op": "add", "kind": "mix", "name": "Discord"})).unwrap();
        let (mut config, _) = edit_devices(&config, &json!({"op": "add", "kind": "mix", "name": "Two"})).unwrap();
        for n in 0..4 {
            config = edit_devices(&config, &json!({"op": "add", "kind": "mix", "name": format!("m{n}")})).unwrap().0;
        }
        assert!(config.custom_outputs().count() > 3, "no cap of three mixes any more");
        let (config, _) = edit_devices(&config, &json!({"op": "rename", "id": id, "name": " Chat "})).unwrap();
        assert!(config.devices.iter().any(|d| d.spec.id == id && d.spec.name == "Chat"));
        let first = config.devices[0].spec.id.clone();
        let (config, _) = edit_devices(&config, &json!({"op": "move", "id": id, "before": first})).unwrap();
        assert_eq!(config.devices[0].spec.id, id);
        let (config, _) = edit_devices(&config, &json!({"op": "remove", "id": id})).unwrap();
        assert!(config.devices.iter().all(|d| d.spec.id != id));
        assert!(config.routes.iter().all(|r| r.input != id && r.output != id));
    }

    #[test]
    fn devices_reject_bad_edits() {
        let config = base();
        assert!(edit_devices(&config, &json!({"op": "add", "kind": "mix", "name": ""})).is_err());
        assert!(edit_devices(&config, &json!({"op": "add", "kind": "speaker", "name": "x"})).is_err());
        assert!(edit_devices(&config, &json!({"op": "rename", "id": "nope", "name": "x"})).is_err());
        let headphones = config.devices.iter().find(|d| d.bus.is_some()).unwrap().spec.id.clone();
        assert!(edit_devices(&config, &json!({"op": "remove", "id": headphones})).is_err());
    }

    #[test]
    fn looks_take_any_colour_and_clear() {
        let mut looks = HashMap::new();
        set_look(&mut looks, &json!({"id": "a", "color": "#12ABef", "icon": "gamepad-2"})).unwrap();
        assert_eq!(looks["a"].color, "#12abef");
        assert!(set_look(&mut looks, &json!({"id": "a", "color": "red"})).is_err());
        assert!(set_look(&mut looks, &json!({"id": "a", "icon": "<svg>"})).is_err());
        set_look(&mut looks, &json!({"id": "a", "color": "", "icon": ""})).unwrap();
        assert!(looks.is_empty());
        let mut list = json!([{"id": "b"}]);
        set_look(&mut looks, &json!({"id": "a", "linked": true})).unwrap();
        assert!(looks["a"].linked);
        set_look(&mut looks, &json!({"id": "a", "linked": false})).unwrap();
        assert!(looks.is_empty());
        set_look(&mut looks, &json!({"id": "b", "name": "Desk mic"})).unwrap();
        add_looks(&mut list, &looks);
        assert_eq!(list[0]["look"]["name"], "Desk mic");
    }
}
