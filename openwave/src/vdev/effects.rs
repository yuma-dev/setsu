#[cfg(test)]
use crate::driver_mix::Bus;
use crate::effect_rack::{Rack, RackAudio};
use crate::plugins::{EffectInfo, EffectValidator, RackCommand, SavedEffect};
use crate::speech::SpeechEnhancer;
use crate::{Mixer, audio};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

const BLOCK: usize = 128;
type Stereo = [[f32; 2]; BLOCK];
pub type Shared = Arc<Mutex<Processor>>;

#[derive(Default)]
pub struct Processor {
    rack: RackAudio,
    voice: Option<Box<SpeechEnhancer>>,
}

pub struct Buffer {
    dry: [[f32; BLOCK]; 2],
    output: [Stereo; 3],
    pos: usize,
    pub samples: [Vec<[f32; 2]>; 3],
}

impl Buffer {
    pub fn new(frames: usize) -> Self {
        Self {
            dry: [[0.; BLOCK]; 2],
            output: [[[0.; 2]; BLOCK]; 3],
            pos: 0,
            samples: std::array::from_fn(|_| vec![[0.; 2]; frames]),
        }
    }

    pub fn reset(&mut self) {
        self.pos = 0;
        self.output.fill([[0.; 2]; BLOCK]);
    }

    pub fn render(&mut self, shared: &Shared, samples: &[[f32; 2]]) -> bool {
        let Ok(mut processor) = shared.try_lock() else {
            self.reset();
            return false;
        };
        if !processor.rack.is_active() && processor.voice.is_none() {
            self.reset();
            return false;
        }
        let Processor { rack, voice } = &mut *processor;
        for (i, &[l, r]) in samples.iter().enumerate() {
            self.dry[0][self.pos] = l;
            self.dry[1][self.pos] = r;
            for (dest, block) in self.samples.iter_mut().zip(&self.output) {
                dest[i] = block[self.pos];
            }
            self.pos += 1;
            if self.pos == BLOCK {
                self.pos = 0;
                let dry = self.dry.each_ref().map(|plane| plane.as_slice());
                let mut mono = [0.; BLOCK];
                let speech = if let Some(voice) = voice {
                    for (index, sample) in mono.iter_mut().enumerate() {
                        *sample = voice.process((dry[0][index] + dry[1][index]) * 0.5);
                    }
                    [mono.as_slice(); 2]
                } else {
                    dry
                };
                for (out, [left, right]) in self.output.iter_mut().zip(rack.process(dry, speech)) {
                    for (j, frame) in out.iter_mut().enumerate() {
                        *frame = [left[j], right[j]];
                    }
                }
            }
        }
        true
    }
}

enum Command {
    Rack(RackCommand),
    File(std::path::PathBuf, bool),
    Voice(Option<f32>),
}

enum Report {
    Active(Vec<EffectInfo>),
    Unavailable(SavedEffect, String),
    Error(String),
    /// one per command, after whatever it reported
    Done,
}

pub struct Host {
    pub shared: Shared,
    pub info: Vec<EffectInfo>,
    tx: mpsc::Sender<Command>,
    rx: mpsc::Receiver<Report>,
    pub unavailable: Vec<(SavedEffect, String)>,
    rate: usize,
    voice: Option<f32>,
    // commands not answered yet. until then `info` is behind the config and must not go into it
    waiting: usize,
}

impl Host {
    fn send(&mut self, command: Command) -> Result<(), String> {
        self.tx.send(command).map_err(|_| "Virtual rack disconnected")?;
        self.waiting += 1;
        Ok(())
    }

    pub fn settled(&self) -> bool {
        self.waiting == 0
    }

    fn start(rate: usize, saved: Vec<SavedEffect>) -> Result<Self, String> {
        let shared = Shared::default();
        let audio = shared.clone();
        let (tx, commands) = mpsc::channel();
        let (reports, rx) = mpsc::channel();
        std::thread::Builder::new()
            .name("virtual-effects".into())
            .spawn(move || {
                let mut rack = Rack::default();
                let mut next = Instant::now();
                let rate = rate as u32;
                let edit = |rack: &mut Rack, command: Command| -> Result<(), String> {
                    let pending = match command {
                        Command::Rack(command) => rack.prepare(command, rate, BLOCK as u32)?,
                        Command::File(path, save) => {
                            let command = if save {
                                RackCommand::Export(path, [true; 3])
                            } else {
                                RackCommand::Import(
                                    crate::legacy_effects::load_rack_preset(&path)?,
                                    false,
                                )
                            };
                            rack.prepare(command, rate, BLOCK as u32)?
                        }
                        Command::Voice(strength) => {
                            let pending =
                                rack.prepare_speech(strength.is_some(), rate, BLOCK as u32)?;
                            if pending.is_none() {
                                if let Some(strength) = strength
                                    && let Some(voice) = audio.lock().unwrap().voice.as_mut()
                                {
                                    voice.set_strength(strength);
                                }
                                return Ok(());
                            }
                            let voice = strength.map(|v| Box::new(SpeechEnhancer::new(rate, v)));
                            let mut pending = pending.unwrap();
                            {
                                let mut processor = audio.lock().unwrap();
                                pending.install_audio(&mut processor.rack);
                                processor.voice = voice;
                            }
                            pending.finish(rack);
                            return Ok(());
                        }
                    };
                    if let Some(mut pending) = pending {
                        pending.install_audio(&mut audio.lock().unwrap().rack);
                        pending.finish(rack);
                    }
                    Ok(())
                };
                let validator = EffectValidator::default();
                for effect in saved.into_iter().take(crate::plugins::MAX_EFFECTS) {
                    let result = validator.validate(effect.path()).and_then(|_| {
                        edit(&mut rack, Command::Rack(RackCommand::Add(effect.clone())))
                    });
                    if let Err(reason) = result {
                        let _ = reports.send(Report::Unavailable(effect, reason));
                    }
                }
                if !rack.info().is_empty() {
                    let _ = reports.send(Report::Active(rack.info()));
                }
                loop {
                    match commands.recv_timeout(Duration::from_millis(32)) {
                        Ok(command) => {
                            // a new plugin that does not load stays as a row that says why
                            let added = match &command {
                                Command::Rack(RackCommand::Add(effect)) => Some(effect.clone()),
                                _ => None,
                            };
                            let checked = match &added {
                                Some(effect) => EffectValidator::default().validate(effect.path()),
                                None => Ok(()),
                            };
                            let result = match checked.and_then(|_| edit(&mut rack, command)) {
                                Ok(()) => Report::Active(rack.info()),
                                Err(e) if added.is_some() => Report::Unavailable(added.unwrap(), e),
                                Err(e) => Report::Error(e),
                            };
                            if reports.send(result).and_then(|_| reports.send(Report::Done)).is_err() {
                                break;
                            }
                        }
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                        Err(mpsc::RecvTimeoutError::Timeout) => (),
                    }
                    Rack::update_state(std::slice::from_mut(&mut rack), &mut next, |warning| {
                        let _ = reports.send(Report::Error(warning));
                    });
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(Self {
            shared,
            info: Vec::new(),
            tx,
            rx,
            rate,
            voice: None,
            waiting: 0,
            unavailable: Vec::new(),
        })
    }

    pub fn saved(&self) -> Vec<SavedEffect> {
        self.info
            .iter()
            .map(EffectInfo::saved)
            .chain(self.unavailable.iter().map(|(effect, _)| effect.clone()))
            .take(crate::plugins::MAX_EFFECTS)
            .collect()
    }
}

impl Mixer {
    fn ensure_virtual_host(&mut self, id: &str) -> Result<(), String> {
        if self.virtual_hosts.contains_key(id) {
            return Ok(());
        }
        let graph = self.virtual_graph.as_mut().ok_or("Virtual mixer is offline")?;
        if !graph.pcm.iter().any(|(key, _)| key == id) {
            return Err("Virtual channel is offline".into());
        }
        let saved = self.config.virtual_racks.get(id).cloned().unwrap_or_default();
        let host = Host::start(self.sample_rate, saved)?;
        graph.effects.insert(id.to_owned(), host.shared.clone());
        self.controls
            .send(audio::Control::VirtualGraph(graph.clone()))
            .map_err(|_| "Audio worker is offline")?;
        self.virtual_hosts.insert(id.to_owned(), host);
        Ok(())
    }

    pub(crate) fn virtual_file(
        &mut self,
        id: &str,
        path: std::path::PathBuf,
        save: bool,
    ) -> Result<(), String> {
        self.ensure_virtual_host(id)?;
        self.virtual_hosts.get_mut(id).unwrap().send(Command::File(path, save))
    }

    pub(crate) fn virtual_rack(&mut self, id: &str, command: RackCommand) -> Result<(), String> {
        self.ensure_virtual_host(id)?;
        let host = self.virtual_hosts.get_mut(id).unwrap();
        if matches!(command, RackCommand::Clear) {
            host.unavailable.clear();
        }
        host.send(Command::Rack(command))
    }

    pub(crate) fn sync_virtual_effects(&mut self) {
        let Some(graph) = &self.virtual_graph else { return };
        self.virtual_hosts.retain(|id, host| {
            host.rate == self.sample_rate && graph.pcm.iter().any(|(key, _)| key == id)
        });
        let needed = graph
            .config
            .devices
            .iter()
            .filter(|d| d.spec.direction == openwave::vdev::VirtualDirection::Input)
            .map(|d| &d.spec.id)
            .filter(|id| {
                !self.virtual_hosts.contains_key(*id)
                    && graph.pcm.iter().any(|(key, _)| key == *id)
                    && (self.config.virtual_racks.get(*id).is_some_and(|r| !r.is_empty())
                        || self
                            .config
                            .virtual_channel_mix
                            .get(*id)
                            .is_some_and(|mix| mix.voice_enabled))
            })
            .cloned()
            .collect::<Vec<_>>();
        for id in needed {
            if let Err(error) = self.ensure_virtual_host(&id) {
                self.plugin_install_status = Some(Err(error));
            }
        }
        for (id, host) in &mut self.virtual_hosts {
            let voice = self
                .config
                .virtual_channel_mix
                .get(id)
                .filter(|mix| mix.voice_enabled && !mix.dsp.bypass)
                .map(|mix| crate::speech::sanitize_strength(mix.voice_strength));
            if host.voice != voice {
                let _ = host.send(Command::Voice(voice));
                host.voice = voice;
            }
            let results: Vec<_> = host.rx.try_iter().collect();
            for result in results {
                match result {
                    Report::Active(info) => {
                        host.info = info;
                        if host.settled() {
                            self.config.virtual_racks.insert(id.clone(), host.saved());
                        }
                    }
                    Report::Done => {
                        host.waiting = host.waiting.saturating_sub(1);
                        if host.settled() {
                            self.config.virtual_racks.insert(id.clone(), host.saved());
                        }
                    }
                    Report::Unavailable(effect, reason) => {
                        host.unavailable.push((effect, reason.clone()));
                        self.plugin_install_status = Some(Err(reason));
                    }
                    Report::Error(reason) => {
                        self.plugin_install_status =
                            Some(Err(format!("Virtual effect failed. {reason}")))
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn variable_blocks_keep_stereo_alignment() {
        let shared = Shared::default();
        shared.lock().unwrap().voice = Some(Box::new(SpeechEnhancer::new(48000, 0.0)));
        let mut buffer = Buffer::new(480);
        let mut n: usize = 0;
        for frames in [5, 128, 47, 480, 3] {
            let input = (n..n + frames).map(|i| [i as f32, -(i as f32)]).collect::<Vec<_>>();
            assert!(buffer.render(&shared, &input));
            for i in 0..frames {
                let expected = (n + i).saturating_sub(BLOCK) as f32;
                assert_eq!(buffer.samples[Bus::Monitor as usize][i], [expected, -expected]);
            }
            n += frames;
        }
        let lock = shared.lock().unwrap();
        assert!(!buffer.render(&shared, &[[1.; 2]]));
        drop(lock);
        assert!(buffer.render(&shared, &[[0.; 2]; BLOCK]));
        assert!(buffer.samples[Bus::Monitor as usize][..BLOCK].iter().all(|s| *s == [0.; 2]));
    }
}
