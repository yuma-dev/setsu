// a mic's effect chain. three parties:
// - the capture (CaptureRack) hands 10 ms packets over a ring and plays what comes back 3 later
// - "mic-chain" runs the packets through the stages
// - "mic-plugins" loads plugins, opens their windows and saves their settings, so audio never waits
//   on any of that. a loaded plugin joins the running chain between two packets
// Host::set takes the whole chain as it should be, the manager works out what changed

use crate::plugins::{EffectValidator, MicPlugin, MicStage, SavedEffect};
use crate::speech::SpeechEnhancer;
use openwave::builtin_dsp::{BuiltinEffectChain, BuiltinEffectConfig, BuiltinKind};
use rtrb::{Consumer, Producer, RingBuffer};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

pub const N: usize = 480;
const RESERVE: u64 = 3;
const LOADERS: usize = 2;
const POLL: Duration = Duration::from_millis(120);
const CPU_EVERY: Duration = Duration::from_secs(2);
const BACKOFF: Duration = Duration::from_millis(250);
type Frame = [f32; 2];
type Block = [Frame; N];
const ZERO: Block = [[0.; 2]; N];

struct Packet {
    seq: u64,
    audio: Block,
    // silent on purpose (an edit, or a plugin that is still loading), not a miss
    gap: bool,
}
pub type Shared = Arc<Mutex<Transport>>;
pub struct Transport {
    send: Producer<Packet>,
    read: Consumer<Packet>,
    worker: std::thread::Thread,
    seq: u64,
    status: Arc<Status>,
}

impl Drop for Transport {
    fn drop(&mut self) {
        self.worker.unpark();
    }
}

const TAP: usize = 4096;
/// points from 20 Hz to 20 kHz, evenly spaced on a log scale
const SPECTRUM: usize = 160;

// the last 85 ms of what leaves the mic, for the spectrum behind the eq. written only while
// someone looks, a torn read is one wrong frame on screen
pub struct Tap {
    ring: Box<[AtomicU32]>,
    at: AtomicUsize,
    // samples left to write, every read tops it up to a second
    listen: AtomicUsize,
}

impl Default for Tap {
    fn default() -> Self {
        Self {
            ring: (0..TAP).map(|_| AtomicU32::new(0)).collect(),
            at: AtomicUsize::new(0),
            listen: AtomicUsize::new(0),
        }
    }
}

impl Tap {
    pub fn write<'a>(&self, packet: impl ExactSizeIterator<Item = &'a Frame>) {
        let left = self.listen.load(Ordering::Relaxed);
        if left == 0 {
            return;
        }
        self.listen.store(left.saturating_sub(packet.len()), Ordering::Relaxed);
        let mut at = self.at.load(Ordering::Relaxed);
        for frame in packet {
            self.ring[at % TAP].store((0.5 * (frame[0] + frame[1])).to_bits(), Ordering::Relaxed);
            at = at.wrapping_add(1);
        }
        self.at.store(at, Ordering::Release);
    }

    // dBFS of a sine at each point
    pub fn spectrum(&self) -> Vec<f32> {
        self.listen.store(48_000, Ordering::Relaxed);
        let at = self.at.load(Ordering::Acquire);
        let mut re: Vec<f32> = (0..TAP)
            .map(|i| {
                let hann = 0.5 - 0.5 * (std::f32::consts::TAU * i as f32 / TAP as f32).cos();
                f32::from_bits(self.ring[at.wrapping_add(i) % TAP].load(Ordering::Relaxed)) * hann
            })
            .collect();
        let mut im = vec![0.0; TAP];
        fft(&mut re, &mut im);
        let db = |bin: usize| {
            let power = re[bin] * re[bin] + im[bin] * im[bin];
            // a full scale sine through the window peaks at a quarter of the length
            10.0 * (power / (TAP as f32 / 4.0).powi(2)).max(1e-12).log10()
        };
        let bin = |i: f32| 20.0 * 1000f32.powf(i / (SPECTRUM - 1) as f32) * TAP as f32 / 48_000.0;
        (0..SPECTRUM)
            .map(|i| {
                let (low, high) = (bin(i as f32 - 0.5), bin(i as f32 + 0.5));
                if high - low < 1.0 {
                    // several points share a bin down here, a line between bins looks less like stairs
                    let mid = bin(i as f32);
                    let (a, t) = (mid as usize, mid.fract());
                    return db(a) * (1.0 - t) + db(a + 1) * t;
                }
                (low.ceil() as usize..=high as usize).map(db).fold(-120.0, f32::max)
            })
            .collect()
    }
}

fn fft(re: &mut [f32], im: &mut [f32]) {
    let n = re.len();
    let bits = n.trailing_zeros();
    for i in 0..n {
        let j = i.reverse_bits() >> (usize::BITS - bits);
        if i < j {
            re.swap(i, j);
        }
    }
    let mut size = 2;
    while size <= n {
        let half = size / 2;
        for k in 0..half {
            let (sin, cos) = (-std::f32::consts::TAU * k as f32 / size as f32).sin_cos();
            for a in (k..n).step_by(size) {
                let b = a + half;
                let (x, y) = (re[b] * cos - im[b] * sin, re[b] * sin + im[b] * cos);
                (re[b], im[b]) = (re[a] - x, im[a] - y);
                re[a] += x;
                im[a] += y;
            }
        }
        size *= 2;
    }
}

static MUTED: [AtomicBool; crate::driver_mix::CHANNELS.len()] =
    [const { AtomicBool::new(false) }; crate::driver_mix::CHANNELS.len()];

pub fn mute(strip: usize, on: bool) {
    MUTED[strip].store(on, Ordering::Relaxed);
}

pub fn muted(strip: usize) -> bool {
    MUTED[strip].load(Ordering::Relaxed)
}

// per block, down to a tenth in about 80 ms
const FALL: f32 = 0.75;

#[derive(Default)]
pub struct Status {
    tap: Tap,
    // off means the capture skips the chain and adds no delay
    active: AtomicBool,
    latency: AtomicUsize,
    misses: AtomicU64,
    gate_open: AtomicBool,
    gate_db: AtomicU32,
    gate_level: AtomicU32,
    reduction_db: AtomicU32,
    even_level: AtomicU32,
    // peaks before and after noise removal, falling slowly so a page that asks 30 times a second sees them
    voice: [AtomicU32; 2],
    // someone is looking at the page, worth asking windows for plugin cpu times
    watched: AtomicBool,
}

impl Status {
    pub fn active(&self) -> bool {
        self.active.load(Ordering::Relaxed)
    }

    pub fn latency_frames(&self) -> usize {
        if self.active() { self.latency.load(Ordering::Relaxed) } else { 0 }
    }

    pub fn spectrum(&self) -> Vec<f32> {
        self.tap.spectrum()
    }

    pub fn misses(&self) -> u64 {
        self.misses.load(Ordering::Relaxed)
    }

    /// level the compressor measures, then the peaks before and after noise removal
    pub fn levels(&self) -> (f32, [f32; 2]) {
        let read = |bits: &AtomicU32| f32::from_bits(bits.load(Ordering::Relaxed));
        (read(&self.even_level), [read(&self.voice[0]), read(&self.voice[1])])
    }

    /// gate open, gate attenuation, level at the gate, compressor reduction of the builtins that run in here
    pub fn meters(&self) -> (bool, f32, f32, f32) {
        self.watched.store(true, Ordering::Relaxed);
        (
            self.gate_open.load(Ordering::Relaxed),
            f32::from_bits(self.gate_db.load(Ordering::Relaxed)),
            f32::from_bits(self.gate_level.load(Ordering::Relaxed)),
            f32::from_bits(self.reduction_db.load(Ordering::Relaxed)),
        )
    }
}

/// one row of the chain, in order
pub enum Item {
    Vst(SavedEffect),
    /// the config carries only this kind enabled
    Builtin(BuiltinKind, BuiltinEffectConfig),
    /// strength, None when it is off
    Voice(Option<f32>),
}

pub enum Event {
    State(u64, Arc<String>),
    /// a plugin that was just added or turned on did not load, so it goes back off
    Rejected(u64),
}

#[derive(Clone, Default)]
pub struct PluginView {
    pub name: String,
    /// off, loading, on, failed
    pub status: &'static str,
    pub error: String,
    /// percent of one core
    pub cpu: f32,
}

struct LoadError {
    reason: String,
    // not installed or not allowed, waiting does not change that
    permanent: bool,
}
type LoadResult = Result<(MicStage, MicPlugin), LoadError>;

enum Command {
    Set(Vec<Item>),
    Window(u64, bool),
    Loaded(u64, u64, Box<LoadResult>),
    Died(u64, u64),
}

pub struct Host {
    pub shared: Shared,
    pub status: Arc<Status>,
    pub view: Arc<Mutex<HashMap<u64, PluginView>>>,
    pub events: mpsc::Receiver<Event>,
    tx: mpsc::Sender<Command>,
}

impl Host {
    /// saved effects hold the mic silent until they are loaded, a gate must not come in late
    pub fn start(items: Vec<Item>) -> Result<Self, String> {
        let status = Arc::new(Status::default());
        let (send, input) = RingBuffer::<Packet>::new(16);
        let (output, read) = RingBuffer::<Packet>::new(16);
        let (tx, commands) = mpsc::channel();
        let (events_tx, events) = mpsc::channel();
        let (edits, chain) = mpsc::channel();
        let audio = Audio {
            input,
            output,
            edits: chain,
            manager: tx.clone(),
            status: status.clone(),
            stages: Vec::new(),
            parked: HashMap::new(),
            hold: false,
            discard: 0,
        };
        let worker = std::thread::Builder::new()
            .name("mic-chain".into())
            .spawn(move || audio.run())
            .map_err(|e| e.to_string())?;
        let view = Arc::new(Mutex::new(HashMap::new()));
        let mut manager = Manager {
            slots: HashMap::new(),
            items: Vec::new(),
            loading: 0,
            generation: 0,
            tx: tx.clone(),
            edits,
            worker: worker.thread().clone(),
            status: status.clone(),
            events: events_tx,
            view: view.clone(),
            voice: false,
            sampled: Instant::now(),
        };
        // before the capture exists, so it never hears a moment of raw mic
        manager.set(items, true);
        std::thread::Builder::new()
            .name("mic-plugins".into())
            .spawn(move || manager.run(&commands))
            .map_err(|e| e.to_string())?;
        let transport = Transport {
            send,
            read,
            worker: worker.thread().clone(),
            seq: 0,
            status: status.clone(),
        };
        Ok(Self { shared: Arc::new(Mutex::new(transport)), status, view, events, tx })
    }

    pub fn set(&self, items: Vec<Item>) {
        let _ = self.tx.send(Command::Set(items));
    }

    pub fn open_window(&self, id: u64, auto_scale: bool) {
        let _ = self.tx.send(Command::Window(id, auto_scale));
    }
}

/// loads a rack and waits for it, for the offline replay
pub fn start(effects: &[SavedEffect]) -> Result<Host, String> {
    let started = Instant::now();
    let items = effects.iter().filter(|e| e.enabled).cloned().map(Item::Vst).collect();
    let host = Host::start(items)?;
    loop {
        let ready = {
            let view = host.view.lock().unwrap();
            if let Some(bad) = view.values().find(|v| !v.error.is_empty()) {
                return Err(format!("{}: {}", bad.name, bad.error));
            }
            view.values().all(|v| v.status == "on")
        };
        if ready {
            // the audio thread takes the last plugin in on its next pass
            std::thread::sleep(Duration::from_millis(150));
            return Ok(host);
        }
        if started.elapsed() > Duration::from_secs(30) {
            return Err("The plugins took over 30 s to load".into());
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

struct Slot {
    saved: SavedEffect,
    plugin: Option<MicPlugin>,
    loading: bool,
    generation: u64,
    // the mic stays silent while this one is away: it was there before and may be a gate
    hold: bool,
    window: Option<bool>,
    error: String,
    retry: Option<Instant>,
    backoff: Duration,
    cpu: f32,
    cpu_time: Option<(u32, Duration)>,
}

struct Manager {
    slots: HashMap<u64, Slot>,
    items: Vec<Item>,
    loading: usize,
    generation: u64,
    tx: mpsc::Sender<Command>,
    edits: mpsc::Sender<Edit>,
    worker: std::thread::Thread,
    status: Arc<Status>,
    events: mpsc::Sender<Event>,
    view: Arc<Mutex<HashMap<u64, PluginView>>>,
    voice: bool,
    sampled: Instant,
}

impl Manager {
    // the loaders need a sender, so the command channel never closes. the audio thread ending is
    // what ends this one
    fn run(mut self, commands: &mpsc::Receiver<Command>) {
        while self.edits.send(Edit::Ping).is_ok() {
            let idle = self.slots.values().all(|s| s.plugin.is_none() && s.retry.is_none());
            let wait = if idle { Duration::from_secs(5) } else { POLL };
            match commands.recv_timeout(wait) {
                Ok(Command::Set(items)) => self.set(items, false),
                Ok(Command::Window(id, scale)) => self.window(id, scale),
                Ok(Command::Loaded(id, generation, result)) => {
                    self.loading -= 1;
                    self.loaded(id, generation, *result);
                }
                Ok(Command::Died(id, generation)) => self.died(id, generation),
                Err(_) => {}
            }
            self.poll();
            self.load_next();
            self.show();
        }
    }

    fn set(&mut self, items: Vec<Item>, hold: bool) {
        let kept = |id: &u64| items.iter().any(|i| matches!(i, Item::Vst(e) if e.id == *id));
        let gone: Vec<u64> = self.slots.keys().copied().filter(|id| !kept(id)).collect();
        for id in gone {
            // the audio half goes first
            let _ = self.edits.send(Edit::Forget(id));
            self.slots.remove(&id);
        }
        for item in &items {
            let Item::Vst(effect) = item else { continue };
            let slot = self.slots.entry(effect.id).or_insert_with(|| {
                let mut saved = effect.clone();
                saved.enabled = false;
                Slot {
                    saved,
                    plugin: None,
                    loading: false,
                    generation: 0,
                    hold: hold && effect.enabled,
                    window: None,
                    error: String::new(),
                    retry: None,
                    backoff: BACKOFF,
                    cpu: 0.0,
                    cpu_time: None,
                }
            });
            if effect.enabled && !slot.saved.enabled {
                slot.error.clear();
                slot.retry = (slot.plugin.is_none() && !slot.loading).then(Instant::now);
            }
            if !effect.enabled {
                slot.hold = false;
                if slot.window.is_none() {
                    slot.retry = None;
                }
            }
            slot.saved.enabled = effect.enabled;
        }
        self.items = items;
        self.load_next();
        self.publish();
        self.show();
    }

    fn window(&mut self, id: u64, scale: bool) {
        let Some(slot) = self.slots.get_mut(&id) else { return };
        slot.error.clear();
        if let Some(plugin) = &slot.plugin {
            if let Err(error) = plugin.open_window(scale) {
                slot.error = error;
            }
            return;
        }
        // off since the engine started, so it was never loaded
        slot.window = Some(scale);
        if !slot.loading {
            slot.retry.get_or_insert_with(Instant::now);
        }
    }

    fn load_next(&mut self) {
        let now = Instant::now();
        for item in &self.items {
            if self.loading >= LOADERS {
                return;
            }
            let Item::Vst(effect) = item else { continue };
            let Some(slot) = self.slots.get_mut(&effect.id) else { continue };
            if slot.loading || slot.plugin.is_some() || slot.retry.is_none_or(|at| now < at) {
                continue;
            }
            self.generation += 1;
            slot.generation = self.generation;
            let (id, generation) = (effect.id, self.generation);
            let (saved, tx) = (slot.saved.clone(), self.tx.clone());
            let task = move || {
                let result = EffectValidator::default()
                    .validate(saved.path())
                    .map_err(|reason| LoadError { reason, permanent: true })
                    .and_then(|()| {
                        MicStage::open(&saved)
                            .map_err(|reason| LoadError { reason, permanent: false })
                    });
                let _ = tx.send(Command::Loaded(id, generation, Box::new(result)));
            };
            match std::thread::Builder::new().name("mic-load".into()).spawn(task) {
                Ok(_) => {
                    slot.retry = None;
                    slot.loading = true;
                    self.loading += 1;
                }
                Err(error) => {
                    slot.error = error.to_string();
                    slot.retry = Some(now + slot.backoff);
                }
            }
        }
    }

    fn loaded(&mut self, id: u64, generation: u64, result: LoadResult) {
        // removed, or removed and added again, while it loaded
        let Some(slot) = self.slots.get_mut(&id).filter(|s| s.generation == generation) else {
            return;
        };
        slot.loading = false;
        let window = slot.window.take();
        match result {
            Ok((stage, plugin)) => {
                slot.error.clear();
                slot.backoff = BACKOFF;
                slot.hold = false;
                if let Some(scale) = window
                    && let Err(error) = plugin.open_window(scale)
                {
                    slot.error = error;
                }
                slot.plugin = Some(plugin);
                let _ = self.edits.send(Edit::Fresh(id, generation, Box::new(stage)));
            }
            Err(error) => {
                eprintln!("Mic effect {}: {}", slot.saved.label(), error.reason);
                slot.error = error.reason;
                if slot.hold && !error.permanent {
                    slot.retry = Some(Instant::now() + slot.backoff);
                    slot.backoff = (slot.backoff * 2).min(Duration::from_secs(5));
                } else if slot.hold {
                    slot.hold = false;
                } else if slot.saved.enabled {
                    slot.saved.enabled = false;
                    let _ = self.events.send(Event::Rejected(id));
                }
            }
        }
        self.publish();
    }

    fn died(&mut self, id: u64, generation: u64) {
        let Some(slot) = self.slots.get_mut(&id).filter(|s| s.generation == generation) else {
            return;
        };
        eprintln!("Mic effect {} stopped", slot.saved.label());
        slot.plugin = None;
        slot.error = "It stopped, starting it again".into();
        slot.hold = slot.saved.enabled;
        slot.retry = slot.hold.then(Instant::now);
        self.publish();
    }

    // the chain the audio thread should run right now
    fn publish(&mut self) {
        let mut wants = Vec::new();
        let (mut hold, mut active, mut voice) = (false, false, false);
        for item in &self.items {
            match item {
                Item::Vst(effect) => {
                    let Some(slot) = self.slots.get(&effect.id) else { continue };
                    if !slot.saved.enabled {
                        continue;
                    }
                    active = true;
                    hold |= slot.hold;
                    if slot.plugin.is_some() {
                        wants.push(Want::Vst(effect.id));
                    }
                }
                Item::Builtin(kind, config) => {
                    wants.push(Want::Builtin(*kind, Box::new(config.clone())));
                }
                Item::Voice(None) => {}
                Item::Voice(Some(strength)) => {
                    active = true;
                    voice = true;
                    // setting up the model is slow, keep that off the audio thread
                    let fresh =
                        (!self.voice).then(|| Box::new(SpeechEnhancer::new(48_000, *strength)));
                    wants.push(Want::Voice(*strength, fresh));
                }
            }
        }
        self.voice = voice;
        if !active {
            self.status.active.store(false, Ordering::Release);
        }
        let _ = self.edits.send(Edit::Chain(wants, hold));
        self.worker.unpark();
        if active {
            self.status.active.store(true, Ordering::Release);
        }
    }

    fn poll(&mut self) {
        let wall = self.sampled.elapsed();
        let sample = wall >= CPU_EVERY && self.status.watched.swap(false, Ordering::Relaxed);
        if sample {
            self.sampled = Instant::now();
        }
        for (id, slot) in &mut self.slots {
            let Some(plugin) = &mut slot.plugin else { continue };
            let (state, error) = plugin.poll();
            if let Some(state) = state {
                slot.saved.set_state(state.clone());
                let _ = self.events.send(Event::State(*id, state));
            }
            if let Some(error) = error {
                slot.error = error;
            }
            if sample {
                let pid = plugin.pid();
                let used = process_time(pid);
                slot.cpu = match (slot.cpu_time, used) {
                    (Some((last, before)), Some(now)) if last == pid => {
                        now.saturating_sub(before).as_secs_f32() / wall.as_secs_f32() * 100.0
                    }
                    _ => 0.0,
                };
                slot.cpu_time = used.map(|used| (pid, used));
            }
        }
    }

    fn show(&self) {
        let view = |slot: &Slot| {
            let status = if slot.loading || slot.retry.is_some() {
                "loading"
            } else if slot.plugin.is_none() && !slot.error.is_empty() {
                "failed"
            } else if slot.saved.enabled {
                "on"
            } else {
                "off"
            };
            let name = slot.plugin.as_ref().map_or_else(|| slot.saved.label(), |p| p.name.clone());
            PluginView { name, status, error: slot.error.clone(), cpu: slot.cpu }
        };
        let next = self.slots.iter().map(|(id, slot)| (*id, view(slot))).collect();
        *self.view.lock().unwrap() = next;
    }
}

fn process_time(pid: u32) -> Option<Duration> {
    use windows::Win32::Foundation::{CloseHandle, FILETIME};
    use windows::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let [mut a, mut b, mut kernel, mut user] = [FILETIME::default(); 4];
    let result = unsafe { GetProcessTimes(process, &mut a, &mut b, &mut kernel, &mut user) };
    let _ = unsafe { CloseHandle(process) };
    result.ok()?;
    let ticks = |t: FILETIME| (u64::from(t.dwHighDateTime) << 32) | u64::from(t.dwLowDateTime);
    Some(Duration::from_nanos((ticks(kernel) + ticks(user)) * 100))
}

enum Want {
    Vst(u64),
    Builtin(BuiltinKind, Box<BuiltinEffectConfig>),
    Voice(f32, Option<Box<SpeechEnhancer>>),
}

enum Edit {
    Fresh(u64, u64, Box<MicStage>),
    Forget(u64),
    Chain(Vec<Want>, bool),
    // only tells the manager whether the audio thread is still there
    Ping,
}

enum Stage {
    Vst(u64, u64, Box<MicStage>),
    Builtin(BuiltinKind, Box<BuiltinEffectChain>),
    Voice(Box<SpeechEnhancer>),
}

#[derive(PartialEq)]
enum Key {
    Vst(u64, u64),
    Builtin(BuiltinKind),
    Voice,
}

impl Stage {
    fn latency(&self) -> usize {
        match self {
            Self::Vst(_, _, stage) => stage.latency(),
            Self::Builtin(..) => 0,
            Self::Voice(voice) => voice.latency_samples(),
        }
    }

    fn key(&self) -> Key {
        match self {
            Self::Vst(id, generation, _) => Key::Vst(*id, *generation),
            Self::Builtin(kind, _) => Key::Builtin(*kind),
            Self::Voice(_) => Key::Voice,
        }
    }
}

struct Audio {
    input: Consumer<Packet>,
    output: Producer<Packet>,
    edits: mpsc::Receiver<Edit>,
    manager: mpsc::Sender<Command>,
    status: Arc<Status>,
    stages: Vec<Stage>,
    // loaded but turned off, or waiting for its place
    parked: HashMap<u64, (u64, Box<MicStage>)>,
    hold: bool,
    // blocks to send out silent: after an edit or a dropout the stages still hold old audio
    discard: usize,
}

impl Audio {
    fn run(mut self) {
        let mut previous = None;
        while !self.input.is_abandoned() {
            while let Ok(edit) = self.edits.try_recv() {
                self.apply(edit);
            }
            let Ok(mut p) = self.input.pop() else {
                let wait = if self.status.active() { 100 } else { 1000 };
                std::thread::park_timeout(Duration::from_millis(wait));
                continue;
            };
            if previous.is_some_and(|last| last + 1 != p.seq) {
                self.discard = self.discard.max(self.depth());
            }
            previous = Some(p.seq);
            if self.hold {
                self.silence(p);
                continue;
            }
            if !self.run_stages(&mut p.audio) {
                // never replay the backlog or send raw audio around a failed gate
                while self.input.pop().is_ok() {}
                previous = None;
                continue;
            }
            if self.discard > 0 {
                self.discard -= 1;
                self.silence(p);
                continue;
            }
            let _ = self.output.push(p);
        }
    }

    fn silence(&mut self, mut p: Packet) {
        p.audio = ZERO;
        p.gap = true;
        let _ = self.output.push(p);
    }

    fn latency(&self) -> usize {
        self.stages.iter().map(Stage::latency).sum()
    }

    fn depth(&self) -> usize {
        self.latency().div_ceil(N)
    }

    fn store_latency(&self) {
        self.status.latency.store(RESERVE as usize * N + self.latency(), Ordering::Relaxed);
    }

    fn run_stages(&mut self, audio: &mut Block) -> bool {
        let mut dead = None;
        for (index, stage) in self.stages.iter_mut().enumerate() {
            match stage {
                Stage::Vst(id, generation, stage) => {
                    if stage.process(audio).is_err() {
                        dead = Some((index, *id, *generation));
                        break;
                    }
                }
                Stage::Builtin(kind, chain) => {
                    chain.process_frames(audio);
                    let meters = chain.meters();
                    let status = &self.status;
                    match kind {
                        BuiltinKind::Gate => {
                            status.gate_open.store(meters.gate_open, Ordering::Relaxed);
                            let db = meters.gate_attenuation_db.to_bits();
                            status.gate_db.store(db, Ordering::Relaxed);
                            let db = meters.gate_level_db.to_bits();
                            status.gate_level.store(db, Ordering::Relaxed);
                        }
                        BuiltinKind::Even => {
                            let db = meters.compressor_gain_reduction_db.to_bits();
                            status.reduction_db.store(db, Ordering::Relaxed);
                            let db = meters.compressor_level_db.to_bits();
                            status.even_level.store(db, Ordering::Relaxed);
                        }
                        BuiltinKind::Shape => {}
                    }
                }
                Stage::Voice(voice) => {
                    let mono: [f32; N] = std::array::from_fn(|i| (audio[i][0] + audio[i][1]) * 0.5);
                    let mut out = [0.; N];
                    voice.process_block(&mono, &mut out);
                    for (held, block) in self.status.voice.iter().zip([&mono, &out]) {
                        let peak = block.iter().fold(0.0f32, |peak, s| peak.max(s.abs()));
                        let was = f32::from_bits(held.load(Ordering::Relaxed)) * FALL;
                        held.store(peak.max(was).to_bits(), Ordering::Relaxed);
                    }
                    for (frame, sample) in audio.iter_mut().zip(out) {
                        *frame = [sample; 2];
                    }
                }
            }
        }
        if let Some((index, id, generation)) = dead {
            self.stages.remove(index);
            self.hold = true;
            let _ = self.manager.send(Command::Died(id, generation));
            return false;
        }
        self.store_latency();
        true
    }

    fn apply(&mut self, edit: Edit) {
        match edit {
            Edit::Ping => {}
            Edit::Fresh(id, generation, stage) => {
                self.parked.insert(id, (generation, stage));
            }
            Edit::Forget(id) => {
                self.parked.remove(&id);
                let depth = self.depth();
                let before = self.stages.len();
                self.stages.retain(|stage| !matches!(stage, Stage::Vst(old, ..) if *old == id));
                if self.stages.len() != before {
                    self.discard = self.discard.max(depth);
                }
            }
            Edit::Chain(wants, hold) => self.rebuild(wants, hold),
        }
    }

    fn rebuild(&mut self, wants: Vec<Want>, hold: bool) {
        let before: Vec<Key> = self.stages.iter().map(Stage::key).collect();
        let depth = self.depth();
        let mut builtins = HashMap::new();
        let mut voice = None;
        let mut running = Vec::new();
        for stage in std::mem::take(&mut self.stages) {
            match stage {
                Stage::Vst(id, generation, stage) => {
                    // a reloaded one is already parked under the same id
                    self.parked.entry(id).or_insert_with(|| {
                        running.push(id);
                        (generation, stage)
                    });
                }
                Stage::Builtin(kind, chain) => {
                    builtins.insert(kind, chain);
                }
                Stage::Voice(old) => voice = Some(old),
            }
        }
        for want in wants {
            match want {
                Want::Vst(id) => {
                    let Some((generation, mut stage)) = self.parked.remove(&id) else { continue };
                    if !running.contains(&id) {
                        stage.rejoin();
                    }
                    self.stages.push(Stage::Vst(id, generation, stage));
                }
                Want::Builtin(kind, config) => {
                    let chain = match builtins.remove(&kind) {
                        Some(mut chain) => {
                            chain.apply_config(&config);
                            chain
                        }
                        None => Box::new(BuiltinEffectChain::new(48_000.0, *config)),
                    };
                    self.stages.push(Stage::Builtin(kind, chain));
                }
                Want::Voice(strength, fresh) => {
                    if let Some(mut model) = fresh.or(voice.take()) {
                        model.set_strength(strength);
                        self.stages.push(Stage::Voice(model));
                    }
                }
            }
        }
        // a moved knob changes no keys and plays on
        let same = self.stages.iter().map(Stage::key).eq(before);
        if !same || (self.hold && !hold) {
            self.discard = self.discard.max(depth.max(self.depth()).max(1));
        }
        self.hold = hold;
        self.store_latency();
    }
}

const FADE: usize = 96;

#[derive(Default)]
struct Edge {
    last: Frame,
    missing: bool,
}
impl Edge {
    fn smooth(&mut self, audio: &mut Block, missing: bool) {
        if missing || self.missing {
            for (i, s) in audio.iter_mut().take(FADE).enumerate() {
                let k = (i + 1) as f32 / FADE as f32;
                for (value, old) in s.iter_mut().zip(self.last) {
                    *value = old * (1. - k) + *value * k;
                }
            }
        }
        self.missing = missing;
        self.last = audio[N - 1];
    }
}

pub struct CaptureRack {
    shared: Shared,
    status: Arc<Status>,
    input: Block,
    output: Block,
    pos: usize,
    count: u64,
    edge: Edge,
    on: bool,
    // the last sample that went out, and how far the way back to the raw mic has faded
    tail: Frame,
    fade: usize,
    pub misses: u64,
    pub overruns: u64,
}
impl CaptureRack {
    pub fn new(shared: Shared) -> Self {
        let status = shared.lock().unwrap().status.clone();
        Self {
            shared,
            status,
            input: ZERO,
            output: ZERO,
            pos: 0,
            count: 0,
            edge: Edge::default(),
            on: false,
            tail: [0.; 2],
            fade: FADE,
            misses: 0,
            overruns: 0,
        }
    }

    /// frames between what goes in and what comes out
    pub fn latency(&self) -> usize {
        self.status.latency_frames()
    }

    pub fn process(&mut self, packet: &mut [Frame]) {
        self.run(packet);
        self.status.tap.write(packet.iter());
    }

    fn run(&mut self, packet: &mut [Frame]) {
        let on = self.status.active.load(Ordering::Acquire);
        if on != self.on {
            self.on = on;
            if on {
                self.pos = 0;
                self.count = 0;
                self.edge = Edge { last: self.tail, missing: false };
                self.output = ZERO;
                self.edge.smooth(&mut self.output, true);
            } else {
                self.fade = 0;
            }
        }
        if on {
            self.chain(packet);
        } else if self.fade < FADE {
            for sample in packet.iter_mut().take(FADE - self.fade) {
                self.fade += 1;
                let k = self.fade as f32 / FADE as f32;
                for (value, old) in sample.iter_mut().zip(self.tail) {
                    *value = old * (1. - k) + *value * k;
                }
            }
            if self.fade < FADE {
                return;
            }
        }
        if let Some(last) = packet.last() {
            self.tail = *last;
        }
    }

    fn chain(&mut self, packet: &mut [Frame]) {
        let miss = |count: &mut u64, status: &Status| {
            *count += 1;
            status.misses.fetch_add(1, Ordering::Relaxed);
            openwave::health::bump(&openwave::health::CHAIN_MISSES);
        };
        // Only the capture owner touches the transport. The worker never takes this lock.
        let Ok(mut bus) = self.shared.try_lock() else {
            packet.fill([0.; 2]);
            miss(&mut self.misses, &self.status);
            return;
        };
        for sample in packet {
            self.input[self.pos] = *sample;
            *sample = self.output[self.pos];
            self.pos += 1;
            if self.pos != N {
                continue;
            }
            self.pos = 0;
            let seq = bus.seq;
            bus.seq += 1;
            if bus.send.push(Packet { seq, audio: self.input, gap: false }).is_err() {
                self.overruns += 1;
                openwave::health::bump(&openwave::health::CHAIN_OVERRUNS);
            }
            bus.worker.unpark();
            self.count += 1;
            self.output = ZERO;
            // The first results after an endpoint refresh can contain the tail
            // of the previous stream inside the VST workers. Discard those too.
            let latency = self.status.latency.load(Ordering::Relaxed);
            if self.count < RESERVE.max(latency.div_ceil(N) as u64) {
                continue;
            }
            let due = seq + 1 - RESERVE;
            while bus.read.peek().is_ok_and(|p| p.seq < due) {
                let _ = bus.read.pop();
            }
            let missing = !bus.read.peek().is_ok_and(|p| p.seq == due);
            let mut gap = missing;
            if missing {
                miss(&mut self.misses, &self.status);
            } else if let Ok(p) = bus.read.pop() {
                self.output = p.audio;
                gap = p.gap;
            }
            self.edge.smooth(&mut self.output, gap);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // the replay lines the raw take up with this number
    #[test]
    fn the_rack_is_as_late_as_it_says() {
        let on = BuiltinEffectConfig::default().only(&[BuiltinKind::Shape]);
        let host = Host::start(vec![Item::Builtin(BuiltinKind::Shape, on)]).unwrap();
        host.status.active.store(true, Ordering::Release);
        let mut rack = CaptureRack::new(host.shared.clone());
        let mut heard = Vec::new();
        for index in 0..40 {
            let mut packet = [[0.0; 2]; 441];
            if index == 20 {
                packet[7] = [1.0; 2];
            }
            rack.process(&mut packet);
            heard.extend(packet);
            std::thread::sleep(Duration::from_millis(9));
        }
        let (at, _) = heard
            .iter()
            .enumerate()
            .max_by(|(_, a), (_, b)| a[0].abs().total_cmp(&b[0].abs()))
            .unwrap();
        assert_eq!(at - (20 * 441 + 7), rack.latency());
    }

    #[test]
    fn the_spectrum_peaks_where_the_tone_is() {
        let tap = Tap::default();
        tap.write([[1.0; 2]; 8].iter());
        assert_eq!(tap.at.load(Ordering::Relaxed), 0, "nobody is looking");
        for hz in [100.0_f32, 1000.0, 9000.0] {
            tap.spectrum();
            let tone: Vec<Frame> = (0..TAP)
                .map(|i| [0.5 * (std::f32::consts::TAU * hz * i as f32 / 48_000.0).sin(); 2])
                .collect();
            tap.write(tone.iter());
            let got = tap.spectrum();
            let top = (0..SPECTRUM).max_by(|&a, &b| got[a].total_cmp(&got[b])).unwrap();
            let at = 20.0 * 1000f32.powf(top as f32 / (SPECTRUM - 1) as f32);
            assert!((at / hz - 1.0).abs() < 0.08, "{hz} Hz showed at {at}");
            assert!((got[top] + 6.0).abs() < 2.0, "{hz} Hz at {} dB", got[top]);
        }
    }

    #[test]
    fn missing_block_never_shifts_subsequent_audio() {
        let (send, _reader) = RingBuffer::<Packet>::new(16);
        let (mut output, read) = RingBuffer::<Packet>::new(16);
        let status = Arc::new(Status::default());
        status.active.store(true, Ordering::Relaxed);
        let shared = Arc::new(Mutex::new(Transport {
            send,
            read,
            worker: std::thread::current(),
            seq: 0,
            status,
        }));
        let mut rack = CaptureRack::new(shared);
        let mut frames = vec![[0.8; 2]; N * RESERVE as usize];
        for part in frames.chunks_mut(137) {
            rack.process(part);
        }
        assert!(frames.iter().all(|f| *f == [0.; 2]));
        assert_eq!(rack.misses, 1);
        output.push(Packet { seq: 0, audio: [[0.75; 2]; N], gap: false }).ok().unwrap();
        output.push(Packet { seq: 1, audio: [[0.25; 2]; N], gap: false }).ok().unwrap();
        let mut gap = ZERO;
        rack.process(&mut gap);
        assert_eq!(gap, ZERO);
        let mut good = ZERO;
        rack.process(&mut good);
        assert_eq!(good[N - 1], [0.25; 2]);
        assert!(good.iter().all(|s| s[0] <= 0.25));
    }

    #[test]
    fn lost_audio_fades_to_silence_and_recovers() {
        let mut edge = Edge::default();
        let mut signal = [[0.9, -0.9]; N];
        edge.smooth(&mut signal, false);
        assert_eq!(signal, [[0.9, -0.9]; N]);
        let mut gap = ZERO;
        edge.smooth(&mut gap, true);
        assert!(gap[0][0] > 0.88 && gap[0][1] < -0.88);
        assert_eq!(gap[95], [0.; 2]);
        edge.smooth(&mut signal, false);
        assert!(signal[0][0] < 0.01);
        assert_eq!(signal[95], [0.9, -0.9]);
    }

    fn play(rack: &mut CaptureRack, blocks: usize, level: f32) -> Vec<Frame> {
        let mut out = Vec::new();
        for _ in 0..blocks {
            let mut block = [[level; 2]; N];
            rack.process(&mut block);
            out.extend(block);
            std::thread::sleep(Duration::from_millis(3));
        }
        out
    }

    fn until(what: &str, done: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(20);
        while !done() {
            assert!(Instant::now() < deadline, "waited for {what}");
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    #[test]
    fn an_empty_chain_adds_no_delay_and_edits_never_click() {
        let host = Host::start(Vec::new()).unwrap();
        let mut rack = CaptureRack::new(host.shared.clone());
        let mut out = play(&mut rack, 3, 0.5);
        assert!(out.iter().all(|f| *f == [0.5; 2]));
        assert_eq!(host.status.latency_frames(), 0);

        let mut gate = BuiltinEffectConfig::default();
        gate.noise_gate.enabled = true;
        // strength 0 keeps the model out of the test, it still counts as a stage
        host.set(vec![Item::Builtin(BuiltinKind::Gate, gate), Item::Voice(Some(0.0))]);
        until("the chain", || host.status.active());
        out.extend(play(&mut rack, 30, 0.5));
        assert!((out.last().unwrap()[0] - 0.5).abs() < 0.01, "{:?}", out.last());
        assert!(host.status.latency_frames() > N * RESERVE as usize);
        assert!(host.status.meters().0, "the gate opened");

        host.set(Vec::new());
        until("the end of the chain", || !host.status.active());
        out.extend(play(&mut rack, 3, 0.5));
        assert_eq!(*out.last().unwrap(), [0.5; 2]);
        let step = out.windows(2).map(|w| (w[1][0] - w[0][0]).abs()).fold(0.0, f32::max);
        assert!(step < 0.02, "an edit jumped by {step}");
    }

    #[test]
    fn a_saved_plugin_that_is_gone_does_not_mute_the_mic_forever() {
        let mut gone = SavedEffect::from_path(r"C:\nowhere\Gone.vst3".into());
        gone.assign_id();
        let host = Host::start(vec![Item::Vst(gone.clone())]).unwrap();
        let mut rack = CaptureRack::new(host.shared.clone());
        until("the load to fail", || host.view.lock().unwrap()[&gone.id].status == "failed");
        let out = play(&mut rack, 20, 0.5);
        assert_eq!(*out.last().unwrap(), [0.5; 2]);
        // it was saved on, only a fresh one is turned back off
        assert!(host.events.try_recv().is_err());
    }

    #[test]
    fn a_fresh_plugin_that_does_not_load_goes_back_off() {
        let host = Host::start(Vec::new()).unwrap();
        let mut bad = SavedEffect::from_path(r"C:\nowhere\Bad.vst3".into());
        bad.assign_id();
        host.set(vec![Item::Vst(bad.clone())]);
        let event = host.events.recv_timeout(Duration::from_secs(20)).unwrap();
        assert!(matches!(event, Event::Rejected(id) if id == bad.id));
        until("the reason", || !host.view.lock().unwrap()[&bad.id].error.is_empty());
    }

    // needs the worker exe and a plugin: OW_TEST_VST=<path in a vst folder>
    #[test]
    #[ignore]
    fn a_real_plugin_joins_moves_and_leaves_a_running_chain() {
        let path = std::env::var("OW_TEST_VST").expect("OW_TEST_VST");
        let mut plugins: Vec<_> = (0..2)
            .map(|_| {
                let mut effect = SavedEffect::from_path(path.clone().into());
                effect.assign_id();
                effect
            })
            .collect();
        let host = Host::start(vec![Item::Vst(plugins[0].clone())]).unwrap();
        let mut rack = CaptureRack::new(host.shared.clone());
        let on = |id: u64| host.view.lock().unwrap().get(&id).is_some_and(|v| v.status == "on");
        until("the first", || on(plugins[0].id));
        let set = |list: &[SavedEffect]| host.set(list.iter().cloned().map(Item::Vst).collect());
        play(&mut rack, 30, 0.1);
        let one = host.status.latency_frames();
        assert!(one >= 4 * N);
        set(&plugins);
        // audio runs on while the second one loads
        while !on(plugins[1].id) {
            assert!(play(&mut rack, 1, 0.1).iter().all(|f| f[0].is_finite()));
        }
        play(&mut rack, 30, 0.1);
        assert!(host.status.latency_frames() > one);
        plugins.reverse();
        set(&plugins);
        play(&mut rack, 30, 0.1);
        plugins[0].enabled = false;
        set(&plugins);
        play(&mut rack, 60, 0.1);
        assert_eq!(host.status.latency_frames(), one);
        plugins[0].enabled = true;
        set(&plugins[..1]);
        play(&mut rack, 60, 0.1);
        assert_eq!(host.view.lock().unwrap().len(), 1);
        assert!(host.events.try_iter().any(|e| matches!(e, Event::State(..))));
        println!("misses {} overruns {}", rack.misses, rack.overruns);
        assert_eq!(rack.overruns, 0);
    }
}
