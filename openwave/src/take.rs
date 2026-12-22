// a take of the raw mic, looped through the live chain while someone tunes it. it goes in where the
// mic would, so what plays is what the mixes get later. meanwhile the mixes hear silence from that
// mic, only the headphones get the loop

use crate::audio::DriftBuffer;
use serde_json::{Value, json};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU32, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

type Frame = [f32; 2];
const MAX_SECONDS: usize = 30;
const BARS_PER_SECOND: usize = 10;
const BARS: usize = MAX_SECONDS * BARS_PER_SECOND;
// the page says it is still there once a second. if setsu dies the mic must not stay silent
const LAPSE: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    Empty,
    Recording,
    Ready,
    Playing,
}

/// what the control side sees of it
pub struct View {
    state: AtomicU8,
    strip: AtomicUsize,
    rate: AtomicUsize,
    len: AtomicUsize,
    at: AtomicUsize,
    dry: AtomicBool,
    asked: AtomicBool,
    bars: [AtomicU32; BARS],
    pub error: Mutex<String>,
}

impl Default for View {
    fn default() -> Self {
        Self {
            state: AtomicU8::new(0),
            strip: AtomicUsize::new(0),
            rate: AtomicUsize::new(48_000),
            len: AtomicUsize::new(0),
            at: AtomicUsize::new(0),
            dry: AtomicBool::new(false),
            asked: AtomicBool::new(false),
            bars: std::array::from_fn(|_| AtomicU32::new(0)),
            error: Mutex::default(),
        }
    }
}

impl View {
    pub fn state(&self) -> State {
        [State::Empty, State::Recording, State::Ready, State::Playing]
            [self.state.load(Ordering::Acquire) as usize]
    }

    pub fn keep(&self) {
        self.asked.store(true, Ordering::Relaxed);
    }

    /// how far the loop is, for the playhead
    pub fn progress(&self, strip: usize) -> Option<f32> {
        let len = self.len.load(Ordering::Relaxed);
        (self.state() == State::Playing && self.strip.load(Ordering::Relaxed) == strip && len > 0)
            .then(|| self.at.load(Ordering::Relaxed) as f32 / len as f32)
    }

    pub fn json(&self) -> Value {
        let (len, rate) = (self.len.load(Ordering::Relaxed), self.rate.load(Ordering::Relaxed));
        let bars: Vec<f32> = self.bars[..len.div_ceil(rate / BARS_PER_SECOND).min(BARS)]
            .iter()
            .map(|bar| (f32::from_bits(bar.load(Ordering::Relaxed)) * 1000.0).round() / 1000.0)
            .collect();
        json!({
            "state": match self.state() {
                State::Empty => "empty",
                State::Recording => "recording",
                State::Ready => "ready",
                State::Playing => "playing",
            },
            "strip": self.strip.load(Ordering::Relaxed),
            "seconds": len as f64 / rate as f64,
            "max": MAX_SECONDS,
            "dry": self.dry.load(Ordering::Relaxed),
            "bars": bars,
            "error": self.error.lock().unwrap().as_str(),
        })
    }
}

pub enum Command {
    /// strip, and room for the take so the audio thread does not allocate it
    Record(usize, Vec<Frame>),
    /// the mix whose volume it plays at, see Mixer::sent_level
    Play(Option<String>),
    Stop,
    Dry(bool),
    Clear,
}

/// room for the longest take
pub fn room(rate: usize) -> Vec<Frame> {
    Vec::with_capacity(rate * MAX_SECONDS)
}

/// the audio thread's half
pub struct Take {
    view: std::sync::Arc<View>,
    state: State,
    pub strip: usize,
    rate: usize,
    raw: Vec<Frame>,
    // frames that went into the chain, and frames that came out of it
    fed: usize,
    heard: usize,
    latency: usize,
    // after a stop the chain still holds this much of the loop
    tail: usize,
    dry: bool,
    // 0 with effects, 1 without
    blend: f32,
    asked: Instant,
    pub mix: Option<String>,
    // the faders come after the effects. without them the loop was louder than what others get
    pub level: f32,
    gain: f32,
    pub out: DriftBuffer,
}

impl Take {
    pub fn new(view: std::sync::Arc<View>, rate: usize) -> Self {
        view.rate.store(rate, Ordering::Relaxed);
        view.len.store(0, Ordering::Relaxed);
        view.state.store(0, Ordering::Release);
        Self {
            view,
            state: State::Empty,
            strip: 0,
            rate,
            raw: Vec::new(),
            fed: 0,
            heard: 0,
            latency: 0,
            tail: 0,
            dry: false,
            blend: 0.0,
            asked: Instant::now(),
            mix: None,
            level: 1.0,
            gain: 1.0,
            out: DriftBuffer::new(rate).adaptive(),
        }
    }

    pub fn playing(&self) -> bool {
        self.state == State::Playing
    }

    /// the capture has to pass its packets through here
    pub fn active(&self) -> bool {
        self.tail > 0 || matches!(self.state, State::Recording | State::Playing)
    }

    fn enter(&mut self, state: State) {
        self.state = state;
        self.view.state.store(state as u8, Ordering::Release);
    }

    /// hands back the buffer it no longer needs, the caller frees it
    pub fn command(&mut self, command: Command) -> Vec<Frame> {
        self.asked = Instant::now();
        match command {
            Command::Record(strip, room) => {
                self.stop();
                let old = std::mem::replace(&mut self.raw, room);
                self.strip = strip;
                self.view.strip.store(strip, Ordering::Relaxed);
                self.view.len.store(0, Ordering::Relaxed);
                for bar in &self.view.bars {
                    bar.store(0, Ordering::Relaxed);
                }
                self.enter(State::Recording);
                return old;
            }
            Command::Play(mix) => {
                self.stop();
                if self.state == State::Ready {
                    self.mix = mix;
                    self.gain = self.level;
                    (self.fed, self.heard, self.tail) = (0, 0, 0);
                    self.blend = f32::from(u8::from(self.dry));
                    self.out.clear();
                    self.enter(State::Playing);
                }
            }
            Command::Stop => self.stop(),
            Command::Dry(on) => {
                self.dry = on;
                self.view.dry.store(on, Ordering::Relaxed);
            }
            Command::Clear => {
                self.stop();
                self.view.len.store(0, Ordering::Relaxed);
                self.enter(State::Empty);
                return std::mem::take(&mut self.raw);
            }
        }
        Vec::new()
    }

    pub fn stop(&mut self) {
        if self.state == State::Playing {
            // the live mic is behind the loop in the chain, let the loop run out first
            self.tail = self.latency + self.edge();
        }
        if matches!(self.state, State::Recording | State::Playing) {
            self.enter(if self.raw.is_empty() { State::Empty } else { State::Ready });
        }
    }

    pub fn fail(&mut self, error: &str) {
        self.stop();
        error.clone_into(&mut self.view.error.lock().unwrap());
    }

    pub fn check_lapse(&mut self) {
        if self.view.asked.swap(false, Ordering::Relaxed) {
            self.asked = Instant::now();
        }
        if self.playing() && self.asked.elapsed() > LAPSE {
            self.stop();
        }
    }

    // 5 ms
    fn edge(&self) -> usize {
        self.rate / 200
    }

    // faded at both ends, so the loop does not click where it starts over
    fn sample(&self, at: usize) -> Frame {
        let at = at % self.raw.len();
        let near = at.min(self.raw.len() - 1 - at);
        let gain = (near as f32 / self.edge() as f32).min(1.0);
        self.raw[at].map(|s| s * gain)
    }

    /// before the effects: keeps the mic, or plays the take in its place
    pub fn feed(&mut self, packet: &mut [Frame]) {
        match self.state {
            State::Recording => {
                let bar = self.rate / BARS_PER_SECOND;
                for frame in packet.iter() {
                    if self.raw.len() == self.raw.capacity() {
                        break;
                    }
                    let slot = &self.view.bars[(self.raw.len() / bar).min(BARS - 1)];
                    let peak = frame[0].abs().max(frame[1].abs());
                    if peak > f32::from_bits(slot.load(Ordering::Relaxed)) {
                        slot.store(peak.to_bits(), Ordering::Relaxed);
                    }
                    self.raw.push(*frame);
                }
                self.view.len.store(self.raw.len(), Ordering::Relaxed);
                if self.raw.len() == self.raw.capacity() {
                    self.stop();
                }
            }
            State::Playing => {
                for frame in packet {
                    *frame = self.sample(self.fed);
                    self.fed += 1;
                }
            }
            _ => {}
        }
    }

    /// after the effects: the loop goes to the headphones and the mixes get silence
    pub fn hear(&mut self, packet: &mut [Frame], latency: usize) {
        let edge = self.edge();
        if self.state == State::Playing {
            self.latency = latency;
            let step = 1.0 / edge as f32;
            for frame in packet {
                // what comes out first is the mic from before the loop
                let (wet, dry) = if self.heard < latency {
                    ([0.0; 2], [0.0; 2])
                } else {
                    (*frame, self.sample(self.heard - latency))
                };
                let to = f32::from(u8::from(self.dry));
                self.blend += (to - self.blend).clamp(-step, step);
                let k = self.blend;
                self.gain += (self.level - self.gain).clamp(-step, step);
                let gain = self.gain;
                self.out.push(std::array::from_fn(|i| (wet[i] * (1.0 - k) + dry[i] * k) * gain));
                let gain = 1.0 - (self.heard as f32 * step).min(1.0);
                *frame = frame.map(|s| s * gain);
                self.heard += 1;
            }
            let at = self.heard.saturating_sub(latency) % self.raw.len();
            self.view.at.store(at, Ordering::Relaxed);
        } else if self.tail > 0 {
            for frame in packet {
                let gain = 1.0 - (self.tail as f32 / edge as f32).min(1.0);
                *frame = frame.map(|s| s * gain);
                self.tail = self.tail.saturating_sub(1);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    const RATE: usize = 48_000;

    // a chain that only delays, like the rack does
    struct Delay(std::collections::VecDeque<Frame>);
    impl Delay {
        fn new(frames: usize) -> Self {
            Self(std::iter::repeat_n([0.0; 2], frames).collect())
        }
        fn process(&mut self, packet: &mut [Frame]) {
            for frame in packet {
                self.0.push_back(*frame);
                *frame = self.0.pop_front().unwrap();
            }
        }
    }

    fn recorded(level: f32, frames: usize) -> (Take, Arc<View>) {
        let view = Arc::new(View::default());
        let mut take = Take::new(view.clone(), RATE);
        take.command(Command::Record(1, room(RATE)));
        for _ in 0..frames / 480 {
            let mut packet = [[level; 2]; 480];
            take.feed(&mut packet);
            assert_eq!(packet, [[level; 2]; 480], "recording must not change the live mic");
        }
        take.command(Command::Stop);
        (take, view)
    }

    #[test]
    fn a_take_has_bars_and_a_length() {
        let (_, view) = recorded(0.5, RATE);
        let json = view.json();
        assert_eq!(json["state"], "ready");
        assert_eq!(json["seconds"], 1.0);
        assert_eq!(json["bars"].as_array().unwrap().len(), 10);
        assert_eq!(json["bars"][9], 0.5);
    }

    #[test]
    fn recording_ends_by_itself_when_the_room_is_full() {
        let view = Arc::new(View::default());
        let mut take = Take::new(view.clone(), RATE);
        take.command(Command::Record(0, Vec::with_capacity(1000)));
        let room = take.raw.capacity();
        take.feed(&mut vec![[0.1; 2]; room + 500]);
        assert_eq!(view.state(), State::Ready);
        assert_eq!(take.raw.len(), room);
    }

    #[test]
    fn the_mixes_never_hear_the_loop() {
        let (mut take, _) = recorded(0.5, RATE / 10);
        let mut chain = Delay::new(1440);
        // live mic at 0.1 has filled the chain
        chain.process(&mut vec![[0.1; 2]; 1440]);
        take.command(Command::Play(None));
        let mut run = |take: &mut Take| {
            let mut packet = [[0.1; 2]; 480];
            take.feed(&mut packet);
            chain.process(&mut packet);
            take.hear(&mut packet, 1440);
            packet
        };
        for index in 0..30 {
            let out = run(&mut take);
            assert!(out.iter().all(|f| f[0] <= 0.1), "packet {index}");
            assert!(index == 0 || out.iter().all(|f| f[0] == 0.0), "packet {index}");
        }
        take.command(Command::Stop);
        let after: Vec<Frame> = (0..8).flat_map(|_| run(&mut take)).collect();
        assert!(after[..1440].iter().all(|f| f[0] == 0.0), "the chain still holds the loop");
        assert!(after.iter().all(|f| f[0] <= 0.1));
        assert_eq!(after.last(), Some(&[0.1; 2]), "the mic is back");
        assert!(!take.active());
    }

    #[test]
    fn dry_and_wet_line_up_and_loop() {
        let view = Arc::new(View::default());
        let mut take = Take::new(view, RATE);
        take.command(Command::Record(0, room(RATE)));
        let mut raw: Vec<Frame> = (0..4800).map(|i| [(i as f32 * 0.03).sin() * 0.4; 2]).collect();
        take.feed(&mut raw);
        let listen = |dry: bool, take: &mut Take| {
            take.command(Command::Dry(dry));
            take.command(Command::Play(None));
            let mut chain = Delay::new(960);
            let mut heard = Vec::new();
            for _ in 0..24 {
                let mut packet = [[0.0; 2]; 480];
                take.feed(&mut packet);
                chain.process(&mut packet);
                take.hear(&mut packet, 960);
                heard.extend(take.out.drain_all());
            }
            heard
        };
        let wet = listen(false, &mut take);
        assert_eq!(wet, listen(true, &mut take));
        assert!(wet[..960].iter().all(|f| f[0] == 0.0));
        assert_eq!(wet[960..960 + 4800], wet[960 + 4800..960 + 9600]);
        assert_eq!(wet[960 + 2000], raw[2000]);
    }

    #[test]
    fn it_plays_at_the_volume_of_the_mix() {
        let (mut take, _) = recorded(0.5, RATE / 10);
        for dry in [false, true] {
            take.command(Command::Dry(dry));
            take.level = 0.5;
            take.command(Command::Play(None));
            // someone pulls the fader while it plays
            for level in [0.5, 0.2] {
                take.level = level;
                let mut packet = [[0.0; 2]; 480];
                take.feed(&mut packet);
                take.hear(&mut packet, 0);
                let last = take.out.drain_all().last().unwrap()[0];
                assert!((last - 0.5 * level).abs() < 1e-6, "{last}");
            }
        }
    }

    #[test]
    fn a_page_that_went_away_gives_the_mic_back() {
        let (mut take, view) = recorded(0.5, RATE / 10);
        take.command(Command::Play(None));
        take.asked -= LAPSE;
        view.keep();
        take.check_lapse();
        assert!(take.playing());
        take.asked = Instant::now() - LAPSE - Duration::from_millis(1);
        take.check_lapse();
        assert_eq!(view.state(), State::Ready);
    }

    #[test]
    fn clearing_gives_the_memory_back() {
        let (mut take, view) = recorded(0.5, 4800);
        assert_eq!(take.command(Command::Clear).len(), 4800);
        assert_eq!(view.state(), State::Empty);
        take.command(Command::Play(None));
        assert_eq!(view.state(), State::Empty);
    }
}
