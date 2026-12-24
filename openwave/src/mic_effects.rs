// the mic page's effects, edited while the mic is live. a strip's chain is one list of builtins and
// plugins. builtins above the first running plugin (or noise removal) run right in the capture and
// add no delay, everything from there down runs in the mic's chain host (mic_chain.rs)

use crate::config::Strip;
use crate::mic_chain::{Event, Host, Item};
use crate::plugins::{MAX_EFFECTS, SavedEffect};
use crate::{Mixer, audio, driver_mix};
use openwave::builtin_dsp::{BandShape, BuiltinEffectConfig, BuiltinKind, EqBand};
use serde_json::{Value, json};

/// strips that take a hardware mic, by driver_mix::CHANNELS index: Mic In, Aux 1, Aux 2
const MIC_STRIPS: [usize; 3] = [0, 7, 8];

const BUILTINS: [&str; 4] = ["gate", "shape", "even", "voice"];

fn kind(id: &str) -> Option<BuiltinKind> {
    match id {
        "gate" => Some(BuiltinKind::Gate),
        "shape" => Some(BuiltinKind::Shape),
        "even" => Some(BuiltinKind::Even),
        _ => None,
    }
}

fn enabled(strip: &Strip, id: &str) -> bool {
    match kind(id) {
        Some(kind) => strip.builtin_dsp.enabled(kind),
        None if id == "voice" => strip.mic.voice_enabled,
        None => find(strip, id).is_some_and(|effect| effect.enabled),
    }
}

fn find<'a>(strip: &'a Strip, id: &str) -> Option<&'a SavedEffect> {
    strip.rack.iter().find(|effect| effect.id.to_string() == id)
}

// the saved order minus what is gone, plus what got in some other way: a builtin some
// other way turned on goes first like it always ran, imported plugins go last
fn order(strip: &Strip) -> Vec<String> {
    let mut order: Vec<String> = Vec::new();
    for id in &strip.mic.order {
        let known = BUILTINS.contains(&id.as_str()) || find(strip, id).is_some();
        if known && !order.contains(id) {
            order.push(id.clone());
        }
    }
    let mut first: Vec<String> = BUILTINS
        .iter()
        .filter(|id| enabled(strip, id) && !order.iter().any(|o| o == *id))
        .map(|id| (*id).to_owned())
        .collect();
    first.append(&mut order);
    for effect in &strip.rack {
        let id = effect.id.to_string();
        if !first.contains(&id) {
            first.push(id);
        }
    }
    first
}

// where the chain host takes over
fn split(strip: &Strip, order: &[String]) -> usize {
    order.iter().position(|id| kind(id).is_none() && enabled(strip, id)).unwrap_or(order.len())
}

fn capture_dsp(strip: &Strip) -> BuiltinEffectConfig {
    let order = order(strip);
    let lead: Vec<_> =
        order[..split(strip, &order)].iter().filter_map(|id| kind(id)).collect();
    let mut config = strip.builtin_dsp.only(&lead);
    let mut full = lead.clone();
    full.extend(BuiltinKind::ALL.into_iter().filter(|kind| !lead.contains(kind)));
    config.order = [full[0], full[1], full[2]];
    config
}

fn host_items(strip: &Strip) -> Vec<Item> {
    let order = order(strip);
    let from = split(strip, &order);
    order
        .iter()
        .enumerate()
        .filter_map(|(index, id)| match kind(id) {
            Some(kind) if index > from => {
                Some(Item::Builtin(kind, strip.builtin_dsp.only(&[kind])))
            }
            Some(_) => None,
            None if id == "voice" => {
                Some(Item::Voice(strip.mic.voice_enabled.then_some(strip.mic.voice_strength)))
            }
            // the ones that are off come along, so turning one back on does not load it again
            None => find(strip, id).cloned().map(Item::Vst),
        })
        .collect()
}

/// one host per hardware mic, effects or not, so the first effect needs no engine restart
pub(crate) fn start_hosts(
    strips: &mut [Strip],
) -> Result<std::collections::HashMap<String, Host>, String> {
    let mut hosts = std::collections::HashMap::new();
    for strip in strips {
        let Some(input) = strip.external_input.clone() else { continue };
        for effect in strip.rack.iter_mut().filter(|effect| effect.id == 0) {
            effect.assign_id();
        }
        hosts.insert(input, Host::start(host_items(strip))?);
    }
    Ok(hosts)
}

// a flat start with handles where a voice usually wants them
fn default_bands() -> Vec<EqBand> {
    let band = |shape, freq_hz, q| EqBand { enabled: true, shape, freq_hz, gain_db: 0.0, q };
    vec![
        band(BandShape::LowCut, 80.0, 0.707),
        band(BandShape::Bell, 250.0, 1.0),
        band(BandShape::Bell, 3000.0, 1.0),
        band(BandShape::HighShelf, 9000.0, 0.707),
    ]
}

fn merge(into: &mut Value, patch: &Value) {
    match (into, patch) {
        (Value::Object(into), Value::Object(patch)) => {
            for (key, value) in patch {
                // only settings that exist, a typo must not vanish into the config
                if let Some(slot) = into.get_mut(key) {
                    merge(slot, value);
                }
            }
        }
        (into, patch) => *into = patch.clone(),
    }
}

fn set_enabled(strip: &mut Strip, id: &str, on: bool) -> Result<(), String> {
    let dsp = &mut strip.builtin_dsp;
    match id {
        "gate" => dsp.noise_gate.enabled = on,
        "shape" => {
            dsp.shape.enabled = on;
            // the old four band eq sits in the same row, off means both
            dsp.eq.enabled &= on;
        }
        "even" => dsp.compressor.enabled = on,
        "voice" => strip.mic.voice_enabled = on,
        _ => {
            strip
                .rack
                .iter_mut()
                .find(|effect| effect.id.to_string() == id)
                .ok_or("That effect is gone")?
                .enabled = on;
        }
    }
    if on {
        dsp.bypass = false;
    }
    Ok(())
}

// everything but the plugin window, which needs the host
fn edit(strip: &mut Strip, body: &Value) -> Result<Option<String>, String> {
    let id = body["effect"].as_str().unwrap_or_default().to_owned();
    let mut order = order(strip);
    let known = order.contains(&id);
    let gone = || "That effect is gone".to_string();
    match body["op"].as_str().unwrap_or_default() {
        "add" => {
            let id = if let Some(path) = body["path"].as_str() {
                if strip.rack.len() >= MAX_EFFECTS {
                    return Err(format!("{MAX_EFFECTS} plugins is the most it takes"));
                }
                let mut effect = SavedEffect::from_path(path.into());
                effect.assign_id();
                let id = effect.id.to_string();
                strip.rack.push(effect);
                id
            } else {
                if !BUILTINS.contains(&id.as_str()) {
                    return Err("Unknown effect".into());
                }
                if id == "shape" && strip.builtin_dsp.shape.bands.is_empty() {
                    strip.builtin_dsp.shape.bands = default_bands();
                }
                set_enabled(strip, &id, true)?;
                id
            };
            if !order.contains(&id) {
                order.push(id.clone());
            }
            strip.mic.order = order;
            return Ok(Some(id));
        }
        "remove" if known => {
            if BUILTINS.contains(&id.as_str()) {
                set_enabled(strip, &id, false)?;
            }
            strip.rack.retain(|effect| effect.id.to_string() != id);
            order.retain(|other| *other != id);
        }
        "enable" if known => {
            set_enabled(strip, &id, body["enabled"].as_bool().ok_or("enabled")?)?;
        }
        // before: the row it goes in front of, none puts it last
        "move" if known => {
            order.retain(|other| *other != id);
            let before = body["before"].as_str().unwrap_or_default();
            let at = order.iter().position(|other| other == before).unwrap_or(order.len());
            order.insert(at, id);
        }
        "rename" if known => {
            let name = body["name"].as_str().unwrap_or_default();
            strip
                .rack
                .iter_mut()
                .find(|effect| effect.id.to_string() == id)
                .ok_or_else(gone)?
                .set_alias(name);
        }
        "set" => {
            let mut value = serde_json::to_value(&strip.builtin_dsp).map_err(|e| e.to_string())?;
            merge(&mut value, &body["dsp"]);
            let dsp: BuiltinEffectConfig =
                serde_json::from_value(value).map_err(|e| format!("bad setting: {e}"))?;
            strip.builtin_dsp = dsp.sanitize();
            if let Some(strength) = body["voice"].as_f64() {
                strip.mic.voice_strength = crate::speech::sanitize_strength(strength as f32);
            }
        }
        "remove" | "enable" | "move" | "rename" => return Err(gone()),
        other => return Err(format!("unknown op {other:?}")),
    }
    // the rack keeps the same order, wave link exports read it from there
    strip.rack.sort_by_key(|effect| order.iter().position(|id| *id == effect.id.to_string()));
    strip.mic.order = order;
    Ok(None)
}

impl Mixer {
    fn mic_host(&self, strip: usize) -> Option<&Host> {
        let input = self.config.strips.get(strip)?.external_input.as_ref()?;
        self.capture_hosts.get(input)
    }

    /// what the capture itself runs for a strip
    pub(crate) fn capture_dsp(&self, strip: usize) -> BuiltinEffectConfig {
        let strip = &self.config.strips[strip];
        let hosted =
            strip.external_input.as_ref().is_some_and(|i| self.capture_hosts.contains_key(i));
        if hosted { capture_dsp(strip) } else { strip.builtin_dsp.clone() }
    }

    pub(crate) fn apply_mic(&self, strip: usize) {
        let _ = self
            .controls
            .send(audio::Control::ChannelBuiltinDsp(strip, self.capture_dsp(strip)));
        if let Some(host) = self.mic_host(strip) {
            host.set(host_items(&self.config.strips[strip]));
        }
    }

    pub(crate) fn mic_effect(&mut self, body: &Value) -> Result<Value, String> {
        if let Some(source) = body["source"].as_str() {
            return self.source_effect(source, body);
        }
        let strip = body["strip"]
            .as_u64()
            .map(|index| index as usize)
            .filter(|index| *index < driver_mix::CHANNELS.len())
            .ok_or("strip")?;
        let host = self.mic_host(strip).ok_or("That mic is not connected to Setsu Mix")?;
        if body["op"] == "window" {
            let id = body["effect"].as_str().and_then(|id| id.parse().ok()).ok_or("effect")?;
            host.open_window(id, self.config.vst_auto_scale);
            return Ok(json!({ "ok": true }));
        }
        let mut next = self.config.strips[strip].clone();
        let added = edit(&mut next, body)?;
        self.config.strips[strip] = next;
        self.apply_mic(strip);
        // a slider sends 16 of these a second, the 10 s save picks those up
        if body["op"] != "set" {
            self.persist_config();
        }
        Ok(json!({ "ok": true, "effect": added }))
    }

    /// record the raw mic, then loop it through the chain. the audio thread answers within a pass
    pub(crate) fn mic_take(&mut self, body: &Value) -> Result<Value, String> {
        use crate::take::{self, Command, State};
        let view = self.controls.take.clone();
        view.keep();
        let command = match body["op"].as_str().unwrap_or_default() {
            "record" => {
                let strip = body["strip"].as_u64().ok_or("strip")? as usize;
                self.mic_host(strip).ok_or("That mic is not connected to Setsu Mix")?;
                Some(Command::Record(strip, take::room(self.sample_rate)))
            }
            "play" => {
                let name = self.config.settings.lock_capture.as_deref();
                let devices = &self.config.virtual_mixer.devices;
                let mix = devices.iter().find(|d| Some(d.spec.name.as_str()) == name);
                Some(Command::Play(mix.map(|d| d.spec.id.clone())))
            }
            "stop" => Some(Command::Stop),
            "dry" => Some(Command::Dry(body["on"].as_bool().ok_or("on")?)),
            // the page is gone
            "clear" => Some(Command::Clear),
            "keep" => None,
            _ => return Err("op".into()),
        };
        if let Some(command) = command {
            view.error.lock().unwrap().clear();
            let (reply, done) = std::sync::mpsc::channel();
            let sent = self.controls.send(audio::Control::Take(command, reply));
            if sent.is_err() || done.recv_timeout(std::time::Duration::from_millis(500)).is_err() {
                return Err("The audio is restarting, try again in a moment.".into());
            }
        }
        if view.state() == State::Empty && body["op"] == "play" {
            return Err("Record something first.".into());
        }
        Ok(json!({ "ok": true, "take": view.json() }))
    }

    /// which is a strip for mics and an id for the other sources
    pub(crate) fn chain_spectrum(&self, which: &Value) -> Option<Vec<f32>> {
        let db = if let Some(id) = which.as_str() {
            let Some(Ok(levels)) = &self.snapshot else { return None };
            levels.virtual_readings.iter().find(|r| r.id.as_ref() == id)?.tap.spectrum()
        } else {
            self.mic_host(which.as_u64()? as usize)?.status.spectrum()
        };
        Some(db.into_iter().map(|db| (db * 10.0).round() / 10.0).collect())
    }

    /// add or remove a hardware mic. captures and their plugin hosts are made at start, so the
    /// caller restarts the engine after this
    pub(crate) fn mic_input(&mut self, body: &Value) -> Result<Value, String> {
        let strip = edit_inputs(&mut self.config, body)?;
        let id = crate::stream_deck::deck_id(driver_mix::CHANNELS[strip]);
        self.persist_config();
        self.finish_autosave();
        Ok(json!({ "ok": true, "restart": true, "id": id }))
    }

    /// settings changed in plugin windows, and new plugins that did not load
    pub(crate) fn sync_mic_effects(&mut self) {
        for index in 0..self.config.strips.len() {
            let Some(host) = self.mic_host(index) else { continue };
            let events: Vec<_> = host.events.try_iter().collect();
            let mut rejected = false;
            for event in events {
                let (id, state) = match event {
                    Event::State(id, state) => (id, Some(state)),
                    Event::Rejected(id) => (id, None),
                };
                let rack = &mut self.config.strips[index].rack;
                let Some(effect) = rack.iter_mut().find(|effect| effect.id == id) else { continue };
                if let Some(state) = state {
                    effect.set_state(state);
                } else {
                    effect.enabled = false;
                    rejected = true;
                }
            }
            if rejected {
                self.apply_mic(index);
            }
        }
    }

    // a source's chain in the shape of a strip, so both are edited by the same code
    fn source_strip(&self, id: &str) -> Strip {
        let mix = self.config.virtual_channel_mix.get(id).cloned().unwrap_or_default();
        let mut strip = crate::config::Settings::default().strips[0].clone();
        strip.builtin_dsp = mix.dsp;
        strip.rack = self.config.virtual_racks.get(id).cloned().unwrap_or_default();
        strip.mic = crate::config::MicChain {
            muted: strip.mic.muted,
            order: mix.order,
            voice_enabled: mix.voice_enabled,
            voice_strength: mix.voice_strength,
        };
        strip.mic.order = grouped(order(&strip));
        strip
    }

    // what runs is not the strip but the source's own dsp and rack (vdev/effects.rs), live either way
    fn source_effect(&mut self, id: &str, body: &Value) -> Result<Value, String> {
        use crate::plugins::RackCommand as Rack;
        let input = openwave::vdev::VirtualDirection::Input;
        if !self
            .config
            .virtual_mixer
            .devices
            .iter()
            .any(|d| d.spec.id == id && d.spec.direction == input)
        {
            return Err("That source is gone".into());
        }
        let effect = body["effect"].as_str().unwrap_or_default();
        let plugin: Option<u64> = effect.parse().ok();
        let op = body["op"].as_str().unwrap_or_default();
        if op == "window" {
            let scale = self.config.vst_auto_scale;
            self.virtual_rack(id, Rack::Edit(plugin.ok_or("effect")?, scale))?;
            return Ok(json!({ "ok": true }));
        }
        let was = self.source_strip(id);
        let mut next = was.clone();
        let added = edit(&mut next, body)?;
        next.mic.order = grouped(next.mic.order);
        if matches!(op, "add" | "enable") && body["enabled"] != false {
            next.builtin_dsp.bypass = false;
        }
        next.builtin_dsp.order = builtin_order(&next.mic.order);
        if next.rack != was.rack {
            self.source_rack(id, op, plugin, &was, &next)?;
            self.config.virtual_racks.insert(id.to_owned(), next.rack);
        }
        crate::edit_virtual_channel(self, id, |mix| {
            mix.dsp = next.builtin_dsp;
            mix.voice_enabled = next.mic.voice_enabled;
            mix.voice_strength = next.mic.voice_strength;
            mix.order = next.mic.order;
        });
        if op != "set" {
            self.persist_config();
        }
        Ok(json!({ "ok": true, "effect": added }))
    }

    fn source_rack(
        &mut self,
        id: &str,
        op: &str,
        plugin: Option<u64>,
        was: &Strip,
        next: &Strip,
    ) -> Result<(), String> {
        use crate::plugins::RackCommand as Rack;
        let row = |id: u64| next.rack.iter().find(|effect| effect.id == id).cloned();
        let failed: Vec<u64> = self
            .virtual_hosts
            .get(id)
            .map(|host| host.unavailable.iter().map(|(effect, _)| effect.id).collect())
            .unwrap_or_default();
        // one that did not load is not in the rack. turning it on is another try
        if let Some(plugin) = plugin.filter(|plugin| failed.contains(plugin) && op != "move") {
            let host = self.virtual_hosts.get_mut(id).ok_or("That source is offline")?;
            let row = row(plugin);
            if op == "remove" || (op == "enable" && row.as_ref().is_some_and(|e| e.enabled)) {
                host.unavailable.retain(|(effect, _)| effect.id != plugin);
            } else if let Some(row) = &row
                && let Some((effect, _)) =
                    host.unavailable.iter_mut().find(|(effect, _)| effect.id == plugin)
            {
                *effect = row.clone();
            }
            return match row.filter(|effect| op == "enable" && effect.enabled) {
                Some(effect) => self.virtual_rack(id, Rack::Add(effect)),
                None => Ok(()),
            };
        }
        match (op, plugin) {
            ("add", _) => {
                let effect = next.rack.last().cloned().ok_or("effect")?;
                self.virtual_rack(id, Rack::Add(effect))
            }
            ("remove", Some(plugin)) => self.virtual_rack(id, Rack::Remove(plugin)),
            ("enable", Some(plugin)) => {
                let on = row(plugin).is_some_and(|effect| effect.enabled);
                self.virtual_rack(id, Rack::SetEnabled(plugin, on))
            }
            ("rename", Some(plugin)) => {
                let name = row(plugin).and_then(|e| e.alias().map(str::to_owned));
                self.virtual_rack(id, Rack::Rename(plugin, name.unwrap_or_default()))
            }
            _ => {
                let loaded = |strip: &Strip| -> Vec<u64> {
                    strip.rack.iter().map(|e| e.id).filter(|id| !failed.contains(id)).collect()
                };
                for plugin in lifts(loaded(was), &loaded(next)) {
                    self.virtual_rack(id, Rack::Move(plugin, -1))?;
                }
                Ok(())
            }
        }
    }

    /// deck model block for the sources that are not mics, by id
    pub(crate) fn source_model(&self) -> Value {
        let mut out = serde_json::Map::new();
        for device in &self.config.virtual_mixer.devices {
            if device.spec.direction != openwave::vdev::VirtualDirection::Input {
                continue;
            }
            let id = &device.spec.id;
            let strip = self.source_strip(id);
            let host = self.virtual_hosts.get(id);
            let effects: Vec<Value> = strip
                .mic
                .order
                .iter()
                .map(|id| {
                    let on = enabled(&strip, id);
                    let Some(effect) = find(&strip, id) else {
                        return json!({ "id": id, "builtin": true, "enabled": on });
                    };
                    let live = host.and_then(|h| h.info.iter().find(|e| e.id == effect.id));
                    let error = host
                        .and_then(|h| h.unavailable.iter().find(|(e, _)| e.id == effect.id))
                        .map_or("", |(_, reason)| reason.as_str());
                    let status = match live {
                        _ if !error.is_empty() => "failed",
                        Some(_) if on => "on",
                        None if on => "loading",
                        _ => "off",
                    };
                    let name = effect.alias().map(str::to_owned);
                    let name = name.or_else(|| live.map(|e| e.name.clone()));
                    json!({
                        "id": id,
                        "name": name.unwrap_or_else(|| effect.label()),
                        "file": effect.file_label(),
                        "enabled": on,
                        "status": status,
                        "error": error,
                    })
                })
                .collect();
            out.insert(
                id.clone(),
                json!({
                    "effects": effects,
                    "dsp": strip.builtin_dsp,
                    "voice": strip.mic.voice_strength,
                }),
            );
        }
        Value::Object(out)
    }

    /// deck model block for the mic page, by strip
    pub(crate) fn mic_model(&self) -> Value {
        let mut out = serde_json::Map::new();
        for (index, strip) in self.config.strips.iter().enumerate() {
            let Some(host) = self.mic_host(index) else { continue };
            let view = host.view.lock().unwrap();
            let effects: Vec<Value> = order(strip)
                .iter()
                .map(|id| {
                    let on = enabled(strip, id);
                    let Some(effect) = find(strip, id) else {
                        return json!({ "id": id, "builtin": true, "enabled": on });
                    };
                    let plugin = view.get(&effect.id);
                    let name = plugin.filter(|p| !p.name.is_empty()).map(|p| p.name.as_str());
                    let name =
                        effect.alias().or(name).map_or_else(|| effect.label(), str::to_owned);
                    json!({
                        "id": id,
                        "name": name,
                        "file": effect.file_label(),
                        "enabled": on,
                        "status": plugin.map_or("off", |p| p.status),
                        "error": plugin.map_or("", |p| p.error.as_str()),
                    })
                })
                .collect();
            out.insert(
                index.to_string(),
                json!({
                    "effects": effects,
                    "dsp": strip.builtin_dsp,
                    "voice": strip.mic.voice_strength,
                    "latencyMs": (host.status.latency_frames() as f64 / 48.0).round(),
                }),
            );
        }
        Value::Object(out)
    }

    /// live numbers next to the peaks: gate, compressor, plugin cpu, dropouts since the start
    pub(crate) fn mic_meters(&self) -> Value {
        let mut out = serde_json::Map::new();
        for (index, strip) in self.config.strips.iter().enumerate() {
            let Some(host) = self.mic_host(index) else { continue };
            let order = order(strip);
            let from = split(strip, &order);
            let hosted = |id: &str| order.iter().skip(from).any(|other| other == id);
            let (open, gate, level, reduction) = host.status.meters();
            let (even, voice) = host.status.levels();
            let capture = match &self.snapshot {
                Some(Ok(levels)) => levels.builtin_meters[index],
                _ => Default::default(),
            };
            let cpu: serde_json::Map<String, Value> = host
                .view
                .lock()
                .unwrap()
                .iter()
                .map(|(id, p)| (id.to_string(), json!((p.cpu * 10.0).round() / 10.0)))
                .collect();
            let round = |db: f32| (db * 10.0).round() / 10.0;
            let in_host = hosted("gate");
            out.insert(
                index.to_string(),
                json!({
                    "gateOpen": if in_host { open } else { capture.gate_open },
                    "gateDb": round(if in_host { gate } else { capture.gate_attenuation_db }),
                    "gateLevel": round(if in_host { level } else { capture.gate_level_db }),
                    "reductionDb": round(if hosted("even") { reduction } else { capture.compressor_gain_reduction_db }),
                    "evenLevel": round(if hosted("even") { even } else { capture.compressor_level_db }),
                    "voice": voice,
                    "dropouts": host.status.misses(),
                    "take": self.controls.take.progress(index),
                    "cpu": cpu,
                }),
            );
        }
        if let Some(Ok(levels)) = &self.snapshot {
            let round = |db: f32| (db * 10.0).round() / 10.0;
            for reading in &levels.virtual_readings {
                let m = reading.dsp_meters;
                out.insert(
                    reading.id.to_string(),
                    json!({
                        "gateOpen": m.gate_open,
                        "gateDb": round(m.gate_attenuation_db),
                        "gateLevel": round(m.gate_level_db),
                        "reductionDb": round(m.compressor_gain_reduction_db),
                        "evenLevel": round(m.compressor_level_db),
                    }),
                );
            }
        }
        Value::Object(out)
    }
}

// a source runs its builtins, then noise removal, then its plugins. the list says the same
fn grouped(mut order: Vec<String>) -> Vec<String> {
    order.sort_by_key(|id| match id.as_str() {
        "voice" => 1,
        id if kind(id).is_some() => 0,
        _ => 2,
    });
    order
}

fn builtin_order(order: &[String]) -> [BuiltinKind; 3] {
    let mut full: Vec<_> = order.iter().filter_map(|id| kind(id)).collect();
    full.extend(BuiltinKind::ALL.into_iter().filter(|kind| !order.iter().any(|id| self::kind(id) == Some(*kind))));
    [full[0], full[1], full[2]]
}

// which rows go up by one, and when, to get from one order to the other
fn lifts(mut from: Vec<u64>, to: &[u64]) -> Vec<u64> {
    let mut out = Vec::new();
    for (index, id) in to.iter().enumerate() {
        let Some(mut at) = from.iter().position(|other| other == id) else { continue };
        while at > index {
            from.swap(at, at - 1);
            at -= 1;
            out.push(*id);
        }
    }
    out
}

pub(crate) fn edit_inputs(config: &mut crate::config::Settings, body: &Value) -> Result<usize, String> {
    let fresh = |index: usize| {
        let mut strip = crate::config::Settings::default().strips[index].clone();
        // in no mix yet, a new mic must not go live on its own
        for level in [&mut strip.monitor, &mut strip.stream] {
            *level = crate::level::Level { muted: true, ..crate::level::Level::new(1.0) };
        }
        strip
    };
    let index = match body["op"].as_str().unwrap_or_default() {
        "add" => {
            let device = body["device"].as_str().unwrap_or_default();
            // the list goes through an env variable split at commas
            if device.is_empty() || device.len() > 200 || device.contains(',') {
                return Err("device".into());
            }
            if config.strips.iter().any(|s| s.external_input.as_deref() == Some(device)) {
                return Err("That mic is already in Setsu Mix".into());
            }
            let index = MIC_STRIPS
                .into_iter()
                .find(|&i| config.strips[i].external_input.is_none())
                .ok_or("Setsu Mix takes three mics, remove one first")?;
            let mut strip = fresh(index);
            strip.external_input = Some(device.into());
            let name = body["name"].as_str().unwrap_or_default().trim();
            strip.alias = (!name.is_empty()).then(|| name.chars().take(120).collect());
            config.strips[index] = strip;
            index
        }
        // another mic into this source, with its effects and volumes as they are. a mic that sits in
        // another source already trades places with this one
        "swap" => {
            let index = body["strip"].as_u64().map(|i| i as usize).ok_or("strip")?;
            let device = body["device"].as_str().filter(|d| !d.is_empty() && d.len() <= 200 && !d.contains(',')).ok_or("device")?;
            let old = config.strips.get(index).filter(|s| s.external_input.is_some()).ok_or("That mic is gone")?;
            let old = (old.external_input.clone(), old.alias.clone());
            let name = body["name"].as_str().unwrap_or_default().trim();
            let mut new = (Some(device.to_owned()), (!name.is_empty()).then(|| name.chars().take(120).collect()));
            if let Some(other) = config.strips.iter_mut().find(|s| s.external_input.as_deref() == Some(device)) {
                new.1 = other.alias.clone();
                (other.external_input, other.alias) = old;
            }
            (config.strips[index].external_input, config.strips[index].alias) = new;
            return Ok(index);
        }
        "remove" => {
            let index = body["strip"].as_u64().map(|i| i as usize).ok_or("strip")?;
            if config.strips.get(index).is_none_or(|s| s.external_input.is_none()) {
                return Err("That mic is gone".into());
            }
            config.strips[index] = fresh(index);
            index
        }
        other => return Err(format!("unknown op {other:?}")),
    };
    // whatever was on this strip before says nothing about the next mic
    let name = driver_mix::CHANNELS[index];
    let id = crate::stream_deck::deck_id(name);
    config.looks.remove(&id);
    config.virtual_mixer.routes.retain(|route| route.input != name && route.input != id);
    Ok(index)
}

/// mics windows has right now, without setsu's own
pub(crate) fn inputs() -> Value {
    match audio::capture_devices() {
        Ok(devices) => {
            let (mic, speaker) = audio::windows_defaults();
            let input = |d: &audio::AudioEndpoint| {
                json!({ "id": d.id, "name": d.label, "isDefault": mic.as_ref() == Some(&d.id) })
            };
            json!({
                "ok": true,
                "inputs": devices.iter().map(input).collect::<Vec<_>>(),
                "max": MIC_STRIPS.len(),
                "speaker": speaker,
            })
        }
        Err(error) => json!({ "error": error.to_string() }),
    }
}

/// every plugin in the usual vst folders. walks the disk, not for the event loop
pub(crate) fn installed() -> Value {
    let plugins: Vec<Value> = crate::plugins::installed()
        .map(|(path, _)| {
            let vst2 = path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("dll"));
            json!({
                "name": path.file_stem().unwrap_or_default().to_string_lossy(),
                "path": path,
                "format": if vst2 { "VST2" } else { "VST3" },
            })
        })
        .collect();
    json!({ "ok": true, "plugins": plugins })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_mic_takes_a_free_strip_and_goes_nowhere_yet() {
        let mut c = crate::config::Settings::default();
        let add = |c: &mut crate::config::Settings, id: &str| {
            edit_inputs(c, &json!({ "op": "add", "device": id, "name": "Desk" }))
        };
        assert_eq!(add(&mut c, "a"), Ok(0));
        assert_eq!(add(&mut c, "b"), Ok(7));
        assert!(add(&mut c, "b").is_err());
        assert_eq!(add(&mut c, "c"), Ok(8));
        assert!(add(&mut c, "d").is_err());
        assert!(c.strips[7].stream.muted && c.strips[7].monitor.muted);
        assert_eq!(c.strips[7].alias.as_deref(), Some("Desk"));
        // two sources trade their mics, and one gets a mic nobody had
        c.strips[7].external_input = Some("other".into());
        let name = c.strips[0].alias.clone();
        let old = c.strips[0].external_input.clone();
        assert_eq!(edit_inputs(&mut c, &json!({ "op": "swap", "strip": 0, "device": "other" })), Ok(0));
        assert_eq!((c.strips[0].external_input.as_deref(), &c.strips[7].external_input), (Some("other"), &old));
        assert_eq!(c.strips[7].alias, name);
        edit_inputs(&mut c, &json!({ "op": "swap", "strip": 7, "device": "cam", "name": "Cam" })).unwrap();
        assert_eq!((c.strips[7].external_input.as_deref(), c.strips[7].alias.as_deref()), (Some("cam"), Some("Cam")));
        assert!(edit_inputs(&mut c, &json!({ "op": "swap", "strip": 1, "device": "cam" })).is_err());
        assert_eq!(edit_inputs(&mut c, &json!({ "op": "remove", "strip": 0 })), Ok(0));
        // the others stay on their own strip
        assert_eq!(audio::capture_list(&c.strips), ",cam,c,,,,,,");
        assert_eq!(add(&mut c, "d"), Ok(0));
    }

    fn strip(plugins: usize) -> Strip {
        let mut strip = crate::config::Settings::default().strips[0].clone();
        for n in 0..plugins {
            let mut effect = SavedEffect::from_path(format!(r"C:\vst\p{n}.vst3").into());
            effect.assign_id();
            strip.rack.push(effect);
        }
        strip
    }

    fn ids(strip: &Strip) -> Vec<String> {
        strip.rack.iter().map(|e| e.id.to_string()).collect()
    }

    fn run(strip: &mut Strip, body: Value) -> Option<String> {
        edit(strip, &body).unwrap()
    }

    #[test]
    fn builtins_before_a_plugin_stay_in_the_capture() {
        let mut s = strip(1);
        let plugin = ids(&s)[0].clone();
        run(&mut s, json!({"op": "add", "effect": "even"}));
        run(&mut s, json!({"op": "add", "effect": "gate"}));
        assert_eq!(order(&s), [plugin.as_str(), "even", "gate"]);
        assert!(!capture_dsp(&s).is_active(), "both are below the plugin");
        assert_eq!(host_items(&s).len(), 3);

        run(&mut s, json!({"op": "move", "effect": "gate", "before": plugin}));
        assert_eq!(order(&s), ["gate", plugin.as_str(), "even"]);
        let dsp = capture_dsp(&s);
        assert!(dsp.noise_gate.enabled && !dsp.compressor.enabled);
        assert_eq!(host_items(&s).len(), 2);

        // no running plugin, no chain, no delay
        run(&mut s, json!({"op": "enable", "effect": plugin, "enabled": false}));
        let dsp = capture_dsp(&s);
        assert!(dsp.noise_gate.enabled && dsp.compressor.enabled);
        assert_eq!(dsp.order[..2], [BuiltinKind::Gate, BuiltinKind::Even]);
        assert!(matches!(&host_items(&s)[..], [Item::Vst(e)] if !e.enabled));
    }

    #[test]
    fn moves_keep_the_rack_in_step_and_removes_clean_up() {
        let mut s = strip(3);
        let before = ids(&s);
        run(&mut s, json!({"op": "move", "effect": before[2], "before": before[0]}));
        assert_eq!(ids(&s), [&*before[2], &*before[0], &*before[1]]);
        run(&mut s, json!({"op": "remove", "effect": before[0]}));
        assert_eq!(order(&s), [&*before[2], &*before[1]]);
        assert!(edit(&mut s, &json!({"op": "enable", "effect": before[0], "enabled": true})).is_err());
        let id = run(&mut s, json!({"op": "add", "path": r"C:\vst\new.vst3"})).unwrap();
        assert_eq!(order(&s).last(), Some(&id));
    }

    #[test]
    fn settings_merge_and_clamp() {
        let mut s = strip(0);
        run(&mut s, json!({"op": "add", "effect": "shape"}));
        assert_eq!(s.builtin_dsp.shape.bands.len(), 4);
        run(&mut s, json!({"op": "set", "dsp": {"noise_gate": {"open_threshold_db": -500.0}, "nonsense": 1}}));
        assert_eq!(s.builtin_dsp.noise_gate.open_threshold_db, -80.0);
        assert_eq!(s.builtin_dsp.shape.bands.len(), 4, "the rest stays");
        let band = json!({"shape": "Bell", "freq_hz": 500.0, "gain_db": 3.0, "q": 1.0});
        run(&mut s, json!({"op": "set", "dsp": {"shape": {"bands": [band]}}}));
        assert_eq!(s.builtin_dsp.shape.bands[0].gain_db, 3.0);
        assert!(edit(&mut s, &json!({"op": "set", "dsp": {"noise_gate": {"hold_ms": "x"}}})).is_err());
    }

    #[test]
    fn a_source_keeps_plugins_below_the_builtins() {
        let mut s = strip(2);
        run(&mut s, json!({"op": "add", "effect": "voice"}));
        run(&mut s, json!({"op": "add", "effect": "even"}));
        run(&mut s, json!({"op": "add", "effect": "gate"}));
        let order = grouped(order(&s));
        let plugins = ids(&s);
        assert_eq!(order, ["even", "gate", "voice", &plugins[0], &plugins[1]]);
        assert_eq!(
            builtin_order(&order),
            [BuiltinKind::Even, BuiltinKind::Gate, BuiltinKind::Shape]
        );
    }

    #[test]
    fn a_moved_plugin_gets_there_one_step_at_a_time() {
        assert_eq!(lifts(vec![1, 2, 3], &[3, 1, 2]), [3, 3]);
        assert_eq!(lifts(vec![1, 2, 3], &[2, 3, 1]), [2, 3]);
        assert!(lifts(vec![1, 2], &[1, 2]).is_empty());
    }

    #[test]
    fn effects_turned_on_elsewhere_show_up() {
        let mut s = strip(1);
        s.builtin_dsp.noise_gate.enabled = true;
        assert_eq!(order(&s), ["gate".to_owned(), ids(&s)[0].clone()]);
    }
}
