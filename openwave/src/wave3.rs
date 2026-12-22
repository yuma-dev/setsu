mod hardware;
mod wave_fx;
use crate::latest::Latest;
use std::cell::Cell;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread;
use std::time::{Duration, Instant};
pub use wave_fx::{Dsp, DspChange};

use crate::asio::MicSession;
use crate::driver_mix::{Bus, CHANNELS, DriverMix};
use crate::legacy_effects;
use crate::level::Level;
use crate::plugins::{EffectInfo, EffectValidator, MAX_EFFECTS, RackCommand, SavedEffect};
use libloading::os::windows::{
    LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32, Library,
};
use windows::Win32::System::Registry::{
    HKEY_LOCAL_MACHINE, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ, RegGetValueW,
};
use windows::core::w;

const API_MAJOR_VERSION: u32 = 5;
const API_MIN_MINOR_VERSION: u32 = 12;
const WAVE_ASIO_INPROC_KEY: windows::core::PCWSTR =
    w!("SOFTWARE\\Classes\\CLSID\\{DF97FA2F-F5C8-4F45-BC38-D4316CB5C5DC}\\InprocServer32");
const DRIVER_API_DLL: &str = "ElgatoUsbAudioapi_x64.dll";
const SETTINGS_POLL_INTERVAL: Duration = Duration::from_millis(250);
const SETTINGS_RETRY_INTERVAL: Duration = Duration::from_secs(1);
const DEVICE_CHANGE_POLL_INTERVAL: Duration = Duration::from_millis(200);
const MAX_MIX_EDITS_PER_BATCH: usize = 128;
const LED_DIRECTION_MIN_FIRMWARE: [u8; 3] = [1, 1, 0];

const CONFIG_BYTES: usize = 16;
const CONFIG_ENTITY: u8 = 0x33;
const READ_CONFIG: u8 = 0x85;
const WRITE_CONFIG: u8 = 0x05;
const GAIN_BYTES: std::ops::Range<usize> = 0..2;
const MUTE_BYTE: usize = 4;
const CLIPGUARD_BYTE: usize = 5;
const HEADPHONE_DB_BYTES: std::ops::Range<usize> = 7..9;
const HEADPHONE_MUTE_BYTE: usize = 9;
const PC_MIX_BYTES: std::ops::Range<usize> = 10..12;
const DIAL_BYTE: usize = 12;
const LED_DIRECTION_BYTE: usize = 14;

pub const MAX_GAIN_DB: f32 = 40.0;
pub const MIN_HEADPHONE_DB: f32 = -128.0;
pub const FIXED_POINT_SCALE: f32 = 256.0;

const HEADPHONE_CURVE: [i16; 14] =
    [-32768, -13824, -8704, -6528, -5248, -4224, -3328, -2688, -2048, -1536, -1152, -768, -384, 0];

pub fn legacy_headphone_db(volume: f64) -> Option<f32> {
    if !(0.0..=1.0).contains(&volume) {
        return None;
    }
    let position = volume * (HEADPHONE_CURVE.len() - 1) as f64;
    let index = position.floor() as usize;
    let lower = f64::from(HEADPHONE_CURVE[index]);
    let upper = f64::from(*HEADPHONE_CURVE.get(index + 1).unwrap_or(&HEADPHONE_CURVE[index]));
    let raw = lower + (upper - lower) * position.fract();
    let rounded = raw.round();
    let quantized = if (raw - rounded).abs() <= 1e-8 { rounded } else { raw.trunc() };
    Some(quantized as f32 / FIXED_POINT_SCALE)
}

pub fn legacy_headphone_volume(raw: i16) -> f64 {
    let index = HEADPHONE_CURVE.partition_point(|&point| point < raw);
    if index == 0 {
        return 0.0;
    }
    if index == HEADPHONE_CURVE.len() {
        return 1.0;
    }
    let upper = i32::from(HEADPHONE_CURVE[index]);
    let lower = i32::from(HEADPHONE_CURVE[index - 1]);
    let fraction = f64::from(i32::from(raw) - lower) / f64::from(upper - lower);
    (index as f64 - 1.0 + fraction) / (HEADPHONE_CURVE.len() - 1) as f64
}

type OpenDevice = unsafe extern "system" fn(u32, *mut u32) -> u32;
type CloseDevice = unsafe extern "system" fn(u32) -> u32;
type InstanceId = unsafe extern "system" fn(u32, *mut u16, u32) -> u32;
type Transfer = unsafe extern "system" fn(u32, u8, u8, u8, u8, *mut u8, u32, *mut u32, u32) -> u32;
type DspProperty = unsafe extern "system" fn(u32, *mut u8, u32) -> u32;
type GetSampleRate = unsafe extern "system" fn(u32, *mut u32) -> u32;
type GetSupportedSampleRates = unsafe extern "system" fn(u32, u32, *mut u32, *mut u32) -> u32;

#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize, serde::Deserialize)]
pub enum DeviceModel {
    Wave3Mk1,
    Wave1,
    WaveXlr,
    WaveNeo,
    XlrDock,
    Wave3Mk2,
    WaveXlrMk2,
    XlrDockMk2,
    WaveXlrPro,
    VirtualAudio,
    OtherElgato(u16),
}

impl DeviceModel {
    pub fn from_pid(pid: u16) -> Option<Self> {
        match pid {
            0x006F | 0x0071 | 0x007E | 0x00A7 => None,
            0x0070 => Some(Self::Wave3Mk1),
            0x006E => Some(Self::Wave1),
            0x007D => Some(Self::WaveXlr),
            0x0098 => Some(Self::WaveNeo),
            0x00A6 => Some(Self::XlrDock),
            0x0096 => Some(Self::VirtualAudio),
            0x00CA => Some(Self::Wave3Mk2),
            0x00B6 => Some(Self::WaveXlrMk2),
            0x00C7 => Some(Self::XlrDockMk2),
            0x00B4 => Some(Self::WaveXlrPro),
            other => Some(Self::OtherElgato(other)),
        }
    }

    pub fn from_instance_id(instance_id: &str) -> Option<Self> {
        let upper = instance_id.to_ascii_uppercase();
        let after_pid = upper
            .strip_prefix(r"USB\VID_0FD9&PID_")
            .or_else(|| upper.split_once(r"\VID_0FD9&PID_").map(|(_, rest)| rest))?;
        let hex = after_pid.get(..4)?;
        let pid = u16::from_str_radix(hex, 16).ok()?;
        Self::from_pid(pid)
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::Wave3Mk1 => "Elgato Wave:3",
            Self::Wave1 => "Elgato Wave:1",
            Self::WaveXlr => "Elgato Wave:XLR",
            Self::WaveNeo => "Elgato Wave Neo",
            Self::XlrDock => "Elgato XLR Dock",
            Self::Wave3Mk2 => "Elgato Wave:3 MK.2",
            Self::WaveXlrMk2 => "Elgato Wave XLR MK.2",
            Self::XlrDockMk2 => "Elgato XLR Dock MK.2",
            Self::WaveXlrPro => "Elgato Wave XLR Pro",
            Self::VirtualAudio => "Elgato Virtual Audio",
            Self::OtherElgato(_) => "Elgato Wave",
        }
    }

    pub fn supports_wave3_uac_controls(self) -> bool {
        matches!(self, Self::Wave3Mk1)
    }

    pub fn is_wave_fx(self) -> bool {
        matches!(self, Self::Wave3Mk2 | Self::WaveXlrMk2 | Self::XlrDockMk2 | Self::WaveXlrPro)
    }

    pub fn supports_firmware(self) -> bool {
        crate::wave3_firmware::supported(self)
    }

    pub(crate) fn selection_priority(self) -> u8 {
        match self {
            Self::Wave3Mk1 => 0,
            Self::Wave1
            | Self::WaveXlr
            | Self::WaveNeo
            | Self::XlrDock
            | Self::Wave3Mk2
            | Self::WaveXlrMk2
            | Self::XlrDockMk2
            | Self::WaveXlrPro => 1,
            Self::OtherElgato(_) => 2,
            Self::VirtualAudio => 3,
        }
    }
}

impl std::fmt::Display for DeviceModel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match *self {
            Self::OtherElgato(pid) => write!(f, "Elgato Wave (PID {:04X})", pid),
            other => f.write_str(other.display_name()),
        }
    }
}

#[derive(Debug)]
pub struct Settings {
    pub muted: bool,
    pub clipguard: bool,
    pub gain_db: f32,
    pub headphone_db: f32,
    pub headphones_muted: bool,
    pub pc_mix: u8,
    pub dial: Option<Dial>,
    pub led_flipped: Option<bool>,
    pub phantom: Option<bool>,
    pub low_impedance: Option<bool>,
    pub brightness: Option<u8>,
    pub wave_fx: Option<Dsp>,
    pub firmware: Option<[u8; 3]>,
    pub sample_rate: Option<u32>,
    pub supported_sample_rates: Vec<u32>,
    pub instance_id: String,
    pub legacy_mic_id: String,
}

impl Settings {
    pub fn model(&self) -> DeviceModel {
        DeviceModel::from_instance_id(&self.instance_id).unwrap_or(DeviceModel::Wave3Mk1)
    }

    pub fn supports_wave3_uac_controls(&self) -> bool {
        self.model().supports_wave3_uac_controls()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct HardwareSettings {
    muted: bool,
    clipguard: bool,
    gain_db: f32,
    headphone_db: f32,
    headphones_muted: bool,
    pc_mix: u8,
    dial: Option<Dial>,
    led_flipped: Option<bool>,
}

impl From<&Settings> for HardwareSettings {
    fn from(settings: &Settings) -> Self {
        Self {
            muted: settings.muted,
            clipguard: settings.clipguard,
            gain_db: settings.gain_db,
            headphone_db: settings.headphone_db,
            headphones_muted: settings.headphones_muted,
            pc_mix: settings.pc_mix,
            dial: settings.dial,
            led_flipped: settings.led_flipped,
        }
    }
}

impl HardwareSettings {
    pub fn validate(self) -> Result<(), String> {
        if !(0.0..=MAX_GAIN_DB).contains(&self.gain_db)
            || !(MIN_HEADPHONE_DB..=0.0).contains(&self.headphone_db)
        {
            return Err("The backup contains an invalid Wave:3 hardware gain".into());
        }
        Ok(())
    }

    fn controls(self) -> impl Iterator<Item = Control> {
        [
            Some(Control::Mute(self.muted)),
            Some(Control::Clipguard(self.clipguard)),
            Some(Control::Gain(self.gain_db)),
            Some(Control::Headphones(self.headphone_db)),
            Some(Control::HeadphoneMute(self.headphones_muted)),
            Some(Control::PcMix(self.pc_mix)),
            self.dial.map(Control::Dial),
            self.led_flipped.map(Control::LedFlipped),
        ]
        .into_iter()
        .flatten()
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
#[repr(u8)]
pub enum Dial {
    MicGain = 1,
    Headphones = 2,
    PcMicMix = 3,
}

impl Dial {
    pub const ALL: [Self; 3] = [Self::MicGain, Self::Headphones, Self::PcMicMix];

    pub fn label(self) -> &'static str {
        match self {
            Self::MicGain => "Mic gain",
            Self::Headphones => "Headphone level",
            Self::PcMicMix => "PC / mic balance",
        }
    }
}

pub enum Control {
    Mute(bool),
    Clipguard(bool),
    Gain(f32),
    Headphones(f32),
    HeadphoneMute(bool),
    PcMix(u8),
    Dial(Dial),
    LedFlipped(bool),
    Phantom(bool),
    LowImpedance(bool),
    Brightness(u8),
    WaveFx(DspChange),
    RestoreHardware(HardwareSettings, Sender<Result<(), String>>),
    Mix(Bus, bool),
    DirectHeadphones(Option<Bus>),
    KeepMixOnQuit(bool),
    MixLevel(Bus, usize, Level),
    EffectsEnabled(Bus, usize, bool),
    Master(Bus, Level),
    LowCut(bool, bool),
    Speech(f32),
    BuiltinDsp(usize, bool),
    Rack(usize, RackCommand),
    ImportRack {
        channel: usize,
        path: PathBuf,
        replace: bool,
        reply: Sender<Result<Vec<SavedEffect>, String>>,
    },
    ExportRack {
        channel: usize,
        path: PathBuf,
        reply: Sender<Result<(), String>>,
    },
    #[cfg(test)]
    ReadMicRoutes(Bus, Sender<Result<[u32; 2], String>>),
}

#[derive(Clone, Copy)]
pub enum Field {
    Mute,
    Clipguard,
    Gain,
    Headphones,
    HeadphoneMute,
    PcMix,
    Dial,
    LedFlipped,
    Phantom,
    LowImpedance,
    Brightness,
    WaveFx,
}

type Revisions = [u32; 12];

impl Control {
    fn field(&self) -> Option<Field> {
        Some(match self {
            Self::Mute(_) => Field::Mute,
            Self::Clipguard(_) => Field::Clipguard,
            Self::Gain(_) => Field::Gain,
            Self::Headphones(_) => Field::Headphones,
            Self::HeadphoneMute(_) => Field::HeadphoneMute,
            Self::PcMix(_) => Field::PcMix,
            Self::Dial(_) => Field::Dial,
            Self::LedFlipped(_) => Field::LedFlipped,
            Self::Phantom(_) => Field::Phantom,
            Self::LowImpedance(_) => Field::LowImpedance,
            Self::Brightness(_) => Field::Brightness,
            Self::WaveFx(_) => Field::WaveFx,
            _ => return None,
        })
    }

    fn apply(self, config: &mut [u8; CONFIG_BYTES]) {
        match self {
            Self::Mute(enabled) => config[MUTE_BYTE] = u8::from(enabled),
            Self::Clipguard(enabled) => config[CLIPGUARD_BYTE] = u8::from(enabled),
            Self::Gain(db) => {
                let gain = (db.clamp(0.0, MAX_GAIN_DB) * FIXED_POINT_SCALE).round() as u16;
                config[GAIN_BYTES].copy_from_slice(&gain.to_le_bytes());
            }
            Self::Headphones(db) => {
                let attenuation =
                    (db.clamp(MIN_HEADPHONE_DB, 0.0) * FIXED_POINT_SCALE).round() as i16;
                config[HEADPHONE_DB_BYTES].copy_from_slice(&attenuation.to_le_bytes());
            }
            Self::HeadphoneMute(enabled) => config[HEADPHONE_MUTE_BYTE] = u8::from(enabled),
            Self::PcMix(value) => {
                let raw = u16::from(value.min(100)) * FIXED_POINT_SCALE as u16;
                config[PC_MIX_BYTES].copy_from_slice(&raw.to_le_bytes());
            }
            Self::Dial(mode) => config[DIAL_BYTE] = mode as u8,
            Self::LedFlipped(flipped) => config[LED_DIRECTION_BYTE] = u8::from(flipped),
            Self::Phantom(_)
            | Self::LowImpedance(_)
            | Self::Brightness(_)
            | Self::WaveFx(_)
            | Self::Mix(_, _)
            | Self::DirectHeadphones(_)
            | Self::KeepMixOnQuit(_)
            | Self::MixLevel(_, _, _)
            | Self::EffectsEnabled(_, _, _)
            | Self::Master(_, _)
            | Self::LowCut(..)
            | Self::Speech(_)
            | Self::BuiltinDsp(_, _)
            | Self::ImportRack { .. }
            | Self::ExportRack { .. }
            | Self::RestoreHardware(..)
            | Self::Rack(_, _) => {
                unreachable!("driver mixer command")
            }
            #[cfg(test)]
            Self::ReadMicRoutes(..) => unreachable!("driver mixer command"),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeviceSummary {
    pub instance_id: String,
    pub name: String,
    pub model: DeviceModel,
}

pub struct Report {
    pub settings: Result<Settings, String>,
    revisions: Revisions,
    pub available_devices: Arc<[DeviceSummary]>,
    buses: [BusReport; Bus::ALL.len()],
    pub direct_headphones: Option<Bus>,
    pub retained_monitor_cleared: bool,
    pub low_cut: bool,
    pub speech: f32,
    pub racks: Arc<[Vec<EffectInfo>; CHANNELS.len()]>,
    pub rack_errors: [Vec<String>; CHANNELS.len()],
    pub processing_error: Option<String>,
    pub processing_restart: bool,
}

pub struct BusReport {
    pub enabled: bool,
    pub error: Option<String>,
}

impl Report {
    pub fn bus(&self, bus: Bus) -> &BusReport {
        &self.buses[bus as usize]
    }

    fn new(
        settings: Result<Settings, String>,
        mixes: &[DriverMix; Bus::ALL.len()],
        mic: &Microphone,
        available_devices: Arc<[DeviceSummary]>,
    ) -> Self {
        let buses = std::array::from_fn(|index| {
            let mix = &mixes[index];
            BusReport { enabled: mix.enabled(), error: mix.error.clone() }
        });
        let direct_headphones =
            Bus::ALL.into_iter().find(|&bus| mixes[bus as usize].direct_headphones());
        Self {
            settings,
            revisions: Revisions::default(),
            available_devices,
            buses,
            direct_headphones,
            retained_monitor_cleared: true,
            low_cut: mic.low_cut,
            speech: mic.speech,
            racks: mic.racks.clone(),
            rack_errors: mic
                .rack_errors
                .each_ref()
                .map(|entries| entries.iter().map(|(_, error)| error.clone()).collect()),
            processing_error: mic.error.clone(),
            processing_restart: mic.restart_pending,
        }
    }
}

pub struct Controller {
    strength: Arc<crate::speech::AtomicStrength>,
    pub reports: Latest<Report>,
    mute: Cell<bool>,
    revisions: [Cell<u32>; 12],
    controls: Option<Sender<Control>>,
    worker: Option<thread::JoinHandle<Result<(), String>>>,
}

impl Controller {
    pub fn noop() -> Self {
        let (_, reports) = Latest::channel();
        let (controls, _control_rx) = mpsc::channel();
        Self {
            reports,
            strength: Arc::default(),
            mute: Cell::default(),
            revisions: Default::default(),
            controls: Some(controls),
            worker: None,
        }
    }

    pub fn send(&self, mut control: Control) -> Result<(), String> {
        if let Control::Speech(strength) = &mut control {
            *strength = crate::speech::sanitize_strength(*strength);
            self.strength.store(*strength);
        }
        let field = control.field();
        let mute = match &control {
            Control::Mute(value) => Some(*value),
            _ => None,
        };
        self.controls
            .as_ref()
            .ok_or("Wave:3 controls are disconnected")?
            .send(control)
            .map_err(|error| error.to_string())?;
        if let Some(value) = mute {
            self.mute.set(value);
        }
        if let Some(field) = field {
            let revision = &self.revisions[field as usize];
            revision.set(revision.get().wrapping_add(1));
        }
        Ok(())
    }

    pub fn restore_effects(&mut self, config: &mut crate::config::MixerConfig) {
        let validator = EffectValidator::default();
        for (index, strip) in config.settings.strips.iter().enumerate() {
            for effect in strip.rack.iter().take(MAX_EFFECTS) {
                match validator.validate(effect.path()) {
                    Ok(()) => {
                        let _ = self.send(Control::Rack(index, RackCommand::Add(effect.clone())));
                    }
                    Err(reason) => {
                        config.import_effect_issues.push(format!("{}: {reason}", CHANNELS[index]))
                    }
                }
            }
        }
    }

    pub fn confirmed(&self, report: &Report, field: Field) -> bool {
        self.revisions[field as usize].get() == report.revisions[field as usize]
    }

    pub fn toggle_headphones(&self, report: &Report, displayed: bool) -> Option<bool> {
        let muted = if self.confirmed(report, Field::HeadphoneMute) {
            report.settings.as_ref().ok()?.headphones_muted
        } else {
            displayed
        };
        self.send(Control::HeadphoneMute(!muted)).ok()?;
        Some(!muted)
    }

    pub fn toggle_mute(&self, report: &Report) {
        if let Ok(settings) = &report.settings {
            let muted =
                if self.confirmed(report, Field::Mute) { settings.muted } else { self.mute.get() };
            let _ = self.send(Control::Mute(!muted));
        }
    }

    pub fn restart_with_device(&mut self, preferred_id: Option<String>) {
        self.stop();
        *self = start_with_device(preferred_id);
    }

    pub(crate) fn stop(&mut self) {
        if let Some(worker) = self.detach_worker()
            && let Ok(Err(error)) = worker.join()
        {
            eprintln!("{error}");
        }
    }

    pub fn detach_worker(&mut self) -> Option<thread::JoinHandle<Result<(), String>>> {
        self.controls.take();
        self.worker.take()
    }
}

impl Drop for Controller {
    fn drop(&mut self) {
        self.stop();
    }
}

pub fn enumerate_devices() -> Vec<DeviceSummary> {
    let mut devices = enumerate_legacy_devices();
    devices.extend(wave_fx::enumerate());
    devices.sort_by_key(|d| d.model.selection_priority());
    devices
}

fn enumerate_legacy_devices() -> Vec<DeviceSummary> {
    let Ok(library) = load_driver_api() else {
        return Vec::new();
    };
    let Ok(enumerate) =
        symbol::<unsafe extern "system" fn() -> u32>(&library, b"TUSBAUDIO_EnumerateDevices")
    else {
        return Vec::new();
    };
    let Ok(count) =
        symbol::<unsafe extern "system" fn() -> u32>(&library, b"TUSBAUDIO_GetDeviceCount")
    else {
        return Vec::new();
    };
    let Ok(open) = symbol::<OpenDevice>(&library, b"TUSBAUDIO_OpenDeviceByIndex") else {
        return Vec::new();
    };
    let Ok(close) = symbol::<CloseDevice>(&library, b"TUSBAUDIO_CloseDevice") else {
        return Vec::new();
    };
    let Ok(instance) = symbol::<InstanceId>(&library, b"TUSBAUDIO_GetDeviceInstanceIdString")
    else {
        return Vec::new();
    };
    if unsafe { enumerate() } != 0 {
        return Vec::new();
    }
    let mut found = Vec::new();
    let total = unsafe { count() };
    for index in 0..total {
        let mut handle = 0;
        if unsafe { open(index, &mut handle) } != 0 {
            continue;
        }
        let mut buffer = [0u16; 512];
        let res = unsafe { instance(handle, buffer.as_mut_ptr(), buffer.len() as u32) };
        unsafe { close(handle) };
        if res != 0 {
            continue;
        }
        let len = buffer.iter().position(|&w| w == 0).unwrap_or(buffer.len());
        let id = String::from_utf16_lossy(&buffer[..len]);
        if let Some(model) = DeviceModel::from_instance_id(&id).filter(|m| !m.is_wave_fx()) {
            found.push(DeviceSummary { instance_id: id, name: model.to_string(), model });
        }
    }
    found.sort_by_key(|d| d.model.selection_priority());
    found
}

fn next_command(
    controls: &Receiver<Control>,
    pending: &mut Option<Control>,
    poll_at: Instant,
) -> Result<Control, RecvTimeoutError> {
    let remaining = poll_at.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        Err(RecvTimeoutError::Timeout)
    } else if let Some(command) = pending.take() {
        Ok(command)
    } else {
        controls.recv_timeout(remaining)
    }
}

fn apply_mix_edits(
    first: Control,
    controls: &Receiver<Control>,
    mixes: &mut [DriverMix; Bus::ALL.len()],
    mut commit: impl FnMut(&mut DriverMix),
) -> (Option<Control>, bool) {
    let mut dirty = [false; Bus::ALL.len()];
    let mut pending = None;
    for edit in std::iter::once(first).chain(controls.try_iter()).take(MAX_MIX_EDITS_PER_BATCH) {
        let bus = match edit {
            Control::MixLevel(bus, ch, level) if ch < CHANNELS.len() => {
                mixes[bus as usize].levels[ch] = level.sanitize();
                bus
            }
            Control::EffectsEnabled(bus, ch, enabled) if ch < CHANNELS.len() => {
                mixes[bus as usize].effects_enabled[ch] = enabled;
                bus
            }
            Control::Master(bus, level) => {
                mixes[bus as usize].master = level.sanitize();
                bus
            }
            Control::MixLevel(..) | Control::EffectsEnabled(..) => continue,
            other => {
                pending = Some(other);
                break;
            }
        };
        dirty[bus as usize] = true;
    }
    let mut refresh = false;
    for (mix, changed) in mixes.iter_mut().zip(dirty) {
        if changed {
            refresh |= mix.error.is_some();
            commit(mix);
            refresh |= mix.error.is_some();
        }
    }
    (pending, refresh)
}

fn collect_config(
    first: Control,
    controls: &Receiver<Control>,
    batch: &mut Vec<Control>,
    revisions: &mut Revisions,
) -> Option<Control> {
    batch.clear();
    for change in std::iter::once(first).chain(controls.try_iter()) {
        let Some(field) = change.field() else { return Some(change) };
        let revision = &mut revisions[field as usize];
        *revision = revision.wrapping_add(1);
        batch.push(change);
    }
    None
}

pub fn start() -> Controller {
    start_with_device(None)
}

pub fn start_with_device(preferred_id: Option<String>) -> Controller {
    // Includes reconnection after device notifications, not just initial startup.
    if std::env::var_os("OW_UNIVERSAL").is_some() {
        return Controller::noop();
    }
    let strength = Arc::default();
    let mut mic = Microphone { strength: Arc::clone(&strength), ..Default::default() };
    let (publish, receiver) = Latest::channel();
    let (sender, controls) = mpsc::channel();
    let worker = thread::spawn(move || {
        let available_devices: Arc<[_]> = enumerate_devices().into();
        let mixes = Bus::ALL.map(DriverMix::new);
        let selected = preferred_id
            .as_deref()
            .and_then(|id| {
                available_devices.iter().find(|d| d.instance_id.eq_ignore_ascii_case(id))
            })
            .or_else(|| available_devices.first());
        if let Some(device) = selected.filter(|d| d.model.is_wave_fx()) {
            wave_fx::run(device, controls, &available_devices, publish);
            return Ok(());
        }
        let mut keep_mix_on_quit = false;
        let device = match preferred_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .map_or_else(Device::open, |id| {
                Device::open_matching(Some(id)).or_else(|_| Device::open())
            }) {
            Ok(device) => device,
            Err(error) => {
                publish(Report::new(Err(error), &mixes, &mic, available_devices));
                return Ok(());
            }
        };
        if let Err(error) = crate::driver_mix::clear_headphones_routes(&device) {
            let mut report = Report::new(
                Err(format!("Could not clear the retained Wave monitor mix: {error}")),
                &mixes,
                &mic,
                available_devices,
            );
            report.retained_monitor_cleared = false;
            publish(report);
            return Ok(());
        }
        struct MixRestoreGuard<'a> {
            device: &'a Device,
            mixes: [DriverMix; Bus::ALL.len()],
            keep_on_quit: bool,
            disarmed: bool,
        }
        impl Drop for MixRestoreGuard<'_> {
            fn drop(&mut self) {
                if !self.disarmed && !self.keep_on_quit {
                    for mix in &mut self.mixes {
                        let _ = mix.close(self.device);
                    }
                }
            }
        }
        let mut guard =
            MixRestoreGuard { device: &device, mixes, keep_on_quit: false, disarmed: false };
        let mut pending = None;
        let mut batch = Vec::new();
        let mut revisions = Revisions::default();
        let mut next = Some(device.read());
        let mut poll_at = Instant::now();
        loop {
            if let Some(settings) = next.take() {
                mic.check_session(&device, &mut guard.mixes);
                poll_at = Instant::now()
                    + if settings.is_ok() {
                        SETTINGS_POLL_INTERVAL
                    } else {
                        SETTINGS_RETRY_INTERVAL
                    };
                let mut report =
                    Report::new(settings, &guard.mixes, &mic, available_devices.clone());
                report.revisions = revisions;
                if !publish(report) {
                    break;
                }
            }
            next = Some(match next_command(&controls, &mut pending, poll_at) {
                Ok(Control::Mix(bus, enabled)) => {
                    guard.mixes[bus as usize].set_enabled(&device, enabled);
                    mic.sync_gains(&guard.mixes);
                    device.read()
                }
                Ok(Control::DirectHeadphones(target)) => {
                    for bus in Bus::ALL {
                        if Some(bus) != target {
                            guard.mixes[bus as usize].set_direct_headphones(&device, false);
                        }
                    }
                    if let Some(bus) = target {
                        guard.mixes[bus as usize].set_direct_headphones(&device, true);
                    } else {
                        let _ = crate::driver_mix::clear_headphones_routes(&device);
                    }
                    mic.sync_gains(&guard.mixes);
                    device.read()
                }
                Ok(Control::KeepMixOnQuit(keep)) => {
                    keep_mix_on_quit = keep;
                    guard.keep_on_quit = keep;
                    continue;
                }
                Ok(
                    edit @ (Control::MixLevel(..)
                    | Control::EffectsEnabled(..)
                    | Control::Master(..)),
                ) => {
                    let (other, refresh) =
                        apply_mix_edits(edit, &controls, &mut guard.mixes, |mix| {
                            mix.apply_levels(&device);
                        });
                    pending = other;
                    mic.sync_gains(&guard.mixes);
                    if !refresh && !mic.session.as_ref().is_some_and(MicSession::ended) {
                        continue;
                    }
                    device.read()
                }
                Ok(Control::Speech(strength)) if mic.update_strength(strength) => continue,
                Ok(
                    change @ (Control::LowCut(..)
                    | Control::Speech(_)
                    | Control::BuiltinDsp(_, _)
                    | Control::Rack(_, _)),
                ) => {
                    mic.error = mic.update(&device, &mut guard.mixes, change).err();
                    device.read()
                }
                Ok(Control::ImportRack { channel, path, replace, reply }) => {
                    let result =
                        mic.import_rack(&device, &mut guard.mixes, channel, &path, replace);
                    let _ = reply.send(result);
                    device.read()
                }
                Ok(Control::ExportRack { channel, path, reply }) => {
                    let result = mic.export_rack(&guard.mixes, channel, path);
                    let _ = reply.send(result);
                    device.read()
                }
                Ok(Control::RestoreHardware(settings, reply)) => {
                    let result = device.restore_hardware(settings);
                    let _ = reply.send(result.as_ref().map(|_| ()).map_err(Clone::clone));
                    result.or_else(|_| device.read())
                }
                #[cfg(test)]
                Ok(Control::ReadMicRoutes(bus, reply)) => {
                    let _ = reply.send(crate::driver_mix::tests::mic_routes(&device, bus));
                    device.read()
                }
                Ok(change) => {
                    pending = collect_config(change, &controls, &mut batch, &mut revisions);
                    device.update_batch(&mut batch)
                }
                Err(RecvTimeoutError::Timeout) => device.read(),
                Err(RecvTimeoutError::Disconnected) => break,
            });
        }
        drop(mic);
        guard.disarmed = true;
        let mut errors = Vec::new();
        if !keep_mix_on_quit {
            for mix in &mut guard.mixes {
                if let Err(error) = mix.close(&device) {
                    errors.push(error);
                }
            }
        }
        if errors.is_empty() { Ok(()) } else { Err(errors.join("\n")) }
    });
    Controller {
        reports: receiver,
        strength,
        mute: Cell::default(),
        revisions: Default::default(),
        controls: Some(sender),
        worker: Some(worker),
    }
}

#[derive(Default)]
struct Microphone {
    strength: Arc<crate::speech::AtomicStrength>,
    session: Option<MicSession>,
    low_cut: bool,
    speech: f32,
    builtin_dsp: [bool; CHANNELS.len()],
    racks: Arc<[Vec<EffectInfo>; CHANNELS.len()]>,
    rack_errors: [Vec<(u64, String)>; CHANNELS.len()],
    error: Option<String>,
    restart_pending: bool,
}

impl Microphone {
    fn update_strength(&mut self, strength: f32) -> bool {
        if self.restart_pending || self.error.is_some() || (strength > 0.0) != (self.speech > 0.0) {
            return false;
        }
        self.speech = strength;
        true
    }

    fn sync_gains(&self, mixes: &[DriverMix; Bus::ALL.len()]) {
        if let Some(session) = &self.session {
            session.set_gains(mixes.each_ref().map(DriverMix::summed_gains));
        }
    }

    fn export_rack(
        &self,
        mixes: &[DriverMix; Bus::ALL.len()],
        channel: usize,
        path: PathBuf,
    ) -> Result<(), String> {
        if channel >= CHANNELS.len() {
            return Err("Unknown audio input".into());
        }
        let session = self.session.as_ref().ok_or("Add an effect before exporting the rack")?;
        let active = mixes.each_ref().map(|mix| mix.effects_enabled[channel]);
        session.rack(channel, RackCommand::Export(path, active)).map(|_| ())
    }

    fn import_rack(
        &mut self,
        device: &Device,
        mixes: &mut [DriverMix; Bus::ALL.len()],
        channel: usize,
        path: &std::path::Path,
        replace: bool,
    ) -> Result<Vec<SavedEffect>, String> {
        self.racks.get(channel).ok_or("Unknown audio input")?;
        let preset = legacy_effects::load_rack_preset(path)?;
        self.update(device, mixes, Control::Rack(channel, RackCommand::Import(preset, replace)))?;
        if replace {
            self.rack_errors[channel].clear();
        }
        Ok(self.racks[channel].iter().map(EffectInfo::saved).collect())
    }

    fn check_session(&mut self, device: &Device, mixes: &mut [DriverMix]) {
        if self.restart_pending || !self.session.as_ref().is_some_and(MicSession::ended) {
            return;
        }
        self.restart_pending = true;
        let cause = self
            .session
            .as_mut()
            .and_then(MicSession::take_failure)
            .unwrap_or_else(|| "ASIO processing stopped".into());
        self.error = Some(
            match update_processing(device, mixes, false, [[false; CHANNELS.len()]; Bus::ALL.len()])
            {
                Ok(()) => format!("{cause}. Recovering the effect rack."),
                Err(error) => {
                    format!("{cause}. Could not restore dry audio: {error}")
                }
            },
        );
    }

    fn update(
        &mut self,
        device: &Device,
        mixes: &mut [DriverMix; Bus::ALL.len()],
        change: Control,
    ) -> Result<(), String> {
        if self.restart_pending {
            return Err("ASIO processing is restarting".into());
        }
        let adding = match &change {
            Control::Rack(channel, RackCommand::Add(effect)) if *channel < CHANNELS.len() => {
                Some((*channel, effect.id, effect.file_label()))
            }
            Control::Rack(channel, RackCommand::Clear) if *channel < CHANNELS.len() => {
                self.rack_errors[*channel].clear();
                None
            }
            _ => None,
        };
        let result = self.apply(device, mixes, change);
        if let Some((channel, id, label)) = adding {
            let errors = &mut self.rack_errors[channel];
            errors.retain(|(effect_id, _)| *effect_id != id);
            if let Err(error) = &result {
                errors.push((id, format!("{label} could not load. {error}")));
            }
        }
        if self.low_cut
            || self.speech > 0.0
            || self.builtin_dsp.iter().any(|&active| active)
            || self.racks.iter().any(|rack| !rack.is_empty())
        {
            let active = Bus::ALL.map(|bus| {
                let mut channels = std::array::from_fn(|channel| {
                    self.builtin_dsp[channel]
                        || self.racks[channel].iter().any(|effect| effect.active(bus))
                });
                channels[0] |=
                    self.low_cut || (self.speech > 0.0 && crate::speech::applies_to(bus));
                channels
            });
            let routed = update_processing(device, mixes, true, active);
            self.sync_gains(mixes);
            return result.and(routed);
        }
        self.session.take();
        let restored =
            update_processing(device, mixes, false, [[false; CHANNELS.len()]; Bus::ALL.len()]);
        match (result, restored) {
            (Err(error), Err(restore)) => Err(format!("{error}; restore failed: {restore}")),
            (result, restored) => result.and(restored),
        }
    }

    fn apply(
        &mut self,
        device: &Device,
        mixes: &mut [DriverMix],
        change: Control,
    ) -> Result<(), String> {
        if self.session.is_none()
            && (matches!(
                change,
                Control::LowCut(true, _)
                    | Control::BuiltinDsp(_, true)
                    | Control::Rack(_, RackCommand::Add(_) | RackCommand::Import(..))
            ) || matches!(change, Control::Speech(strength) if strength.is_finite() && strength > 0.0))
        {
            update_processing(device, mixes, true, [[false; CHANNELS.len()]; Bus::ALL.len()])?;
            self.session = Some(MicSession::open(self.strength.clone())?);
        }
        let Some(session) = &self.session else {
            return Ok(());
        };
        match change {
            Control::LowCut(enabled, hz80) => {
                session.low_cut(enabled, hz80);
                self.low_cut = enabled;
            }
            Control::Speech(strength) => {
                session.speech(strength)?;
                self.speech = strength;
            }
            Control::BuiltinDsp(channel, active) => {
                let slot = self.builtin_dsp.get_mut(channel).ok_or("Unknown audio input")?;
                *slot = active;
            }
            Control::Rack(channel, command) => {
                self.racks.get(channel).ok_or("Unknown audio input")?;
                Arc::make_mut(&mut self.racks)[channel] = session.rack(channel, command)?;
            }
            _ => unreachable!("microphone processing command"),
        }
        Ok(())
    }
}

fn update_processing(
    device: &Device,
    mixes: &mut [DriverMix],
    active: bool,
    channels: [[bool; CHANNELS.len()]; Bus::ALL.len()],
) -> Result<(), String> {
    let mut error = None;
    for (mix, channels) in mixes.iter_mut().zip(channels) {
        if let Err(failure) = mix.set_processing(device, active, channels) {
            error.get_or_insert(failure);
        }
    }
    error.map_or(Ok(()), Err)
}

pub fn probe() -> Result<Settings, String> {
    if let Some(device) = enumerate_devices().first().filter(|d| d.model.is_wave_fx()) {
        return wave_fx::probe(device);
    }
    Device::open()?.read()
}

pub fn probe_raw_config() -> Result<[u8; CONFIG_BYTES], String> {
    Device::open()?.read_config()
}

pub fn change_sample_rate(rate: u32, expected_id: Option<&str>) -> Result<(), String> {
    let device = Device::open_matching(expected_id)?;
    if !matches!(rate, 48_000 | 96_000) || !device.supported_sample_rates.contains(&rate) {
        return Err(format!("The connected Wave:3 does not support {rate} Hz"));
    }
    let current = device.current_sample_rate().ok_or("Wave:3 sample rate unavailable")?;
    if current == rate {
        return Ok(());
    }
    let set = symbol::<unsafe extern "system" fn(u32, u32) -> u32>(
        &device.library,
        b"TUSBAUDIO_SetSampleRate",
    )?;
    status("change the Wave:3 sample rate", unsafe { set(device.handle, rate) })?;
    let instance_id = device.instance_id.clone();
    drop(device);
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        let current = Device::open_matching(Some(&instance_id))
            .ok()
            .and_then(|device| device.current_sample_rate());
        if current == Some(rate) {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "Could not verify {rate} Hz on the original Wave:3 after the change"
            ));
        }
        thread::sleep(DEVICE_CHANGE_POLL_INTERVAL);
    }
}

pub fn probe_firmware() -> Result<String, String> {
    use crate::wave3_firmware::read_installed;

    let device = Device::open()?;
    let image = read_installed(device.model)?;
    let connected = device.firmware_version()?;
    let staged =
        with_staged_firmware(&device, &image.transfer_bytes, |_| Ok(image.transfer_bytes.len()))?;
    let comparison = match image.version.cmp(&connected) {
        std::cmp::Ordering::Less => "Installed image is older",
        std::cmp::Ordering::Equal => "Versions match",
        std::cmp::Ordering::Greater => "Installed image is newer",
    };
    Ok(format!(
        "{} firmware {connected}, Wave Link image {}. {comparison}.\nDriver API staged and released {staged} bytes in memory.",
        device.model.display_name(),
        image.version
    ))
}

pub fn update_firmware(
    target: &str,
    expected_id: Option<&str>,
    progress: impl FnMut(String),
) -> Result<(), String> {
    let device = Device::open_matching(expected_id)?;
    let image = crate::wave3_firmware::read_installed(device.model)?;
    if target != image.version.to_string() {
        return Err(format!(
            "Expected firmware {target}. The installed Wave Link image is {}.",
            image.version
        ));
    }
    install(device, &image, progress)
}

pub fn install_image(
    image: &crate::wave3_firmware::Image,
    expected_id: &str,
    progress: impl FnMut(String),
) -> Result<(), String> {
    install(Device::open_matching(Some(expected_id))?, image, progress)
}

fn install(
    device: Device,
    image: &crate::wave3_firmware::Image,
    mut progress: impl FnMut(String),
) -> Result<(), String> {
    if device.model != image.model {
        return Err("The firmware image is for a different USB device".into());
    }
    let model = device.model.display_name();
    let connected = device.firmware_version()?;
    if connected == image.version {
        progress(format!("{model} is already on firmware {connected}."));
        return Ok(());
    }
    if connected > image.version {
        return Err(format!(
            "The {model} firmware {connected} is newer than the selected image {}",
            image.version
        ));
    }
    let start = symbol::<unsafe extern "system" fn(u32, u32, u32) -> u32>(
        &device.library,
        b"TUSBAUDIO_StartDfuDownload",
    )?;
    let end =
        symbol::<unsafe extern "system" fn() -> u32>(&device.library, b"TUSBAUDIO_EndDfuProc")?;
    progress(format!(
        "Updating {model} firmware from {connected} to {}. Keep the microphone connected until the update finishes.",
        image.version
    ));
    with_staged_firmware(&device, &image.transfer_bytes, |get_status| {
        struct DfuDownloadGuard {
            end: unsafe extern "system" fn() -> u32,
            active: bool,
        }
        impl Drop for DfuDownloadGuard {
            fn drop(&mut self) {
                if self.active {
                    let _ = unsafe { (self.end)() };
                }
            }
        }
        status("start the firmware transfer", unsafe { start(device.index, 0, 0) })?;
        let mut guard = DfuDownloadGuard { end, active: true };
        let transferred = wait_for_dfu(get_status, &mut progress);
        guard.active = false;
        let cleanup = status("end the firmware transfer", unsafe { end() });
        transferred.and(cleanup)
    })?;

    let instance_id = device.instance_id.clone();
    drop(device);
    progress(format!("Waiting for {model} to reconnect"));
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let reported =
            Device::open_matching(Some(&instance_id)).and_then(|device| device.firmware_version());
        if reported == Ok(image.version) {
            progress(format!("{model} reconnected with firmware {}.", image.version));
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(match reported {
                Ok(version) => format!(
                    "{model} reconnected with firmware {version}, expected {}",
                    image.version
                ),
                Err(error) => format!(
                    "Firmware transfer completed but the {model} version could not be verified: {error}"
                ),
            });
        }
        thread::sleep(DEVICE_CHANGE_POLL_INTERVAL);
    }
}

type GetDfuStatus = unsafe extern "system" fn(*mut u32, *mut u32, *mut u32, *mut u32) -> u32;

#[derive(Clone, Copy, Default, PartialEq, Eq)]
struct DfuStatus {
    state: u32,
    current: u32,
    total: u32,
    completion: u32,
}

impl DfuStatus {
    fn read(get_status: GetDfuStatus) -> Result<Self, String> {
        let mut info = Self::default();
        status("read firmware transfer status", unsafe {
            get_status(&mut info.state, &mut info.current, &mut info.total, &mut info.completion)
        })?;
        Ok(info)
    }

    fn complete(self) -> Result<bool, String> {
        match self.state {
            0..=4 => Ok(false),
            5 if self.completion == 0 => Ok(true),
            5 | 6 => Err(format!(
                "The firmware transfer failed (Elgato status 0x{:08X})",
                self.completion
            )),
            state => Err(format!("Unexpected firmware transfer state {state}")),
        }
    }
}

fn wait_for_dfu(get_status: GetDfuStatus, mut report: impl FnMut(String)) -> Result<(), String> {
    let mut previous = DfuStatus::default();
    let mut progress = None;
    let mut last_change = Instant::now();
    loop {
        let info = DfuStatus::read(get_status)?;
        if info.complete()? {
            return Ok(());
        }
        if info != previous {
            last_change = Instant::now();
            previous = info;
            if info.state == 3 && info.total != 0 && info.current <= info.total {
                let percent = u64::from(info.current) * 100 / u64::from(info.total);
                if progress != Some(percent) {
                    report(format!("Firmware transfer {percent}%"));
                    progress = Some(percent);
                }
            }
        }
        if last_change.elapsed() >= Duration::from_secs(120) {
            return Err(format!("The firmware transfer stalled in state {}", info.state));
        }
        thread::sleep(DEVICE_CHANGE_POLL_INTERVAL);
    }
}

fn with_staged_firmware<T>(
    device: &Device,
    bytes: &[u8],
    operation: impl FnOnce(GetDfuStatus) -> Result<T, String>,
) -> Result<T, String> {
    let library = &device.library;
    let load = symbol::<unsafe extern "system" fn(*const u8, u32, u32) -> u32>(
        library,
        b"TUSBAUDIO_LoadFirmwareImageFromBuffer",
    )?;
    let size = symbol::<unsafe extern "system" fn(*mut u32, u32) -> u32>(
        library,
        b"TUSBAUDIO_GetFirmwareImageSize",
    )?;
    let unload =
        symbol::<unsafe extern "system" fn() -> u32>(library, b"TUSBAUDIO_UnloadFirmwareImage")?;
    let get_status = symbol::<GetDfuStatus>(library, b"TUSBAUDIO_GetDfuStatus")?;
    let state = DfuStatus::read(get_status)?.state;
    if state != 0 {
        return Err(format!("Firmware transfer is not idle (state {state})"));
    }

    struct StagedFirmwareGuard {
        unload: unsafe extern "system" fn() -> u32,
        staged: bool,
    }
    impl Drop for StagedFirmwareGuard {
        fn drop(&mut self) {
            if self.staged {
                let _ = unsafe { (self.unload)() };
            }
        }
    }
    status("stage firmware image in driver API memory", unsafe {
        load(bytes.as_ptr(), bytes.len() as u32, 0)
    })?;
    let mut guard = StagedFirmwareGuard { unload, staged: true };
    let mut staged = 0;
    let result = status("read staged firmware image size", unsafe { size(&mut staged, 0) })
        .and_then(|()| {
            if staged as usize != bytes.len() {
                return Err(format!("Driver API staged {staged} of {} image bytes", bytes.len()));
            }
            operation(get_status)
        });
    guard.staged = false;
    let release = status("release staged firmware image", unsafe { unload() });
    match (result, release) {
        (Err(primary), _) => Err(primary),
        (Ok(_), Err(cleanup_err)) => Err(cleanup_err),
        (Ok(value), Ok(())) => Ok(value),
    }
}

fn api_version_supported(version: u32) -> bool {
    let major = version >> 16;
    let minor = version & 0xffff;
    major == API_MAJOR_VERSION && minor >= API_MIN_MINOR_VERSION
}

fn registry_driver_api_path() -> Option<PathBuf> {
    let mut size = 0u32;
    let flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ;
    unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            WAVE_ASIO_INPROC_KEY,
            None,
            flags,
            None,
            None,
            Some(&mut size),
        )
    }
    .ok()
    .ok()?;
    if size < 2 {
        return None;
    }
    let mut wide = vec![0u16; (size as usize).div_ceil(2)];
    unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            WAVE_ASIO_INPROC_KEY,
            None,
            flags,
            None,
            Some(wide.as_mut_ptr().cast()),
            Some(&mut size),
        )
    }
    .ok()
    .ok()?;
    let len = wide.iter().position(|&w| w == 0).unwrap_or(wide.len());
    let asio_path = PathBuf::from(String::from_utf16_lossy(&wide[..len]).trim_matches('"'));
    asio_path.parent().map(|dir| dir.join(DRIVER_API_DLL))
}

fn driver_api_candidates() -> Result<Vec<PathBuf>, String> {
    let mut candidates = Vec::new();
    let mut push_unique = |path: PathBuf| {
        if !path.is_absolute() {
            return;
        }
        let lower = path.to_string_lossy().to_ascii_lowercase();
        if !candidates
            .iter()
            .any(|existing: &PathBuf| existing.to_string_lossy().to_ascii_lowercase() == lower)
        {
            candidates.push(path);
        }
    };

    if let Some(env_path) = std::env::var_os("OPENWAVE_ELGATO_DRIVER_API") {
        let path = crate::plugins::local_path(&PathBuf::from(env_path));
        let raw = path.to_string_lossy();
        if !path.is_absolute() || raw.starts_with(r"\\") || raw.starts_with("//") {
            return Err("The Elgato driver API path must be a local absolute path".into());
        }
        let valid_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case(DRIVER_API_DLL));
        if !valid_name {
            return Err(format!("OPENWAVE_ELGATO_DRIVER_API must point to {DRIVER_API_DLL}"));
        }
        push_unique(path);
    }

    if let Some(reg_path) = registry_driver_api_path() {
        push_unique(reg_path);
    }

    if let Ok(firmware_dir) = crate::wave3_firmware::installed_directory() {
        push_unique(firmware_dir.join(r"DriverSetup\W10_x64").join(DRIVER_API_DLL));
    }

    for var in ["ProgramW6432", "ProgramFiles"] {
        let Some(root) = std::env::var_os(var) else {
            continue;
        };
        let root = PathBuf::from(root);
        for rel in [
            r"Elgato\WaveLink\Firmware\DriverSetup\W10_x64",
            r"Elgato\WaveLink\DriverSetup\W10_x64",
            r"Elgato\WaveLink",
            r"Elgato\Wave Link\Firmware\DriverSetup\W10_x64",
            r"Elgato\Wave Link\DriverSetup\W10_x64",
            r"Elgato\Wave Link",
            r"Elgato\AudioDriver\W10_x64",
            r"Elgato\AudioDriver",
        ] {
            push_unique(root.join(rel).join(DRIVER_API_DLL));
        }
    }

    Ok(candidates)
}

pub(crate) fn driver_api_installed() -> bool {
    driver_api_candidates().is_ok_and(|paths| paths.iter().any(|path| path.is_file()))
}

fn load_driver_api() -> Result<Library, String> {
    let candidates = driver_api_candidates()?;
    let mut last_error = None;
    for path in candidates {
        if !path.is_file() {
            continue;
        }
        let library = match unsafe {
            Library::load_with_flags(
                &path,
                LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
            )
        } {
            Ok(library) => library,
            Err(error) => {
                last_error = Some(format!("Could not load {}: {error}", path.display()));
                continue;
            }
        };
        let version = match symbol::<unsafe extern "system" fn() -> u32>(
            &library,
            b"TUSBAUDIO_GetApiVersion",
        ) {
            Ok(version_fn) => unsafe { version_fn() },
            Err(error) => {
                last_error =
                    Some(format!("Incompatible Elgato driver API at {}: {error}", path.display()));
                continue;
            }
        };
        if api_version_supported(version) {
            return Ok(library);
        }
        last_error = Some(format!(
            "Unsupported Elgato driver API version {}.{} at {} (expected 5.12+)",
            version >> 16,
            version & 0xffff,
            path.display()
        ));
    }
    Err(last_error.unwrap_or_else(|| {
        "Could not find a compatible Elgato driver API (ElgatoUsbAudioapi_x64.dll)".into()
    }))
}

// the mic's own control block (mute, gain, headphones, pc mix) and nothing of the driver mix,
// so the headless engine can use it on the wl3 driver layout too
pub(crate) struct Hid(Device);

impl Hid {
    pub(crate) fn open() -> Result<Self, String> {
        Device::open().map(Self)
    }

    pub(crate) fn model(&self) -> DeviceModel {
        self.0.model
    }

    pub(crate) fn read(&self) -> Result<Settings, String> {
        self.0.read()
    }

    pub(crate) fn apply(&self, mut changes: Vec<Control>) -> Result<Settings, String> {
        self.0.update_batch(&mut changes)
    }
}

pub(crate) struct Device {
    handle: u32,
    index: u32,
    model: DeviceModel,
    instance_id: String,
    close: CloseDevice,
    read: Transfer,
    write: Transfer,
    get_dsp: DspProperty,
    set_dsp: DspProperty,
    firmware: Option<[u8; 3]>,
    get_sample_rate: Option<GetSampleRate>,
    supported_sample_rates: Vec<u32>,
    legacy_mic_id: String,
    library: Library,
}

impl Device {
    pub(crate) fn open() -> Result<Self, String> {
        Self::open_matching(None)
    }

    fn open_matching(expected_id: Option<&str>) -> Result<Self, String> {
        let library = load_driver_api()?;
        let enumerate =
            symbol::<unsafe extern "system" fn() -> u32>(&library, b"TUSBAUDIO_EnumerateDevices")?;
        let count =
            symbol::<unsafe extern "system" fn() -> u32>(&library, b"TUSBAUDIO_GetDeviceCount")?;
        let open = symbol::<OpenDevice>(&library, b"TUSBAUDIO_OpenDeviceByIndex")?;
        let close = symbol::<CloseDevice>(&library, b"TUSBAUDIO_CloseDevice")?;
        let instance = symbol::<InstanceId>(&library, b"TUSBAUDIO_GetDeviceInstanceIdString")?;
        let read = symbol::<Transfer>(&library, b"TUSBAUDIO_AudioControlRequestGet")?;
        let write = symbol::<Transfer>(&library, b"TUSBAUDIO_AudioControlRequestSet")?;
        let get_dsp = symbol::<DspProperty>(&library, b"TUSBAUDIO_GetDspProperty")?;
        let set_dsp = symbol::<DspProperty>(&library, b"TUSBAUDIO_SetDspProperty")?;
        let get_sample_rate =
            symbol::<GetSampleRate>(&library, b"TUSBAUDIO_GetCurrentSampleRate").ok();
        let get_supported_rates =
            symbol::<GetSupportedSampleRates>(&library, b"TUSBAUDIO_GetSupportedSampleRates").ok();

        status("enumerate devices", unsafe { enumerate() })?;
        let mut open_error = None;
        let mut selected: Option<(u8, u32, u32, String, DeviceModel)> = None;
        for index in 0..unsafe { count() } {
            let mut handle = 0;
            if let Err(error) = status("open device", unsafe { open(index, &mut handle) }) {
                open_error = Some(error);
                continue;
            }
            let mut buffer = [0; 512];
            let result = unsafe { instance(handle, buffer.as_mut_ptr(), buffer.len() as u32) };
            let len = buffer.iter().position(|&word| word == 0).unwrap_or(buffer.len());
            let id = String::from_utf16_lossy(&buffer[..len]);
            let matched = if result == 0
                && expected_id.is_none_or(|expected| id.eq_ignore_ascii_case(expected))
            {
                DeviceModel::from_instance_id(&id).filter(|m| !m.is_wave_fx())
            } else {
                None
            };
            if let Some(model) = matched {
                let priority = model.selection_priority();
                if selected.as_ref().is_none_or(|(best_priority, ..)| priority < *best_priority) {
                    if let Some((_, _, old_handle, _, _)) =
                        selected.replace((priority, index, handle, id, model))
                    {
                        unsafe { close(old_handle) };
                    }
                    if priority == 0 {
                        break;
                    }
                    continue;
                }
            }
            unsafe { close(handle) };
        }
        let Some((_, index, handle, id, model)) = selected else {
            return Err(open_error.unwrap_or_else(|| "No Elgato Wave hardware found".into()));
        };

        let mut rates = [0; 32];
        let mut rate_count = 0;
        let supported_sample_rates = get_supported_rates
            .filter(|read_rates| unsafe {
                read_rates(handle, rates.len() as u32, rates.as_mut_ptr(), &mut rate_count) == 0
            })
            .and_then(|_| rates.get(..rate_count as usize))
            .unwrap_or_default()
            .to_vec();
        let mut device = Self {
            handle,
            index,
            model,
            instance_id: id,
            close,
            read,
            write,
            get_dsp,
            set_dsp,
            firmware: None,
            get_sample_rate,
            supported_sample_rates,
            legacy_mic_id: "PCM_IN_01_C_00_SD1".into(),
            library,
        };
        if device.model.supports_firmware()
            && let Some(info) = device.read_device_info()
        {
            let xlr = matches!(device.model, DeviceModel::WaveXlr | DeviceModel::XlrDock);
            let version =
                if xlr { [info[6], info[7], info[8]] } else { [info[21], info[22], info[23]] };
            if version != [0; 3] && !version.contains(&255) {
                device.firmware = Some(version);
            }
            if let Ok(serial) = std::str::from_utf8(if xlr { &info[27..47] } else { &info[36..48] })
            {
                let serial = serial.trim_end_matches(char::from(0)).trim_end();
                if !serial.is_empty() && serial.bytes().all(|byte| byte.is_ascii_alphanumeric()) {
                    device.legacy_mic_id = format!("{serial}\\PCM_IN_01_C_00_SD1");
                }
            }
        }
        Ok(device)
    }

    fn firmware_version(&self) -> Result<crate::wave3_firmware::Version, String> {
        if !self.model.supports_firmware() {
            return Err(format!(
                "Firmware updates are unavailable for {}",
                self.model.display_name()
            ));
        }
        self.firmware
            .map(crate::wave3_firmware::Version)
            .ok_or_else(|| "Microphone firmware version unavailable".into())
    }

    fn read_config(&self) -> Result<[u8; CONFIG_BYTES], String> {
        let mut config = [0; CONFIG_BYTES];
        let size = self.transfer(self.read, READ_CONFIG, 0, &mut config)?;
        if size != CONFIG_BYTES as u32 {
            return Err(format!("Wave:3 returned {size} configuration bytes"));
        }
        Ok(config)
    }

    fn read(&self) -> Result<Settings, String> {
        if self.model.supports_wave3_uac_controls() {
            Ok(self.settings(&self.read_config()?))
        } else if self.model.control_bytes().is_some() {
            self.read_extended()
        } else {
            Ok(self.non_uac_settings())
        }
    }

    fn non_uac_settings(&self) -> Settings {
        Settings {
            muted: false,
            clipguard: false,
            gain_db: 0.0,
            headphone_db: 0.0,
            headphones_muted: false,
            pc_mix: 50,
            dial: None,
            led_flipped: None,
            phantom: None,
            low_impedance: None,
            brightness: None,
            wave_fx: None,
            firmware: self.firmware,
            sample_rate: self.current_sample_rate(),
            supported_sample_rates: self.supported_sample_rates.clone(),
            instance_id: self.instance_id.clone(),
            legacy_mic_id: self.legacy_mic_id.clone(),
        }
    }

    #[cfg(test)]
    fn update(&self, change: Control) -> Result<Settings, String> {
        self.update_batch(&mut vec![change])
    }

    fn update_batch(&self, changes: &mut Vec<Control>) -> Result<Settings, String> {
        if self.model.control_bytes().is_some() {
            return self.update_extended(changes);
        }
        if changes.iter().any(|change| {
            matches!(
                change,
                Control::Phantom(_)
                    | Control::LowImpedance(_)
                    | Control::Brightness(_)
                    | Control::WaveFx(_)
            )
        }) {
            return Err("Unsupported hardware control".into());
        }
        if !self.model.supports_wave3_uac_controls() {
            return Err(format!(
                "Wave:3 hardware controls are not supported on {}",
                self.model.display_name()
            ));
        }
        let original = self.read_config()?;
        if changes.iter().any(|change| matches!(change, Control::LedFlipped(_)))
            && self.led_direction(&original).is_none()
        {
            return Err("LED direction is unavailable on this Wave:3 firmware".into());
        }
        let mut desired = original;
        for change in changes.drain(..) {
            change.apply(&mut desired);
        }
        self.write_config(original, desired)
    }

    fn restore_hardware(&self, settings: HardwareSettings) -> Result<Settings, String> {
        if !self.model.supports_wave3_uac_controls() {
            return Err(format!(
                "Wave:3 hardware controls are not supported on {}",
                self.model.display_name()
            ));
        }
        settings.validate()?;
        let original = self.read_config()?;
        if settings.led_flipped.is_some() && self.led_direction(&original).is_none() {
            return Err("This Wave:3 firmware does not support the backup's LED direction".into());
        }
        let mut desired = original;
        for control in settings.controls() {
            control.apply(&mut desired);
        }
        let error = match self.write_config(original, desired) {
            Ok(settings) => return Ok(settings),
            Err(error) => error,
        };
        let rollback = self.read_config().and_then(|actual| {
            let mut rollback = actual;
            for field in [0..2, 4..5, 5..6, 7..9, 9..10, 10..12, 12..13, 14..15] {
                if desired[field.clone()] == actual[field.clone()] {
                    rollback[field.clone()].copy_from_slice(&original[field]);
                }
            }
            self.write_config(actual, rollback)
        });
        Err(match rollback {
            Ok(_) => error,
            Err(rollback) => {
                format!("{error}. Restoring previous Wave:3 settings failed: {rollback}")
            }
        })
    }

    fn write_config(
        &self,
        original: [u8; CONFIG_BYTES],
        desired: [u8; CONFIG_BYTES],
    ) -> Result<Settings, String> {
        if desired == original {
            return Ok(self.settings(&original));
        }
        let mut payload = desired;
        self.transfer(self.write, WRITE_CONFIG, 0, &mut payload)?;
        let actual = self.read_config()?;
        if original
            .iter()
            .zip(desired)
            .zip(actual)
            .any(|((&before, expected), result)| before != expected && result != expected)
        {
            return Err("The Wave:3 did not accept the requested setting".into());
        }
        Ok(self.settings(&actual))
    }

    fn settings(&self, config: &[u8; CONFIG_BYTES]) -> Settings {
        let word =
            |bytes: std::ops::Range<usize>| config[bytes].try_into().expect("two-byte setting");
        Settings {
            muted: config[MUTE_BYTE] != 0,
            clipguard: config[CLIPGUARD_BYTE] != 0,
            gain_db: f32::from(u16::from_le_bytes(word(GAIN_BYTES))) / FIXED_POINT_SCALE,
            headphone_db: f32::from(i16::from_le_bytes(word(HEADPHONE_DB_BYTES)))
                / FIXED_POINT_SCALE,
            headphones_muted: config[HEADPHONE_MUTE_BYTE] != 0,
            pc_mix:
                ((f32::from(u16::from_le_bytes(word(PC_MIX_BYTES))) / FIXED_POINT_SCALE).round()
                    as u8)
                    .min(100),
            dial: Dial::ALL.into_iter().find(|mode| *mode as u8 == config[DIAL_BYTE]),
            led_flipped: self.led_direction(config),
            phantom: None,
            low_impedance: None,
            brightness: None,
            wave_fx: None,
            firmware: self.firmware,
            sample_rate: self.current_sample_rate(),
            supported_sample_rates: self.supported_sample_rates.clone(),
            instance_id: self.instance_id.clone(),
            legacy_mic_id: self.legacy_mic_id.clone(),
        }
    }

    fn current_sample_rate(&self) -> Option<u32> {
        let read = self.get_sample_rate?;
        let mut rate = 0;
        (unsafe { read(self.handle, &mut rate) } == 0 && rate != 0).then_some(rate)
    }

    fn led_direction(&self, config: &[u8; CONFIG_BYTES]) -> Option<bool> {
        self.firmware.filter(|&version| version >= LED_DIRECTION_MIN_FIRMWARE).and_then(|_| {
            match config[LED_DIRECTION_BYTE] {
                0 => Some(false),
                1 => Some(true),
                _ => None,
            }
        })
    }

    fn read_device_info(&self) -> Option<[u8; 64]> {
        let mut info = [0; 64];
        let len =
            if matches!(self.model, DeviceModel::WaveXlr | DeviceModel::XlrDock) { 51 } else { 64 };
        let size = self.transfer(self.read, READ_CONFIG, 0x0a, &mut info[..len]).ok()?;
        if size != len as u32 {
            return None;
        }
        Some(info)
    }

    pub(crate) fn dsp_property(&self, data: &mut [u8], write: bool) -> Result<(), String> {
        let function = if write { self.set_dsp } else { self.get_dsp };
        let result = unsafe { function(self.handle, data.as_mut_ptr(), data.len() as u32) };
        status(
            if write { "set Wave Link mixer route" } else { "read Wave Link mixer route" },
            result,
        )
    }

    fn transfer(
        &self,
        operation: Transfer,
        request: u8,
        selector_low: u8,
        data: &mut [u8],
    ) -> Result<u32, String> {
        let mut size = 0;
        let result = unsafe {
            operation(
                self.handle,
                CONFIG_ENTITY,
                request,
                0,
                selector_low,
                data.as_mut_ptr(),
                data.len() as u32,
                &mut size,
                500,
            )
        };
        status("transfer Wave:3 configuration", result)?;
        Ok(size)
    }
}

impl Drop for Device {
    fn drop(&mut self) {
        unsafe { (self.close)(self.handle) };
    }
}

fn symbol<T: Copy>(library: &Library, name: &[u8]) -> Result<T, String> {
    unsafe { library.get::<T>(name).map(|symbol| *symbol) }.map_err(|error| error.to_string())
}

fn status(operation: &str, code: u32) -> Result<(), String> {
    if code == 0 {
        Ok(())
    } else {
        Err(format!("Could not {operation} (Elgato status 0x{code:08X})"))
    }
}

#[cfg(test)]
mod tests {
    use super::{
        CONFIG_BYTES, Control, Device, DeviceModel, DfuStatus, Dial, LED_DIRECTION_BYTE, Settings,
        api_version_supported,
    };

    #[test]
    fn startup_restore_rejects_invalid_effects_in_channel_order() {
        let mut config = crate::config::MixerConfig::default();
        let effect = super::SavedEffect::from_path("relative.dll".into());
        config.strips[0].rack = vec![effect.clone(); super::MAX_EFFECTS + 1];
        config.strips[2].rack.push(effect);
        let mut hardware = super::Controller::noop();
        let (sender, commands) = super::mpsc::channel();
        hardware.controls = Some(sender);
        std::thread::scope(|scope| {
            scope.spawn(|| hardware.restore_effects(&mut config));
        });
        assert!(commands.try_recv().is_err());
        let issues = config.import_effect_issues;
        assert_eq!(issues.len(), super::MAX_EFFECTS + 1);
        assert!(issues[..super::MAX_EFFECTS].iter().all(|s| s.starts_with(super::CHANNELS[0])));
        assert!(issues[super::MAX_EFFECTS].starts_with(super::CHANNELS[2]));
    }

    #[test]
    fn device_model_parses_all_elgato_pids_and_excludes_dfu() {
        assert_eq!(
            DeviceModel::from_instance_id(r"USB\VID_0FD9&PID_0070\6&1234&0&1"),
            Some(DeviceModel::Wave3Mk1)
        );
        assert_eq!(
            DeviceModel::from_instance_id(r"usb\vid_0fd9&pid_006e\6&1234&0&1"),
            Some(DeviceModel::Wave1)
        );
        assert_eq!(
            DeviceModel::from_instance_id(r"USB\VID_0FD9&PID_007D\6&1234&0&1"),
            Some(DeviceModel::WaveXlr)
        );
        assert_eq!(
            DeviceModel::from_instance_id(r"USB\VID_0FD9&PID_0098\6&1234&0&1"),
            Some(DeviceModel::WaveNeo)
        );
        assert_eq!(
            DeviceModel::from_instance_id(r"USB\VID_0FD9&PID_00A6\6&1234&0&1"),
            Some(DeviceModel::XlrDock)
        );
        assert_eq!(
            DeviceModel::from_instance_id(r"ROOT\VID_0FD9&PID_0096\0000"),
            Some(DeviceModel::VirtualAudio)
        );
        assert_eq!(
            DeviceModel::from_instance_id(r"USB\VID_0FD9&PID_00FF\6&1234&0&1"),
            Some(DeviceModel::OtherElgato(0x00FF))
        );
        for dfu_pid in [0x006F, 0x0071, 0x007E, 0x00A7] {
            assert_eq!(DeviceModel::from_pid(dfu_pid), None);
        }
        assert_eq!(DeviceModel::from_instance_id(r"USB\VID_1234&PID_0070\6&1234&0&1"), None);
        assert!(DeviceModel::Wave3Mk1.supports_wave3_uac_controls());
        assert!(DeviceModel::Wave3Mk1.supports_firmware());
        assert!(!DeviceModel::WaveXlr.supports_wave3_uac_controls());
        assert!(DeviceModel::WaveXlr.supports_firmware());
        assert!(!DeviceModel::VirtualAudio.supports_wave3_uac_controls());
        assert!(
            DeviceModel::Wave3Mk1.selection_priority() < DeviceModel::WaveXlr.selection_priority()
        );
        assert!(
            DeviceModel::WaveXlr.selection_priority()
                < DeviceModel::VirtualAudio.selection_priority()
        );
        assert_eq!(DeviceModel::Wave3Mk1.display_name(), "Elgato Wave:3");
        assert_eq!(DeviceModel::WaveXlr.display_name(), "Elgato Wave:XLR");
        assert_eq!(DeviceModel::VirtualAudio.display_name(), "Elgato Virtual Audio");
    }

    #[test]
    fn api_version_accepts_5_12_and_newer_minor_only() {
        assert!(api_version_supported(0x0005_000c));
        assert!(api_version_supported(0x0005_000d));
        assert!(api_version_supported(0x0005_0020));
        assert!(!api_version_supported(0x0005_000b));
        assert!(!api_version_supported(0x0004_000c));
        assert!(!api_version_supported(0x0006_0000));
    }

    fn test_settings() -> Settings {
        Settings {
            muted: false,
            clipguard: false,
            gain_db: 0.0,
            headphone_db: 0.0,
            headphones_muted: false,
            pc_mix: 128,
            dial: None,
            led_flipped: None,
            phantom: None,
            low_impedance: None,
            brightness: None,
            wave_fx: None,
            firmware: None,
            sample_rate: Some(48_000),
            supported_sample_rates: vec![48_000],
            instance_id: r"USB\VID_0FD9&PID_007D\6&1234&0&1".into(),
            legacy_mic_id: "PCM_IN_01_C_00_SD1".into(),
        }
    }

    #[test]
    fn latest_report_replaces_stale_values_without_extra_wakeups() {
        let (publish, reports) = super::Latest::channel();
        for i in 0..1000 {
            assert!(publish(i));
        }
        assert_eq!(reports.take(), Some(999));
        assert_eq!(reports.take(), None);
        assert!(publish(1000));
        drop(publish);
        assert_eq!(reports.recv_timeout(super::Duration::ZERO), Ok(1000));
        assert_eq!(
            reports.recv_timeout(super::Duration::ZERO),
            Err(super::RecvTimeoutError::Disconnected)
        );
    }

    #[test]
    fn concurrent_report_delivery_preserves_the_final_confirmation() {
        let (publish, reports) = super::Latest::channel();
        let worker = std::thread::spawn(move || {
            for value in 1..=10_000 {
                assert!(publish(value));
            }
        });
        let mut last = 0;
        while let Ok(value) = reports.recv_timeout(super::Duration::from_secs(2)) {
            assert!(value > last);
            last = value;
        }
        worker.join().unwrap();
        assert_eq!(last, 10_000);
    }

    #[test]
    fn queued_speech_edits_do_not_overwrite_newer_slider_values() {
        let mut controller = super::Controller::noop();
        let (tx, rx) = super::mpsc::channel();
        controller.controls = Some(tx);
        let mut mic = super::Microphone {
            strength: controller.strength.clone(),
            speech: 0.5,
            ..Default::default()
        };
        for step in 1..=1_000 {
            controller.send(Control::Speech(step as f32 / 1_000.0)).unwrap();
        }
        for edit in rx.try_iter() {
            let Control::Speech(value) = edit else { panic!() };
            assert!(mic.update_strength(value));
            assert_eq!(mic.strength.load(), 1.0);
        }
        assert_eq!(mic.speech, 1.0);
        assert!(!mic.update_strength(0.0));
        mic.error = Some("unavailable".into());
        assert!(!mic.update_strength(0.4));
    }

    #[test]
    fn continuous_drags_yield_to_device_polls_without_losing_commands() {
        use super::{Bus, DriverMix, Duration, Instant, Level, RecvTimeoutError};
        let (tx, rx) = super::mpsc::channel();
        let mut mixes = Bus::ALL.map(DriverMix::new);
        for _ in 0..256 {
            tx.send(Control::Master(Bus::Monitor, Level::new(0.7))).unwrap();
        }
        let (mut pending, refresh) =
            super::apply_mix_edits(rx.try_recv().unwrap(), &rx, &mut mixes, |_| {});
        assert!(!refresh);
        assert!(pending.is_none());
        assert!(matches!(
            super::next_command(&rx, &mut pending, Instant::now()),
            Err(RecvTimeoutError::Timeout)
        ));
        let deadline = Instant::now() + Duration::from_secs(1);
        assert!(matches!(
            super::next_command(&rx, &mut pending, deadline),
            Ok(Control::Master(..))
        ));
        assert_eq!(rx.try_iter().count(), 127);
    }

    #[test]
    fn interleaved_faders_commit_once_per_bus_and_stop_before_mute() {
        use super::{Bus, DriverMix, Level};
        let (tx, rx) = super::mpsc::channel();
        let mut mixes = Bus::ALL.map(DriverMix::new);
        for i in 1..=40 {
            tx.send(Control::MixLevel(Bus::Monitor, 0, Level::new(i as f32 / 64.0))).unwrap();
            tx.send(Control::Master(Bus::Stream, Level::new(i as f32 / 32.0))).unwrap();
            tx.send(Control::EffectsEnabled(Bus::Stream, 2, i % 2 != 0)).unwrap();
        }
        tx.send(Control::Mute(true)).unwrap();
        tx.send(Control::Master(Bus::Stream, Level::new(0.1))).unwrap();
        let mut commits = 0;
        let (next, refresh) = super::apply_mix_edits(
            Control::MixLevel(Bus::Monitor, 1, Level::new(0.5)),
            &rx,
            &mut mixes,
            |_| commits += 1,
        );
        assert_eq!(commits, 2);
        assert!(!refresh);
        assert!(matches!(next, Some(Control::Mute(true))));
        assert!(matches!(rx.try_recv(), Ok(Control::Master(..))));
        assert_eq!(mixes[Bus::Monitor as usize].levels[0].gain, 0.625);
        assert_eq!(mixes[Bus::Monitor as usize].levels[1].gain, 0.5);
        assert_eq!(mixes[Bus::Stream as usize].master.gain, 1.0);
        assert!(!mixes[Bus::Stream as usize].effects_enabled[2]);
    }

    #[test]
    fn level_errors_and_recovery_request_immediate_reports() {
        let (_tx, rx) = super::mpsc::channel();
        let mut mixes = super::Bus::ALL.map(super::DriverMix::new);
        for (error, expected) in [(Some("offline".to_owned()), true), (None, true), (None, false)] {
            let (_, refresh) = super::apply_mix_edits(
                Control::Master(super::Bus::Monitor, super::Level::new(0.8)),
                &rx,
                &mut mixes,
                |mix| mix.error = error.clone(),
            );
            assert_eq!(refresh, expected);
        }
    }

    #[test]
    fn config_batch_stops_at_other_commands_and_counts_only_applied_mutes() {
        let (tx, rx) = super::mpsc::channel();
        tx.send(Control::Mute(false)).unwrap();
        tx.send(Control::KeepMixOnQuit(true)).unwrap();
        tx.send(Control::Mute(true)).unwrap();
        let mut batch = Vec::new();
        let mut revision = super::Revisions::default();
        let pending = super::collect_config(Control::Mute(true), &rx, &mut batch, &mut revision);
        assert!(matches!(pending, Some(Control::KeepMixOnQuit(true))));
        assert_eq!(revision[super::Field::Mute as usize], 2);
        assert!(matches!(batch.as_slice(), [Control::Mute(true), Control::Mute(false)]));
        assert!(matches!(rx.try_recv(), Ok(Control::Mute(true))));
    }

    #[test]
    fn hardware_feedback_waits_only_for_the_edited_field() {
        use super::Field;
        let mut controller = super::Controller::noop();
        let (tx, rx) = super::mpsc::channel();
        controller.controls = Some(tx);
        let mut report = super::Report::new(
            Ok(test_settings()),
            &super::Bus::ALL.map(super::DriverMix::new),
            &super::Microphone::default(),
            Default::default(),
        );
        report.settings.as_mut().unwrap().headphones_muted = false;
        assert_eq!(controller.toggle_headphones(&report, true), Some(true));
        controller.send(Control::Gain(8.0)).unwrap();
        controller.send(Control::KeepMixOnQuit(true)).unwrap();
        assert_eq!(controller.toggle_headphones(&report, true), Some(false));
        assert!(!controller.confirmed(&report, Field::Gain));
        assert!(controller.confirmed(&report, Field::PcMix));
        let mut batch = Vec::new();
        let next =
            super::collect_config(rx.try_recv().unwrap(), &rx, &mut batch, &mut report.revisions);
        assert!(matches!(next, Some(Control::KeepMixOnQuit(true))));
        assert!(controller.confirmed(&report, Field::Gain));
        assert!(!controller.confirmed(&report, Field::HeadphoneMute));
        super::collect_config(rx.try_recv().unwrap(), &rx, &mut batch, &mut report.revisions);
        assert!(matches!(batch.as_slice(), [Control::HeadphoneMute(false)]));
        assert!(controller.confirmed(&report, Field::HeadphoneMute));
        drop(rx);
        assert_eq!(controller.toggle_headphones(&report, false), None);
        assert!(controller.confirmed(&report, Field::HeadphoneMute));
    }

    #[test]
    fn rapid_mute_uses_pending_intent_until_hardware_catches_up() {
        let mut controller = super::Controller::noop();
        let (tx, rx) = super::mpsc::channel();
        controller.controls = Some(tx);
        let mut report = super::Report::new(
            Ok(test_settings()),
            &super::Bus::ALL.map(super::DriverMix::new),
            &super::Microphone::default(),
            Default::default(),
        );
        controller.toggle_mute(&report);
        controller.toggle_mute(&report);
        assert!(matches!(rx.try_recv(), Ok(Control::Mute(true))));
        assert!(matches!(rx.try_recv(), Ok(Control::Mute(false))));
        report.revisions[super::Field::Mute as usize] = 1;
        report.settings.as_mut().unwrap().muted = true;
        controller.toggle_mute(&report);
        assert!(matches!(rx.try_recv(), Ok(Control::Mute(true))));
        report.revisions[super::Field::Mute as usize] = 3;
        report.settings.as_mut().unwrap().muted = false;
        controller.toggle_mute(&report);
        assert!(matches!(rx.try_recv(), Ok(Control::Mute(true))));
        drop(rx);
        controller.toggle_mute(&report);
        assert!(controller.mute.get());
        assert_eq!(controller.revisions[super::Field::Mute as usize].get(), 4);
    }

    #[test]
    fn settings_model_resolves_from_instance_id() {
        let settings = test_settings();
        assert_eq!(settings.model(), DeviceModel::WaveXlr);
        assert!(!settings.supports_wave3_uac_controls());
        assert!(settings.model().supports_firmware());
    }

    #[test]
    #[ignore = "requires a connected Wave:3"]
    fn sample_rate_rejects_unsupported_values_and_keeps_an_already_selected_rate()
    -> Result<(), String> {
        let before = super::probe()?;
        let rate = before.sample_rate.ok_or("Sample rate unavailable")?;
        assert!(super::change_sample_rate(44_100, Some(&before.instance_id)).is_err());
        super::change_sample_rate(rate, Some(&before.instance_id))?;
        let after = super::probe()?;
        assert_eq!(before.sample_rate, after.sample_rate);
        assert_eq!(before.instance_id, after.instance_id);
        Ok(())
    }

    #[test]
    fn firmware_completion_requires_success_after_reentering_app_mode() {
        let mut status = DfuStatus { state: 3, current: 98368, total: 98368, completion: 0 };
        assert_eq!(status.complete(), Ok(false));
        status.state = 4;
        assert_eq!(status.complete(), Ok(false));
        status.state = 5;
        assert_eq!(status.complete(), Ok(true));
        status.completion = 0xee00_0009;
        assert!(status.complete().unwrap_err().contains("0xEE000009"));
        status.state = 6;
        assert!(status.complete().unwrap_err().contains("0xEE000009"));
        status.state = 7;
        assert!(status.complete().unwrap_err().contains("state 7"));
    }

    #[test]
    fn legacy_headphone_curve_matches_the_saved_wave_three_level() {
        use super::{legacy_headphone_db, legacy_headphone_volume};

        assert_eq!(legacy_headphone_db(0.0), Some(-128.0));
        assert_eq!(legacy_headphone_db(6.0 / 13.0), Some(-13.0));
        assert_eq!(legacy_headphone_db(0.5), Some(-11.75));
        assert_eq!(legacy_headphone_db(1.0), Some(0.0));
        assert_eq!(legacy_headphone_db(1.001), None);
        assert_eq!(legacy_headphone_volume(-13 * 256), 6.0 / 13.0);
        for raw in i16::MIN..=0 {
            assert_eq!(
                legacy_headphone_db(legacy_headphone_volume(raw)),
                Some(f32::from(raw) / 256.0)
            );
        }
    }

    #[test]
    #[ignore = "requires a Wave:3 and Elgato's Old Radio preset supplied by OPENWAVE_TEST_RACK_PRESET"]
    fn imports_official_wave_link_effect_preset() -> Result<(), Box<dyn std::error::Error>> {
        use base64::{Engine, engine::general_purpose::STANDARD};
        use std::{path::PathBuf, sync::mpsc, time::Duration};

        let path =
            PathBuf::from(std::env::var_os("OPENWAVE_TEST_RACK_PRESET").ok_or("Missing preset")?);
        let channel = crate::driver_mix::channel("Game").unwrap();
        let controller = super::start();
        let import = |path, replace| {
            let (reply, result) = mpsc::channel();
            controller.send(Control::ImportRack { channel, path, replace, reply })?;
            result.recv_timeout(Duration::from_secs(30)).map_err(|error| error.to_string())?
        };
        let first = import(path.clone(), false)?;
        assert_eq!(first.len(), 2);
        assert_eq!(first[0].file_label(), "reaeq-standalone.dll");
        assert_eq!(first[1].file_label(), "reacomp-standalone.dll");

        let mut invalid: serde_json::Value = serde_json::from_slice(&std::fs::read(path)?)?;
        let state = &mut invalid[0]["filterConfigurations"][1]["filterSettings"];
        let bank = STANDARD.decode(state.as_str().unwrap())?;
        *state = STANDARD.encode(&bank[..28]).into();
        let file = tempfile::NamedTempFile::new()?;
        std::fs::write(file.path(), serde_json::to_vec(&invalid)?)?;
        let error = import(file.path().to_owned(), true)
            .err()
            .ok_or("Invalid preset unexpectedly loaded")?;
        assert!(error.contains("reacomp-standalone.dll"), "{error}");
        for _ in 0..3 {
            controller.reports.recv_timeout(Duration::from_secs(5))?;
        }
        let latest = controller.reports.recv_timeout(Duration::from_secs(5))?;
        assert_eq!(latest.racks[channel].len(), 2);
        for (loaded, imported) in latest.racks[channel].iter().zip(first) {
            assert_eq!(loaded.id, imported.id);
            assert!(loaded.processed() > 0);
        }
        let path = PathBuf::from(std::env::var_os("OPENWAVE_TEST_RACK_PRESET").unwrap());
        let appended = import(path.clone(), false)?;
        assert_eq!(appended.len(), 4);
        let replaced = import(path, true)?;
        assert_eq!(replaced.len(), 2);
        assert!(replaced.iter().all(|effect| !appended.iter().any(|old| old.id == effect.id)));
        Ok(())
    }

    #[test]
    #[ignore = "requires a Wave:3, the Old Radio fixture, ReaPlugs, and Elgato EQ"]
    fn exports_and_reimports_a_mixed_wave_link_rack() -> Result<(), Box<dyn std::error::Error>> {
        use crate::{driver_mix::Bus, plugins::SavedEffect};
        use std::{path::PathBuf, sync::mpsc, time::Duration};

        let fixture =
            PathBuf::from(std::env::var_os("OPENWAVE_TEST_RACK_PRESET").ok_or("Missing preset")?);
        let vst3 = PathBuf::from(std::env::var_os("OPENWAVE_TEST_VST").ok_or("Missing VST3")?);
        let channel = crate::driver_mix::channel("Game").unwrap();
        let controller = super::start();
        let import = |path| -> Result<Vec<SavedEffect>, String> {
            let (reply, result) = mpsc::channel();
            controller.send(Control::ImportRack { channel, path, replace: true, reply })?;
            result.recv_timeout(Duration::from_secs(30)).map_err(|error| error.to_string())?
        };
        let original = import(fixture)?;
        controller
            .send(Control::Rack(channel, super::RackCommand::Add(SavedEffect::from_path(vst3))))?;
        controller.send(Control::Rack(
            channel,
            super::RackCommand::SetMix(original[0].id, Bus::Monitor, false),
        ))?;
        let folder = tempfile::tempdir()?;
        let path = folder.path().join("exported.wavelink");
        let export = || -> Result<(), String> {
            let (reply, result) = mpsc::channel();
            controller.send(Control::ExportRack { channel, path: path.clone(), reply })?;
            result.recv_timeout(Duration::from_secs(30)).map_err(|error| error.to_string())?
        };
        export()?;
        let file = std::fs::read(&path)?;
        let document: serde_json::Value = serde_json::from_slice(&file)?;
        let effects = document[0]["filterConfigurations"].as_array().unwrap();
        assert_eq!(effects.len(), 3);
        assert_eq!(effects[0]["pluginID"], "72656571");
        assert_eq!(effects[1]["pluginID"], "7265636d");
        assert_eq!(effects[2]["pluginID"], "e9514180");
        assert!(export().is_err());
        assert_eq!(std::fs::read(&path)?, file);
        let restored = import(path)?;
        assert_eq!(restored.len(), 3);
        assert_eq!(restored[0].mixes, [true, false, false]);
        assert_eq!(restored[1].mixes, [true, true, false]);
        assert_eq!(restored[2].mixes, [true, true, true]);
        assert!(restored.iter().all(|effect| effect.enabled));
        let input: Vec<_> =
            (0..4096).map(|index| [(index as f32 * 0.091).sin() * 0.1; 2]).collect();
        for (original, restored) in original.iter().zip(&restored) {
            let mut before = input.clone();
            let mut after = input.clone();
            crate::plugins::render_preview(original, &mut before, 48_000, || true)?;
            crate::plugins::render_preview(restored, &mut after, 48_000, || true)?;
            let deviation = before
                .iter()
                .flatten()
                .zip(after.iter().flatten())
                .map(|(before, after)| (before - after).abs())
                .fold(0.0, f32::max);
            assert!(deviation < 1e-5, "{} changed output by {deviation}", original.file_label());
        }
        Ok(())
    }

    #[test]
    fn hardware_controls_preserve_every_other_configuration_byte() {
        let initial = [0x2a; CONFIG_BYTES];
        let mut config = initial;
        Control::Gain(50.0).apply(&mut config);
        Control::Mute(true).apply(&mut config);
        Control::Clipguard(false).apply(&mut config);
        Control::Headphones(-13.5).apply(&mut config);
        Control::HeadphoneMute(true).apply(&mut config);
        Control::PcMix(75).apply(&mut config);
        Control::Dial(Dial::PcMicMix).apply(&mut config);
        Control::LedFlipped(true).apply(&mut config);
        assert_eq!(&config[..2], &0x2800u16.to_le_bytes());
        assert_eq!(&config[4..6], &[1, 0]);
        assert_eq!(&config[7..9], &(-3456i16).to_le_bytes());
        assert_eq!(config[9], 1);
        assert_eq!(&config[10..12], &(75u16 * 256).to_le_bytes());
        assert_eq!(config[12], 3);
        assert_eq!(config[LED_DIRECTION_BYTE], 1);
        assert_eq!(config[15], initial[15]);
        config[..2].copy_from_slice(&initial[..2]);
        config[4..6].copy_from_slice(&initial[4..6]);
        config[7..9].copy_from_slice(&initial[7..9]);
        config[9] = initial[9];
        config[10..12].copy_from_slice(&initial[10..12]);
        config[12] = initial[12];
        config[LED_DIRECTION_BYTE] = initial[LED_DIRECTION_BYTE];
        assert_eq!(config, initial);
    }

    #[test]
    #[ignore = "requires a connected Wave:3 and temporarily reverses its LED direction"]
    fn live_wave3_led_direction_round_trip() -> Result<(), String> {
        let device = Device::open()?;
        let original = device.read_config()?;
        let direction = device.led_direction(&original).ok_or("LED direction unavailable")?;
        let changed = device.update(Control::LedFlipped(!direction));
        let actual = device.read_config();
        let restored = device.update(Control::LedFlipped(direction))?;
        assert_eq!(device.read_config()?, original);
        assert_eq!(restored.led_flipped, Some(direction));
        assert_eq!(changed?.led_flipped, Some(!direction));
        let mut expected = original;
        expected[LED_DIRECTION_BYTE] = u8::from(!direction);
        assert_eq!(actual?, expected);
        Ok(())
    }

    #[test]
    #[ignore = "requires a Wave:3 and temporarily changes gain and headphone level"]
    fn live_wave3_backup_applies_with_gain_lock_enabled() -> Result<(), Box<dyn std::error::Error>>
    {
        use crate::audio::{Control, MonitorStatus};
        use std::{
            sync::mpsc,
            time::{Duration, Instant},
        };

        let device = Device::open()?;
        let original = super::HardwareSettings::from(&device.read()?);
        let (reports, controls) = crate::audio::start();
        let wait_for_lock = || -> Result<(), Box<dyn std::error::Error>> {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                match reports
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))??
                    .gain_lock
                {
                    MonitorStatus::Active => return Ok(()),
                    MonitorStatus::Unavailable(error) => return Err(error.into()),
                    MonitorStatus::Off => {}
                }
            }
        };
        let pause = || -> Result<(), Box<dyn std::error::Error>> {
            let (send, receive) = mpsc::channel();
            controls.send(Control::PauseGainLock(send))?;
            receive.recv_timeout(Duration::from_secs(3))?;
            Ok(())
        };
        controls.send(Control::GainLock(true))?;
        wait_for_lock()?;
        pause()?;
        let changed = super::HardwareSettings {
            gain_db: if original.gain_db >= 1.0 {
                original.gain_db - 1.0
            } else {
                original.gain_db + 1.0
            },
            headphone_db: (original.headphone_db - 1.0).max(-128.0),
            ..original
        };
        let outcome = (|| {
            if super::HardwareSettings::from(&device.restore_hardware(changed)?) != changed {
                return Err("The Wave:3 did not report the restored settings".into());
            }
            controls.send(Control::GainLock(true))?;
            wait_for_lock()?;
            std::thread::sleep(Duration::from_millis(300));
            let actual = super::HardwareSettings::from(&device.read()?);
            Ok::<_, Box<dyn std::error::Error>>(actual)
        })();
        let paused = pause();
        let restored = device.restore_hardware(original);
        paused?;
        assert_eq!(super::HardwareSettings::from(&restored?), original);
        assert_eq!(outcome?, changed);
        Ok(())
    }

    #[test]
    #[ignore = "requires a connected Wave:3 MK.1 and temporarily changes its hardware controls"]
    fn live_wave3_controls_round_trip() -> Result<(), String> {
        let device = Device::open()?;
        let original = device.read()?;
        let mute = device.update(Control::Mute(!original.muted));
        device.update(Control::Mute(original.muted))?;
        let clipguard = device.update(Control::Clipguard(!original.clipguard));
        device.update(Control::Clipguard(original.clipguard))?;
        let target_gain =
            if original.gain_db >= 1.0 { original.gain_db - 1.0 } else { original.gain_db + 1.0 };
        let gain = device.update(Control::Gain(target_gain));
        std::thread::sleep(std::time::Duration::from_millis(300));
        let held_gain = device.read();
        device.update(Control::Gain(original.gain_db))?;
        let target_headphones = if original.headphone_db > -128.0 {
            (original.headphone_db - 1.0).max(-128.0)
        } else {
            -127.0
        };
        let headphones = device.update(Control::Headphones(target_headphones));
        device.update(Control::Headphones(original.headphone_db))?;
        let headphone_mute = device.update(Control::HeadphoneMute(!original.headphones_muted));
        device.update(Control::HeadphoneMute(original.headphones_muted))?;
        let target_mix = if original.pc_mix > 0 { original.pc_mix - 1 } else { 1 };
        let balance = device.update(Control::PcMix(target_mix));
        device.update(Control::PcMix(original.pc_mix))?;
        let current = original.dial.ok_or("Unknown Wave:3 dial mode")?;
        let target_dial = Dial::ALL.into_iter().find(|mode| *mode != current).unwrap();
        let dial = device.update(Control::Dial(target_dial));
        device.update(Control::Dial(current))?;
        assert_ne!(mute?.muted, original.muted);
        assert_ne!(clipguard?.clipguard, original.clipguard);
        assert_eq!(gain?.gain_db, target_gain);
        assert_eq!(held_gain?.gain_db, target_gain);
        assert_eq!(headphones?.headphone_db, target_headphones);
        assert_ne!(headphone_mute?.headphones_muted, original.headphones_muted);
        assert_eq!(balance?.pc_mix, target_mix);
        assert_eq!(dial?.dial, Some(target_dial));
        Ok(())
    }
}
