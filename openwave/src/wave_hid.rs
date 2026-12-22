// the headless engine runs the wl3 driver with a noop hardware controller, this thread is the
// only one talking to the mic itself. control transfers block on usb, so they stay off the
// event loop, which only reads the last state and queues changes

use crate::wave3::{Control, Hid};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

// the mute button and the knob on the mic change state too, deck keys should follow within a beat
const FAST_POLL: Duration = Duration::from_millis(250);
const SLOW_POLL: Duration = Duration::from_secs(2);
const REOPEN: Duration = Duration::from_secs(5);

#[derive(Clone, PartialEq)]
pub(crate) struct WaveState {
    pub name: &'static str,
    pub muted: bool,
    pub gain_db: f32,
    pub gain_max: f32,
    pub output_db: f32,
    pub output_muted: Option<bool>,
    pub pc_mix: u8,
    pub clipguard: bool,
}

impl WaveState {
    pub(crate) fn json(&self) -> Value {
        // tenths of a db is what the mic stores anyway, keeps the deck rev from moving on float noise
        let tenth = |v: f32| (v * 10.).round() / 10.;
        json!({
            "name": self.name,
            "muted": self.muted,
            "gainDb": tenth(self.gain_db),
            "gainMax": self.gain_max,
            "outputDb": tenth(self.output_db),
            // the knob's curve, what wave link shows as headphone volume
            "outputLevel": output_level(self.output_db),
            "gainLevel": (self.gain_db / self.gain_max * 100.).round(),
            "outputMuted": self.output_muted,
            "pcMix": self.pc_mix,
            "clipguard": self.clipguard,
        })
    }
}

pub(crate) struct WaveHid {
    state: Arc<Mutex<Option<WaveState>>>,
    changes: Sender<Vec<Control>>,
    fast: Arc<AtomicBool>,
}

impl WaveHid {
    pub(crate) fn start() -> Self {
        let state = Arc::new(Mutex::new(None));
        let fast = Arc::new(AtomicBool::new(false));
        let (changes, rx) = mpsc::channel();
        let (s, f) = (state.clone(), fast.clone());
        let _ =
            std::thread::Builder::new().name("wave-hid".into()).spawn(move || worker(&s, &f, &rx));
        Self { state, changes, fast }
    }

    pub(crate) fn state(&self) -> Option<WaveState> {
        self.state.lock().ok()?.clone()
    }

    // only while deck keys wait on changes, otherwise the mic is read every couple of seconds
    pub(crate) fn set_fast(&self, on: bool) {
        self.fast.store(on, Ordering::Relaxed);
    }

    // the state is updated right away so the reply and the next deck rev already show the change,
    // the worker overwrites it with what the mic reports after the write
    pub(crate) fn set(&self, body: &Value) -> Result<WaveState, String> {
        let mut guard = self.state.lock().map_err(|_| "wave state poisoned")?;
        let Some(state) = guard.as_mut() else { return Err("No Wave microphone found".into()) };
        let mut changes = Vec::new();
        if let Some(on) = body["muted"].as_bool() {
            state.muted = on;
            changes.push(Control::Mute(on));
        }
        let level_db = body["outputLevel"]
            .as_f64()
            .and_then(|v| crate::wave3::legacy_headphone_db((v / 100.).clamp(0., 1.)));
        let gain_db = body["gainLevel"]
            .as_f64()
            .map(|v| v.clamp(0., 100.) / 100. * f64::from(state.gain_max));
        if let Some(db) = gain_db.or(body["gainDb"].as_f64()).filter(|v| v.is_finite()) {
            state.gain_db = (db as f32).clamp(0., state.gain_max);
            changes.push(Control::Gain(state.gain_db));
        }
        if let Some(db) =
            level_db.map(f64::from).or(body["outputDb"].as_f64()).filter(|v| v.is_finite())
        {
            state.output_db = (db as f32).clamp(-128., 0.);
            changes.push(Control::Headphones(state.output_db));
        }
        if let (Some(on), Some(muted)) =
            (body["outputMuted"].as_bool(), state.output_muted.as_mut())
        {
            *muted = on;
            changes.push(Control::HeadphoneMute(on));
        }
        if let Some(on) = body["clipguard"].as_bool() {
            state.clipguard = on;
            changes.push(Control::Clipguard(on));
        }
        if let Some(mix) = body["pcMix"].as_u64() {
            state.pc_mix = mix.min(100) as u8;
            changes.push(Control::PcMix(state.pc_mix));
        }
        let next = state.clone();
        drop(guard);
        if !changes.is_empty() {
            self.changes.send(changes).map_err(|_| "wave worker stopped")?;
        }
        Ok(next)
    }
}

fn output_level(db: f32) -> f64 {
    let raw = (db * crate::wave3::FIXED_POINT_SCALE).round().clamp(f32::from(i16::MIN), 0.) as i16;
    (crate::wave3::legacy_headphone_volume(raw) * 100.).round()
}

fn snapshot(hid: &Hid, settings: &crate::wave3::Settings) -> WaveState {
    let model = hid.model();
    WaveState {
        name: model.display_name(),
        muted: settings.muted,
        gain_db: settings.gain_db,
        gain_max: model.gain_limit(),
        output_db: settings.headphone_db,
        // the xlr has no headphone mute, its knob press mutes the mic
        output_muted: (!matches!(
            model,
            crate::wave3::DeviceModel::WaveXlr | crate::wave3::DeviceModel::XlrDock
        ))
        .then_some(settings.headphones_muted),
        pc_mix: settings.pc_mix,
        clipguard: settings.clipguard,
    }
}

fn worker(state: &Mutex<Option<WaveState>>, fast: &AtomicBool, rx: &Receiver<Vec<Control>>) {
    let publish = |next: Option<WaveState>| {
        if let Ok(mut s) = state.lock() {
            *s = next;
        }
    };
    loop {
        let hid = match Hid::open() {
            Ok(hid) => hid,
            Err(_) => {
                publish(None);
                match rx.recv_timeout(REOPEN) {
                    Err(RecvTimeoutError::Disconnected) => return,
                    _ => continue,
                }
            }
        };
        let mut next_read = Instant::now();
        loop {
            let wait = next_read.saturating_duration_since(Instant::now());
            let result = match rx.recv_timeout(wait) {
                Ok(mut changes) => {
                    // a held key queues steps faster than usb answers, write them as one batch
                    while let Ok(more) = rx.try_recv() {
                        changes.extend(more);
                    }
                    // a refused write reads back, which undoes the optimistic state
                    hid.apply(changes).or_else(|_| hid.read())
                }
                Err(RecvTimeoutError::Timeout) => hid.read(),
                Err(RecvTimeoutError::Disconnected) => return,
            };
            match result {
                Ok(settings) => publish(Some(snapshot(&hid, &settings))),
                // unplugged or the driver went away, open it again from scratch
                Err(_) => break,
            }
            next_read =
                Instant::now() + if fast.load(Ordering::Relaxed) { FAST_POLL } else { SLOW_POLL };
        }
        publish(None);
        std::thread::sleep(REOPEN);
    }
}
