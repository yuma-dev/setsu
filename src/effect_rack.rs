use crate::driver_mix::Bus;
use crate::plugins::{EffectInfo, EffectWorker, LiveEffect, MAX_EFFECTS, RackCommand, SavedEffect};

const MIXES: usize = Bus::ALL.len();
type Instances<T> = [Option<T>; MIXES];
type Plugin = (LiveEffect, EffectWorker);
type Stereo<'a> = [&'a [f32]; 2];

#[derive(Clone, Copy, PartialEq, Eq)]
struct Node {
    effect: usize,
    instance: usize,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum Tap {
    #[default]
    Input,
    Speech,
    Effect(Node),
}

#[derive(Default)]
struct Plan {
    chain: Vec<(Node, Tap)>,
    taps: [Tap; MIXES],
}

impl Plan {
    fn new(effects: &[PendingEffect], speech: bool) -> Self {
        let mut plan = Self::default();
        if speech {
            plan.taps = Bus::ALL
                .map(|bus| if crate::speech::applies_to(bus) { Tap::Speech } else { Tap::Input });
        }
        for (effect, row) in effects.iter().enumerate() {
            let first = plan.chain.len();
            for (bus, assigned) in row.saved.mixes.into_iter().enumerate() {
                if !row.saved.enabled || !assigned {
                    continue;
                }
                let input = plan.taps[bus];
                let tail = &mut plan.chain;
                let node = tail[first..]
                    .iter()
                    .find_map(|&(node, upstream)| (upstream == input).then_some(node))
                    .unwrap_or_else(|| {
                        let node = Node { effect, instance: tail.len() - first };
                        tail.push((node, input));
                        node
                    });
                plan.taps[bus] = Tap::Effect(node);
            }
        }
        plan
    }
}

#[derive(Default)]
pub struct RackAudio {
    effects: Vec<Instances<LiveEffect>>,
    plan: Plan,
}

impl RackAudio {
    pub fn is_active(&self) -> bool {
        !self.plan.chain.is_empty()
    }

    pub fn process<'a>(&'a mut self, dry: Stereo<'a>, speech: Stereo<'a>) -> [Stereo<'a>; MIXES] {
        for &(node, input) in &self.plan.chain {
            if node.effect >= self.effects.len() || node.instance >= MIXES {
                continue;
            }
            let (before, current) = self.effects.split_at_mut(node.effect);
            let source = tap(input, before, dry, speech);
            if let Some(effect) = current[0][node.instance].as_mut() {
                effect.process(source);
            }
        }
        self.plan.taps.map(|output| tap(output, &self.effects, dry, speech))
    }
}

fn tap<'a>(
    input: Tap,
    effects: &'a [Instances<LiveEffect>],
    dry: Stereo<'a>,
    speech: Stereo<'a>,
) -> Stereo<'a> {
    match input {
        Tap::Input => dry,
        Tap::Speech => speech,
        Tap::Effect(node) => effects
            .get(node.effect)
            .and_then(|row| row.get(node.instance))
            .and_then(Option::as_ref)
            .map_or(dry, LiveEffect::output),
    }
}

#[derive(Default)]
pub struct Rack {
    effects: Vec<Instances<EffectWorker>>,
    speech: bool,
}

impl Rack {
    pub fn info(&self) -> Vec<EffectInfo> {
        self.effects.iter().filter_map(|row| row[0].as_ref().map(|w| w.info.clone())).collect()
    }

    pub fn update_state(
        racks: &mut [Self],
        next_check: &mut std::time::Instant,
        mut warn: impl FnMut(String),
    ) {
        for [primary, copies @ ..] in racks.iter_mut().flat_map(|rack| &mut rack.effects) {
            let Some(primary) = primary.as_mut() else {
                continue;
            };
            let mut copies = copies.iter_mut().flatten().peekable();
            let (mut changed, state_warning) =
                primary.update_state(copies.peek().is_some().then_some(&mut *next_check));
            if let Some(msg) = state_warning {
                warn(msg);
            }
            while let Some(copy) = copies.next() {
                let state = if copies.peek().is_some() { changed.clone() } else { changed.take() };
                if let Err(error) = copy.sync_replica(state, next_check) {
                    warn(format!("Could not update {} in all mixes. {error}", primary.info.name));
                }
            }
        }
    }

    pub fn prepare(
        &mut self,
        command: RackCommand,
        rate: u32,
        frames: u32,
    ) -> Result<Option<PendingRack>, String> {
        let find = |id| {
            self.effects
                .iter()
                .position(|row| row[0].as_ref().is_some_and(|w| w.info.id == id))
                .ok_or("That effect is no longer loaded")
        };
        let effects = match command {
            RackCommand::Add(mut effect) => {
                if effect.id == 0 || find(effect.id).is_ok() {
                    effect.assign_id();
                }
                let mut effects = self.pending_effects();
                effects.push(PendingEffect::new(effect, None));
                effects
            }
            RackCommand::Import(imported, replace) => {
                if imported.is_empty() && (!replace || self.effects.is_empty()) {
                    return Ok(None);
                }
                let mut effects = if replace { Vec::new() } else { self.pending_effects() };
                effects.extend(imported.into_iter().map(|mut effect| {
                    effect.assign_id();
                    PendingEffect::new(effect, None)
                }));
                effects
            }
            RackCommand::Remove(id) => {
                let index = find(id)?;
                let mut effects = self.pending_effects();
                effects.remove(index);
                effects
            }
            RackCommand::SetEnabled(id, enabled) => {
                let index = find(id)?;
                let info = &mut self.effects[index][0].as_mut().unwrap().info;
                if info.enabled == enabled || !info.mixes.contains(&true) {
                    info.enabled = enabled;
                    return Ok(None);
                }
                let mut effects = self.pending_effects();
                effects[index].saved.enabled = enabled;
                effects
            }
            RackCommand::SetMix(id, bus, enabled) => {
                let index = find(id)?;
                let info = &mut self.effects[index][0].as_mut().unwrap().info;
                let mix = bus as usize;
                if !info.enabled || info.mixes[mix] == enabled {
                    info.mixes[mix] = enabled;
                    return Ok(None);
                }
                let mut effects = self.pending_effects();
                effects[index].saved.mixes[mix] = enabled;
                effects
            }
            RackCommand::Rename(id, name) => {
                let index = find(id)?;
                self.effects[index][0].as_mut().unwrap().rename(&name);
                return Ok(None);
            }
            RackCommand::Copy(id, reply) => {
                let index = find(id)?;
                let _ = reply.send(self.effects[index][0].as_ref().unwrap().copy_effect());
                return Ok(None);
            }
            RackCommand::Preset(id, path, save) => {
                let row = self.effects[find(id)?].each_ref().map(Option::as_ref);
                let worker = row[0].unwrap();
                let class = worker.info.class_id.ok_or("Presets require a VST3 effect")?;
                if save {
                    crate::preset::vst3::write(&path, class, &worker.snapshot_state()?)?;
                } else {
                    worker.apply_preset(row, crate::preset::vst3::read(&path, class)?)?;
                }
                return Ok(None);
            }
            RackCommand::Move(id, offset) => {
                let index = find(id)?;
                if offset == 0 {
                    return Ok(None);
                }
                let target = index
                    .checked_add_signed(offset)
                    .filter(|&target| target < self.effects.len())
                    .ok_or("The effect is at the edge of the rack")?;
                let mut effects = self.pending_effects();
                effects.swap(index, target);
                effects
            }
            RackCommand::Clear if self.effects.is_empty() => return Ok(None),
            RackCommand::Clear => Vec::new(),
            RackCommand::Edit(id, auto_scale) => {
                let index = find(id)?;
                if let Some(primary) = self.effects[index][0].as_ref() {
                    primary.edit(auto_scale)?;
                }
                return Ok(None);
            }
            RackCommand::Export(path, active) => {
                let workers = self.effects.iter().filter_map(|row| row[0].as_ref());
                let preset = EffectWorker::snapshots(workers)
                    .map(|(worker, state)| {
                        state.and_then(|bytes| worker.export_wave_link(&bytes, active)).map_err(
                            |error| format!("{} could not be exported. {error}", worker.info.name),
                        )
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                crate::legacy_effects::write_rack_preset(&path, preset)?;
                return Ok(None);
            }
        };
        self.build(effects, self.speech, rate, frames).map(Some)
    }

    fn pending_effects(&self) -> Vec<PendingEffect> {
        self.effects
            .iter()
            .enumerate()
            .filter_map(|(index, row)| {
                row[0].as_ref().map(|w| PendingEffect::new(w.info.saved(), Some(index)))
            })
            .collect()
    }

    pub fn prepare_speech(
        &self,
        speech: bool,
        rate: u32,
        frames: u32,
    ) -> Result<Option<PendingRack>, String> {
        if speech == self.speech {
            return Ok(None);
        }
        self.build(self.pending_effects(), speech, rate, frames).map(Some)
    }

    fn build(
        &self,
        mut effects: Vec<PendingEffect>,
        speech: bool,
        rate: u32,
        frames: u32,
    ) -> Result<PendingRack, String> {
        if effects.len() > MAX_EFFECTS {
            return Err("The rack can hold up to ten effects".into());
        }
        let plan = Plan::new(&effects, speech);
        let new = effects.iter_mut().filter(|row| row.previous.is_none());
        load_pairs(new, Ok, |row| {
            row.new[0] =
                Some(LiveEffect::open(row.saved.clone(), rate, frames).map_err(|error| {
                    format!("{} could not load. {error}", row.saved.file_label())
                })?);
            Ok(())
        })?;
        let replicas = effects.iter_mut().enumerate().filter_map(|(index, row)| {
            let count = plan.chain.iter().filter(|(node, _)| node.effect == index).count().max(1);
            let existing = row.previous.map(|previous| &self.effects[previous]);
            let (new, copies) = row.new.split_first_mut().unwrap();
            let reused = existing
                .map_or(0, |slots| slots[1..].iter().take_while(|slot| slot.is_some()).count());
            row.reuse = existing.map_or(0, |_| (1 + reused).min(count));
            let missing = copies.get_mut(reused..count - 1).filter(|slots| !slots.is_empty())?;
            let Some(primary) = existing
                .and_then(|slots| slots[0].as_ref())
                .or_else(|| new.as_ref().map(|(_, worker)| worker))
            else {
                return Some(Err(format!(
                    "{} primary instance is unavailable",
                    row.saved.file_label()
                )));
            };
            Some(Ok((missing, &primary.info, &row.saved, primary.begin_snapshot())))
        });
        load_pairs(
            replicas,
            |job| {
                let (missing, info, saved, finish) = job?;
                Ok((missing, info, saved, finish()?))
            },
            |(slots, info, saved, bytes)| {
                for slot in slots.iter_mut() {
                    *slot =
                        Some(info.open_replica((*saved).clone(), bytes, rate, frames).map_err(
                            |error| {
                                format!(
                                    "{} could not load in another mix. {error}",
                                    saved.file_label()
                                )
                            },
                        )?);
                }
                Ok(())
            },
        )?;
        let mut audio = RackAudio { plan, effects: Vec::with_capacity(effects.len()) };
        let mut rack = Rack { speech, effects: Vec::with_capacity(effects.len()) };
        for row in &mut effects {
            let mut workers = [const { None }; MIXES];
            audio.effects.push(std::array::from_fn(|i| {
                let (processor, worker) = row.new[i].take()?;
                workers[i] = Some(worker);
                Some(processor)
            }));
            rack.effects.push(workers);
        }
        Ok(PendingRack { audio, rack, effects })
    }
}

fn load_pairs<J, T: Send>(
    mut jobs: impl Iterator<Item = J>,
    prepare: impl Fn(J) -> Result<T, String>,
    open: impl Fn(&mut T) -> Result<(), String> + Sync,
) -> Result<(), String> {
    while let Some(first) = jobs.next() {
        let second = jobs.next();
        let mut first = prepare(first)?;
        let Some(mut second) = second.map(&prepare).transpose()? else {
            return open(&mut first);
        };
        let mut load = || open(&mut second);
        let (result, other) = std::thread::scope(|scope| {
            let helper = std::thread::Builder::new().spawn_scoped(scope, &mut load);
            (open(&mut first), helper.ok().map(|handle| handle.join()))
        });
        result?;
        match other {
            Some(result) => result.map_err(|_| "Plugin loader stopped")??,
            None => load()?,
        }
    }
    Ok(())
}

pub struct PendingRack {
    audio: RackAudio,
    rack: Rack,
    effects: Vec<PendingEffect>,
}

struct PendingEffect {
    saved: SavedEffect,
    previous: Option<usize>,
    new: Instances<Plugin>,
    reuse: usize,
}

impl PendingEffect {
    fn new(saved: SavedEffect, previous: Option<usize>) -> Self {
        Self { saved, previous, new: [const { None }; MIXES], reuse: 0 }
    }
}

impl PendingRack {
    fn transfer<T>(rows: &[PendingEffect], old: &mut [Instances<T>], new: &mut [Instances<T>]) {
        for (row, slots) in rows.iter().zip(new) {
            if let Some(previous) = row.previous {
                slots[..row.reuse].swap_with_slice(&mut old[previous][..row.reuse]);
            }
        }
    }

    pub fn install_audio(&mut self, audio: &mut RackAudio) {
        Self::transfer(&self.effects, &mut audio.effects, &mut self.audio.effects);
        std::mem::swap(audio, &mut self.audio);
    }

    pub fn finish(mut self, rack: &mut Rack) {
        Self::transfer(&self.effects, &mut rack.effects, &mut self.rack.effects);
        for (row, workers) in self.effects.iter().zip(&mut self.rack.effects) {
            for worker in workers.iter_mut().flatten() {
                worker.info.enabled = row.saved.enabled;
                worker.info.mixes = row.saved.mixes;
            }
        }
        std::mem::swap(rack, &mut self.rack);
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub fn commit_preallocated(mut pending: PendingRack, audio: &mut RackAudio, rack: &mut Rack) {
        let processors = pending.audio.effects.as_ptr();
        let workers = pending.rack.effects.as_ptr();
        let started = std::time::Instant::now();
        pending.install_audio(audio);
        let elapsed = started.elapsed();
        assert_eq!(processors, audio.effects.as_ptr());
        let started = std::time::Instant::now();
        pending.finish(rack);
        assert_eq!(workers, rack.effects.as_ptr());
        eprintln!("Audio switch {elapsed:?}, worker update and cleanup {:?}", started.elapsed());
    }

    #[test]
    fn wave_link_plugin_order_survives_import_and_live_planning() {
        let input = serde_json::json!({"AudioPluginConfigurations":[
            {"Name":"EQ", "FilePath":"Q.vst3"},
            {"Name":"Skip", "FilePath":"A.vst3", "BypassState":true},
            {"Name":"Compressor", "FilePath":"R.vst3"},
            {"Name":"Gate", "FilePath":"D.vst3"}
        ]});
        let saved = crate::wl3_import::rack(&input, &mut vec![], "Mic");
        assert_eq!(
            saved.iter().map(SavedEffect::file_label).collect::<Vec<_>>(),
            ["Q.vst3", "A.vst3", "R.vst3", "D.vst3"]
        );
        let rows: Vec<_> = saved.into_iter().map(|e| PendingEffect::new(e, None)).collect();
        let plan = Plan::new(&rows, false);
        assert_eq!(plan.chain.iter().map(|(node, _)| node.effect).collect::<Vec<_>>(), [0, 2, 3]);
        let mut upstream = Tap::Input;
        for (node, input) in plan.chain {
            assert!(input == upstream);
            upstream = Tap::Effect(node);
        }
        assert!(plan.taps.iter().all(|tap| *tap == upstream));
    }

    #[test]
    fn empty_rack_skips_empty_edits_and_rejects_unknown_ids() {
        let mut rack = Rack::default();
        for command in [
            RackCommand::Clear,
            RackCommand::Import(vec![], true),
            RackCommand::Import(vec![], false),
        ] {
            assert!(rack.prepare(command, 48000, 128).unwrap().is_none());
        }
        assert!(rack.prepare(RackCommand::Move(42, 0), 48000, 128).is_err());
    }

    #[test]
    fn replica_snapshots_start_in_pairs_before_waiting() {
        let started = std::cell::Cell::new(0);
        let jobs = (0..5).inspect(|_| started.set(started.get() + 1));
        let mut loaded = [0; 5];
        load_pairs(
            jobs.zip(&mut loaded),
            |(index, slot)| {
                assert_eq!(started.get(), [2, 2, 4, 4, 5][index]);
                Ok((index, slot))
            },
            |(index, slot)| {
                **slot = *index + 1;
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(loaded, [1, 2, 3, 4, 5]);
    }

    pub fn check_split(rack: &Rack, expected: [&[u8]; 2]) -> Result<(), String> {
        assert_eq!(rack.effects.len(), expected.len());
        for (row, bytes) in rack.effects.iter().zip(expected) {
            assert!(row[2].is_none());
            assert_eq!(row[1].as_ref().unwrap().snapshot_state()?, bytes);
        }
        Ok(())
    }

    pub fn sync_channels(
        pairs: [(EffectWorker, EffectWorker); 2],
        expected: [&[u8]; 2],
    ) -> Result<(), String> {
        use std::time::{Duration, Instant};
        let mut racks = pairs.map(|(primary, copy)| Rack {
            effects: vec![[Some(primary), Some(copy), None]],
            ..Rack::default()
        });
        let started = Instant::now();
        let mut next = started + Duration::from_millis(100);
        Rack::update_state(&mut racks, &mut next, |msg| panic!("{msg}"));
        eprintln!("Two-channel rack dispatch: {:?}", started.elapsed());
        for (rack, state) in racks.iter().zip(expected) {
            assert_eq!(rack.effects[0][1].as_ref().unwrap().snapshot_state()?, state);
        }
        Ok(())
    }

    #[test]
    fn speech_routing_creates_a_separate_input_for_monitor_effects() {
        let rows = [PendingEffect::new(SavedEffect::from_path("effect.vst3".into()), None)];
        let plan = Plan::new(&rows, true);
        assert_eq!(plan.chain.len(), 2);
        assert!(plan.chain[0].1 == Tap::Speech && plan.chain[1].1 == Tap::Input);
        assert!(plan.taps[Bus::Stream as usize] == plan.taps[Bus::MicrophoneFx as usize]);
        assert!(plan.taps[Bus::Stream as usize] != plan.taps[Bus::Monitor as usize]);
    }

    #[test]
    fn shares_effects_with_the_same_upstream_audio_and_splits_distinct_inputs() {
        let rows =
            [[true, true, true], [true, false, false], [false, true, false], [true, true, true]]
                .map(|mixes| {
                    let mut effect = SavedEffect::from_path("effect.vst3".into());
                    effect.mixes = mixes;
                    PendingEffect::new(effect, None)
                });
        let plan = Plan::new(&rows, false);
        assert_eq!(plan.chain.len(), 6);
        let shared = Tap::Effect(Node { effect: 0, instance: 0 });
        assert!(plan.chain[1].1 == shared && plan.chain[2].1 == shared);
        assert!(plan.chain[5].1 == shared);
        assert!(
            plan.taps
                .into_iter()
                .enumerate()
                .all(|(bus, tap)| { tap == Tap::Effect(Node { effect: 3, instance: bus }) })
        );
    }
}
