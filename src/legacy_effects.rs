use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use vst_audio::{ClassInfo, PluginFormat};

use crate::driver_mix::Bus;
use crate::plugins::{self, SavedEffect};

const STATE_LIMIT: usize = 1024 * 1024;
pub const VOICE_FOCUS_ID: &str = "VoiceFocus";
const RACK_MIXES: [&str; Bus::ALL.len()] =
    ["com.elgato.mix.stream", "com.elgato.mix.local", "com.elgato.mix.microphoneFX"];
const JUCE_ALPHABET: &[u8; 64] =
    b".ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+";

#[derive(Default, Deserialize)]
pub struct KnownPlugins {
    #[serde(default, rename = "PLUGIN")]
    plugins: Vec<InstalledPlugin>,
}

#[derive(Deserialize)]
struct InstalledPlugin {
    #[serde(rename = "@uid")]
    id: String,
    #[serde(default, rename = "@uniqueId")]
    class_id: String,
    #[serde(rename = "@file")]
    path: PathBuf,
    #[serde(rename = "@format")]
    format: String,
}

impl InstalledPlugin {
    fn is_vst2(&self) -> bool {
        self.format.eq_ignore_ascii_case("VST") || self.format.eq_ignore_ascii_case("VST2")
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyEffect {
    pub plugin_display_name: String,
    #[serde(rename = "pluginID")]
    plugin_id: String,
    #[serde(rename = "filterConfigID")]
    id: String,
    #[serde(default, rename = "activeMixerIDs")]
    active_mixes: Vec<String>,
    #[serde(default)]
    filter_settings: String,
}

impl LegacyEffect {
    pub fn voice_focus(&self) -> Option<Result<(bool, f32), String>> {
        (self.plugin_id == VOICE_FOCUS_ID).then(|| {
            #[derive(Deserialize)]
            #[serde(rename = "Parameters")]
            struct State {
                #[serde(rename = "PARAM")]
                parameters: Vec<Parameter>,
            }
            #[derive(Deserialize)]
            struct Parameter {
                #[serde(rename = "@id")]
                id: String,
                #[serde(rename = "@value")]
                value: f32,
            }
            let invalid = || "Could not read the saved Voice Focus controls".to_owned();
            let bytes = decode_base64(&self.filter_settings)?;
            let state: State = quick_xml::de::from_reader(juce_xml(&bytes).ok_or_else(invalid)?)
                .map_err(|_| invalid())?;
            let get = |id| {
                state
                    .parameters
                    .iter()
                    .find(|parameter| parameter.id == id)
                    .map(|parameter| parameter.value)
                    .filter(|value| (0.0..=1.0).contains(value))
            };
            let strength = get("Enhancement").ok_or_else(invalid)?;
            let bypass = get("Bypass").ok_or_else(invalid)?;
            let active = self.active_mixes.iter().any(|mix| {
                mix == RACK_MIXES[Bus::Stream as usize]
                    || mix == RACK_MIXES[Bus::MicrophoneFx as usize]
            });
            Ok((active && bypass == 0.0, strength))
        })
    }
}

impl KnownPlugins {
    pub fn read() -> Self {
        std::env::var_os("APPDATA")
            .map(|path| PathBuf::from(path).join(r"Elgato\WaveLink\KnownPlugins.cache"))
            .and_then(|path| Self::read_file(&path))
            .unwrap_or_default()
    }

    pub fn paths(&self) -> impl Iterator<Item = &Path> {
        self.plugins.iter().map(|plugin| plugin.path.as_path())
    }

    fn read_file(path: &Path) -> Option<Self> {
        let mut bytes = Vec::new();
        std::fs::File::open(path)
            .ok()?
            .take(STATE_LIMIT as u64 + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() > STATE_LIMIT {
            return None;
        }
        quick_xml::de::from_reader(bytes.as_slice()).ok()
    }

    pub fn restore(&self, effect: &LegacyEffect) -> Result<SavedEffect, String> {
        let cached = self.plugins.iter().find(|plugin| {
            (plugin.id.eq_ignore_ascii_case(&effect.plugin_id)
                || plugin.class_id.eq_ignore_ascii_case(&effect.plugin_id))
                && (plugin.format.eq_ignore_ascii_case("VST3") || plugin.is_vst2())
                && plugin.path.is_absolute()
                && plugin.path.exists()
        });
        let fallback = if cached.is_none() {
            let state = decode_base64(&effect.filter_settings)?;
            let format = match state.get(..4) {
                Some(b"CcnK") => Some(PluginFormat::Vst2),
                Some(b"VC2!") => Some(PluginFormat::Vst3),
                _ => None,
            };
            format.and_then(|format| {
                let id = u32::from_str_radix(&effect.plugin_id, 16).ok()?;
                plugins::find_plugin(id, &effect.plugin_display_name, format)
                    .map(|path| (path, format == PluginFormat::Vst2))
            })
        } else {
            None
        };
        let (path, vst2) = match (cached, fallback) {
            (Some(plugin), _) => (plugin.path.clone(), plugin.is_vst2()),
            (None, Some(plugin)) => plugin,
            (None, None) => return Err(format!("{} is unavailable", effect.plugin_display_name)),
        };
        let state = if effect.filter_settings.is_empty() {
            None
        } else if vst2 {
            let id = u32::from_str_radix(&effect.plugin_id, 16).map_err(|_| {
                format!("Invalid VST2 identifier for {}", effect.plugin_display_name)
            })?;
            let bank = decode_base64(&effect.filter_settings)?;
            Some(decode_vst2_bank(&bank, id)?)
        } else {
            Some(decode_state(&effect.filter_settings)?)
        };
        let mut saved = SavedEffect::from_legacy(
            path,
            state.as_deref(),
            effect.id.clone(),
            RACK_MIXES.map(|mix| effect.active_mixes.iter().any(|enabled| enabled == mix)),
        );
        saved.assign_id();
        Ok(saved)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InputPreset {
    format: u32,
    #[serde(rename = "type")]
    kind: String,
    platform: String,
    filter_configurations: Vec<LegacyEffect>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportedEffect {
    #[serde(rename = "filterConfigID")]
    id: String,
    #[serde(rename = "pluginID")]
    plugin_id: String,
    #[serde(rename = "activeMixerIDs")]
    active_mixes: Vec<&'static str>,
    plugin_display_name: String,
    plugin_original_name: String,
    plugin_vendor: String,
    plugin_category: String,
    #[serde(rename = "pluginURL")]
    plugin_url: &'static str,
    filter_settings: String,
}

impl ExportedEffect {
    pub fn new(
        id: u32,
        class: &ClassInfo,
        settings: &[u8],
        active: [bool; Bus::ALL.len()],
        legacy_id: Option<&str>,
    ) -> Result<Self, String> {
        let legacy_id = legacy_id.filter(|key| {
            key.len() == 36
                && key.bytes().enumerate().all(|(index, byte)| {
                    if matches!(index, 8 | 13 | 18 | 23) {
                        byte == b'-'
                    } else {
                        byte.is_ascii_hexdigit()
                    }
                })
        });
        Ok(Self {
            id: match legacy_id {
                Some(key) => key.to_ascii_uppercase(),
                None => new_filter_id()?,
            },
            plugin_id: format!("{id:x}"),
            active_mixes: RACK_MIXES
                .into_iter()
                .zip(active)
                .filter_map(|(mix, enabled)| enabled.then_some(mix))
                .collect(),
            plugin_display_name: class.name.clone(),
            plugin_original_name: class.name.clone(),
            plugin_vendor: class.vendor.clone(),
            plugin_category: class.category.clone(),
            plugin_url: "",
            filter_settings: STANDARD.encode(settings),
        })
    }
}

fn new_filter_id() -> Result<String, String> {
    windows::core::GUID::new().map(|key| format!("{key:?}")).map_err(|error| error.to_string())
}

pub fn write_rack_preset(path: &Path, mut effects: Vec<ExportedEffect>) -> Result<(), String> {
    if effects.is_empty() {
        return Err("Add an effect before exporting the rack".into());
    }
    let mut ids = std::collections::HashSet::with_capacity(effects.len());
    for effect in &mut effects {
        while !ids.insert(effect.id.clone()) {
            effect.id = new_filter_id()?;
        }
    }
    let parent = path.parent().filter(|dir| !dir.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let mut temporary =
        tempfile::NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
    let preset = serde_json::json!([{
        "format": 1,
        "appVersion": "2.0.0.0",
        "platform": "Windows",
        "type": "InputConfiguration",
        "filterConfigurations": effects,
    }]);
    serde_json::to_writer_pretty(&mut temporary, &preset).map_err(|error| error.to_string())?;
    temporary
        .flush()
        .and_then(|()| temporary.as_file().sync_all())
        .map_err(|error| error.to_string())?;
    temporary.persist_noclobber(path).map_err(|error| error.error.to_string())?;
    Ok(())
}

pub fn load_rack_preset(path: &Path) -> Result<Vec<SavedEffect>, String> {
    const LIMIT: u64 = 32 * 1024 * 1024;
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| file.take(LIMIT + 1).read_to_end(&mut bytes))
        .map_err(|error| error.to_string())?;
    if bytes.len() as u64 > LIMIT {
        return Err("The Wave Link effect preset exceeds 32 MiB".into());
    }
    let presets: Vec<InputPreset> =
        serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))
            .map_err(|error| format!("Could not read the Wave Link effect preset: {error}"))?;
    let preset = presets
        .into_iter()
        .find(|entry| {
            entry.platform.eq_ignore_ascii_case("Windows") && entry.kind == "InputConfiguration"
        })
        .ok_or("The preset has no Windows effect rack")?;
    if preset.format != 1 {
        return Err("The Wave Link effect preset uses an unsupported format".into());
    }
    if !(1..=plugins::MAX_EFFECTS).contains(&preset.filter_configurations.len()) {
        return Err("A Wave Link effect preset must contain between one and ten effects".into());
    }
    let plugins = KnownPlugins::read();
    preset.filter_configurations.iter().map(|filter| plugins.restore(filter)).collect()
}

#[derive(Deserialize)]
#[serde(rename = "VST3PluginState")]
struct JuceState {
    #[serde(rename = "IComponent")]
    component: String,
    #[serde(default, rename = "IEditController")]
    controller: Option<String>,
}

pub fn decode_state(encoded: &str) -> Result<Vec<u8>, String> {
    let invalid = || "Invalid Wave Link VST3 state".to_owned();
    let bytes = decode_base64(encoded)?;
    let xml = juce_xml(&bytes).ok_or_else(invalid)?;
    let state: JuceState = quick_xml::de::from_reader(xml).map_err(|_| invalid())?;
    let component = decode_memory_block(&state.component).ok_or_else(invalid)?;
    let controller = match state.controller {
        Some(state) => decode_memory_block(&state).ok_or_else(invalid)?,
        None => Vec::new(),
    };
    vst_audio::state::encode(&component, &controller).map_err(|error| error.to_string())
}

fn juce_xml(bytes: &[u8]) -> Option<&[u8]> {
    if bytes.get(..4) != Some(b"VC2!") || bytes.len() > STATE_LIMIT {
        return None;
    }
    let length = u32::from_le_bytes(bytes.get(4..8)?.try_into().ok()?) as usize;
    bytes.get(8..)?.get(..length)
}

pub(crate) fn vst3_id(class: [u8; 16]) -> u32 {
    class
        .into_iter()
        .fold(0u32, |hash, byte| hash.wrapping_mul(31).wrapping_add(byte as i8 as i32 as u32))
}

pub(crate) fn vst3_normalized_id(mut class: [u8; 16]) -> u32 {
    class[..4].reverse();
    class[4..6].reverse();
    class[6..8].reverse();
    class
        .as_chunks::<4>()
        .0
        .iter()
        .fold(0u32, |hash, part| hash.wrapping_mul(31).wrapping_add(u32::from_be_bytes(*part)))
}

pub(crate) fn encode_vst3_state(state: &[u8]) -> Result<Vec<u8>, String> {
    let (component, controller) =
        vst_audio::state::decode(state).map_err(|error| error.to_string())?;
    let component = encode_memory_block(component);
    let controller = encode_memory_block(controller);
    let xml = format!(
        "<VST3PluginState><IComponent>{component}</IComponent><IEditController>{controller}</IEditController></VST3PluginState>"
    );
    if xml.len() + 9 > STATE_LIMIT {
        return Err("The converted VST3 state exceeds 1 MiB".into());
    }
    let mut bytes = b"VC2!".to_vec();
    bytes.extend((xml.len() as u32).to_le_bytes());
    bytes.extend(xml.into_bytes());
    bytes.push(0);
    Ok(bytes)
}

fn encode_memory_block(bytes: &[u8]) -> String {
    let mut encoded = format!("{}.", bytes.len());
    let mut value = 0u16;
    let mut bits = 0;
    for &byte in bytes {
        value |= u16::from(byte) << bits;
        bits += 8;
        while bits >= 6 {
            encoded.push(JUCE_ALPHABET[(value & 63) as usize] as char);
            value >>= 6;
            bits -= 6;
        }
    }
    if bits > 0 {
        encoded.push(JUCE_ALPHABET[value as usize] as char);
    }
    encoded
}

fn decode_base64(encoded: &str) -> Result<Vec<u8>, String> {
    if encoded.len() > STATE_LIMIT.div_ceil(3) * 4 {
        return Err("Wave Link VST state exceeds 1 MiB".into());
    }
    let bytes = STANDARD.decode(encoded).map_err(|_| "Invalid Wave Link VST state".to_owned())?;
    if bytes.len() > STATE_LIMIT {
        return Err("Wave Link VST state exceeds 1 MiB".into());
    }
    Ok(bytes)
}

pub(crate) fn decode_vst2_bank(bank: &[u8], id: u32) -> Result<Vec<u8>, String> {
    if bank.get(..4) != Some(b"CcnK") {
        return Err("Invalid Wave Link VST2 state header".into());
    }
    if bank.get(16..20) != Some(&id.to_be_bytes()) {
        return Err("The VST2 bank belongs to a different plugin".into());
    }
    match bank.get(8..12) {
        Some(b"FxBk") if bank.get(12..16) != Some(&1u32.to_be_bytes()) => {
            return Err("Unsupported VST2 parameter bank version".into());
        }
        Some(b"FxBk") if bank.len() <= STATE_LIMIT - 12 => {
            let mut state = b"OWFXB\0\x01\0".to_vec();
            state.extend((-1i32).to_le_bytes());
            state.extend(bank);
            return Ok(state);
        }
        Some(b"FBCh") => {}
        Some(b"FxBk") => return Err("The converted VST2 bank exceeds 1 MiB".into()),
        _ => return Err("Unsupported Wave Link VST2 bank format".into()),
    }
    let size = bank
        .get(156..160)
        .and_then(|bytes| bytes.try_into().ok())
        .map(u32::from_be_bytes)
        .ok_or("Truncated VST2 bank header")? as usize;
    bank.get(160..)
        .and_then(|chunk| chunk.get(..size))
        .map(<[u8]>::to_vec)
        .ok_or("Truncated VST2 bank state".into())
}

fn decode_memory_block(encoded: &str) -> Option<Vec<u8>> {
    let (length, encoded) = encoded.split_once('.')?;
    let length: usize = length.parse().ok()?;
    if length > STATE_LIMIT || encoded.len() != (length * 8).div_ceil(6) {
        return None;
    }
    let mut buffer = Vec::with_capacity(length);
    let mut value = 0u16;
    let mut bits = 0;
    for character in encoded.bytes() {
        let index = JUCE_ALPHABET.iter().position(|&entry| entry == character)?;
        value |= (index as u16) << bits;
        bits += 6;
        if bits >= 8 {
            buffer.push(value as u8);
            value >>= 8;
            bits -= 8;
        }
    }
    (buffer.len() == length && value == 0).then_some(buffer)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_juce_blocks_from_wave_link_effect_state() {
        assert_eq!(decode_memory_block("3.gI1X").unwrap(), b"abc");
        assert!(decode_memory_block("40000000.gI1X").is_none());
        let xml = b"<VST3PluginState><IComponent>3.gI1X</IComponent></VST3PluginState>";
        let mut envelope = b"VC2!".to_vec();
        envelope.extend((xml.len() as u32).to_le_bytes());
        envelope.extend(xml);
        let bytes = decode_state(&STANDARD.encode(envelope)).unwrap();
        assert_eq!(vst_audio::state::decode(&bytes).unwrap(), (b"abc".as_slice(), b"".as_slice()));
        let state = vst_audio::state::encode(b"processor", b"controller").unwrap();
        let file = encode_vst3_state(&state).unwrap();
        assert_eq!(decode_state(&STANDARD.encode(file)).unwrap(), state);
    }

    #[test]
    fn reads_chunk_based_vst2_banks_with_matching_plugin_id() {
        let id = u32::from_be_bytes(*b"Test");
        let mut bytes = vec![0; 160];
        bytes[..4].copy_from_slice(b"CcnK");
        bytes[8..12].copy_from_slice(b"FBCh");
        bytes[16..20].copy_from_slice(&id.to_be_bytes());
        bytes[156..160].copy_from_slice(&3u32.to_be_bytes());
        bytes.extend(b"abc");
        assert_eq!(decode_vst2_bank(&bytes, id).unwrap(), b"abc");
        assert!(decode_vst2_bank(&bytes, 0).is_err());
        assert!(decode_vst2_bank(&bytes[..162], id).is_err());
    }
}
