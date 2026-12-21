use crate::plugins::{EffectValidator, MicStage, SavedEffect};
use rtrb::{Consumer, Producer, RingBuffer};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const N: usize = 480;
const RESERVE: u64 = 3;
type Frame = [f32; 2];
type Block = [Frame; N];
const ZERO: Block = [[0.; 2]; N];

struct Packet {
    seq: u64,
    audio: Block,
}
pub type Shared = Arc<Mutex<Transport>>;
pub struct Transport {
    send: Producer<Packet>,
    read: Consumer<Packet>,
    worker: std::thread::Thread,
    seq: u64,
    pub latency: usize,
}

impl Drop for Transport {
    fn drop(&mut self) {
        self.worker.unpark();
    }
}

pub fn start(effects: &[SavedEffect]) -> Result<Shared, String> {
    let started = Instant::now();
    let validator = EffectValidator::default();
    let enabled: Vec<_> = effects.iter().filter(|e| e.enabled).collect();
    if enabled.is_empty() || enabled.len() > crate::plugins::MAX_EFFECTS {
        return Err("Invalid mic chain length".into());
    }
    for effect in &enabled {
        validator.validate(effect.path())?;
    }
    let (send, mut input) = RingBuffer::<Packet>::new(16);
    let (mut output, read) = RingBuffer::<Packet>::new(16);
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let saved: Vec<_> = enabled.into_iter().cloned().collect();
    let worker = std::thread::Builder::new()
        .name("mic-chain".into())
        .spawn(move || {
            let open = || -> Result<Vec<MicStage>, String> {
                let mut chain = Vec::new();
                for pair in saved.chunks(2) {
                    std::thread::scope(|s| -> Result<(), String> {
                        let second = pair.get(1).map(|fx| s.spawn(move || MicStage::open(fx)));
                        chain.push(MicStage::open(&pair[0])?);
                        if let Some(task) = second {
                            chain.push(task.join().map_err(|_| "Mic plugin loader panicked")??);
                        }
                        Ok(())
                    })?;
                }
                Ok(chain)
            };
            let mut stages = match open() {
                Ok(s) => s,
                Err(e) => {
                    let _ = tx.send(Err(e));
                    return;
                }
            };
            let latency =
                RESERVE as usize * N + stages.iter().map(MicStage::latency).sum::<usize>();
            if tx.send(Ok(latency)).is_err() {
                return;
            }
            let mut previous = None;
            // Drop old pipeline output after a discontinuity. A late capture packet
            // alone does not justify unloading plugins or resetting their presets.
            let pipeline = (latency - RESERVE as usize * N).div_ceil(N);
            let mut discard = 0;
            'audio: while !input.is_abandoned() {
                let Ok(mut p) = input.pop() else {
                    std::thread::park_timeout(Duration::from_millis(100));
                    continue;
                };
                if previous.is_some_and(|last| last + 1 != p.seq) {
                    discard = pipeline;
                }
                previous = Some(p.seq);
                for (index, stage) in stages.iter_mut().enumerate() {
                    if stage.process(&mut p.audio).is_ok() {
                        continue;
                    }
                    let started = Instant::now();
                    let mut backoff = Duration::from_millis(250);
                    loop {
                        if input.is_abandoned() {
                            return;
                        }
                        if let Ok(next) = MicStage::open(&saved[index])
                            && next.latency() == stage.latency()
                        {
                            *stage = next;
                            break;
                        }
                        std::thread::sleep(backoff);
                        backoff = (backoff * 2).min(Duration::from_secs(5));
                    }
                    eprintln!("Restored mic stage {} in {:?}", index + 1, started.elapsed());
                    // Never replay the backlog or send raw audio around a failed gate.
                    while input.pop().is_ok() {}
                    discard = pipeline;
                    previous = None;
                    continue 'audio;
                }
                if discard > 0 {
                    discard -= 1;
                    continue;
                }
                let _ = output.push(p);
            }
        })
        .map_err(|e| e.to_string())?;
    let latency = rx.recv_timeout(Duration::from_secs(30)).map_err(|e| e.to_string())??;
    eprintln!("Mic ready in {:?}, latency {latency} frames", started.elapsed());
    Ok(Arc::new(Mutex::new(Transport {
        send,
        read,
        worker: worker.thread().clone(),
        seq: 0,
        latency,
    })))
}

#[derive(Default)]
struct Edge {
    last: Frame,
    missing: bool,
}
impl Edge {
    fn smooth(&mut self, audio: &mut Block, missing: bool) {
        if missing || self.missing {
            for (i, s) in audio.iter_mut().take(96).enumerate() {
                let k = (i + 1) as f32 / 96.;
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
    input: Block,
    output: Block,
    pos: usize,
    count: u64,
    edge: Edge,
    pub misses: u64,
    pub overruns: u64,
}
impl CaptureRack {
    pub fn new(shared: Shared) -> Self {
        Self {
            shared,
            input: ZERO,
            output: ZERO,
            pos: 0,
            count: 0,
            edge: Edge::default(),
            misses: 0,
            overruns: 0,
        }
    }
    pub fn process(&mut self, packet: &mut [Frame]) {
        // Only the capture owner touches the transport. The worker never takes this lock.
        let Ok(mut bus) = self.shared.try_lock() else {
            packet.fill([0.; 2]);
            self.misses += 1;
            openwave::health::bump(&openwave::health::CHAIN_MISSES);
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
            if bus.send.push(Packet { seq, audio: self.input }).is_err() {
                self.overruns += 1;
                openwave::health::bump(&openwave::health::CHAIN_OVERRUNS);
            }
            bus.worker.unpark();
            self.count += 1;
            self.output = ZERO;
            // The first results after an endpoint refresh can contain the tail
            // of the previous stream inside the VST workers. Discard those too.
            if self.count < (bus.latency.div_ceil(N) as u64) {
                continue;
            }
            let due = seq + 1 - RESERVE;
            while bus.read.peek().is_ok_and(|p| p.seq < due) {
                let _ = bus.read.pop();
            }
            let missing = !bus.read.peek().is_ok_and(|p| p.seq == due);
            if missing {
                self.misses += 1;
                openwave::health::bump(&openwave::health::CHAIN_MISSES);
            } else if let Ok(p) = bus.read.pop() {
                self.output = p.audio;
            }
            self.edge.smooth(&mut self.output, missing);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn missing_block_never_shifts_subsequent_audio() {
        let (send, _reader) = RingBuffer::<Packet>::new(16);
        let (mut output, read) = RingBuffer::<Packet>::new(16);
        let shared = Arc::new(Mutex::new(Transport {
            send,
            read,
            worker: std::thread::current(),
            seq: 0,
            latency: N * RESERVE as usize,
        }));
        let mut rack = CaptureRack::new(shared);
        let mut frames = vec![[0.8; 2]; N * RESERVE as usize];
        for part in frames.chunks_mut(137) {
            rack.process(part);
        }
        assert!(frames.iter().all(|f| *f == [0.; 2]));
        assert_eq!(rack.misses, 1);
        output.push(Packet { seq: 0, audio: [[0.75; 2]; N] }).ok().unwrap();
        output.push(Packet { seq: 1, audio: [[0.25; 2]; N] }).ok().unwrap();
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
}
