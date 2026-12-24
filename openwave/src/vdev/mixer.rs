use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;

use openwave::builtin_dsp::{BuiltinEffectChain, BuiltinEffectConfig};
use openwave::vdev::{Pcm, VirtualDeviceSpec, VirtualDirection};
use serde::{Deserialize, Serialize};

use crate::audio::mix_channel;
use crate::driver_mix::Bus;
use crate::level::Level;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Config {
    pub devices: Vec<Endpoint>,
    pub routes: Vec<Route>,
    pub setup_finished: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct Endpoint {
    pub spec: VirtualDeviceSpec,
    pub bus: Option<Bus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub master: Option<Level>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub playback: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct Route {
    pub input: String,
    pub output: String,
    pub level: Level,
}

impl Config {
    pub fn validate(&self) -> Result<(), String> {
        use std::collections::HashSet;
        if self.devices.len() > 30 {
            return Err("USBip supports up to 30 Setsu Mix devices".into());
        }
        let mut ids = HashSet::new();
        let mut inputs: HashSet<_> = crate::driver_mix::CHANNELS.into_iter().collect();
        let mut outputs = HashSet::new();
        for endpoint in &self.devices {
            let spec = &endpoint.spec;
            spec.validate()?;
            if spec.sample_rate as usize != crate::audio::SAMPLE_RATE {
                return Err("The virtual mixer requires 48 kHz USB audio endpoints".into());
            }
            if !ids.insert(&spec.id) {
                return Err("The virtual mixer contains duplicate device IDs".into());
            }
            match spec.direction {
                VirtualDirection::Input => {
                    if endpoint.bus.is_some()
                        || endpoint.master.is_some()
                        || endpoint.playback.is_some()
                    {
                        return Err("An input cannot have an output bus or master".into());
                    }
                    inputs.insert(spec.id.as_str());
                }
                VirtualDirection::Output => {
                    if endpoint.bus.is_some() && endpoint.master.is_some() {
                        return Err("A mirrored output cannot have its own master".into());
                    }
                    outputs.insert(spec.id.as_str());
                }
            }
        }
        let mut sends = HashSet::new();
        for route in &self.routes {
            if !inputs.contains(route.input.as_str()) || !outputs.contains(route.output.as_str()) {
                return Err(
                    "The virtual mixer contains a route with an unknown input or output".into()
                );
            }
            if !sends.insert((&route.input, &route.output)) {
                return Err("The virtual mixer contains duplicate routes".into());
            }
        }
        Ok(())
    }

    /// headphones is there and stream is not, the user said they do not stream
    pub fn without_stream(&self) -> bool {
        let has = |bus| self.devices.iter().any(|d| d.bus == Some(bus));
        has(crate::driver_mix::Bus::Monitor) && !has(crate::driver_mix::Bus::Stream)
    }

    pub fn same_devices(&self, other: &Self) -> bool {
        self.devices.iter().map(|d| &d.spec).eq(other.devices.iter().map(|d| &d.spec))
    }

    pub fn custom_outputs(&self) -> impl Iterator<Item = &Endpoint> {
        self.devices.iter().filter(|d| {
            d.spec.direction == VirtualDirection::Output && d.bus.is_none() && d.master.is_some()
        })
    }

    pub fn custom_level(&self, output: &str, input: &str) -> Option<Level> {
        let endpoint = self.custom_outputs().find(|d| d.spec.id == output)?;
        if input.is_empty() {
            return endpoint.master.map(Level::sanitize);
        }
        Some(
            self.routes
                .iter()
                .find(|route| route.input == input && route.output == output)
                .map_or(Level { gain: 1.0, muted: true }, |route| route.level.sanitize()),
        )
    }

    pub fn set_master(&mut self, output: &str, level: Level) {
        if let Some(device) = self
            .devices
            .iter_mut()
            .find(|device| device.spec.id == output && device.master.is_some())
        {
            device.master = Some(level.sanitize());
        }
    }

    pub fn set_playback(&mut self, output: &str, device_id: Option<String>) {
        if let Some(device) = self
            .devices
            .iter_mut()
            .find(|device| device.spec.id == output && device.master.is_some())
        {
            device.playback = device_id;
        }
    }

    pub fn set_route(&mut self, route: Route) {
        self.routes.retain(|r| r.input != route.input || r.output != route.output);
        self.routes.push(route);
    }
}

#[derive(Clone)]
pub(crate) struct Graph {
    pub config: Config,
    pub pcm: Vec<(String, Arc<Pcm>)>,
    pub effects: HashMap<String, crate::virtual_effects::Shared>,
    pub channel_mix: HashMap<String, ChannelMix>,
}

impl Graph {
    pub fn restore(&mut self, settings: &crate::config::Settings) {
        self.effects.clear();
        self.channel_mix.clone_from(&settings.virtual_channel_mix);
        let next = &settings.virtual_mixer;
        self.pcm.retain(|(id, _)| {
            let spec = |config: &Config| {
                config
                    .devices
                    .iter()
                    .find(|d| &d.spec.id == id)
                    .map(|d| (d.spec.direction, d.spec.channels, d.spec.sample_rate))
            };
            spec(next).is_some_and(|format| Some(format) == spec(&self.config))
        });
        self.config.clone_from(next);
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct ChannelMix {
    pub levels: [Level; 2],
    pub linked: bool,
    pub hidden: bool,
    pub voice_enabled: bool,
    pub voice_strength: f32,
    pub dsp: BuiltinEffectConfig,
    /// like MicChain's, but builtins, noise removal and plugins each keep to their own part
    pub order: Vec<String>,
}

impl Default for ChannelMix {
    fn default() -> Self {
        Self {
            levels: [Level::new(1.0); 2],
            linked: false,
            hidden: false,
            voice_enabled: false,
            voice_strength: 0.75,
            dsp: Default::default(),
            order: Vec::new(),
        }
    }
}

impl ChannelMix {
    pub fn gain(&self, bus: Bus) -> f32 {
        match bus {
            Bus::Monitor | Bus::Stream => self.levels[bus as usize].sanitize().effective(),
            Bus::MicrophoneFx => 0.0,
        }
    }

    pub fn edit_level(&mut self, bus: Bus, edit: impl FnOnce(&mut Level)) {
        let index = bus as usize;
        let previous = self.levels[index];
        edit(&mut self.levels[index]);
        let next = self.levels[index].sanitize();
        self.levels[index] = next;
        if self.linked {
            self.levels[1 - index] = self.levels[1 - index].follow(previous, next);
        }
    }
}

const INPUT_QUEUE_FRAMES: usize = crate::audio::queue_capacity(crate::audio::SAMPLE_RATE);

pub(crate) struct Input {
    pub id: Arc<str>,
    pcm: Arc<Pcm>,
    cursor: u32,
    pub monitor: crate::audio::DriftBuffer,
    pub stream_playback: crate::audio::DriftBuffer,
    pub mix: ChannelMix,
    pub peak: [f32; 2],
    pub after: [f32; 2],
    pub dsp: BuiltinEffectChain,
    pending: crate::audio::DriftBuffer,
    period: Option<usize>,
    startup_delay: usize,
    samples: Vec<[f32; 2]>,
    processor: Option<crate::virtual_effects::Shared>,
    buffer: crate::virtual_effects::Buffer,
    processed: bool,
    pub tap: Arc<crate::mic_chain::Tap>,
}

impl Input {
    pub fn set_mix(&mut self, mix: ChannelMix) {
        if mix.dsp.bypass != self.mix.dsp.bypass {
            self.buffer.reset();
        }
        if self.mix.dsp != mix.dsp {
            self.dsp.apply_config(&mix.dsp);
        }
        self.mix = mix;
    }

    fn capture(&mut self, frames: usize, ratio: usize, period: Option<usize>) {
        let end = self.pcm.cursor();
        if end.wrapping_sub(self.cursor) as usize > INPUT_QUEUE_FRAMES {
            let keep = INPUT_QUEUE_FRAMES / 2 + frames / ratio;
            self.cursor = end.wrapping_sub(keep as u32);
            self.pending.clear();
        }
        if self.cursor != end && (self.period != period || self.pending.needs_priming()) {
            self.period = period;
            let incoming = end.wrapping_sub(self.cursor) as usize * ratio;
            self.startup_delay = self.pending.prepare_virtual_input(
                crate::audio::SAMPLE_RATE * ratio,
                period,
                frames.saturating_sub(incoming),
            );
        }
        while self.cursor != end {
            let used = self.pcm.read_mix(&mut self.cursor, end, &mut self.samples, ratio);
            self.pending.queue_playback(&self.samples[..used], true);
            if used < self.samples.len() {
                break;
            }
        }
        self.pending.read_virtual_input(&mut self.samples[..frames], &mut self.startup_delay);
    }
}

pub(crate) struct Output {
    pub id: String,
    pcm: Arc<Pcm>,
    bus: Option<Bus>,
    master: Option<Level>,
    pub playback: Option<String>,
    pub playback_buf: crate::audio::DriftBuffer,
    pub peak: [f32; 2],
    gains: Vec<Option<f32>>,
    physical: Vec<Option<f32>>,
}

fn mix_routes<'a>(
    scratch: &'a mut [[f32; 2]],
    mut routes: impl Iterator<Item = (&'a [[f32; 2]], f32)>,
) -> Option<(&'a [[f32; 2]], f32)> {
    let mut audible = routes.by_ref().filter(|(samples, gain)| *gain != 0.0 && !samples.is_empty());
    let (first, gain) = audible.next()?;
    let Some((second, second_gain)) = audible.next() else {
        return Some((first, gain));
    };
    if gain == 1.0 {
        scratch.copy_from_slice(first);
    } else {
        for (out, sample) in scratch.iter_mut().zip(first) {
            *out = sample.map(|s| s * gain);
        }
    }
    mix_channel(scratch, second, second_gain);
    for (samples, gain) in routes {
        mix_channel(scratch, samples, gain);
    }
    Some((scratch, 1.0))
}

pub(crate) struct Mixer {
    pub inputs: Vec<Input>,
    pub outputs: Vec<Output>,
    scratch: Vec<[f32; 2]>,
    last: Instant,
    rate: usize,
    remainder: u128,
}

impl Mixer {
    pub fn new(rate: usize) -> Self {
        Self {
            inputs: Vec::new(),
            outputs: Vec::new(),
            scratch: vec![[0.0; 2]; rate / 100],
            last: Instant::now(),
            rate,
            remainder: 0,
        }
    }

    pub fn configure(&mut self, graph: &Graph, names: &[String]) {
        let rate = self.rate;
        let pcm = |spec: &VirtualDeviceSpec| {
            graph.pcm.iter().find(|(id, _)| id == &spec.id).map(|(_, pcm)| pcm.clone())
        };
        let mut active = 0;
        for endpoint in &graph.config.devices {
            if endpoint.spec.direction == VirtualDirection::Input
                && let Some(pcm) = pcm(&endpoint.spec)
            {
                let mix = graph.channel_mix.get(&endpoint.spec.id).cloned().unwrap_or_default();
                if let Some(offset) = self.inputs[active..].iter().position(|input| {
                    input.id.as_ref() == endpoint.spec.id && Arc::ptr_eq(&input.pcm, &pcm)
                }) {
                    if offset != 0 {
                        self.inputs.swap(active, active + offset);
                    }
                    let next = graph.effects.get(&endpoint.spec.id);
                    let input = &mut self.inputs[active];
                    if input.processor.as_ref().zip(next).is_none_or(|(a, b)| !Arc::ptr_eq(a, b)) {
                        input.buffer.reset();
                    }
                    input.processor = next.cloned();
                    self.inputs[active].set_mix(mix);
                    active += 1;
                    continue;
                }
                let dsp = BuiltinEffectChain::new(rate as f64, mix.dsp.clone());
                self.inputs.insert(
                    active,
                    Input {
                        id: Arc::from(endpoint.spec.id.as_str()),
                        cursor: pcm.cursor(),
                        pcm,
                        monitor: crate::audio::DriftBuffer::new(crate::audio::queue_capacity(rate))
                            .adaptive()
                            .labeled(format!("{} to monitor", endpoint.spec.name)),
                        stream_playback: crate::audio::DriftBuffer::new(
                            crate::audio::queue_capacity(rate),
                        )
                        .adaptive()
                        .labeled(format!("{} to stream", endpoint.spec.name)),
                        mix,
                        peak: [0.0; 2],
                        after: [0.0; 2],
                        dsp,
                        pending: crate::audio::DriftBuffer::new(crate::audio::queue_capacity(rate))
                            .adaptive()
                            .labeled(format!("{} arriving", endpoint.spec.name)),
                        period: None,
                        startup_delay: 0,
                        processor: graph.effects.get(&endpoint.spec.id).cloned(),
                        buffer: crate::virtual_effects::Buffer::new(self.scratch.len()),
                        processed: false,
                        tap: Default::default(),
                        samples: vec![[0.0; 2]; self.scratch.len()],
                    },
                );
                active += 1;
            }
        }
        self.inputs.truncate(active);
        let overrides = |input: &str, output: &str| {
            graph
                .config
                .routes
                .iter()
                .find(|route| route.input == input && route.output == output)
                .map(|route| route.level.sanitize().effective())
        };
        let mut active = 0;
        for endpoint in &graph.config.devices {
            let spec = &endpoint.spec;
            if spec.direction != VirtualDirection::Output {
                continue;
            }
            let Some(pcm) = pcm(spec) else { continue };
            if let Some(output) = self.outputs.get_mut(active) {
                let same_playback = output.id == spec.id && output.playback == endpoint.playback;
                output.id = spec.id.clone();
                output.pcm = pcm;
                output.bus = endpoint.bus;
                output.master = endpoint.master;
                output.playback = endpoint.playback.clone();
                if !same_playback {
                    output.playback_buf.clear();
                }
                output.gains.clear();
                output.physical.clear();
            } else {
                self.outputs.push(Output {
                    id: spec.id.clone(),
                    pcm,
                    bus: endpoint.bus,
                    master: endpoint.master,
                    playback: endpoint.playback.clone(),
                    playback_buf: crate::audio::DriftBuffer::new(rate)
                        .adaptive()
                        .labeled(format!("{} playback", spec.name)),
                    peak: [0.0; 2],
                    gains: Vec::new(),
                    physical: Vec::new(),
                });
            }
            let output = &mut self.outputs[active];
            let overrides = |input: &str, id: &str| {
                overrides(input, id).or_else(|| endpoint.master.map(|_| 0.0))
            };
            output.gains.extend(self.inputs.iter().map(|input| overrides(&input.id, &spec.id)));
            output.physical.extend(names.iter().map(|name| overrides(name, &spec.id)));
            active += 1;
        }
        self.outputs.truncate(active);
    }

    pub fn update_master(&mut self, graph: &Graph, id: &str, level: Level) {
        if let Some((_, pcm)) = graph.pcm.iter().find(|(key, _)| key == id)
            && let Some(output) = self.outputs.iter_mut().find(|o| Arc::ptr_eq(&o.pcm, pcm))
        {
            output.master = Some(level.sanitize());
        }
    }

    pub fn update_playback(&mut self, id: &str, device: Option<String>) {
        if let Some(output) = self.outputs.iter_mut().find(|o| o.id == id)
            && output.playback != device
        {
            output.playback = device;
            output.playback_buf.clear();
        }
    }

    pub fn update_gain(&mut self, graph: &Graph, names: &[String], route: &Route) {
        let Some((_, pcm)) = graph.pcm.iter().find(|(id, _)| *id == route.output) else {
            return;
        };
        let Some(output) = self.outputs.iter_mut().find(|o| Arc::ptr_eq(&o.pcm, pcm)) else {
            return;
        };
        let gain = Some(route.level.sanitize().effective());
        for (input, value) in self.inputs.iter().zip(&mut output.gains) {
            if input.id.as_ref() == route.input {
                *value = gain;
            }
        }
        for (name, value) in names.iter().zip(&mut output.physical) {
            if *name == route.input {
                *value = gain;
            }
        }
    }

    /// how loud others get this mic: in the mix that is the windows mic if it is on there, else in
    /// the loudest one. None when it is muted everywhere
    pub fn sent_level(
        &self,
        sources: &[(crate::audio::Reading, Option<crate::audio::Capture>)],
        masters: [Level; 2],
        strip: usize,
        prefer: Option<&str>,
    ) -> Option<f32> {
        let index = sources.iter().position(|(reading, _)| reading.channel == Some(strip))?;
        let reading = &sources[index].0;
        let level = |output: &Output| {
            let master = match output.bus {
                Some(Bus::Stream) => masters[Bus::Stream as usize].effective(),
                _ => output.master.map_or(1.0, |level| level.sanitize().effective()),
            };
            let gain = output.physical.get(index).copied().flatten();
            master * gain.unwrap_or_else(|| reading.stream_level().effective())
        };
        // the monitor mix is only for the user's own ears
        let sent = || self.outputs.iter().filter(|output| output.bus != Some(Bus::Monitor));
        sent()
            .find(|output| Some(output.id.as_str()) == prefer)
            .map(level)
            .filter(|level| *level > 0.0)
            .or_else(|| sent().map(level).reduce(f32::max).filter(|level| *level > 0.0))
    }

    pub fn has_outputs(&self) -> bool {
        !self.outputs.is_empty()
    }

    pub fn set_output_latency(&self, low_latency: bool) {
        for output in &self.outputs {
            output.pcm.set_low_latency(low_latency);
        }
    }

    pub fn process(
        &mut self,
        sources: &mut [(crate::audio::Reading, Option<crate::audio::Capture>)],
        masters: [Level; 2],
        mix_peak: &mut [[f32; 2]; 2],
        monitoring: bool,
        stream_playback: bool,
    ) {
        let now = Instant::now();
        let elapsed = now.duration_since(self.last);
        self.last = now;
        let scaled = elapsed.as_nanos() * self.rate as u128 + self.remainder;
        self.remainder = scaled % 1_000_000_000;
        let ratio = self.rate / crate::audio::SAMPLE_RATE;
        let frames = (scaled / 1_000_000_000) as usize;
        self.remainder += (frames % ratio) as u128 * 1_000_000_000;
        let frames = frames.min(self.scratch.len()) / ratio * ratio;
        if frames == 0 {
            return;
        }
        for input in &mut self.inputs {
            let period = input.pcm.transfer_frames().map(|size| size * ratio);
            input.capture(frames, ratio, period);
            let samples = &mut input.samples[..frames];
            if input.dsp.is_active() {
                input.dsp.process_frames(samples);
            }
            input.processed = !input.mix.dsp.bypass
                && input
                    .processor
                    .as_ref()
                    .is_some_and(|processor| input.buffer.render(processor, samples));
            let bus_samples = |bus: Bus| {
                if input.processed {
                    &input.buffer.samples[bus as usize][..frames]
                } else {
                    &samples[..]
                }
            };
            input.monitor.queue_playback(bus_samples(Bus::Monitor), monitoring);
            input.stream_playback.queue_playback(bus_samples(Bus::Stream), stream_playback);
            input.tap.write(bus_samples(Bus::Stream).iter().step_by(ratio));
            for sample in bus_samples(Bus::Stream) {
                for (peak, amplitude) in input.after.iter_mut().zip(sample) {
                    *peak = peak.max(amplitude.abs());
                }
            }
            for &sample in samples.iter() {
                for (peak, amplitude) in input.peak.iter_mut().zip(sample) {
                    *peak = peak.max(amplitude.abs());
                }
            }
        }
        if self.has_outputs() {
            for (_, capture) in sources.iter_mut() {
                if let Some(capture) = capture {
                    capture.prepare_virtual_frames(frames);
                }
            }
        }
        for output in &mut self.outputs {
            let master = match output.bus {
                Some(bus @ (Bus::Stream | Bus::Monitor)) => masters[bus as usize].effective(),
                _ => output.master.map_or(1.0, |level| level.sanitize().effective()),
            };
            let inputs = self.inputs.iter().zip(&output.gains).map(|(input, gain)| {
                let gain =
                    gain.unwrap_or_else(|| input.mix.gain(output.bus.unwrap_or(Bus::Stream)));
                let source = if input.processed {
                    &input.buffer.samples[output.bus.unwrap_or(Bus::Stream) as usize]
                } else {
                    &input.samples
                };
                (&source[..frames], gain)
            });
            let physical =
                sources.iter().zip(&output.physical).filter_map(|((reading, capture), gain)| {
                    let capture = capture.as_ref()?;
                    let gain = gain.unwrap_or_else(|| match output.bus {
                        Some(Bus::Monitor) => reading.monitor.effective(),
                        Some(Bus::MicrophoneFx) if reading.name != "Mic In" => 0.0,
                        _ => reading.stream_level().effective(),
                    });
                    Some((capture.virtual_frames(frames), gain))
                });
            let mix = if master == 0.0 {
                None
            } else {
                mix_routes(&mut self.scratch[..frames], inputs.chain(physical))
            };
            let Some((mixed, gain)) = mix else {
                output.pcm.push_frames(std::iter::repeat_n([0; 2], frames / ratio));
                if output.playback.is_some() {
                    output.playback_buf.queue_silence(frames);
                } else {
                    output.playback_buf.clear();
                }
                continue;
            };
            let peaks = output.pcm.push_mix(mixed, ratio, gain, master);
            for (peak, value) in output.peak.iter_mut().zip(peaks) {
                *peak = peak.max(value);
            }
            if output.playback.is_some() {
                output.playback_buf.queue_scaled_playback(mixed, gain * master);
            } else {
                output.playback_buf.clear();
            }
            if let Some(bus @ (Bus::Stream | Bus::Monitor)) = output.bus {
                for (peak, value) in mix_peak[bus as usize].iter_mut().zip(peaks) {
                    *peak = peak.max(value);
                }
            }
        }
    }
}

// Feed 10 ms packets through the production mixer without touching Windows devices.
// Inputs are 48 kHz stereo s16le named by stable virtual device UUID.
pub(crate) fn replay(
    profile: &crate::config::MixerConfig,
    dir: &std::path::Path,
) -> Result<(), String> {
    use std::io::Write;
    const BLOCK: usize = 480;
    let graph = Graph {
        config: profile.virtual_mixer.clone(),
        pcm: profile
            .virtual_mixer
            .devices
            .iter()
            .map(|d| (d.spec.id.clone(), Arc::new(Pcm::default())))
            .collect(),
        effects: Default::default(),
        channel_mix: profile.virtual_channel_mix.clone(),
    };
    let mut inputs = Vec::new();
    let mut outputs = Vec::new();
    for (device, (id, pcm)) in graph.config.devices.iter().zip(&graph.pcm) {
        let path = dir.join(format!("{id}.pcm"));
        if device.spec.direction == VirtualDirection::Output {
            let file = std::fs::File::create(dir.join(format!("out-{id}.pcm")))
                .map_err(|e| e.to_string())?;
            outputs.push((pcm, file, 0u32));
        } else if path.try_exists().map_err(|e| e.to_string())? {
            let size = path.metadata().map_err(|e| e.to_string())?.len();
            if size == 0 || size > 60 * 48000 * 4 || size % (BLOCK as u64 * 4) != 0 {
                return Err("Supply 10 ms blocks, up to 60 seconds".into());
            }
            let raw = std::fs::read(path).map_err(|e| e.to_string())?;
            let mut frames: Vec<[f32; 2]> = bytemuck::try_cast_slice::<u8, [i16; 2]>(&raw)
                .map_err(|e| e.to_string())?
                .iter()
                .map(|s| s.map(|x| x as f32 / 32768.0))
                .collect();
            // The offline worker supplies the processed input once, outside the timed mix.
            if let Some(rack) = profile.virtual_racks.get(id) {
                for effect in rack.iter().filter(|e| e.enabled) {
                    crate::plugins::render_preview(effect, &mut frames, 48000, || true)?;
                }
            }
            inputs.push((pcm, frames));
        }
    }
    let len = inputs.iter().map(|(_, f)| f.len()).max().ok_or("No replay inputs")?;
    let mut mixer = Mixer::new(48000);
    mixer.configure(&graph, &[]);
    let start = Instant::now();
    for pos in (0..len + 4800).step_by(BLOCK) {
        for (pcm, frames) in &inputs {
            pcm.push_frames((pos..pos + BLOCK).map(|i| {
                frames.get(i).copied().unwrap_or_default().map(|v| (v * 32768.0).round() as i16)
            }));
        }
        // Force one full block regardless of execution speed.
        mixer.last = Instant::now() - std::time::Duration::from_millis(10);
        mixer.remainder = 0;
        mixer.process(&mut [], profile.masters, &mut [[0.0; 2]; 2], true, false);
        for (pcm, file, cursor) in &mut outputs {
            let mut block = [[0i16; 2]; BLOCK];
            for frame in &mut block {
                *frame = pcm.pop(cursor).ok_or("Missing mixer output frame")?;
            }
            file.write_all(bytemuck::cast_slice(&block)).map_err(|e| e.to_string())?;
        }
    }
    println!("{} frames through {} outputs in {:?}", len, outputs.len(), start.elapsed());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn endpoint(id: &str, direction: VirtualDirection, bus: Option<Bus>) -> Endpoint {
        Endpoint {
            spec: VirtualDeviceSpec {
                id: id.into(),
                name: id.into(),
                direction,
                sample_rate: 48_000,
                channels: 2,
            },
            bus,
            master: None,
            playback: None,
        }
    }

    #[test]
    fn legacy_config_keeps_strips_and_defaults_virtual_mixer() -> Result<(), serde_json::Error> {
        let mut config = crate::config::MixerConfig::default();
        config.strips[0].monitor = Level::new(0.42);
        config.strips[0].alias = Some("Voice".into());
        config.auto_app_routes.push(crate::app_routing::SavedRoute {
            executable: r"C:\Apps\app.exe".into(),
            channel: "Game".into(),
        });
        let mut old = serde_json::to_value(config)?;
        if let Some(fields) = old.as_object_mut() {
            fields.remove("virtual_mixer");
            fields.remove("restore_virtual_default");
        }
        let upgraded: crate::config::MixerConfig = serde_json::from_value(old)?;
        assert_eq!(upgraded.strips[0].monitor, Level::new(0.42));
        assert_eq!(upgraded.strips[0].alias.as_deref(), Some("Voice"));
        assert_eq!(upgraded.auto_app_routes[0].channel, "Game");
        assert!(upgraded.virtual_mixer.devices.is_empty());
        assert!(upgraded.restore_virtual_default);
        Ok(())
    }

    #[test]
    fn live_input_retunes_without_silence_even_on_a_short_transfer() {
        let pcm = Arc::new(Pcm::default());
        let graph = Graph {
            config: Config {
                devices: vec![endpoint("A", VirtualDirection::Input, None)],
                ..Default::default()
            },
            pcm: vec![("A".into(), pcm.clone())],
            effects: Default::default(),
            channel_mix: HashMap::new(),
        };
        for ratio in [1, 2] {
            let ms = 48 * ratio;
            for block in [1, 10] {
                let mut mixer = Mixer::new(48_000 * ratio);
                mixer.configure(&graph, &[]);
                let input = &mut mixer.inputs[0];
                pcm.push_frames((1..=960).map(|i| [i, -i]));
                input.capture(ms, ratio, None);
                pcm.push_frames((961..=1008).map(|i| [i, -i]));
                input.capture(block * ms, ratio, Some(ms));
                let samples = &input.samples[..block * ms];
                assert!(samples.iter().all(|s| s[0] > 0.0 && s[1] == -s[0]));
                // the shorter block is still in the fade
                if block == 10 {
                    assert_eq!(samples.last().unwrap()[0], 768.0 / 32768.0);
                }
                pcm.push_frames([[1000, -1000]; 48]);
                input.capture(ms, ratio, None);
                assert!(input.samples[..ms].iter().all(|s| s[0] > 0.0));
                assert_eq!(input.cursor, pcm.cursor());
            }
        }
    }

    #[test]
    fn stalled_input_keeps_the_latest_block_and_twenty_ms_reserve() {
        let pcm = Arc::new(Pcm::default());
        let graph = Graph {
            config: Config {
                devices: vec![endpoint("A", VirtualDirection::Input, None)],
                ..Default::default()
            },
            pcm: vec![("A".into(), pcm.clone())],
            effects: Default::default(),
            channel_mix: HashMap::new(),
        };
        for ratio in [1, 2] {
            let mut mixer = Mixer::new(crate::audio::SAMPLE_RATE * ratio);
            mixer.configure(&graph, &[]);
            let input = &mut mixer.inputs[0];
            for count in [1921, 4096, 6500] {
                for i in 0..count {
                    pcm.push([i, -i]);
                }
                let frames = 480 * ratio;
                input.capture(frames, ratio, None);
                assert_eq!(input.cursor, pcm.cursor());
                for block in 0..3 {
                    if block > 0 {
                        for _ in 0..480 {
                            pcm.push([0, 0]);
                        }
                        input.capture(frames, ratio, None);
                    }
                    for (i, sample) in input.samples.iter().enumerate().skip(16) {
                        let index = count as usize - 1440 + block * 480 + i / ratio;
                        let value = index as f32 / 32768.0;
                        assert_eq!(*sample, [value, -value]);
                    }
                }
            }
        }
    }

    #[test]
    fn routing_edits_preserve_live_inputs_but_replaced_devices_start_clean() {
        for rate in [48_000, 96_000] {
            let mut graph = Graph {
                config: Config {
                    devices: vec![
                        endpoint("A", VirtualDirection::Input, None),
                        endpoint("B", VirtualDirection::Input, None),
                        endpoint("Out", VirtualDirection::Output, Some(Bus::Monitor)),
                    ],
                    routes: vec![Route {
                        input: "A".into(),
                        output: "Out".into(),
                        level: Level::new(1.0),
                    }],
                    ..Default::default()
                },
                pcm: ["A", "B", "Out"].map(|id| (id.into(), Arc::new(Pcm::default()))).into(),
                effects: Default::default(),
                channel_mix: HashMap::new(),
            };
            let mut mixer = Mixer::new(rate);
            mixer.configure(&graph, &[]);
            let samples = mixer.inputs[0].samples.as_ptr();
            let gains = mixer.outputs[0].gains.as_ptr();
            let mut cursor = 0;
            let mut run = |mixer: &mut Mixer, graph: &Graph| {
                mixer.last -= std::time::Duration::from_millis(10);
                mixer.process(
                    &mut [],
                    [Level::new(1.0); 2],
                    &mut [[0.0; 2]; 2],
                    true,
                    false,
                );
                std::iter::from_fn(|| graph.pcm[2].1.pop(&mut cursor)).collect::<Vec<_>>()
            };
            for _ in 0..1440 {
                graph.pcm[0].1.push([1000, -500]);
            }
            assert_eq!(run(&mut mixer, &graph).last(), Some(&[1000, -500]));
            graph.config.devices.swap(0, 1);
            graph.config.routes[0].level = Level::new(0.5);
            let timing = (mixer.last, mixer.remainder);
            mixer.configure(&graph, &[]);
            assert_eq!((mixer.last, mixer.remainder), timing);
            assert_eq!(mixer.inputs[1].samples.as_ptr(), samples);
            assert_eq!(mixer.outputs[0].gains.as_ptr(), gains);
            assert_eq!(run(&mut mixer, &graph), vec![[500, -250]; 480]);
            graph.pcm[0].1 = Arc::new(Pcm::default());
            graph.config.devices.remove(0);
            mixer.configure(&graph, &[]);
            assert_eq!(mixer.inputs.len(), 1);
            assert_eq!(run(&mut mixer, &graph), vec![[0, 0]; 480]);
        }
    }

    #[test]
    fn silent_and_single_routes_leave_scratch_untouched_and_sums_keep_gain_order() {
        let a = [[0.4, -0.5]; 97];
        let b = [[-0.7, 0.9]; 97];
        let mut scratch = [[9.0; 2]; 97];
        let routes = [(&a[..], 0.0), (&[][..], 1.0), (&b[..], 0.0)];
        assert!(mix_routes(&mut scratch, routes.into_iter()).is_none());
        let (samples, gain) =
            mix_routes(&mut scratch, routes.into_iter().chain([(&a[..], 0.6)])).unwrap();
        assert_eq!(samples.as_ptr(), a.as_ptr());
        assert_eq!(gain, 0.6);
        assert_eq!(scratch, [[9.0; 2]; 97]);
        for first in [1.0, 0.3] {
            let routes = [(&a[..], first), (&b[..], 0.2), (&a[..], 0.7)];
            let mut reference = [[0.0; 2]; 97];
            for (samples, gain) in routes {
                mix_channel(&mut reference, samples, gain);
            }
            let (mixed, gain) = mix_routes(&mut scratch, routes.into_iter()).unwrap();
            assert_eq!(mixed, reference);
            assert_eq!(gain, 1.0);
        }
    }

    #[test]
    fn muted_master_advances_silently_and_unmutes_with_live_audio() {
        for rate in [48_000, 96_000] {
            let input = Arc::new(Pcm::default());
            let output = Arc::new(Pcm::default());
            let graph = Graph {
                config: Config {
                    devices: vec![
                        endpoint("A", VirtualDirection::Input, None),
                        endpoint("Out", VirtualDirection::Output, Some(Bus::Stream)),
                    ],
                    ..Default::default()
                },
                pcm: vec![("A".into(), input.clone()), ("Out".into(), output.clone())],
                effects: Default::default(),
                channel_mix: HashMap::new(),
            };
            let mut mixer = Mixer::new(rate);
            mixer.configure(&graph, &[]);
            input.push_frames([[1200, -600]; 1440]);
            let mut cursor = 0;
            for gain in [0.0, 0.5] {
                let mut peaks = [[0.0; 2]; 2];
                mixer.last -= std::time::Duration::from_millis(10);
                mixer.process(&mut [], [Level::new(gain); 2], &mut peaks, false, false);
                assert_eq!(output.cursor() - cursor, 480);
                let expected = if gain == 0.0 { [0, 0] } else { [600, -300] };
                assert!(std::iter::from_fn(|| output.pop(&mut cursor)).all(|s| s == expected));
                assert_eq!(peaks[0][0], 1200.0 * gain / 32768.0);
                assert!(mixer.inputs[0].peak[0] > 0.0);
            }
        }
    }

    #[test]
    fn custom_output_is_silent_until_routed_and_independent_of_stream() {
        let input = Arc::new(Pcm::default());
        let output = Arc::new(Pcm::default());
        let mut custom = endpoint("VOD", VirtualDirection::Output, None);
        custom.master = Some(Level::new(0.5));
        let graph = Graph {
            config: Config {
                devices: vec![endpoint("A", VirtualDirection::Input, None), custom],
                ..Default::default()
            },
            pcm: vec![("A".into(), input.clone()), ("VOD".into(), output.clone())],
            effects: Default::default(),
            channel_mix: HashMap::new(),
        };
        let mut mixer = Mixer::new(48000);
        mixer.configure(&graph, &[]);
        input.push_frames([[1200, -600]; 2400]);
        let mut cursor = 0;
        for (i, expected) in [[0, 0], [300, -150], [0, 0]].into_iter().enumerate() {
            if i == 1 {
                mixer.update_gain(
                    &graph,
                    &[],
                    &Route {
                        input: "A".into(),
                        output: "VOD".into(),
                        level: Level::new(0.5),
                    },
                );
            }
            if i == 2 {
                mixer.update_master(&graph, "VOD", Level::new(0.0));
            }
            mixer.last -= std::time::Duration::from_millis(10);
            mixer.process(&mut [], [Level::new(0.0); 2], &mut [[0.0; 2]; 2], false, false);
            assert_eq!(output.cursor() - cursor, 480);
            assert!(std::iter::from_fn(|| output.pop(&mut cursor)).all(|s| s == expected));
        }
    }

    #[test]
    fn profile_restores_all_five_mixes_on_live_inputs() {
        let mut profile = crate::config::MixerConfig::default();
        let mut pcm = Vec::new();
        for i in 0..6 {
            let id = format!("00000000-0000-0000-0000-{i:012}");
            let direction = if i == 0 { VirtualDirection::Input } else { VirtualDirection::Output };
            let bus = match i {
                1 => Some(Bus::Monitor),
                2 => Some(Bus::Stream),
                _ => None,
            };
            let mut device = endpoint(&id, direction, bus);
            if i >= 3 {
                device.master = Some(Level::new(0.5));
            }
            profile.virtual_mixer.devices.push(device);
            pcm.push((id, Arc::new(Pcm::default())));
        }
        let source = pcm[0].0.clone();
        let mut graph = Graph {
            config: profile.virtual_mixer.clone(),
            pcm,
            effects: Default::default(),
            channel_mix: Default::default(),
        };
        let mut mixer = Mixer::new(48000);
        mixer.configure(&graph, &[]);
        let mix = profile.virtual_channel_mix.entry(source.clone()).or_default();
        mix.levels[Bus::Monitor as usize] = Level::new(0.25);
        mix.levels[Bus::Stream as usize] = Level::new(0.75);
        for (i, gain) in [(3, 0.5), (4, 0.25), (5, 1.0)] {
            profile.virtual_mixer.set_route(Route {
                input: source.clone(),
                output: graph.pcm[i].0.clone(),
                level: Level { gain, muted: i == 4 },
            });
        }
        profile.virtual_mixer.set_master(&graph.pcm[5].0, Level { gain: 0.75, muted: true });
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("five.setsumix");
        crate::config::save_backup(&path, &profile, None).unwrap();
        let (restored, _) = crate::config::open_backup(&path).unwrap();
        assert!(graph.config.same_devices(&restored.virtual_mixer));
        graph.pcm[0].1.push_frames([[1600, -1600]; 2400]);
        mixer.last -= std::time::Duration::from_millis(10);
        mixer.process(&mut [], restored.masters, &mut [[0.0; 2]; 2], false, false);
        assert_eq!(graph.pcm[1].1.pop(&mut 479), Some([1600, -1600]));
        graph.restore(&restored.settings);
        mixer.configure(&graph, &[]);
        assert_eq!(graph.config, profile.virtual_mixer);
        mixer.last -= std::time::Duration::from_millis(10);
        mixer.process(&mut [], restored.masters, &mut [[0.0; 2]; 2], false, false);
        for ((_, output), expected) in graph.pcm.iter().skip(1).zip([400, 1200, 400, 0, 0]) {
            assert_eq!(output.cursor(), 960);
            let mut cursor = 480;
            for frame in 480..960 {
                assert_eq!(output.pop(&mut cursor), Some([expected, -expected]), "frame {frame}");
            }
        }
        profile.virtual_mixer.devices.pop();
        profile.virtual_mixer.routes.pop();
        assert!(!graph.config.same_devices(&profile.virtual_mixer));
        graph.restore(&profile.settings);
        assert_eq!(graph.pcm.len(), 5);
        profile.virtual_mixer.devices[1].spec.channels = 1;
        graph.restore(&profile.settings);
        assert_eq!(graph.pcm.len(), 4);
        assert!(!graph.pcm.iter().any(|(id, _)| id == &profile.virtual_mixer.devices[1].spec.id));
    }

    #[test]
    fn invalid_profile_routes_are_rejected_before_device_activation() {
        let mut profile = crate::config::MixerConfig::default();
        let id = "00000000-0000-0000-0000-000000000001";
        let mut out = endpoint(id, VirtualDirection::Output, None);
        out.master = Some(Level::new(1.0));
        profile.virtual_mixer.devices.push(out);
        let mut route = Route {
            input: "Mic In".into(),
            output: id.into(),
            level: Level::new(0.3),
        };
        profile.virtual_mixer.routes.push(route.clone());
        assert!(profile.virtual_mixer.validate().is_ok());
        profile.virtual_mixer.routes.push(route.clone());
        assert!(profile.virtual_mixer.validate().is_err());
        profile.virtual_mixer.routes.pop();
        route.input = "removed".into();
        profile.virtual_mixer.routes.push(route);
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("invalid.setsumix");
        crate::config::save_backup(&path, &profile, None).unwrap();
        assert!(crate::config::open_backup(&path).is_err());
    }

    #[test]
    fn each_output_gets_its_own_gain_matrix() {
        let pcm = [(); 5].map(|()| Arc::new(Pcm::default()));
        let mut graph = Graph {
            config: Config {
                devices: vec![
                    endpoint("A", VirtualDirection::Input, None),
                    endpoint("B", VirtualDirection::Input, None),
                    endpoint("Monitor", VirtualDirection::Output, Some(Bus::Monitor)),
                    endpoint("MicFX", VirtualDirection::Output, Some(Bus::MicrophoneFx)),
                    endpoint("Stream", VirtualDirection::Output, Some(Bus::Stream)),
                ],
                routes: vec![
                    Route {
                        input: "A".into(),
                        output: "Monitor".into(),
                        level: Level::new(0.5),
                    },
                    Route {
                        input: "B".into(),
                        output: "Monitor".into(),
                        level: Level::new(0.0),
                    },
                    Route {
                        input: "B".into(),
                        output: "MicFX".into(),
                        level: Level::new(1.0),
                    },
                ],
                setup_finished: true,
            },
            pcm: ["A", "B", "Monitor", "MicFX", "Stream"]
                .into_iter()
                .zip(&pcm)
                .map(|(id, pcm)| (id.into(), pcm.clone()))
                .collect(),
            effects: Default::default(),
            channel_mix: HashMap::from([
                (
                    "A".into(),
                    ChannelMix {
                        levels: [Level::new(0.5), Level::new(0.0)],
                        ..Default::default()
                    },
                ),
                (
                    "B".into(),
                    ChannelMix {
                        levels: [Level { gain: 1.0, muted: true }, Level::new(1.0)],
                        ..Default::default()
                    },
                ),
            ]),
        };
        let mut mixer = Mixer::new(48_000);
        mixer.configure(&graph, &[]);
        for _ in 0..2000 {
            pcm[0].push([500, 300]);
            pcm[1].push([200, -600]);
        }
        mixer.last -= std::time::Duration::from_millis(10);
        let mut peaks = [[0.0; 2]; 2];
        mixer.process(&mut [], [Level::new(0.5), Level::new(1.0)], &mut peaks, false, false);
        let mut monitor_cursor = 0;
        let mut fx_cursor = 0;
        let mut stream_cursor = 0;
        assert_eq!(std::iter::from_fn(|| pcm[2].pop(&mut monitor_cursor)).last(), Some([250, 150]));
        assert_eq!(std::iter::from_fn(|| pcm[3].pop(&mut fx_cursor)).last(), Some([200, -600]));
        assert_eq!(std::iter::from_fn(|| pcm[4].pop(&mut stream_cursor)).last(), Some([125, 75]));
        assert_eq!(peaks[Bus::Stream as usize], [125.0 / 32768.0, 75.0 / 32768.0]);

        let names = ["Mic In".into(), "Line".into()];
        mixer.configure(&graph, &names);
        for (input, output, gain) in [("A", "Monitor", 0.0), ("Line", "Stream", 0.75)] {
            let route = Route {
                input: input.into(),
                output: output.into(),
                level: Level::new(gain),
            };
            mixer.update_gain(&graph, &names, &route);
            graph.config.set_route(route);
        }
        assert_eq!(graph.config.routes.len(), 4);
        assert_eq!(mixer.outputs[0].gains, [Some(0.0), Some(0.0)]);
        assert_eq!(mixer.outputs[2].physical, [None, Some(0.75)]);
        let mut rebuilt = Mixer::new(48_000);
        rebuilt.configure(&graph, &names);
        for (live, restored) in mixer.outputs.iter().zip(&rebuilt.outputs) {
            assert_eq!(live.gains, restored.gains);
            assert_eq!(live.physical, restored.physical);
        }
    }

    #[test]
    fn a_take_plays_as_loud_as_the_mix_others_get() {
        let endpoint = |id: &str, bus: Option<Bus>| Endpoint {
            spec: VirtualDeviceSpec {
                id: id.into(),
                name: id.into(),
                direction: VirtualDirection::Output,
                sample_rate: 48_000,
                channels: 2,
            },
            bus,
            master: bus.is_none().then_some(Level::new(1.0)),
            playback: None,
        };
        let devices = vec![
            endpoint("ears", Some(Bus::Monitor)),
            endpoint("stream", Some(Bus::Stream)),
            endpoint("mic", None),
        ];
        let mut graph = Graph {
            pcm: devices.iter().map(|d| (d.spec.id.clone(), Arc::new(Pcm::default()))).collect(),
            config: Config { devices, ..Default::default() },
            effects: Default::default(),
            channel_mix: Default::default(),
        };
        let sources = [(crate::audio::Reading::new("Mic In", "Mic", None), None)];
        let mut heard = |gain: f32, prefer: Option<&str>, stream: f32| {
            let level = Level::new(gain);
            graph.config.set_route(Route { input: "Mic In".into(), output: "mic".into(), level });
            let mut mixer = Mixer::new(48_000);
            mixer.configure(&graph, &["Mic In".into()]);
            let mut masters = [Level::new(1.0); 2];
            masters[Bus::Stream as usize] = Level::new(stream);
            mixer.sent_level(&sources, masters, 0, prefer)
        };
        assert_eq!(heard(0.7, Some("mic"), 1.0), Some(0.7));
        assert_eq!(heard(0.7, None, 0.5), Some(0.7));
        // off in the preferred one
        assert_eq!(heard(0.0, Some("mic"), 0.5), Some(0.5));
        // the monitor mix has it at 1.0 and does not count
        assert_eq!(heard(0.0, Some("mic"), 0.0), None);
    }
}
