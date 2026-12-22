// one mic as a file of its own (.setsumic). back on the mic it came from everything returns. on any
// other mic only the effects do: gain, volumes, name and picture say something about that one mic

use crate::config::{Look, MicChain, Settings, Strip};
use crate::level::Level;
use crate::plugins::{MAX_EFFECTS, SavedEffect, is_plugin, local_path};
use crate::wave_hid::WaveHid;
use crate::{Bus, Mixer, driver_mix};
use openwave::builtin_dsp::BuiltinEffectConfig;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::io::Read;
use std::path::{Path, PathBuf};

const EXT: &str = "setsumic";
const FORMAT: &str = "setsu-mic/1";
// plugin states are most of it
const LIMIT: u64 = 32 * 1024 * 1024;
const BEFORE: &str = "Before mic settings.setsumic";

#[derive(Serialize, Deserialize)]
struct MicFile {
    format: String,
    /// the id windows gives it, and its name for when that changed
    device: String,
    #[serde(default)]
    device_name: String,
    effects: Effects,
    #[serde(default)]
    own: Own,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct Effects {
    rack: Vec<SavedEffect>,
    dsp: BuiltinEffectConfig,
    mic: MicChain,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct Own {
    look: Look,
    // volumes only. a file never mutes a mic or puts it on air
    monitor: Option<f32>,
    stream: Option<f32>,
    sends: Vec<(String, f32)>,
    wave: Option<Wave>,
}

#[derive(Serialize, Deserialize)]
struct Wave {
    model: String,
    gain_db: f32,
    clipguard: bool,
}

// windows numbers a device it sees on another port, "Microphone (3- Arctis Nova Pro Wireless)"
fn plain(name: &str) -> String {
    let Some((front, inner)) = name.split_once('(') else { return name.trim().to_lowercase() };
    let rest = inner.trim_start_matches(|c: char| c.is_ascii_digit());
    let inner = if rest.len() < inner.len() { rest.strip_prefix("- ").unwrap_or(inner) } else { inner };
    format!("{front}({inner}").trim().to_lowercase()
}

impl MicFile {
    fn new(config: &Settings, index: usize, wave: Option<Wave>) -> Result<Self, String> {
        let strip = config.strips.get(index).ok_or("strip")?;
        let name = driver_mix::CHANNELS[index];
        let sends = config.virtual_mixer.routes.iter().filter(|route| route.input == name);
        Ok(Self {
            format: FORMAT.into(),
            device: strip.external_input.clone().ok_or("That mic is gone")?,
            device_name: strip.alias.clone().unwrap_or_default(),
            effects: Effects {
                rack: strip.rack.clone(),
                dsp: strip.builtin_dsp.clone(),
                mic: strip.mic.clone(),
            },
            own: Own {
                look: config
                    .looks
                    .get(&crate::stream_deck::deck_id(name))
                    .cloned()
                    .unwrap_or_default(),
                monitor: Some(strip.monitor.gain),
                stream: Some(strip.stream.gain),
                sends: sends.map(|route| (route.output.clone(), route.level.gain)).collect(),
                wave,
            },
        })
    }

    fn open(path: &Path) -> Result<Self, String> {
        let mut bytes = Vec::new();
        std::fs::File::open(path)
            .and_then(|file| file.take(LIMIT + 1).read_to_end(&mut bytes))
            .map_err(|e| e.to_string())?;
        if bytes.len() as u64 > LIMIT {
            return Err("That file is too big for mic settings".into());
        }
        let file: Self =
            serde_json::from_slice(&bytes).map_err(|_| "That is not a mic settings file")?;
        if file.format != FORMAT {
            return Err("That file is from a newer Setsu Mix".into());
        }
        if file.effects.rack.len() > MAX_EFFECTS {
            return Err("That file has too many effects".into());
        }
        Ok(file)
    }

    fn save(&self, path: &Path) -> Result<(), String> {
        let folder = path.parent().ok_or("path")?;
        let bytes = serde_json::to_vec(self).map_err(|e| e.to_string())?;
        let mut fresh = tempfile::NamedTempFile::new_in(folder).map_err(|e| e.to_string())?;
        std::io::Write::write_all(&mut fresh, &bytes).map_err(|e| e.to_string())?;
        fresh.persist(path).map_err(|e| e.error.to_string())?;
        Ok(())
    }

    fn is_for(&self, strip: &Strip) -> bool {
        let name = strip.alias.as_deref().map(plain).unwrap_or_default();
        strip.external_input.as_deref() == Some(self.device.as_str())
            || (!name.is_empty() && name == plain(&self.device_name))
    }

    /// plugins this pc does not have, they come along and show as failed until they are installed
    fn missing(&self) -> Vec<String> {
        let gone = |e: &&SavedEffect| allowed(e) && !local_path(e.path()).exists();
        self.effects.rack.iter().filter(gone).map(SavedEffect::label).collect()
    }
}

impl Effects {
    /// returns how many plugins were left out
    fn put_on(self, strip: &mut Strip) -> usize {
        let all = self.rack.len();
        let mut rack: Vec<_> = self.rack.into_iter().filter(allowed).collect();
        let mut mic = self.mic;
        for effect in &mut rack {
            // the host keeps a plugin it already runs under an id, with the state it has now
            let old = effect.id.to_string();
            effect.assign_id();
            for id in mic.order.iter_mut().filter(|id| **id == old) {
                *id = effect.id.to_string();
            }
        }
        mic.voice_strength = crate::speech::sanitize_strength(mic.voice_strength);
        let blocked = all - rack.len();
        strip.rack = rack;
        strip.builtin_dsp = self.dsp.sanitize();
        strip.mic = mic;
        blocked
    }
}

// someone else can have made the file. the host checks for the vst folders again before it loads one
fn allowed(effect: &SavedEffect) -> bool {
    let path = local_path(effect.path());
    let raw = path.to_string_lossy();
    path.is_absolute() && !raw.starts_with(r"\\") && !raw.starts_with("//") && is_plugin(&path)
}

/// mic_file {op: save | read | load, strip, path}. read tells what a load would do
pub(crate) fn command(
    mixer: &mut Mixer,
    body: &Value,
    wave: Option<&WaveHid>,
) -> Result<Value, String> {
    let path = PathBuf::from(body["path"].as_str().unwrap_or_default());
    if !path.is_absolute() || !path.extension().is_some_and(|e| e.eq_ignore_ascii_case(EXT)) {
        return Err("Not a mic settings file".into());
    }
    let index = body["strip"].as_u64().ok_or("strip")? as usize;
    // the gain on the mic itself, only strip 0 can be a wave
    let state = wave.filter(|_| index == 0).and_then(WaveHid::state);
    let now = MicFile::new(
        &mixer.config,
        index,
        state.as_ref().map(|s| Wave {
            model: s.name.into(),
            gain_db: s.gain_db,
            clipguard: s.clipguard,
        }),
    )?;
    if body["op"] == "save" {
        now.save(&path)?;
        return Ok(json!({ "ok": true }));
    }
    let file = MicFile::open(&path)?;
    let same = file.is_for(&mixer.config.strips[index]);
    if body["op"] == "read" {
        return Ok(json!({
            "ok": true,
            "same": same,
            "device": file.device_name,
            "missing": file.missing(),
        }));
    }
    if body["op"] != "load" {
        return Err("op".into());
    }
    let before = crate::profiles::directory()?.join(BEFORE);
    now.save(&before)?;
    let MicFile { effects, own, .. } = file;
    let blocked = effects.put_on(&mut mixer.config.strips[index]);
    if same {
        put_own(mixer, index, own, wave.filter(|_| index == 0));
    }
    mixer.apply_mic(index);
    mixer.persist_config();
    Ok(json!({ "ok": true, "same": same, "blocked": blocked, "before": before }))
}

fn put_own(mixer: &mut Mixer, index: usize, own: Own, wave: Option<&WaveHid>) {
    let name = driver_mix::CHANNELS[index];
    let looks = &mut mixer.config.looks;
    let id = crate::stream_deck::deck_id(name);
    if own.look == Look::default() {
        looks.remove(&id);
    } else {
        looks.insert(id, own.look);
    }
    let strip = &mut mixer.config.strips[index];
    let set = |level: &mut Level, gain: Option<f32>| {
        *level = Level { gain: gain.unwrap_or(level.gain), ..*level }.sanitize();
        *level
    };
    let levels = [
        (Bus::Monitor, set(&mut strip.monitor, own.monitor)),
        (Bus::Stream, set(&mut strip.stream, own.stream)),
    ];
    for (bus, level) in levels {
        crate::apply_channel_level(&mixer.controls, &mixer.hardware, bus, index, level);
    }
    for (output, gain) in own.sends {
        // a mix that is gone since has no level
        if let Some(level) = mixer.config.virtual_mixer.custom_level(&output, name) {
            mixer.set_custom_level(&output, name, Level { gain, ..level });
        }
    }
    if let (Some(wave), Some(saved)) = (wave, own.wave)
        && wave.state().is_some_and(|state| state.name == saved.model)
    {
        let _ = wave.set(&json!({ "gainDb": saved.gain_db, "clipguard": saved.clipguard }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mic(device: &str, name: &str) -> Settings {
        let mut settings = Settings::default();
        settings.strips[0].external_input = Some(device.into());
        settings.strips[0].alias = Some(name.into());
        settings
    }

    #[test]
    fn a_new_port_or_id_is_still_the_same_mic() {
        let mine = mic("{a}", "Microphone (3- Arctis Nova Pro Wireless)");
        let file = MicFile::new(&mine, 0, None).unwrap();
        assert!(file.is_for(&mine.strips[0]));
        assert!(file.is_for(&mic("{a}", "renamed in windows").strips[0]));
        assert!(file.is_for(&mic("{b}", "Microphone (Arctis Nova Pro Wireless)").strips[0]));
        assert!(!file.is_for(&mic("{b}", "Mic In (Elgato Wave:XLR)").strips[0]));
        let nameless = MicFile::new(&mic("{c}", ""), 0, None).unwrap();
        assert!(!nameless.is_for(&mic("{d}", "").strips[0]));
        assert_eq!(plain("Mic (4K Cam)"), "mic (4k cam)");
    }

    #[test]
    fn effects_come_back_under_new_ids_in_the_same_order() {
        let mut mine = mic("{a}", "Desk");
        let strip = &mut mine.strips[0];
        for path in [r"C:\vst\one.vst3", r"\\server\share\two.vst3", r"C:\vst\three.vst3"] {
            let mut effect = SavedEffect::from_path(path.into());
            effect.assign_id();
            strip.mic.order.push(effect.id.to_string());
            strip.rack.push(effect);
        }
        strip.mic.order.insert(1, "even".into());
        strip.builtin_dsp.compressor.enabled = true;
        strip.builtin_dsp.compressor.threshold_db = -31.0;
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("desk.setsumic");
        // twice, the save dialog already asked about replacing
        for _ in 0..2 {
            MicFile::new(&mine, 0, None).unwrap().save(&path).unwrap();
        }
        let file = MicFile::open(&path).unwrap();
        assert_eq!(file.missing(), ["one", "three"]);

        let mut other = mic("{b}", "Headset");
        other.strips[0].stream.gain = 0.4;
        let strip = &mut other.strips[0];
        assert_eq!(file.effects.put_on(strip), 1, "a plugin on a network share stays out");
        let ids: Vec<_> = strip.rack.iter().map(|e| e.id.to_string()).collect();
        assert_eq!(strip.rack[0].label(), "one");
        assert_ne!(ids[0], mine.strips[0].rack[0].id.to_string());
        assert_eq!(strip.mic.order[..2], [ids[0].clone(), "even".into()]);
        assert_eq!(strip.mic.order[3], ids[1]);
        assert_eq!(strip.builtin_dsp.compressor.threshold_db, -31.0);
        assert_eq!((strip.stream.gain, strip.alias.as_deref()), (0.4, Some("Headset")));
    }

    #[test]
    fn a_full_backup_is_not_a_mic() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("x.setsumic");
        std::fs::write(&path, r#"{"format":"setsu-mix/1","mixer":{}}"#).unwrap();
        assert!(MicFile::open(&path).is_err());
    }
}
