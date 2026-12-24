use std::collections::HashMap;
use std::fs::File;
use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::driver_mix::{self, Bus, CHANNELS};
use crate::legacy_effects::{KnownPlugins, LegacyEffect};
use crate::level::Level;

const LEGACY_MONITOR: &str = "com.elgato.mix.local";
const LEGACY_STREAM: &str = "com.elgato.mix.stream";
const LEGACY_MIC_FX: &str = "com.elgato.mix.microphoneFX";
const LEGACY_STREAM_ENDPOINT: &str = "PCM_IN_01_V_00_SD2";
const IMPORT_LIMIT: u64 = 32 * 1024 * 1024;
const BACKUP_LIMIT: u64 = 128 * 1024 * 1024;
const BACKUP_FORMAT: &str = "setsu-mix/1";
const OLD_BACKUP_FORMAT: &str = "openwave/1";
pub const BACKUP_EXT: &str = ".setsumix";
const OLD_BACKUP_EXT: &str = ".openwave";
const MAX_APP_ROUTES: usize = 256;

#[derive(Default, Deserialize, Serialize)]
#[serde(transparent)]
pub struct MixerConfig {
    pub(crate) settings: Settings,
    #[serde(skip)]
    pub import_effect_issues: Vec<String>,
    #[serde(skip)]
    pub imported_device: Vec<crate::wave3::Control>,
    #[serde(skip)]
    saved: Option<(PathBuf, Arc<Settings>)>,
}

impl std::ops::Deref for MixerConfig {
    type Target = Settings;

    fn deref(&self) -> &Settings {
        &self.settings
    }
}

impl std::ops::DerefMut for MixerConfig {
    fn deref_mut(&mut self) -> &mut Settings {
        &mut self.settings
    }
}

#[derive(Clone, PartialEq, Deserialize, Serialize)]
pub struct Settings {
    #[serde(default)]
    pub virtual_mixer: crate::vdev_mixer::Config,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub virtual_racks: HashMap<String, Vec<crate::plugins::SavedEffect>>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub virtual_channel_mix: HashMap<String, crate::vdev_mixer::ChannelMix>,
    /// a source's own volume, windows has it on the device. one that is missing is from before eval.28
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub source_volumes: HashMap<String, crate::level::Level>,
    /// the own volumes went into the sliders of the mixes once, since then a source stays at full
    #[serde(default)]
    pub sources_at_full: bool,
    #[serde(default = "default_true")]
    pub restore_virtual_default: bool,
    #[serde(default)]
    pub daily_backups: bool,
    pub strips: [Strip; CHANNELS.len()],
    #[serde(default)]
    pub buffers: crate::audio::Buffers,
    #[serde(default = "default_masters")]
    pub masters: [Level; 2],
    #[serde(default)]
    pub mix_names: [Option<String>; 2],
    #[serde(default)]
    pub monitor_output: Option<String>,
    #[serde(default)]
    pub monitor_fallback: bool,
    #[serde(default)]
    pub monitor_exclusive: bool,
    #[serde(default)]
    pub ultra_low_latency: bool,
    #[serde(default)]
    pub listen: bool,
    #[serde(default)]
    pub audition_stream: bool,
    #[serde(default)]
    pub virtual_outputs: Option<[bool; Bus::ALL.len()]>,
    #[serde(default)]
    pub stream_output: Option<String>,
    #[serde(default, skip_serializing)]
    processed_mic: Option<[bool; Bus::ALL.len()]>,
    #[serde(default, rename = "external_inputs", skip_serializing)]
    aux_inputs: [Option<String>; 2],
    #[serde(default)]
    pub low_cut: bool,
    #[serde(default)]
    pub low_cut_80: bool,
    #[serde(default)]
    pub gain_lock: bool,
    #[serde(default)]
    pub pending_app_routes: Vec<crate::app_routing::SavedRoute>,
    #[serde(default)]
    pub auto_app_routes: Vec<crate::app_routing::SavedRoute>,
    // which source each kind of app goes to on its own, and what that moved so far (auto_apps.rs)
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub auto_apps: Vec<crate::auto_apps::Auto>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub auto_moved: Vec<crate::app_routing::SavedRoute>,
    // virtual device names held as the windows defaults, the OW_LOCK_* env still wins
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lock_playback: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lock_capture: Option<String>,
    // take them back when something changes them. off: they are only set when the devices come up
    #[serde(default = "default_true")]
    pub lock_defaults: bool,
    // the volumes from windows' own mixer moved to our devices (app_volumes.rs)
    #[serde(default)]
    pub app_volumes_carried: bool,
    /// the mixes got the names from eval.28. once, someone may call theirs "Personal Mix" on purpose
    #[serde(default)]
    pub mixes_renamed: bool,
    #[serde(default = "default_sfx_send")]
    pub sfx_send: Level,
    #[serde(default, skip_serializing)]
    mic_effect: Option<crate::plugins::SavedEffect>,
    #[serde(default, skip_serializing)]
    mic_rack: Vec<crate::plugins::SavedEffect>,
    #[serde(default)]
    pub speech_enabled: bool,
    #[serde(default = "default_speech_strength")]
    pub speech_strength: f32,
    #[serde(default = "default_one")]
    pub speech_dereverb: f32,
    #[serde(default = "default_one")]
    pub speech_noise_suppression: f32,
    #[serde(default = "default_true")]
    pub speech_auto_makeup: bool,
    #[serde(default)]
    pub vst_sandbox: bool,
    #[serde(default = "default_true")]
    pub vst_auto_scale: bool,
    #[serde(default)]
    pub selected_device_id: Option<String>,
    #[serde(default)]
    pub stream_deck_enabled: bool,
    #[serde(default)]
    pub ui_light: bool,
    #[serde(default)]
    pub ui_language: String,
    #[serde(default)]
    pub ui_reduce_motion: bool,
    #[serde(default = "default_true")]
    pub ui_hide_on_close: bool,
    #[serde(default)]
    pub keep_kernel_mix_on_quit: bool,
    #[serde(default)]
    pub hidden_channels: [bool; CHANNELS.len()],
    // icon and colour per source or mix, keyed by deck id. setsu and the deck plugin draw from it,
    // kept out of virtual_mixer so a colour change never reapplies the devices
    #[serde(default)]
    pub looks: HashMap<String, Look>,
    // the user's own, on top of the ones in src/renderer/mix/eq.ts
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub eq_presets: Vec<EqPreset>,
    /// deck ids left to right, empty until the user moves one
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub source_order: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub struct EqPreset {
    pub name: String,
    pub bands: Vec<openwave::builtin_dsp::EqBand>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
pub struct Look {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub icon: String,
    // #rrggbb
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub color: String,
    // shown in setsu only, windows keeps the device name (hardware mics)
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub name: String,
    // a source only: one level for all mixes, a change in one sets it in every other
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub linked: bool,
    // a source only: the mixes that move together, with where each slider stood when it was tied (0 to 1)
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub link: std::collections::BTreeMap<String, f32>,
}

fn default_true() -> bool {
    true
}

fn default_one() -> f32 {
    1.0
}

#[derive(Clone, PartialEq, Deserialize, Serialize)]
pub struct Strip {
    pub alias: Option<String>,
    pub monitor: Level,
    pub stream: Level,
    #[serde(default)]
    pub rack: Vec<crate::plugins::SavedEffect>,
    #[serde(default = "default_effects_enabled")]
    pub effects_enabled: [bool; Bus::ALL.len()],
    #[serde(default)]
    pub external_input: Option<String>,
    #[serde(default)]
    pub link_faders: bool,
    #[serde(default)]
    pub builtin_dsp: openwave::builtin_dsp::BuiltinEffectConfig,
    #[serde(default)]
    pub mic: MicChain,
}

/// what setsu's mic page adds to a strip on top of the rack and the builtin dsp
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(default)]
pub struct MicChain {
    /// top to bottom: "gate", "shape", "even", "voice" or a rack effect's id, see mic_effects.rs
    pub order: Vec<String>,
    pub voice_enabled: bool,
    pub voice_strength: f32,
    /// silent in every mix, for mics that have no mute of their own
    pub muted: bool,
}

impl Default for MicChain {
    fn default() -> Self {
        Self { order: Vec::new(), voice_enabled: false, voice_strength: 0.8, muted: false }
    }
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            virtual_mixer: Default::default(),
            virtual_racks: Default::default(),
            virtual_channel_mix: Default::default(),
            source_volumes: Default::default(),
            sources_at_full: false,
            restore_virtual_default: true,
            daily_backups: false,
            strips: std::array::from_fn(|index| Strip {
                alias: None,
                monitor: Level::new(if index == 0 { 0.0 } else { 1.0 }),
                stream: Level::new(1.0),
                rack: Vec::new(),
                effects_enabled: default_effects_enabled(),
                external_input: None,
                link_faders: false,
                builtin_dsp: openwave::builtin_dsp::BuiltinEffectConfig::default(),
                mic: MicChain::default(),
            }),
            buffers: Default::default(),
            masters: default_masters(),
            mix_names: Default::default(),
            monitor_output: None,
            monitor_fallback: false,
            monitor_exclusive: false,
            ultra_low_latency: false,
            listen: false,
            audition_stream: false,
            virtual_outputs: None,
            stream_output: None,
            processed_mic: None,
            aux_inputs: Default::default(),
            low_cut: false,
            low_cut_80: false,
            gain_lock: false,
            pending_app_routes: Vec::new(),
            auto_app_routes: Vec::new(),
            auto_apps: Vec::new(),
            auto_moved: Vec::new(),
            lock_playback: None,
            lock_capture: None,
            lock_defaults: true,
            app_volumes_carried: false,
            mixes_renamed: false,
            sfx_send: default_sfx_send(),
            mic_effect: None,
            mic_rack: Vec::new(),
            speech_enabled: false,
            speech_strength: default_speech_strength(),
            speech_dereverb: default_one(),
            speech_noise_suppression: default_one(),
            speech_auto_makeup: true,
            vst_sandbox: false,
            vst_auto_scale: true,
            selected_device_id: None,
            stream_deck_enabled: false,
            ui_light: false,
            ui_language: String::new(),
            ui_reduce_motion: false,
            ui_hide_on_close: true,
            keep_kernel_mix_on_quit: false,
            hidden_channels: [false; CHANNELS.len()],
            looks: HashMap::new(),
            eq_presets: Vec::new(),
            source_order: Vec::new(),
        }
    }
}

pub fn config_path() -> Option<PathBuf> {
    std::env::var_os("APPDATA").map(|dir| folder(Path::new(&dir)).join("config.json"))
}

// %APPDATA%\OpenWave until eval.13. only the headless engine writes health.jsonl, an upstream
// openwave's own folder has none and is left alone. main/mix/paths.cjs and the deck plugin's
// engine.js pick the folder the same way
fn folder(appdata: &Path) -> PathBuf {
    let new = appdata.join("Setsu Mix").join("engine");
    let old = appdata.join("OpenWave");
    if !new.is_dir() && old.join("health.jsonl").is_file() { old } else { new }
}

/// only while no other engine runs. a folder that will not move stays in use until the next start
pub fn move_old_folder() {
    if let Some(appdata) = std::env::var_os("APPDATA") {
        move_folder(Path::new(&appdata));
    }
}

fn move_folder(appdata: &Path) {
    let old = folder(appdata);
    let new = appdata.join("Setsu Mix").join("engine");
    if old == new || std::fs::create_dir_all(appdata.join("Setsu Mix")).is_err() {
        return;
    }
    // setsu may be reading control.json right now, windows refuses the rename while it does
    let moved = (0..10).any(|_| {
        std::fs::rename(&old, &new).is_ok() || {
            std::thread::sleep(std::time::Duration::from_millis(50));
            false
        }
    });
    if !moved {
        eprintln!("settings stay in {}, it is in use", old.display());
        return;
    }
    for entry in std::fs::read_dir(new.join("Profiles")).into_iter().flatten().flatten() {
        let file = entry.file_name().to_string_lossy().into_owned();
        if let Some(name) = file.strip_suffix(OLD_BACKUP_EXT) {
            let _ = std::fs::rename(entry.path(), entry.path().with_file_name(format!("{name}{BACKUP_EXT}")));
        }
    }
}

pub fn load_persisted() -> MixerConfig {
    config_path().as_deref().and_then(MixerConfig::load).unwrap_or_default()
}

impl MixerConfig {
    pub fn audition(&self) -> Bus {
        if self.audition_stream { Bus::Stream } else { Bus::Monitor }
    }

    pub fn toggle_audition(&mut self) -> Bus {
        self.audition_stream = !self.audition_stream;
        self.audition()
    }

    fn load(path: &Path) -> Option<Self> {
        let settings: Settings = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
        Some(Self {
            saved: Some((path.to_owned(), Arc::new(settings.clone()))),
            settings,
            import_effect_issues: Vec::new(),
            imported_device: Vec::new(),
        })
    }

    pub fn save_if_changed(&mut self, path: &Path) -> std::io::Result<bool> {
        if let Some((file, old)) = &self.saved
            && file == path
            && **old == self.settings
            && path.is_file()
        {
            return Ok(false);
        }
        self.settings.write(path)?;
        self.saved = Some((path.to_owned(), Arc::new(self.settings.clone())));
        Ok(true)
    }
}

pub struct Autosave {
    latest: Option<Arc<Settings>>,
    publish: Box<dyn Fn(Arc<Settings>) -> bool + Send>,
    worker: std::thread::JoinHandle<Option<Arc<Settings>>>,
    path: PathBuf,
}

impl Autosave {
    pub fn start(config: &mut MixerConfig, path: PathBuf) -> std::io::Result<Self> {
        let (publish, pending) = crate::latest::Latest::<Arc<Settings>>::channel();
        let latest = config.saved.take().filter(|(p, _)| p == &path).map(|(_, s)| s);
        let mut saved = latest.clone();
        let file = path.clone();
        let worker = std::thread::Builder::new().name("autosave".into()).spawn(move || {
            while let Some(next) = pending.recv() {
                let unchanged =
                    saved.as_ref().is_some_and(|old| Arc::ptr_eq(old, &next) || old == &next);
                if (unchanged && file.is_file()) || next.write(&file).is_ok() {
                    saved = Some(next);
                }
            }
            saved
        })?;
        Ok(Self { latest, publish: Box::new(publish), worker, path })
    }

    pub fn queue(&mut self, config: &MixerConfig) -> bool {
        let next = self.latest.get_or_insert_with(|| Arc::new(config.settings.clone()));
        if **next != config.settings {
            *next = Arc::new(config.settings.clone());
        }
        (self.publish)(next.clone())
    }

    pub fn finish(self, config: &mut MixerConfig) -> std::io::Result<bool> {
        drop(self.publish);
        config.saved = self.worker.join().ok().flatten().map(|saved| (self.path.clone(), saved));
        config.save_if_changed(&self.path)
    }
}

impl Settings {
    pub fn rename_mix(&mut self, bus: Bus, name: &str) {
        let Some(alias) = self.mix_names.get_mut(bus as usize) else { return };
        let name: String = name.trim().chars().filter(|c| !c.is_control()).take(64).collect();
        *alias = (!name.is_empty() && name != bus.name()).then_some(name);
    }

    fn write(&self, path: &Path) -> std::io::Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let tmp = path.with_extension("json.tmp");
        {
            let mut writer = BufWriter::new(File::create(&tmp)?);
            serde_json::to_writer(&mut writer, self)?;
            writer.flush()?;
        }
        std::fs::rename(tmp, path)
    }

    // only the names we gave them ourselves
    fn rename_old_mixes(&mut self) {
        let taken: Vec<_> = self.virtual_mixer.devices.iter().map(|d| d.spec.name.clone()).collect();
        for device in &mut self.virtual_mixer.devices {
            if device.spec.direction != openwave::vdev::VirtualDirection::Output {
                continue;
            }
            let name = &mut device.spec.name;
            let next = match (device.bus, name.as_str()) {
                (Some(Bus::Monitor), "Personal Mix" | "Headphones Mix" | "Monitor Mix") => crate::starter::MY_MIX,
                (None, "Microphone FX") => crate::starter::MIC_MIX,
                _ => continue,
            };
            if taken.iter().any(|other| other == next) {
                continue;
            }
            if self.lock_capture.as_ref() == Some(name) {
                self.lock_capture = Some(next.into());
            }
            *name = next.into();
        }
    }

    pub fn upgrade(&mut self) {
        for (channel, old) in ["Aux 1", "Aux 2"].into_iter().zip(&mut self.aux_inputs) {
            let strip = &mut self.strips[driver_mix::channel(channel).unwrap()];
            let capture = old.take();
            if strip.external_input.is_none() {
                strip.external_input = capture;
            }
        }
        if let Some(previous) = self.processed_mic.take() {
            self.strips[0].effects_enabled = previous;
        }
        let current = &mut self.strips[0].rack;
        if current.is_empty() {
            *current = std::mem::take(&mut self.mic_rack);
        }
        if current.is_empty()
            && let Some(effect) = self.mic_effect.take()
        {
            current.push(effect);
        }
        for strip in &mut self.strips {
            strip.monitor = strip.monitor.sanitize();
            strip.stream = strip.stream.sanitize();
            strip.builtin_dsp = strip.builtin_dsp.sanitize();
            strip.mic.voice_strength = crate::speech::sanitize_strength(strip.mic.voice_strength);
        }
        for bus in [Bus::Stream, Bus::Monitor] {
            if let Some(name) = self.mix_names[bus as usize].take() {
                self.rename_mix(bus, &name);
            }
        }
        if !std::mem::replace(&mut self.mixes_renamed, true) {
            self.rename_old_mixes();
        }
        for master in &mut self.masters {
            *master = master.sanitize();
        }
        for device in &mut self.virtual_mixer.devices {
            device.master = device.master.map(Level::sanitize);
        }
        for route in &mut self.virtual_mixer.routes {
            route.level = route.level.sanitize();
        }
        for mix in self.virtual_channel_mix.values_mut() {
            mix.levels = mix.levels.map(Level::sanitize);
            mix.dsp = mix.dsp.sanitize();
            mix.voice_strength = if mix.voice_strength.is_finite() {
                mix.voice_strength.clamp(0.0, 1.0)
            } else {
                crate::vdev_mixer::ChannelMix::default().voice_strength
            };
        }
        self.sfx_send = self.sfx_send.sanitize();
        self.speech_strength = if self.speech_strength.is_finite() {
            self.speech_strength.clamp(0.0, 1.0)
        } else {
            default_speech_strength()
        };
        self.speech_dereverb = if self.speech_dereverb.is_finite() {
            self.speech_dereverb.clamp(0.0, 1.0)
        } else {
            default_one()
        };
        self.speech_noise_suppression = if self.speech_noise_suppression.is_finite() {
            self.speech_noise_suppression.clamp(0.0, 1.0)
        } else {
            default_one()
        };
        self.pending_app_routes.truncate(MAX_APP_ROUTES);
        self.auto_app_routes.truncate(MAX_APP_ROUTES);
        self.auto_moved.truncate(MAX_APP_ROUTES);
    }
}

fn default_masters() -> [Level; 2] {
    [Level::new(1.0); 2]
}

fn default_effects_enabled() -> [bool; Bus::ALL.len()] {
    [true; Bus::ALL.len()]
}

fn default_sfx_send() -> Level {
    Level { gain: 1.0, muted: true }
}

fn default_speech_strength() -> f32 {
    0.5
}

pub fn installed_file() -> Result<PathBuf, String> {
    let roaming = std::env::var_os("APPDATA").ok_or("Windows app data is unavailable")?;
    Ok(PathBuf::from(roaming).join(r"Elgato\WaveLink\MixerConfiguration.json"))
}

#[derive(Deserialize, Serialize)]
struct Backup<T> {
    format: String,
    mixer: T,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    wave3: Option<crate::wave3::HardwareSettings>,
}

pub fn save_backup(
    path: &Path,
    config: &MixerConfig,
    wave3: Option<crate::wave3::HardwareSettings>,
) -> Result<(), String> {
    if let Some(settings) = wave3 {
        settings.validate()?;
    }
    let backup = Backup { format: BACKUP_FORMAT.into(), mixer: config, wave3 };
    let parent = path.parent().filter(|dir| !dir.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let mut staging = tempfile::NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
    let bytes = serde_json::to_vec(&backup).map_err(|error| error.to_string())?;
    if bytes.len() as u64 > BACKUP_LIMIT {
        return Err("The backup exceeds 128 MiB".into());
    }
    staging
        .write_all(&bytes)
        .and_then(|()| staging.as_file().sync_all())
        .map_err(|error| error.to_string())?;
    staging.persist_noclobber(path).map_err(|error| error.error.to_string())?;
    Ok(())
}

pub fn open_backup(
    path: &Path,
) -> Result<(MixerConfig, Option<crate::wave3::HardwareSettings>), String> {
    let mut bytes = Vec::new();
    File::open(path)
        .and_then(|file| file.take(BACKUP_LIMIT + 1).read_to_end(&mut bytes))
        .map_err(|error| error.to_string())?;
    if bytes.len() as u64 > BACKUP_LIMIT {
        return Err("The backup exceeds 128 MiB".into());
    }
    let backup: Backup<MixerConfig> =
        serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
    if ![BACKUP_FORMAT, OLD_BACKUP_FORMAT].contains(&backup.format.as_str()) {
        return Err("This Setsu Mix backup uses an unsupported format".into());
    }
    let mut mixer = backup.mixer;
    mixer.upgrade();
    if mixer.strips.iter().any(|strip| strip.rack.len() > crate::plugins::MAX_EFFECTS)
        || mixer.virtual_racks.values().any(|rack| rack.len() > crate::plugins::MAX_EFFECTS)
    {
        return Err("A channel in this backup has too many effects".into());
    }
    mixer.virtual_mixer.validate()?;
    let physical = CHANNELS.into_iter().zip(mixer.settings.strips.iter_mut().map(|s| &mut s.rack));
    let virtual_inputs =
        mixer.settings.virtual_racks.iter_mut().map(|(id, rack)| (id.as_str(), rack));
    for (channel, rack) in physical.chain(virtual_inputs) {
        rack.retain(|effect| {
            let path = crate::plugins::local_path(effect.path());
            let raw = path.to_string_lossy();
            if raw.starts_with(r"\\") || raw.starts_with("//") || !crate::plugins::is_plugin(&path)
            {
                mixer.import_effect_issues.push(format!(
                    "{channel}: Blocked untrusted plugin path in backup: {}",
                    path.display()
                ));
                return false;
            }
            true
        });
    }
    if let Some(settings) = backup.wave3 {
        settings.validate()?;
    }
    Ok((mixer, backup.wave3))
}

pub fn load_wave_link(path: &Path) -> Result<(MixerConfig, usize), String> {
    let mut bytes = Vec::new();
    File::open(path)
        .and_then(|file| file.take(IMPORT_LIMIT + 1).read_to_end(&mut bytes))
        .map_err(|error| format!("Could not read {}: {error}", path.display()))?;
    if bytes.len() as u64 > IMPORT_LIMIT {
        return Err("Wave Link settings exceed 32 MiB".into());
    }
    parse_with_plugins(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes), &KnownPlugins::read())
}

#[derive(Deserialize)]
#[serde(untagged)]
enum LegacyFile {
    Settings {
        configuration: LegacyMixer,
    },
    Backup {
        #[serde(rename = "WaveLinkSettings")]
        mixer: LegacyMixer,
    },
}

#[derive(Deserialize)]
struct LegacyMixer {
    inputs: Vec<LegacyInput>,
    #[serde(default, rename = "bufferSetting")]
    buffers: Option<LegacyBuffers>,
    #[serde(default)]
    outputs: Vec<LegacyOutput>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyBuffers {
    input_buffer: u32,
    output_buffer: u32,
}

#[derive(Deserialize)]
struct LegacyOutput {
    #[serde(rename = "mixerID")]
    mixer_id: String,
    volume: f32,
    muted: bool,
    #[serde(default)]
    identifier: String,
    #[serde(default)]
    name: String,
    #[serde(default, rename = "systemDefaultDevice")]
    system_default_device: bool,
}

impl LegacyOutput {
    fn playback(&self) -> Option<String> {
        if self.identifier == LEGACY_STREAM_ENDPOINT {
            return None;
        }
        if self.system_default_device && self.mixer_id == LEGACY_MONITOR {
            return Some(crate::audio::WINDOWS_DEFAULT.to_owned());
        }
        if self.identifier.starts_with("{0.0.0.") {
            return Some(self.identifier.clone());
        }
        (!self.name.trim().is_empty()).then(|| format!("legacy-name:{}", self.name))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyInput {
    identifier: String,
    user_provided_name: Option<String>,
    #[serde(default)]
    volumes: HashMap<String, f32>,
    #[serde(default, rename = "mutedMixerIDs")]
    muted_mixer_ids: Vec<String>,
    #[serde(default)]
    inputs: Vec<LegacyMicInput>,
    #[serde(default)]
    filter_configurations: Vec<LegacyEffect>,
}

#[derive(Deserialize)]
struct LegacyMicInput {
    #[serde(default)]
    identifier: String,
    #[serde(default, rename = "isDesktopApp")]
    is_desktop_app: bool,
    #[serde(default, rename = "microphoneSettings")]
    microphone_settings: Option<LegacyMicSettings>,
    #[serde(default, rename = "filterConfigurations")]
    filter_configurations: Vec<LegacyEffect>,
    #[serde(default, rename = "defaultFilterConfigurations")]
    default_filter_configurations: Vec<LegacyEffect>,
}

#[derive(Deserialize)]
struct LegacyMicSettings {
    #[serde(default, rename = "Microphone LowCut")]
    low_cut: bool,
    #[serde(default, rename = "Microphone GainLock")]
    gain_lock: bool,
    #[serde(default, rename = "Microphone Gain")]
    gain: Option<f32>,
    #[serde(default, rename = "Microphone Mute")]
    mute: Option<bool>,
    #[serde(default, rename = "Microphone ClipGuard")]
    clipguard: Option<bool>,
    #[serde(default, rename = "Microphone DirectMonitor Volume")]
    monitor_balance: Option<f32>,
    #[serde(default, rename = "Microphone Dial Function")]
    dial: Option<u8>,
    #[serde(default, rename = "Microphone Output Mute")]
    headphone_mute: Option<bool>,
    #[serde(default, rename = "Microphone Output Volume")]
    headphone_volume: Option<f64>,
    #[serde(default, rename = "Microphone Led Flipped")]
    led_flipped: Option<bool>,
}

impl LegacyMicSettings {
    fn controls(&self) -> impl Iterator<Item = crate::wave3::Control> {
        use crate::wave3::{Control, Dial};
        let fraction = |value: &f32| (0.0..=1.0).contains(value);
        [
            self.mute.map(Control::Mute),
            self.clipguard.map(Control::Clipguard),
            self.gain.filter(fraction).map(|gain| Control::Gain(gain * crate::wave3::MAX_GAIN_DB)),
            self.monitor_balance
                .filter(fraction)
                .map(|balance| Control::PcMix(((1.0 - balance) * 100.0).round() as u8)),
            self.dial
                .and_then(|number| Dial::ALL.into_iter().find(|mode| *mode as u8 == number))
                .map(Control::Dial),
            self.headphone_mute.map(Control::HeadphoneMute),
            self.headphone_volume
                .and_then(crate::wave3::legacy_headphone_db)
                .map(Control::Headphones),
            self.led_flipped.map(Control::LedFlipped),
        ]
        .into_iter()
        .flatten()
    }
}

impl LegacyInput {
    fn level(&self, mix: &str) -> Level {
        Level {
            gain: self.volumes.get(mix).copied().unwrap_or(1.0),
            muted: self.muted_mixer_ids.iter().any(|id| id == mix),
        }
        .sanitize()
    }
}

fn parse_with_plugins(
    bytes: &[u8],
    plugins: &KnownPlugins,
) -> Result<(MixerConfig, usize), String> {
    let file: LegacyFile = serde_json::from_slice(bytes)
        .map_err(|error| format!("Could not read Wave Link 2 settings: {error}"))?;
    let (LegacyFile::Settings { configuration: mixer } | LegacyFile::Backup { mixer }) = file;
    let mut config = MixerConfig::default();
    if let Some(buffers) = mixer.buffers {
        config.buffers =
            crate::audio::Buffers::from_millis(buffers.input_buffer, buffers.output_buffer);
    }
    for output in mixer.outputs {
        let bus = match output.mixer_id.as_str() {
            LEGACY_STREAM => {
                config.stream_output = output.playback();
                Bus::Stream
            }
            LEGACY_MONITOR => {
                config.monitor_output = output.playback();
                Bus::Monitor
            }
            _ => continue,
        };
        config.masters[bus as usize] =
            Level { gain: output.volume, muted: output.muted }.sanitize();
    }
    let mut seen = [false; CHANNELS.len()];
    let mut routes = std::collections::BTreeMap::new();
    for input in mixer.inputs {
        let Some(name) = input.identifier.strip_prefix("Wave Link ") else {
            continue;
        };
        let name = if name == "Mic In 1" { "Mic In" } else { name };
        let Some(index) = driver_mix::channel(name) else {
            continue;
        };
        if seen[index] {
            return Err(format!("Wave Link has more than one {name} channel"));
        }
        seen[index] = true;
        if index != 0 {
            for source in &input.inputs {
                let executable = source
                    .identifier
                    .rsplit_once('|')
                    .filter(|(_, suffix)| {
                        !suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_digit())
                    })
                    .map_or(source.identifier.as_str(), |(path, _)| path);
                let path = Path::new(executable);
                if source.is_desktop_app
                    && path.is_absolute()
                    && path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
                {
                    routes
                        .entry(executable.to_lowercase())
                        .and_modify(|saved: &mut Option<crate::app_routing::SavedRoute>| {
                            if saved.as_ref().is_some_and(|route| route.channel != name) {
                                *saved = None;
                            }
                        })
                        .or_insert_with(|| {
                            Some(crate::app_routing::SavedRoute {
                                executable: executable.to_owned(),
                                channel: name.to_owned(),
                            })
                        });
                }
            }
        }
        if name == "Mic In"
            && let Some(settings) =
                input.inputs.iter().find_map(|input| input.microphone_settings.as_ref())
        {
            config.low_cut = settings.low_cut;
            config.gain_lock = settings.gain_lock;
            config.imported_device.extend(settings.controls());
        }
        if name == "Mic In"
            && let Some(speech) = input
                .inputs
                .iter()
                .flat_map(|source| &source.default_filter_configurations)
                .find_map(LegacyEffect::voice_focus)
        {
            match speech {
                Ok((enabled, strength)) => {
                    config.speech_enabled = enabled;
                    config.speech_strength = strength;
                }
                Err(error) => config.import_effect_issues.push(error),
            }
        }
        if name == "SFX"
            && (input.volumes.contains_key(LEGACY_MIC_FX)
                || input.muted_mixer_ids.iter().any(|id| id == LEGACY_MIC_FX))
        {
            config.sfx_send = input.level(LEGACY_MIC_FX);
        }
        let channel_filters = if input.filter_configurations.is_empty() {
            input
                .inputs
                .iter()
                .find(|source| !source.filter_configurations.is_empty())
                .map_or_else(|| [].as_slice(), |source| source.filter_configurations.as_slice())
        } else {
            &input.filter_configurations
        };
        let mut rack = Vec::new();
        if channel_filters.len() > crate::plugins::MAX_EFFECTS {
            config.import_effect_issues.push(format!(
                "{name} has {} effects. Only the first {} can be imported.",
                channel_filters.len(),
                crate::plugins::MAX_EFFECTS,
            ));
        }
        for filter in channel_filters.iter().take(crate::plugins::MAX_EFFECTS) {
            match plugins.restore(filter) {
                Ok(effect) => rack.push(effect),
                Err(error) => config.import_effect_issues.push(error),
            }
        }
        config.strips[index] = Strip {
            monitor: input.level(LEGACY_MONITOR),
            stream: input.level(LEGACY_STREAM),
            alias: input
                .user_provided_name
                .filter(|alias| !alias.trim().is_empty() && alias != name),
            rack,
            effects_enabled: default_effects_enabled(),
            external_input: None,
            link_faders: false,
            builtin_dsp: openwave::builtin_dsp::BuiltinEffectConfig::default(),
            mic: MicChain::default(),
        };
    }
    let count = seen.into_iter().filter(|seen| *seen).count();
    if count == 0 {
        return Err("The file contains no supported Wave Link 2 channels".into());
    }
    config.pending_app_routes = routes.into_values().flatten().collect();
    Ok((config, count))
}

#[cfg(test)]
mod tests {
    use super::{Autosave, KnownPlugins, MixerConfig, driver_mix, parse_with_plugins};

    #[test]
    fn consecutive_output_switches_use_the_last_requested_mix() {
        let mut config = MixerConfig::default();
        for expected in [driver_mix::Bus::Stream, driver_mix::Bus::Monitor] {
            assert_eq!(config.toggle_audition(), expected);
            assert_eq!(config.audition(), expected);
        }
    }

    #[test]
    #[ignore]
    fn autosave_latency() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut config = MixerConfig::default();
        config.strips[0].rack.push(crate::plugins::SavedEffect::from_legacy(
            "test.vst3".into(),
            Some(&vec![42; 1024 * 1024]),
            "test".into(),
            [true; 3],
        ));
        config.save_if_changed(&path).unwrap();
        fn measure(mut run: impl FnMut()) -> (std::time::Duration, std::time::Duration) {
            let mut times = [std::time::Duration::ZERO; 15];
            for time in &mut times {
                let start = std::time::Instant::now();
                run();
                *time = start.elapsed();
            }
            times.sort_unstable();
            (times[7], times[14])
        }
        let synchronous = measure(|| {
            config.listen = !config.listen;
            assert!(config.save_if_changed(&path).unwrap());
        });
        let mut writer = Autosave::start(&mut config, path.clone()).unwrap();
        let queued = measure(|| {
            config.listen = !config.listen;
            assert!(writer.queue(&config));
        });
        let unchanged = measure(|| assert!(writer.queue(&config)));
        assert!(!writer.finish(&mut config).unwrap());
        assert_eq!(std::fs::read(path).unwrap(), serde_json::to_vec(&config).unwrap());
        eprintln!(
            "1 MiB median/max: sync {synchronous:?}, queued {queued:?}, unchanged {unchanged:?}"
        );
    }

    #[test]
    fn autosave_skips_a_reverted_edit_even_with_a_new_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut config = MixerConfig::default();
        config.save_if_changed(&path).unwrap();
        let stamp =
            std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000);
        std::fs::File::options().write(true).open(&path).unwrap().set_modified(stamp).unwrap();
        let mut writer = Autosave::start(&mut config, path.clone()).unwrap();
        writer.latest = None;
        assert!(writer.queue(&config));
        assert!(!writer.finish(&mut config).unwrap());
        assert_eq!(std::fs::metadata(path).unwrap().modified().unwrap(), stamp);
    }

    #[test]
    fn autosave_drains_latest_edit_and_retries_failed_writes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut config = MixerConfig::default();
        let mut writer = Autosave::start(&mut config, path.clone()).unwrap();
        for i in 0..100 {
            config.strips[0].alias = Some(i.to_string());
            assert!(writer.queue(&config));
        }
        assert!(!writer.finish(&mut config).unwrap());
        assert_eq!(std::fs::read(&path).unwrap(), serde_json::to_vec(&config).unwrap());

        let tmp = path.with_extension("json.tmp");
        std::fs::create_dir(&tmp).unwrap();
        let mut writer = Autosave::start(&mut config, path.clone()).unwrap();
        config.listen = !config.listen;
        assert!(writer.queue(&config));
        assert!(writer.finish(&mut config).is_err());
        std::fs::remove_dir(tmp).unwrap();
        let mut writer = Autosave::start(&mut config, path.clone()).unwrap();
        assert!(writer.queue(&config));
        assert!(!writer.finish(&mut config).unwrap());
        assert_eq!(std::fs::read(&path).unwrap(), serde_json::to_vec(&config).unwrap());
    }

    #[test]
    fn autosave_skips_unchanged_settings_and_retries_failed_writes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut config = MixerConfig::default();
        assert!(config.save_if_changed(&path).unwrap());
        let saved = std::fs::read(&path).unwrap();
        assert_eq!(saved, serde_json::to_vec(&config).unwrap());
        assert!(!config.save_if_changed(&path).unwrap());
        let mut config = MixerConfig::load(&path).unwrap();
        config.import_effect_issues.push("temporary warning".into());
        assert!(!config.save_if_changed(&path).unwrap());
        let tmp = path.with_extension("json.tmp");
        std::fs::create_dir(&tmp).unwrap();
        config.listen = true;
        assert!(config.save_if_changed(&path).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), saved);
        std::fs::remove_dir(tmp).unwrap();
        assert!(config.save_if_changed(&path).unwrap());
        let restored: MixerConfig = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert!(restored.listen);
        std::fs::remove_file(&path).unwrap();
        assert!(config.save_if_changed(&path).unwrap());
    }

    #[test]
    fn autosave_tracks_large_plugin_state_and_the_target_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let other = dir.path().join("other.json");
        let mut config = MixerConfig::default();
        let effect = |byte| {
            crate::plugins::SavedEffect::from_legacy(
                "test.vst3".into(),
                Some(&vec![byte; 1024 * 1024]),
                "test".into(),
                [true; 3],
            )
        };
        config.strips[0].rack.push(effect(1));
        assert!(config.save_if_changed(&path).unwrap());
        assert!(!config.save_if_changed(&path).unwrap());
        config.strips[0].rack[0] = effect(2);
        assert!(config.save_if_changed(&path).unwrap());
        std::fs::write(&other, b"{}").unwrap();
        assert!(config.save_if_changed(&other).unwrap());
        assert!(std::fs::read(other).unwrap() == serde_json::to_vec(&config).unwrap());
        assert!(MixerConfig::load(&path).unwrap().strips[0].rack == config.strips[0].rack);
    }

    #[test]
    fn imports_voice_focus_controls_from_the_hardware_input() {
        use base64::{Engine, engine::general_purpose::STANDARD};
        for (active, bypass, enabled) in [(true, 0, true), (false, 0, false), (true, 1, false)] {
            let xml = format!(
                r#"<Parameters><PARAM id="Bypass" value="{bypass}"/><PARAM id="Enhancement" value="0.95"/></Parameters>"#
            );
            let mut state = b"VC2!".to_vec();
            state.extend((xml.len() as u32).to_le_bytes());
            state.extend(xml.as_bytes());
            state.push(0);
            let fixture = serde_json::json!({"WaveLinkSettings": {"inputs": [{
                "identifier": "Wave Link Mic In 1",
                "inputs": [{
                    "defaultFilterConfigurations": [{
                        "pluginDisplayName": "VoiceFocus",
                        "pluginID": "VoiceFocus",
                        "filterConfigID": "VoiceFocus",
                        "filterSettings": STANDARD.encode(state),
                        "activeMixerIDs": if active { vec![super::LEGACY_STREAM, super::LEGACY_MIC_FX] } else { vec![] }
                    }]
                }]
            }]}});
            let bytes = serde_json::to_vec(&fixture).unwrap();
            let (config, _) = parse_with_plugins(&bytes, &KnownPlugins::default()).unwrap();
            assert_eq!(config.speech_enabled, enabled);
            assert_eq!(config.speech_strength, 0.95);
            assert!(config.strips[0].rack.is_empty());
        }
    }

    #[test]
    fn backups_restore_routes_and_preserve_existing_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("mixer.setsumix");
        let mut original = MixerConfig::default();
        let game = driver_mix::channel("Game").unwrap();
        original.strips[game].stream.gain = 0.41;
        let paths: Vec<_> = (1..=10).map(|index| format!("Effect {index}.vst3")).collect();
        original.strips[game].rack =
            paths.iter().map(|path| crate::plugins::SavedEffect::from_path(path.into())).collect();
        original.virtual_outputs = Some([true, false, true]);
        original.monitor_fallback = true;
        super::save_backup(&path, &original, None).unwrap();
        assert!(super::save_backup(&path, &MixerConfig::default(), None).is_err());
        let (restored, hardware) = super::open_backup(&path).unwrap();
        assert!(hardware.is_none());
        assert_eq!(restored.strips[game].stream.gain, 0.41);
        assert_eq!(
            restored.strips[game].rack.iter().map(|effect| effect.file_label()).collect::<Vec<_>>(),
            paths
        );
        assert_eq!(restored.virtual_outputs, Some([true, false, true]));
        assert!(restored.monitor_fallback);
    }

    #[test]
    fn backups_round_trip_hardware_and_reject_invalid_gain() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("wave-three.setsumix");
        let settings = crate::wave3::Settings {
            muted: true,
            clipguard: false,
            gain_db: 12.25,
            headphone_db: -18.5,
            headphones_muted: true,
            pc_mix: 60,
            dial: Some(crate::wave3::Dial::PcMicMix),
            led_flipped: Some(true),
            phantom: None,
            low_impedance: None,
            brightness: None,
            wave_fx: None,
            firmware: Some([1, 2, 2]),
            sample_rate: Some(48_000),
            supported_sample_rates: vec![48_000, 96_000],
            instance_id: String::new(),
            legacy_mic_id: "device-sample".into(),
        };
        let snapshot = crate::wave3::HardwareSettings::from(&settings);
        super::save_backup(&path, &MixerConfig::default(), Some(snapshot)).unwrap();
        let (_, hardware) = super::open_backup(&path).unwrap();
        assert_eq!(hardware, Some(snapshot));
        let mut invalid: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        invalid["wave3"]["headphone_db"] = serde_json::json!(12.0);
        std::fs::write(&path, serde_json::to_vec(&invalid).unwrap()).unwrap();
        assert!(super::open_backup(&path).is_err());
    }

    #[test]
    fn old_mixes_get_the_new_names_once() {
        let output = |name: &str, bus| {
            let mut device = crate::vdev_controller::new_endpoint(name, openwave::vdev::VirtualDirection::Output, bus).unwrap();
            device.spec.id = name.into();
            device
        };
        let mut config = MixerConfig::default();
        config.virtual_mixer.devices = vec![output("Personal Mix", Some(crate::driver_mix::Bus::Monitor)), output("Microphone FX", None), output("TV ONLY", None)];
        config.lock_capture = Some("Microphone FX".into());
        config.upgrade();
        let names = |config: &MixerConfig| config.virtual_mixer.devices.iter().map(|d| (d.spec.id.clone(), d.spec.name.clone())).collect::<Vec<_>>();
        let pair = |a: &str, b: &str| (a.to_string(), b.to_string());
        assert_eq!(names(&config), [pair("Personal Mix", "My Mix"), pair("Microphone FX", "Mic FX"), pair("TV ONLY", "TV ONLY")]);
        assert_eq!(config.lock_capture.as_deref(), Some("Mic FX"));
        config.virtual_mixer.devices[0].spec.name = "Personal Mix".into();
        config.upgrade();
        assert_eq!(config.virtual_mixer.devices[0].spec.name, "Personal Mix");
    }

    #[test]
    fn upgrades_existing_aux_capture_assignments() {
        let mut saved = serde_json::to_value(MixerConfig::default()).unwrap();
        saved["external_inputs"] = serde_json::json!(["old-aux-one", "old-aux-two"]);
        let aux_one = driver_mix::channel("Aux 1").unwrap();
        let aux_two = driver_mix::channel("Aux 2").unwrap();
        saved["strips"][aux_two]["external_input"] = serde_json::json!("current-aux-two");
        let mut loaded: MixerConfig = serde_json::from_value(saved).unwrap();
        loaded.upgrade();
        assert_eq!(loaded.strips[aux_one].external_input.as_deref(), Some("old-aux-one"));
        assert_eq!(loaded.strips[aux_two].external_input.as_deref(), Some("current-aux-two"));
    }

    #[test]
    fn imports_stream_and_monitor_independently_from_a_backup() {
        let (config, count) = parse_with_plugins(
            br#"{
          "WaveLinkSettings":{"bufferSetting":{"inputBuffer":60,"outputBuffer":30},"inputs":[
            {"identifier":"Wave Link Game","userProvidedName":"Games",
             "volumes":{"com.elgato.mix.local":0.4},
             "mutedMixerIDs":["com.elgato.mix.local"],
             "inputs":[{"identifier":"C:\\Games\\game.exe|12345","isDesktopApp":true}]},
            {"identifier":"Wave Link Mic In 1","volumes":{"com.elgato.mix.stream":0.7},
             "inputs":[{"microphoneSettings":{"Microphone LowCut":true,"Microphone GainLock":true,"Microphone Led Flipped":true,"Microphone Output Volume":0.46153846153846156}}]},
            {"identifier":"Wave Link SFX","volumes":{"com.elgato.mix.microphoneFX":0.25}},
            {"identifier":"Unrelated input"}
          ],"outputs":[
            {"mixerID":"com.elgato.mix.stream","volume":0.55,"muted":true,"identifier":"PCM_IN_01_V_00_SD2"},
            {"mixerID":"com.elgato.mix.local","volume":1.0,"muted":false,"systemDefaultDevice":true}
          ]}}
        "#,
            &KnownPlugins::default(),
        )
        .unwrap();
        assert_eq!(count, 3);
        assert_eq!(config.buffers.input, 60);
        assert_eq!(config.buffers.output, 30);
        assert_eq!(config.pending_app_routes.len(), 1);
        assert_eq!(config.pending_app_routes[0].channel, "Game");
        assert_eq!(config.pending_app_routes[0].executable, r"C:\Games\game.exe");
        let game = &config.strips[driver_mix::channel("Game").unwrap()];
        assert_eq!(game.alias.as_deref(), Some("Games"));
        assert_eq!(game.monitor.gain, 0.4);
        assert!(game.monitor.muted);
        assert_eq!(game.stream.effective(), 1.0);
        assert_eq!(config.strips[0].stream.effective(), 0.7);
        assert_eq!(config.masters[0].gain, 0.55);
        assert!(config.masters[0].muted);
        assert!(config.low_cut);
        assert!(config.gain_lock);
        assert!(config.imported_device.iter().any(
            |control| matches!(control, crate::wave3::Control::Headphones(db) if *db == -13.0)
        ));
        assert!(
            config
                .imported_device
                .iter()
                .any(|control| matches!(control, crate::wave3::Control::LedFlipped(true)))
        );
        assert_eq!(config.sfx_send.effective(), 0.25);
        assert!(config.stream_output.is_none());
        assert_eq!(config.monitor_output.as_deref(), Some(crate::audio::WINDOWS_DEFAULT));
    }

    #[test]
    fn defaults_and_sanitizes_builtin_dsp_and_stream_deck_enabled() {
        let mut config = MixerConfig::default();
        assert!(!config.stream_deck_enabled);
        for strip in &config.strips {
            assert_eq!(strip.builtin_dsp, openwave::builtin_dsp::BuiltinEffectConfig::default());
            assert!(!strip.builtin_dsp.is_active());
        }

        let mut raw = serde_json::to_value(&config).unwrap();
        raw.as_object_mut().unwrap().remove("stream_deck_enabled");
        for strip in raw["strips"].as_array_mut().unwrap() {
            strip.as_object_mut().unwrap().remove("builtin_dsp");
        }
        let mut legacy: MixerConfig = serde_json::from_value(raw).unwrap();
        legacy.upgrade();
        assert!(!legacy.stream_deck_enabled);
        assert_eq!(
            legacy.strips[0].builtin_dsp,
            openwave::builtin_dsp::BuiltinEffectConfig::default()
        );

        config.stream_deck_enabled = true;
        config.strips[0].builtin_dsp.eq.enabled = true;
        config.strips[0].builtin_dsp.eq.mid_gain_db = 999.0;
        config.strips[0].builtin_dsp.compressor.enabled = true;
        config.strips[0].builtin_dsp.compressor.ratio = -5.0;
        config.strips[0].builtin_dsp.noise_gate.enabled = true;
        config.strips[0].builtin_dsp.noise_gate.open_threshold_db = f32::NAN;
        config.upgrade();
        assert!(config.strips[0].builtin_dsp.eq.mid_gain_db <= 18.0);
        assert!(config.strips[0].builtin_dsp.compressor.ratio >= 1.0);
        assert!(config.strips[0].builtin_dsp.noise_gate.open_threshold_db.is_finite());

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("dsp.setsumix");
        super::save_backup(&path, &config, None).unwrap();
        let (restored, _) = super::open_backup(&path).unwrap();
        assert!(restored.stream_deck_enabled);
        assert_eq!(restored.strips[0].builtin_dsp, config.strips[0].builtin_dsp);
    }

    #[test]
    fn open_backup_blocks_untrusted_vst_paths_and_sanitizes_floats() {
        let mut config = MixerConfig::default();
        config.strips[0].rack.push(crate::plugins::SavedEffect::from_path(
            std::path::PathBuf::from(r"\\attacker\share\evil.dll"),
        ));
        config.strips[0].rack.push(crate::plugins::SavedEffect::from_path(
            std::path::PathBuf::from(r"C:\Temp\untrusted.vst3"),
        ));
        let virtual_rack = config.strips[0].rack.clone();
        config.virtual_racks.insert("virtual".into(), virtual_rack);
        let mix = config.virtual_channel_mix.entry("virtual".into()).or_default();
        mix.levels = [super::Level::new(1.5), super::Level::new(-1.0)];
        mix.voice_strength = 42.0;
        config.strips[0].monitor.gain = 50.0;
        config.speech_strength = 99.0;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("untrusted.setsumix");
        super::save_backup(&path, &config, None).unwrap();
        let (restored, _) = super::open_backup(&path).unwrap();
        assert_eq!(restored.strips[0].rack.len(), 1);
        assert_eq!(restored.virtual_racks["virtual"], restored.strips[0].rack);
        assert_eq!(restored.import_effect_issues.len(), 2);
        let mix = &restored.virtual_channel_mix["virtual"];
        assert_eq!(mix.levels.map(|l| l.gain), [1.0, 0.0]);
        assert_eq!(mix.voice_strength, 1.0);
        assert!(
            crate::plugins::EffectValidator::default()
                .validate(restored.strips[0].rack[0].path())
                .is_err()
        );
        assert!(restored.strips[0].monitor.gain <= 1.0);
        assert!(restored.speech_strength <= 1.0);
    }
}

#[cfg(test)]
mod folder_tests {
    use super::*;

    #[test]
    fn the_old_folder_moves_once_with_everything_in_it() {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("OpenWave");
        let new = dir.path().join("Setsu Mix").join("engine");
        assert_eq!(folder(dir.path()), new);
        std::fs::create_dir_all(old.join("Profiles")).unwrap();
        std::fs::write(old.join("config.json"), "mine").unwrap();
        // an upstream openwave, not ours
        move_folder(dir.path());
        assert!(old.is_dir() && !new.exists());

        std::fs::write(old.join("health.jsonl"), []).unwrap();
        std::fs::write(old.join("Profiles").join("Profile Work.openwave"), []).unwrap();
        assert_eq!(folder(dir.path()), old);
        move_folder(dir.path());
        assert_eq!(folder(dir.path()), new);
        assert!(!old.exists());
        assert_eq!(std::fs::read_to_string(new.join("config.json")).unwrap(), "mine");
        assert!(new.join("Profiles").join("Profile Work.setsumix").is_file());

        // an older engine started again and made a new one, the moved settings win
        std::fs::create_dir_all(&old).unwrap();
        std::fs::write(old.join("health.jsonl"), []).unwrap();
        move_folder(dir.path());
        assert_eq!(folder(dir.path()), new);
        assert_eq!(std::fs::read_to_string(new.join("config.json")).unwrap(), "mine");
    }

    #[test]
    fn a_backup_from_before_the_rename_still_opens() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("mine.setsumix");
        save_backup(&path, &MixerConfig::default(), None).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains(BACKUP_FORMAT));
        let old = dir.path().join("mine.openwave");
        std::fs::write(&old, text.replace(BACKUP_FORMAT, OLD_BACKUP_FORMAT)).unwrap();
        assert!(open_backup(&path).is_ok() && open_backup(&old).is_ok());
    }
}
