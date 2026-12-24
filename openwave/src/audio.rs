use crate::driver_mix::{self, Bus};
use crate::latest::Latest;
use crate::level::Level;
use crate::low_cut::LowCut;
use crate::sound_check::{self, SoundCheck};
use crate::wave_endpoints;
use openwave::builtin_dsp::{BuiltinEffectChain, BuiltinEffectConfig};
use openwave::realtime::{AudioThreadGuard, HighResTimer};
use openwave::resampler::AdaptiveRingBuffer;
use std::borrow::Cow;
use std::collections::VecDeque;
use std::os::windows::io::{AsHandle, AsRawHandle, FromRawHandle, OwnedHandle};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;
use std::time::{Duration, Instant};

use wasapi::{
    AudioCaptureClient, AudioClient, AudioClientProperties, AudioRenderClient, Device,
    DeviceEnumerator, DeviceEventCallbacks, Direction, Role, SampleType, StreamCategory,
    StreamMode, StreamOption, TimingMode, WasapiError, WaveFormat, calculate_period_100ns,
};
use windows::Win32::Foundation::{HANDLE, WAIT_OBJECT_0};
use windows::Win32::Media::Audio::{
    AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED, AUDCLNT_E_DEVICE_INVALIDATED,
    AUDCLNT_E_RESOURCES_INVALIDATED, AUDCLNT_E_SERVICE_NOT_RUNNING,
};
use windows::Win32::System::Threading::{CreateEventW, SetEvent, WaitForMultipleObjects};

mod endpoints;

pub(crate) use endpoints::{capture_devices, capture_list, windows_defaults};
use endpoints::{Endpoints, MonitorOutput, is_wave_headphones, resolved_output};
#[cfg(test)]
use endpoints::{MonitorTarget, default_monitor_device, plan_universal_sources};

pub const SAMPLE_RATE: usize = 48_000;
#[cfg(test)]
const FRAME_BYTES: usize = 8;
const HNS_PER_MS: i64 = 10_000;
const DEFAULT_PERIOD_MS: usize = 10;
const FALLBACK_MIN_PERIOD_HNS: i64 = 3 * HNS_PER_MS;
const QUEUE_CAPACITY_MS: usize = 40;
const LOW_LATENCY_TARGET_MS: usize = 4;
const MAX_TARGET_MS: usize = 20;
const JITTER_MARGIN_MS: usize = 2;
// packets from another process come up to 2 ms late on a normal day
const ARRIVAL_MARGIN_MS: usize = 4;
// to the headphones, their clock and our 2 ms rounds never line up. 2 ran dry about once a minute
const OUTPUT_MARGIN_MS: usize = 5;
const MIN_QUEUE_FRAMES: usize = 16;
const MIN_POLL_DELAY: Duration = Duration::from_micros(250);

const fn frames_for_ms(rate: usize, ms: usize) -> usize {
    rate * ms / 1_000
}

fn frames_for_hns(rate: usize, duration: i64) -> usize {
    (rate * duration as usize).div_ceil(1_000 * HNS_PER_MS as usize)
}

fn device_period_frames(client: &AudioClient, rate: usize) -> usize {
    match client.get_device_period() {
        Ok((period, _)) if period > 0 => frames_for_hns(rate, period),
        _ => frames_for_ms(rate, DEFAULT_PERIOD_MS),
    }
}

pub(crate) const fn queue_capacity(rate: usize) -> usize {
    frames_for_ms(rate, QUEUE_CAPACITY_MS)
}

pub const BUFFER_OPTIONS: [u32; 6] = [10, 20, 30, 60, 100, 180];

#[derive(Clone, Copy, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Buffers {
    pub input: u32,
    pub output: u32,
}

impl Default for Buffers {
    fn default() -> Self {
        Self { input: 30, output: 20 }
    }
}

impl Buffers {
    pub fn from_millis(input: u32, output: u32) -> Self {
        let defaults = Self::default();
        Self {
            input: if BUFFER_OPTIONS.contains(&input) { input } else { defaults.input },
            output: if BUFFER_OPTIONS.contains(&output) { output } else { defaults.output },
        }
    }
}

#[derive(Clone, Copy)]
pub struct StreamFormat {
    input_ms: u32,
    output_ms: u32,
    sample_rate: usize,
}

impl StreamFormat {
    pub fn new(buffers: Buffers, sample_rate: usize) -> Self {
        let buffers = Buffers::from_millis(buffers.input, buffers.output);
        Self {
            input_ms: buffers.input,
            output_ms: buffers.output,
            sample_rate,
        }
    }

    fn capture_capacity(self) -> usize {
        frames_for_ms(self.sample_rate, 2 * self.input_ms as usize)
    }
}
pub const WINDOWS_DEFAULT: &str = "windows-default";
pub const AUTOMATIC_OUTPUT: &str = "automatic";
const WASAPI_OPEN_RETRIES: usize = 3;
const WASAPI_RETRY_DELAY: Duration = Duration::from_millis(25);
const GENTLE_TRIM_INTERVAL: usize = 32;
const GENTLE_STRETCH_INTERVAL: usize = 64;
const FADE_FRAMES: usize = 16;
const HIDDEN_SNAPSHOT_INTERVAL: Duration = Duration::from_millis(250);

const DEFAULT_UI_HZ: u32 = 60;
static UI_INTERVAL_US: AtomicU32 = AtomicU32::new(1_000_000 / DEFAULT_UI_HZ);

fn audio_poll_delay(low_latency: bool, elapsed: Duration) -> Duration {
    let interval = Duration::from_millis(if low_latency { 1 } else { 2 });
    interval.saturating_sub(elapsed).max(MIN_POLL_DELAY)
}

fn snapshot_due(
    last: &mut Option<Instant>,
    now: Instant,
    interval: Duration,
    changed: bool,
) -> bool {
    *last = Some(if !changed && let Some(previous) = *last {
        let due = previous + interval;
        if now < due {
            return false;
        }
        if now - due < interval { due } else { now }
    } else {
        now
    });
    true
}

#[derive(Clone, Debug)]
pub struct Reading {
    pub name: Cow<'static, str>,
    pub title: Arc<str>,
    pub channel: Option<usize>,
    pub peak: f32,
    pub stereo_peak: [f32; 2],
    /// what the mixes get, after the effects
    pub after: [f32; 2],
    pub monitor: Level,
    stream: Level,
    pub error: Option<String>,
}

#[derive(Clone, Debug)]
pub enum MonitorStatus {
    Off,
    Active,
    Unavailable(String),
}

#[derive(Default, Clone, Copy, PartialEq, Eq)]
struct MonitorMode {
    enabled: bool,
    exclusive: bool,
    low_latency: bool,
}

pub struct Levels {
    pub sources: Vec<Reading>,
    pub virtual_readings: Vec<VirtualReading>,
    pub monitor: MonitorStatus,
    pub audition: Bus,
    pub outputs: Arc<[AudioEndpoint]>,
    pub selected_output: Option<Arc<str>>,
    pub monitor_is_wave_headphones: bool,
    #[cfg(test)]
    pub fallback_active: bool,
    pub gain_lock: MonitorStatus,
    pub stream_playback: MonitorStatus,
    pub sound_check: sound_check::State,
    #[cfg(test)]
    pub sound_check_rendering: bool,
    pub sound_check_error: Option<String>,
    pub sound_check_waveform: [f32; sound_check::WAVEFORM_BARS],
    pub sound_check_progress: f32,
    pub external_inputs: Arc<[AudioEndpoint]>,
    pub external_status: [MonitorStatus; driver_mix::CHANNELS.len()],
    pub topology_changed: bool,
    pub mix_peak: [[f32; 2]; 2],
    pub custom_peak: Vec<(String, [f32; 2])>,
    pub wave_endpoints: Arc<[Option<wave_endpoints::Endpoint>]>,
    pub endpoint_error: Option<(usize, String)>,
    pub builtin_meters: [openwave::builtin_dsp::BuiltinEffectMeters; driver_mix::CHANNELS.len()],
    pub universal_mode: bool,
    pub latency: Latency,
}

pub struct VirtualReading {
    pub id: Arc<str>,
    pub peak: [f32; 2],
    pub after: [f32; 2],
    pub dsp_meters: openwave::builtin_dsp::BuiltinEffectMeters,
    pub tap: Arc<crate::mic_chain::Tap>,
}

#[derive(Clone)]
pub struct AudioEndpoint {
    pub id: String,
    pub label: String,
}

impl AudioEndpoint {
    pub fn matches(&self, id: &str) -> bool {
        self.id == id || id.strip_prefix("legacy-name:") == Some(self.label.as_str())
    }
}

impl Reading {
    pub(crate) fn new(name: &str, title: &str, error: Option<String>) -> Self {
        let channel = driver_mix::channel(name);
        Self {
            name: match channel {
                Some(index) => Cow::Borrowed(driver_mix::CHANNELS[index]),
                None => Cow::Owned(name.to_owned()),
            },
            title: title.into(),
            channel,
            peak: 0.0,
            stereo_peak: [0.0; 2],
            after: [0.0; 2],
            monitor: Level::new(if name == "Mic In" { 0.0 } else { 1.0 }),
            stream: Level::new(1.0),
            error,
        }
    }

    pub(crate) fn stream_level(&self) -> Level {
        self.stream
    }
}

pub type Snapshot = Result<Levels, String>;

fn hold_peak(held: &mut [f32; 2], peak: [f32; 2]) {
    held[0] = held[0].max(peak[0]);
    held[1] = held[1].max(peak[1]);
}

fn merge_peaks(previous: &Snapshot, next: &mut Snapshot) {
    let (Ok(old), Ok(new)) = (previous, next) else { return };
    for (before, after) in old.sources.iter().zip(&mut new.sources) {
        if before.name == after.name {
            after.peak = after.peak.max(before.peak);
            hold_peak(&mut after.stereo_peak, before.stereo_peak);
            hold_peak(&mut after.after, before.after);
        }
    }
    for (i, after) in new.virtual_readings.iter_mut().enumerate() {
        if let Some(before) = old
            .virtual_readings
            .get(i)
            .filter(|r| r.id == after.id)
            .or_else(|| old.virtual_readings.iter().find(|r| r.id == after.id))
        {
            hold_peak(&mut after.peak, before.peak);
            hold_peak(&mut after.after, before.after);
        }
    }
    for (before, after) in old.mix_peak.iter().zip(&mut new.mix_peak) {
        hold_peak(after, *before);
    }
    for (id, after) in &mut new.custom_peak {
        if let Some((_, before)) = old.custom_peak.iter().find(|(other, _)| other == id) {
            hold_peak(after, *before);
        }
    }
}

pub fn probe_endpoints() -> Result<(), WasapiError> {
    wasapi::initialize_mta().ok()?;
    let result = (|| {
        let enumerator = DeviceEnumerator::new()?;
        for direction in [Direction::Capture, Direction::Render] {
            for device in &enumerator.get_device_collection(direction)? {
                let device = device?;
                let name = device.get_friendlyname()?;
                if let Some(channel) = wave_endpoints::channel_name(&device) {
                    println!("{channel}: {name}");
                }
            }
        }
        Ok(())
    })();
    unsafe { wasapi::deinitialize() };
    result
}

pub enum Control {
    RequestSnapshot(fn()),
    VirtualGraph(crate::vdev_mixer::Graph),
    VirtualRoute(crate::vdev_mixer::Route),
    VirtualMaster(String, Level),
    VirtualPlayback(String, Option<String>),
    VirtualChannelMix(String, crate::vdev_mixer::ChannelMix),
    Refresh(StreamFormat, Option<String>),
    Monitor(bool),
    MonitorLevel(Cow<'static, str>, Level),
    MonitorMaster(Level),
    StreamLevel(Cow<'static, str>, Level),
    StreamMaster(Level),
    Output(String),
    FallbackOutput(bool),
    ExclusiveMonitor(bool),
    UltraLowLatency(bool),
    GainLock(bool),
    PauseGainLock(Sender<()>),
    StreamPlayback(Option<String>),
    Audition(Bus),
    DriverMixActive(Bus, bool),
    DirectHeadphonesActive(bool),
    LowCut(bool, bool),
    SoundCheck(sound_check::Command),
    SoundCheckPreview(sound_check::Effects),
    SoundCheckBuiltinDsp(BuiltinEffectConfig),
    ChannelBuiltinDsp(usize, BuiltinEffectConfig),
    // answers once it is done, with a buffer to free over there
    Take(crate::take::Command, Sender<Vec<[f32; 2]>>),
    ExternalInput(usize, Option<String>),
    EditEndpoint(usize, wave_endpoints::Edit),
}

pub struct Controls {
    sender: Sender<Control>,
    wake: Option<Arc<AudioEvent>>,
    pub take: Arc<crate::take::View>,
}

impl Controls {
    pub fn set_ui_interval(&self, interval: Option<Duration>, notify: fn()) {
        let micros = interval.map_or(0, |d| d.as_micros() as u32);
        if UI_INTERVAL_US.swap(micros, Ordering::Relaxed) == 0 && micros != 0 {
            let _ = self.send(Control::RequestSnapshot(notify));
        }
    }

    fn channel() -> (Self, Receiver<Control>) {
        let (sender, commands) = mpsc::channel();
        let wake = AudioEvent::new(false).ok().map(Arc::new);
        (Self { sender, wake, take: Arc::default() }, commands)
    }

    pub fn disconnected() -> Self {
        Self { sender: mpsc::channel().0, wake: None, take: Arc::default() }
    }

    pub fn send(&self, command: Control) -> Result<(), mpsc::SendError<()>> {
        self.sender.send(command).map_err(|_| mpsc::SendError(()))?;
        if let Some(wake) = &self.wake {
            wake.signal();
        }
        Ok(())
    }
}

pub fn start() -> (Latest<Snapshot>, Controls) {
    start_with_buffers(Buffers::default())
}

pub fn start_with_buffers(buffers: Buffers) -> (Latest<Snapshot>, Controls) {
    let (receiver, control, _) = start_worker(StreamFormat::new(buffers, SAMPLE_RATE), None);
    (receiver, control)
}

pub fn start_worker(
    format: StreamFormat,
    primary: Option<String>,
) -> (Latest<Snapshot>, Controls, thread::JoinHandle<()>) {
    start_with_hosts(format, primary, &Default::default())
}

pub(crate) type CaptureProcessors = std::collections::HashMap<String, crate::mic_chain::Shared>;

pub fn start_with_hosts(
    mut format: StreamFormat,
    mut primary: Option<String>,
    hosts: &CaptureProcessors,
) -> (Latest<Snapshot>, Controls, thread::JoinHandle<()>) {
    let processors: CaptureProcessors = hosts.clone();
    let (publish, receiver) = Latest::channel_with(merge_peaks);
    let (control, commands) = Controls::channel();
    let wake = control.wake.clone();
    let take_view = control.take.clone();
    let worker = thread::spawn(move || {
        let _rt_guard = AudioThreadGuard::enter();
        let initialized = wasapi::initialize_mta().ok();
        let result = match initialized {
            Ok(()) => {
                let mut sound_check = SoundCheck::new(format.sample_rate);
                let mut sound_check_dsp = BuiltinEffectChain::new(
                    format.sample_rate as f64,
                    BuiltinEffectConfig::default(),
                );
                let mut virtual_graph = None;
                let mut take = crate::take::Take::new(take_view.clone(), format.sample_rate);
                loop {
                    let result = run_audio_session(
                        &publish,
                        &commands,
                        wake.as_deref(),
                        (format, primary.as_deref(), &processors),
                        &mut sound_check,
                        &mut sound_check_dsp,
                        &mut virtual_graph,
                        &mut take,
                    );
                    take.stop();
                    sound_check.update(sound_check::Command::Stop);
                    sound_check_dsp.reset();
                    let (next, id) = match result {
                        Ok(Some(next)) => next,
                        Ok(None) => break,
                        Err(error) => {
                            if !publish(Err(error.to_string())) {
                                break;
                            }
                            let Some(next) = commands.iter().find_map(|command| match command {
                                Control::Refresh(buffers, id) => Some((buffers, id)),
                                _ => None,
                            }) else {
                                break;
                            };
                            next
                        }
                    };
                    if next.sample_rate != format.sample_rate {
                        take = crate::take::Take::new(take_view.clone(), next.sample_rate);
                        sound_check = SoundCheck::new(next.sample_rate);
                        sound_check_dsp.set_sample_rate(next.sample_rate as f64);
                    }
                    primary = id;
                    format = next;
                }
                unsafe { wasapi::deinitialize() };
                Ok(())
            }
            Err(error) => Err(error.to_string()),
        };
        if let Err(error) = result {
            publish(Err(error));
        }
    });
    (receiver, control, worker)
}

fn run_audio_session(
    publish: &impl Fn(Snapshot) -> bool,
    commands: &Receiver<Control>,
    wake: Option<&AudioEvent>,
    (buffers, primary, processors): (StreamFormat, Option<&str>, &CaptureProcessors),
    sound_check: &mut SoundCheck,
    sound_check_dsp: &mut BuiltinEffectChain,
    virtual_graph: &mut Option<crate::vdev_mixer::Graph>,
    take: &mut crate::take::Take,
) -> Result<Option<(StreamFormat, Option<String>)>, WasapiError> {
    let enumerator = DeviceEnumerator::new()?;
    let (default_changed, notifications) = mpsc::sync_channel(1);
    let mut callbacks = DeviceEventCallbacks::new();
    let topology_changed = Arc::new(AtomicBool::new(false));
    let changed = topology_changed.clone();
    callbacks.set_device_state_callback(move |_, _| changed.store(true, Ordering::Release));
    let changed = topology_changed.clone();
    callbacks.set_device_added_callback(move |_| changed.store(true, Ordering::Release));
    let changed = topology_changed.clone();
    callbacks.set_device_removed_callback(move |_| changed.store(true, Ordering::Release));
    callbacks.set_default_device_callback(move |direction, role, _| {
        if direction == Direction::Render && matches!(role, Role::Console) {
            let _ = default_changed.try_send(());
        }
    });
    let _notifications = enumerator.register_notification_callback(callbacks).ok();
    let mut devices = Endpoints::discover(&enumerator, buffers, primary, processors)?;
    let mut output = MonitorOutput::new(&devices);
    let sources = &mut devices.sources;
    let mut external: [_; driver_mix::CHANNELS.len()] = std::array::from_fn(|_| None);
    let mut external_status = std::array::from_fn(|_| MonitorStatus::Off);
    let mut external_routes: [ForwardRoute; driver_mix::CHANNELS.len()] = Default::default();
    let mut monitor = None;
    let mut virtual_headphones = None;
    let mut virtual_headphones_requested = false;
    let mut mode = MonitorMode::default();
    let mut direct_headphones_active = false;
    let mut bridge = MonitorBridge::default();
    let mut status = MonitorStatus::Off;
    let mut stream_playback = None;
    let mut stream_route = ForwardRoute::default();
    let mut stream_status = MonitorStatus::Off;
    let mut custom_playback: std::collections::HashMap<String, (String, Render)> =
        std::collections::HashMap::new();
    let mut custom_playback_dirty = true;
    let mut low_cut = None;
    let mut channel_dsp: [BuiltinEffectChain; driver_mix::CHANNELS.len()] =
        std::array::from_fn(|_| {
            BuiltinEffectChain::new(buffers.sample_rate as f64, BuiltinEffectConfig::default())
        });
    let mut masters = [Level::new(1.0); 2];
    let names: Vec<_> = sources.iter().map(|(reading, _)| reading.name.to_string()).collect();
    let mut virtual_mix = None;
    if let Some(graph) = virtual_graph.as_ref() {
        configure_virtual_mix(&mut virtual_mix, graph, &names, sources, buffers.sample_rate);
    }
    let mut audition = Bus::Monitor;
    let mut driver_mixes = [false; 2];
    let mut driver_meter: [Option<Capture>; 2] = [None, None];
    let mut feed_bus = None;
    let mut playback = SoundCheckPlayback::default();
    let mut take_render: Option<Render> = None;
    let mut wave_endpoints = wave_endpoints::snapshot();
    let mut endpoint_error = None;
    let mut gain_lock = None;
    let mut gain_lock_status = MonitorStatus::Off;
    let timer = HighResTimer::new();
    let mut last_snapshot: Option<Instant> = None;
    let mut held_source_peaks = vec![[0.0_f32; 2]; sources.len()];
    let mut held_mix_peak = [[0.0_f32; 2]; 2];
    let mut pending_command = None;
    let mut graph_changed = virtual_mix.is_some();
    loop {
        let mut state_changed = false;
        let mut snapshot_ready = None;
        let default_changed = notifications.try_recv().is_ok();
        let previous_mode = mode;
        let previous_meters = polling_meters(driver_mixes, bridge.bus());
        let mut pending_output = None;
        let mut external_changed = false;
        let mut driver_update = [false; 2];
        let mut retry_monitor = false;
        for command in pending_command.take().into_iter().chain(commands.try_iter()) {
            state_changed = true;
            match command {
                Control::RequestSnapshot(notify) => snapshot_ready = Some(notify),
                Control::Refresh(buffers, id) => return Ok(Some((buffers, id))),
                Control::VirtualGraph(graph) => {
                    graph_changed = true;
                    configure_virtual_mix(
                        &mut virtual_mix,
                        &graph,
                        &names,
                        sources,
                        buffers.sample_rate,
                    );
                    *virtual_graph = Some(graph);
                }
                Control::VirtualMaster(id, level) => {
                    if let Some(graph) = virtual_graph {
                        if let Some(mixer) = &mut virtual_mix {
                            mixer.update_master(graph, &id, level);
                        }
                        graph.config.set_master(&id, level);
                    }
                }
                Control::VirtualPlayback(id, device) => {
                    if let Some(graph) = virtual_graph {
                        if let Some(mixer) = &mut virtual_mix {
                            mixer.update_playback(&id, device.clone());
                        }
                        graph.config.set_playback(&id, device);
                    }
                    custom_playback_dirty = true;
                }
                Control::VirtualRoute(route) => {
                    if let Some(graph) = virtual_graph {
                        if let Some(mixer) = &mut virtual_mix {
                            mixer.update_gain(graph, &names, &route);
                        }
                        graph.config.set_route(route);
                    }
                }
                Control::VirtualChannelMix(id, mix) => {
                    if let Some(graph) = virtual_graph {
                        graph.channel_mix.insert(id.clone(), mix.clone());
                    }
                    if let Some(mixer) = &mut virtual_mix
                        && let Some(input) =
                            mixer.inputs.iter_mut().find(|input| input.id.as_ref() == id)
                    {
                        input.set_mix(mix);
                    }
                }
                Control::Monitor(enabled) => {
                    mode.enabled = enabled;
                    retry_monitor |= enabled && matches!(status, MonitorStatus::Unavailable(_));
                }
                Control::MonitorMaster(level) => masters[Bus::Monitor as usize] = level.sanitize(),
                Control::StreamMaster(level) => masters[Bus::Stream as usize] = level.sanitize(),
                Control::Audition(bus) if bus != Bus::MicrophoneFx => audition = bus,
                Control::Audition(_) => {}
                Control::DriverMixActive(bus, enabled) => {
                    if let Some(active) = driver_mixes.get_mut(bus as usize) {
                        *active = enabled;
                        driver_update[bus as usize] = true;
                    }
                }
                Control::DirectHeadphonesActive(active) => direct_headphones_active = active,
                Control::ExclusiveMonitor(enabled) => mode.exclusive = enabled,
                Control::UltraLowLatency(enabled) => mode.low_latency = enabled,
                Control::Output(id) => pending_output = Some(id),
                Control::FallbackOutput(enabled) => output.fallback = enabled,
                Control::GainLock(enabled) => {
                    if !enabled {
                        gain_lock = None;
                        gain_lock_status = MonitorStatus::Off;
                    } else if gain_lock.is_none() {
                        match devices.microphone.as_ref().map(wave_endpoints::MicGainLock::open) {
                            Some(Ok(lock)) => gain_lock = Some(lock),
                            Some(Err(error)) => {
                                gain_lock_status = MonitorStatus::Unavailable(error.to_string())
                            }
                            None => {
                                gain_lock_status = MonitorStatus::Unavailable(
                                    "The microphone is unavailable".into(),
                                )
                            }
                        }
                    }
                }
                Control::PauseGainLock(reply) => {
                    gain_lock = None;
                    gain_lock_status = MonitorStatus::Off;
                    let _ = reply.send(());
                }
                Control::StreamPlayback(id) => stream_route.pending = Some(id),
                Control::LowCut(enabled, hz80) => {
                    if enabled != low_cut.is_some()
                        || low_cut.as_ref().is_some_and(|pair: &[LowCut; 2]| pair[0].hz80 != hz80)
                    {
                        low_cut = enabled.then(|| {
                            std::array::from_fn(|_| LowCut::at(buffers.sample_rate as f64, hz80))
                        });
                    }
                }
                Control::SoundCheck(command) => {
                    let command = sound_check.resolve_toggle(command);
                    playback = SoundCheckPlayback::default();
                    if command == sound_check::Command::Record
                        && !sources
                            .iter()
                            .any(|(source, capture)| source.name == "Mic In" && capture.is_some())
                    {
                        playback.error = Some("The microphone is unavailable".into());
                    } else {
                        if command != sound_check::Command::Record {
                            sound_check_dsp.reset();
                        }
                        sound_check.update(command);
                    }
                }
                Control::SoundCheckPreview(effects) => {
                    playback.error = None;
                    sound_check.preview(effects);
                }
                Control::SoundCheckBuiltinDsp(config) => {
                    sound_check_dsp.apply_config(&config);
                }
                Control::Take(command, reply) => {
                    take_render = None;
                    if let crate::take::Command::Record(strip, _) = command
                        && !sources.iter().any(|(r, c)| r.channel == Some(strip) && c.is_some())
                    {
                        take.fail("That mic is not connected.");
                        let _ = reply.send(Vec::new());
                        continue;
                    }
                    let _ = reply.send(take.command(command));
                }
                Control::ChannelBuiltinDsp(channel, config) => {
                    if let Some(chain) = channel_dsp.get_mut(channel) {
                        chain.apply_config(&config);
                    }
                }
                Control::ExternalInput(slot, id) => {
                    if let Some(route) = external_routes.get_mut(slot) {
                        route.pending = Some(id);
                        external_changed = true;
                    }
                }
                Control::EditEndpoint(channel, edit) => {
                    endpoint_error =
                        wave_endpoints::edit(channel, edit).err().map(|error| (channel, error));
                    wave_endpoints = wave_endpoints::snapshot();
                    if let Some(Some(endpoint)) = wave_endpoints.get(channel)
                        && let Some((reading, _)) =
                            sources.iter_mut().find(|(reading, _)| reading.channel == Some(channel))
                    {
                        reading.title = endpoint.name().into();
                    }
                }
                Control::MonitorLevel(name, level) => {
                    if let Some((reading, _)) =
                        sources.iter_mut().find(|(reading, _)| reading.name == name)
                    {
                        reading.monitor = level.sanitize();
                    }
                }
                Control::StreamLevel(name, level) => {
                    if let Some((reading, _)) =
                        sources.iter_mut().find(|(reading, _)| reading.name == name)
                    {
                        reading.stream = level.sanitize();
                    }
                }
            }
        }
        if let Some(lock) = &gain_lock {
            match lock.maintain() {
                Ok(true) => gain_lock_status = MonitorStatus::Active,
                Ok(false) => {}
                Err(error) => gain_lock_status = MonitorStatus::Unavailable(error.to_string()),
            }
        }
        if let Some(id) = pending_output {
            output.select(id, &devices.outputs, devices.automatic_output);
            retry_monitor |=
                matches!(status, MonitorStatus::Unavailable(_)) || bridge.failed_bus.is_some();
        }
        let target_changed = output.refresh(&enumerator, default_changed, retry_monitor);
        state_changed |= target_changed || (default_changed && output.uses_default());
        if target_changed {
            playback.render = None;
        }
        let MonitorMode {
            enabled: monitor_requested,
            exclusive: exclusive_requested,
            low_latency: ultra_low_latency,
        } = mode;
        let latency_changed = previous_mode.low_latency != ultra_low_latency;
        if latency_changed {
            for (_, capture) in sources.iter_mut() {
                if let Some(stream) = capture {
                    stream.pending.reset_monitor(ultra_low_latency, buffers);
                }
            }
        }
        let mut reopen = target_changed || retry_monitor || previous_mode != mode;
        if reopen {
            bridge = MonitorBridge::default();
            monitor = None;
        }
        let stream_change = stream_route.take_change(stream_playback.is_some(), latency_changed);
        if let Some(id) = stream_change {
            let output = id.and_then(|id| resolved_output(&devices.outputs, id));
            (stream_playback, stream_status) = switch_forward(
                (stream_playback.take().map(|(source, _)| source), None),
                id.is_some(),
                devices.mix_inputs[Bus::Stream as usize].as_ref(),
                output.map(|index| &devices.outputs[index].1),
                buffers,
                ultra_low_latency,
            );
        }
        if external_changed || latency_changed {
            for (slot, route) in external_routes.iter_mut().enumerate() {
                let (keep_input, keep_output) = route.external_reuse(latency_changed);
                let Some(id) = route.take_change(external[slot].is_some(), latency_changed) else {
                    continue;
                };
                let input =
                    id.and_then(|id| devices.external_inputs.iter().find(|(ep, _)| ep.id == id));
                let (source, render) = external[slot].take().unzip();
                (external[slot], external_status[slot]) = switch_forward(
                    (source.filter(|_| keep_input), render.filter(|_| keep_output)),
                    id.is_some(),
                    input.map(|(_, device)| device),
                    devices.channel_outputs[slot].as_ref(),
                    buffers,
                    ultra_low_latency,
                );
            }
        }
        if graph_changed || latency_changed || custom_playback_dirty {
            custom_playback_dirty = false;
            if let Some(mixer) = &mut virtual_mix {
                custom_playback.retain(|id, (dev_id, _)| {
                    !latency_changed
                        && mixer
                            .outputs
                            .iter()
                            .any(|o| o.id == *id && o.playback.as_deref() == Some(dev_id.as_str()))
                });
                for output in &mut mixer.outputs {
                    let Some(dev_id) = output.playback.as_deref() else {
                        continue;
                    };
                    if custom_playback.contains_key(&output.id) {
                        continue;
                    }
                    if let Some(index) = resolved_output(&devices.outputs, dev_id)
                        && let (Some(render), _) = open_monitor(
                            ultra_low_latency,
                            Some(&devices.outputs[index].1),
                            buffers,
                            None,
                        )
                    {
                        output
                            .playback_buf
                            .set_virtual_target(buffers.sample_rate, Some(render.pull_frames));
                        custom_playback.insert(output.id.clone(), (dev_id.to_owned(), render));
                    }
                }
            } else {
                custom_playback.clear();
            }
        }
        let (current_target, render_id) = output.current(&devices.outputs);
        let wave_headphones = is_wave_headphones(render_id, devices.headphones_id.as_deref());
        let direct_hp_now = direct_headphones_active && wave_headphones;
        let has_virtual_inputs = virtual_mix.as_ref().is_some_and(|mixer| !mixer.inputs.is_empty());
        let use_bridge = ultra_low_latency
            && monitor_requested
            && !wave_headphones
            && driver_mixes[audition as usize]
            && !has_virtual_inputs
            && sound_check.state != sound_check::State::Playing;
        let endpoints =
            render_id.zip(devices.mix_inputs[audition as usize].as_ref()).filter(|_| use_bridge);
        let bridge_changed = bridge.sync(
            audition,
            endpoints,
            &mut monitor,
            buffers.sample_rate,
            exclusive_requested,
        );
        let bridge_failed = bridge.poll(&mut held_mix_peak[audition as usize], &topology_changed);
        if bridge_changed || bridge_failed {
            state_changed = true;
            if bridge.active.is_some() {
                status = MonitorStatus::Active;
            } else {
                reopen = true;
            }
        }
        if reopen && bridge.active.is_none() {
            (monitor, status) =
                open_monitor_or_direct(mode, current_target, wave_headphones, buffers);
        }
        let want_virtual_headphones = monitor_requested && wave_headphones && has_virtual_inputs;
        if virtual_headphones_requested != want_virtual_headphones
            || (want_virtual_headphones && reopen)
        {
            virtual_headphones_requested = want_virtual_headphones;
            virtual_headphones = None;
            if want_virtual_headphones {
                (virtual_headphones, status) =
                    open_monitor(ultra_low_latency, current_target, buffers, None);
            } else if direct_hp_now && monitor_requested {
                status = MonitorStatus::Active;
            }
            state_changed = true;
        }
        if (reopen || graph_changed || stream_change.is_some())
            && let Some(mixer) = &mut virtual_mix
        {
            if graph_changed || latency_changed {
                graph_changed = false;
                mixer.set_output_latency(ultra_low_latency);
                for (_, source) in sources.iter_mut() {
                    if let Some(tap) = source.as_mut().and_then(|s| s.virtual_tap.as_mut()) {
                        tap.set_latency(buffers.sample_rate, ultra_low_latency);
                    }
                }
            }
            let monitor_target =
                monitor.as_ref().or(virtual_headphones.as_ref()).map(|render| render.pull_frames);
            let stream_target = stream_playback.as_ref().map(|(_, render)| render.pull_frames);
            for input in &mut mixer.inputs {
                if reopen {
                    input.monitor.clear();
                }
                if stream_change.is_some() {
                    input.stream_playback.clear();
                }
                input.monitor.set_virtual_target(buffers.sample_rate, monitor_target);
                input.stream_playback.set_virtual_target(buffers.sample_rate, stream_target);
            }
        }
        let exclusive_sound_check = sound_check.state == sound_check::State::Playing
            && monitor.as_ref().is_some_and(|r| r.exclusive);
        let render_frames =
            monitor.as_ref().filter(|_| !exclusive_sound_check).map(|r| r.target_frames);
        let wanted_feed = (!wave_headphones
            && bridge.active.is_none()
            && render_frames.is_some()
            && driver_mixes[audition as usize])
            .then_some(audition);
        let feed_changed = wanted_feed != feed_bus;
        feed_bus = wanted_feed;
        if feed_changed && feed_bus.is_none() && (monitor.is_some() || bridge.active.is_some()) {
            status = MonitorStatus::Active;
        }
        let meters = polling_meters(driver_mixes, bridge.bus());
        for (index, update) in driver_update.into_iter().enumerate() {
            let feeding = feed_bus.is_some_and(|bus| bus as usize == index);
            if !(update
                || meters[index] != previous_meters[index]
                || feeding && (feed_changed || reopen))
            {
                continue;
            }
            let slot = &mut driver_meter[index];
            let reset = feed_changed || latency_changed || slot.is_none();
            let result = sync_driver_capture(slot, meters[index], || {
                let device = devices.mix_inputs[index].as_ref().ok_or_else(|| {
                    format!("The {} virtual mix is unavailable", Bus::ALL[index].name())
                })?;
                Capture::open(device, buffers).map_err(|e| e.to_string())
            });
            if feeding {
                if reset && let Some(source) = slot {
                    source.pending.reset_monitor(ultra_low_latency, buffers);
                }
                status = result.map_or_else(MonitorStatus::Unavailable, |_| MonitorStatus::Active);
            }
        }
        let driver_feed = feed_bus.and_then(|bus| driver_meter[bus as usize].as_mut());
        let source_render = render_frames.filter(|_| feed_bus.is_none());
        let poll_started = Instant::now();
        for (index, (reading, capture)) in sources.iter_mut().enumerate() {
            if let Some(stream) = capture {
                let filter = if reading.name == "Mic In" { low_cut.as_mut() } else { None };
                let dsp = reading
                    .channel
                    .and_then(|ch| channel_dsp.get_mut(ch))
                    .filter(|chain| chain.is_active());
                let check = (reading.name == "Mic In"
                    && sound_check.state == sound_check::State::Recording)
                    .then_some(&mut *sound_check);
                let take =
                    (reading.channel == Some(take.strip) && take.active()).then_some(&mut *take);
                stream.muted = reading.channel.is_some_and(crate::mic_chain::muted);
                match stream.read(source_render, filter, dsp, check, take) {
                    Ok(peak) => {
                        hold_peak(&mut held_source_peaks[index], peak);
                    }
                    Err(error) => {
                        observe_invalidation(&topology_changed, &error);
                        held_source_peaks[index] = [0.0; 2];
                        reading.peak = 0.0;
                        reading.stereo_peak = [0.0; 2];
                        reading.error = Some(error.to_string());
                        state_changed = true;
                        if reading.name == "Mic In"
                            && sound_check.state == sound_check::State::Recording
                        {
                            playback.error = Some(error.to_string());
                            sound_check.update(sound_check::Command::Stop);
                        }
                        *capture = None;
                    }
                }
            }
        }
        let audition_render = if wave_headphones { &mut virtual_headphones } else { &mut monitor };
        if let Some(mixer) = &mut virtual_mix {
            let monitoring = !exclusive_sound_check
                && audition_render.is_some()
                && (wave_headphones || driver_feed.is_some() || feed_bus.is_none());
            mixer.process(
                sources,
                masters,
                &mut held_mix_peak,
                monitoring,
                stream_playback.is_some(),
            );
            for output in &mut mixer.outputs {
                if let Some((_, render)) = custom_playback.get_mut(&output.id)
                    && let Err(error) = render.write_virtual(&mut output.playback_buf)
                {
                    observe_invalidation(&topology_changed, &error);
                    custom_playback.remove(&output.id);
                    state_changed = true;
                }
            }
        }
        if !exclusive_sound_check && let Some(render) = audition_render {
            let virtual_inputs =
                virtual_mix.as_mut().map_or(&mut [][..], |mixer| mixer.inputs.as_mut_slice());
            let result = if wave_headphones {
                render.write(
                    &mut [],
                    audition,
                    masters[audition as usize].effective(),
                    virtual_inputs,
                )
            } else if let Some(source) = driver_feed {
                render.forward_mix(
                    source,
                    virtual_inputs,
                    audition,
                    masters[audition as usize].effective(),
                    false,
                )
            } else if feed_bus.is_none() {
                render.write(
                    sources,
                    audition,
                    masters[audition as usize].effective(),
                    virtual_inputs,
                )
            } else {
                Ok([0.0; 2])
            };
            match result {
                Ok(peak) => {
                    hold_peak(&mut held_mix_peak[audition as usize], peak);
                }
                Err(error) => {
                    observe_invalidation(&topology_changed, &error);
                    if wave_headphones {
                        virtual_headphones = None;
                    } else {
                        monitor = None;
                    }
                    status = MonitorStatus::Unavailable(error.to_string());
                    state_changed = true;
                }
            }
        }
        if let Some((source, render)) = &mut stream_playback
            && let Err(error) = render.forward_mix(
                source,
                virtual_mix.as_mut().map_or(&mut [][..], |mixer| mixer.inputs.as_mut_slice()),
                Bus::Stream,
                masters[Bus::Stream as usize].effective(),
                true,
            )
        {
            observe_invalidation(&topology_changed, &error);
            stream_playback = None;
            stream_status = MonitorStatus::Unavailable(error.to_string());
            state_changed = true;
        }
        for (pair, status) in external.iter_mut().zip(&mut external_status) {
            if let Some((source, render)) = pair
                && let Err(error) = render.forward(source)
            {
                observe_invalidation(&topology_changed, &error);
                *pair = None;
                *status = MonitorStatus::Unavailable(error.to_string());
                state_changed = true;
            }
        }
        for (index, capture) in driver_meter.iter_mut().enumerate() {
            if feed_bus.is_some_and(|bus| bus as usize == index) {
                continue;
            }
            if let Some(source) = capture {
                match source.read(None, None, None, None, None) {
                    Ok(peak) => {
                        hold_peak(&mut held_mix_peak[index], peak);
                    }
                    Err(error) => {
                        observe_invalidation(&topology_changed, &error);
                        *capture = None;
                        state_changed = true;
                    }
                }
            }
        }
        take.check_lapse();
        if take.playing() {
            take.level = virtual_mix
                .as_ref()
                .and_then(|mixer| {
                    mixer.sent_level(sources, masters, take.strip, take.mix.as_deref())
                })
                .unwrap_or(1.0);
        }
        if !take.playing() {
            take_render = None;
        } else {
            // a stream of its own, so it plays with hear yourself off and at its own volume
            if take_render.is_none() {
                match open_monitor(false, current_target, buffers, None) {
                    (Some(render), _) => {
                        take.out.set_virtual_target(buffers.sample_rate, Some(render.pull_frames));
                        take_render = Some(render);
                    }
                    (None, MonitorStatus::Unavailable(error)) => take.fail(&error),
                    (None, _) => take.fail("There is nothing to play it on."),
                }
            }
            if let Some(render) = &mut take_render
                && let Err(error) = render.write_virtual(&mut take.out)
            {
                observe_invalidation(&topology_changed, &error);
                take.fail(&error.to_string());
            }
        }
        state_changed |= playback.poll(
            (sound_check, sound_check_dsp),
            monitor.as_mut(),
            current_target,
            buffers,
            &topology_changed,
        );
        let interval_us = UI_INTERVAL_US.load(Ordering::Relaxed);
        let ui_visible = interval_us != 0;
        let snapshot_interval = if ui_visible {
            Duration::from_micros(interval_us.into())
        } else {
            HIDDEN_SNAPSHOT_INTERVAL
        };
        if snapshot_due(&mut last_snapshot, Instant::now(), snapshot_interval, state_changed) {
            for (index, (reading, capture)) in sources.iter_mut().enumerate() {
                let peak = std::mem::take(&mut held_source_peaks[index]);
                reading.after = capture.as_mut().map_or([0.0; 2], |c| std::mem::take(&mut c.after));
                reading.stereo_peak = peak;
                reading.peak = peak[0].max(peak[1]);
            }
            let mix_peak = std::mem::take(&mut held_mix_peak);
            let custom_peak = virtual_mix.as_mut().map_or_else(Vec::new, |mixer| {
                mixer.outputs.iter_mut().map(|o| (o.id.clone(), std::mem::take(&mut o.peak))).collect()
            });
            let snapshot = Levels {
                custom_peak,
                sources: sources.iter().map(|(reading, _)| reading.clone()).collect(),
                virtual_readings: virtual_mix.as_mut().map_or_else(Vec::new, |mixer| {
                    mixer
                        .inputs
                        .iter_mut()
                        .map(|input| VirtualReading {
                            id: input.id.clone(),
                            peak: std::mem::take(&mut input.peak),
                            after: std::mem::take(&mut input.after),
                            dsp_meters: input.dsp.meters(),
                            tap: input.tap.clone(),
                        })
                        .collect()
                }),
                monitor: status.clone(),
                audition,
                outputs: Arc::clone(&devices.output_choices),
                selected_output: output.selected_id.clone(),
                monitor_is_wave_headphones: wave_headphones,
                #[cfg(test)]
                fallback_active: output.fallback_active(),
                gain_lock: gain_lock_status.clone(),
                stream_playback: stream_status.clone(),
                sound_check: sound_check.state,
                #[cfg(test)]
                sound_check_rendering: sound_check.rendering_effects(),
                sound_check_error: playback.error.clone(),
                sound_check_waveform: sound_check.waveform(),
                sound_check_progress: sound_check.progress(
                    playback.render.as_ref().or(monitor.as_ref()).map_or(0, Render::queued_preview),
                ),
                external_inputs: devices.external_choices.clone(),
                external_status: external_status.clone(),
                topology_changed: topology_changed.load(Ordering::Acquire),
                mix_peak,
                wave_endpoints: wave_endpoints.clone(),
                endpoint_error: endpoint_error.clone(),
                builtin_meters: std::array::from_fn(|i| channel_dsp[i].meters()),
                universal_mode: devices.universal_mode,
                latency: Latency::current(
                    direct_hp_now && monitor_requested,
                    bridge.active.as_ref().map(|(_, worker)| worker),
                    monitor.as_ref(),
                    buffers.sample_rate,
                ),
            };
            if !publish(Ok(snapshot)) {
                return Ok(None);
            }
            if let Some(notify) = snapshot_ready {
                notify();
            }
        }
        let active_sw_audio = monitor.is_some()
            || matches!(stream_status, MonitorStatus::Active)
            || !custom_playback.is_empty()
            || playback.render.is_some()
            || take.active()
            || matches!(sound_check.state, sound_check::State::Recording)
            || external.iter().any(Option::is_some)
            || virtual_mix.as_ref().is_some_and(|mix| mix.has_outputs() || !mix.inputs.is_empty());
        if !active_sw_audio
            && !ui_visible
            && !monitor_requested
            && gain_lock.is_none()
            && !sound_check.rendering_effects()
            && driver_meter.iter().all(Option::is_none)
            && sources.iter().all(|(_, capture)| capture.is_none())
        {
            match commands.recv_timeout(HIDDEN_SNAPSHOT_INTERVAL) {
                Ok(command) => pending_command = Some(command),
                Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(None),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
            continue;
        }
        let delay = if active_sw_audio {
            audio_poll_delay(ultra_low_latency, poll_started.elapsed())
        } else {
            Duration::from_millis(if ui_visible { 4 } else { 8 })
        };
        timer.sleep_or_event(delay, wake.map(|event| event.0.as_handle()));
    }
}

fn observe_invalidation(topology_changed: &AtomicBool, error: &WasapiError) {
    if is_invalidation_error(error) {
        topology_changed.store(true, Ordering::Release);
    }
}

fn polling_meters(mut mixes: [bool; 2], bridge: Option<Bus>) -> [bool; 2] {
    if let Some(bus) = bridge {
        mixes[bus as usize] = false;
    }
    mixes
}

fn sync_driver_capture<T>(
    slot: &mut Option<T>,
    enabled: bool,
    open: impl FnOnce() -> Result<T, String>,
) -> Result<(), String> {
    if !enabled {
        *slot = None;
    } else if slot.is_none() {
        *slot = Some(open()?);
    }
    Ok(())
}

fn open_monitor_or_direct(
    mode: MonitorMode,
    device: Option<&Device>,
    wave_headphones: bool,
    buffers: StreamFormat,
) -> (Option<Render>, MonitorStatus) {
    if !mode.enabled {
        return (None, MonitorStatus::Off);
    }
    if wave_headphones {
        return (None, MonitorStatus::Active);
    }
    if mode.exclusive
        && let Some(device) = device
        && let Ok(render) = Render::open_exclusive(device, buffers, mode.low_latency)
    {
        return (Some(render), MonitorStatus::Active);
    }
    open_monitor(mode.low_latency, device, buffers, None)
}

type Preview<'a> = (&'a mut SoundCheck, &'a mut BuiltinEffectChain);

#[derive(Default)]
struct SoundCheckPlayback {
    render: Option<Render>,
    error: Option<String>,
}

impl SoundCheckPlayback {
    fn poll(
        &mut self,
        (check, dsp): Preview<'_>,
        monitor: Option<&mut Render>,
        device: Option<&Device>,
        buffers: StreamFormat,
        topology_changed: &AtomicBool,
    ) -> bool {
        let mut changed = false;
        if let Some(error) = check.poll() {
            self.error = Some(error);
            changed = true;
        }
        if check.state != sound_check::State::Playing {
            self.render = None;
            return changed;
        }

        let render = if let Some(exclusive) = monitor.filter(|render| render.exclusive) {
            self.render = None;
            exclusive
        } else if let Some(render) = &mut self.render {
            render
        } else {
            let (render, status) = open_monitor(false, device, buffers, Some((check, dsp)));
            let Some(render) = render else {
                if let MonitorStatus::Unavailable(error) = status {
                    self.error = Some(error);
                }
                check.update(sound_check::Command::Stop);
                return true;
            };
            self.error = None;
            changed = true;
            self.render.insert(render)
        };

        if let Err(error) = render.preview(check, dsp) {
            observe_invalidation(topology_changed, &error);
            self.error = Some(error.to_string());
            check.update(sound_check::Command::Stop);
            self.render = None;
            return true;
        }
        changed
    }
}

fn open_monitor(
    low_latency: bool,
    device: Option<&Device>,
    buffers: StreamFormat,
    preview: Option<Preview<'_>>,
) -> (Option<Render>, MonitorStatus) {
    if low_latency
        && let Some(device) = device
        && let Ok(render) = Render::open_low_latency_shared(device, buffers)
    {
        return (Some(render), MonitorStatus::Active);
    }
    match device.map(|device| Render::open_shared(device, buffers, preview)) {
        Some(Ok(render)) => (Some(render), MonitorStatus::Active),
        Some(Err(error)) => (None, MonitorStatus::Unavailable(error.to_string())),
        None => (
            None,
            MonitorStatus::Unavailable(
                "Select an available playback device outside the Wave Link input channels".into(),
            ),
        ),
    }
}

#[derive(Default)]
struct ForwardRoute {
    selected: Option<String>,
    pending: Option<Option<String>>,
}

impl ForwardRoute {
    fn external_reuse(&self, latency_changed: bool) -> (bool, bool) {
        let same_input = self.pending.as_ref().is_none_or(|next| *next == self.selected);
        (same_input, !latency_changed)
    }

    fn take_change(&mut self, active: bool, latency_changed: bool) -> Option<Option<&str>> {
        let reopen = active && latency_changed;
        if let Some(next) = self.pending.take() {
            if !reopen && next == self.selected && active == next.is_some() {
                return None;
            }
            self.selected = next;
        } else if !reopen {
            return None;
        }
        Some(self.selected.as_deref())
    }
}

fn switch_forward(
    (source, render): (Option<Capture>, Option<Render>),
    enabled: bool,
    input: Option<&Device>,
    output: Option<&Device>,
    buffers: StreamFormat,
    low_latency: bool,
) -> (Option<(Capture, Render)>, MonitorStatus) {
    if !enabled {
        return (None, MonitorStatus::Off);
    }
    let Some((input, output)) = input.zip(output) else {
        return (
            None,
            MonitorStatus::Unavailable("The input or playback device is unavailable".into()),
        );
    };
    let render =
        render.filter(|r| r.client.stop_stream().and_then(|_| r.client.reset_stream()).is_ok());
    let mut source = match source.map_or_else(|| Capture::open(input, buffers), Ok) {
        Ok(source) => source,
        Err(error) => return (None, MonitorStatus::Unavailable(error.to_string())),
    };
    let render = match render.and_then(Render::restart_forward) {
        Some(render) => render,
        None => match open_monitor(low_latency, Some(output), buffers, None) {
            (Some(render), _) => render,
            (None, status) => return (None, status),
        },
    };
    let period = low_latency.then(|| device_period_frames(&source.client, buffers.sample_rate));
    source.pending.reset_forward(buffers.sample_rate, period, render.target_frames);
    (Some((source, render)), MonitorStatus::Active)
}

fn retry_wasapi<T>(mut op: impl FnMut() -> Result<T, WasapiError>) -> Result<T, WasapiError> {
    let mut attempt = 0;
    loop {
        match op() {
            Ok(value) => return Ok(value),
            Err(error) => {
                attempt += 1;
                if attempt >= WASAPI_OPEN_RETRIES {
                    return Err(error);
                }
                thread::sleep(WASAPI_RETRY_DELAY);
            }
        }
    }
}

pub(crate) fn mix_channel(mix: &mut [[f32; 2]], source: &[[f32; 2]], gain: f32) {
    if gain == 0.0 {
        return;
    }
    #[cfg(target_arch = "x86_64")]
    let (mix, source) = {
        use std::arch::x86_64::*;
        let n = mix.len().min(source.len());
        let (out, tail) = mix[..n].as_chunks_mut::<2>();
        let (input, rest) = source[..n].as_chunks::<2>();
        unsafe {
            let gain = _mm_set1_ps(gain);
            for (dst, src) in out.iter_mut().zip(input) {
                let ptr = dst.as_mut_ptr().cast();
                let scaled = _mm_mul_ps(_mm_loadu_ps(src.as_ptr().cast()), gain);
                _mm_storeu_ps(ptr, _mm_add_ps(_mm_loadu_ps(ptr), scaled));
            }
        }
        (tail, rest)
    };
    for (out, sample) in mix.iter_mut().zip(source) {
        out[0] += sample[0] * gain;
        out[1] += sample[1] * gain;
    }
}

pub(crate) struct DriftBuffer {
    frames: VecDeque<[f32; 2]>,
    prime_frames: usize,
    soft_low: usize,
    soft_high: usize,
    hard_limit: usize,
    trim_phase: usize,
    stretch_phase: usize,
    priming: bool,
    fade_in_remaining: usize,
    last_frame: [f32; 2],
    // app audio paths only. passthrough starts with no cushion, a real underrun (the source came
    // back right after) grows it and 10 clean minutes shrink it a step again.
    // never on mic paths, their delay has to stay fixed
    adaptive: bool,
    cushion: usize,
    base_prime: usize,
    starved: Option<Instant>,
    grown: Option<Instant>,
    decay_after: Duration,
    shrunk: bool,
    // what the first packet waits before it plays, counts as filled until then
    head: usize,
    // what a reader needs left over, None when nothing is known about its size
    slack: Option<usize>,
    spare: usize,
    spare_for: usize,
    // frames still to lose, or to gain below 0, a little faster or slower instead of a cut.
    // part is how far the last one played sits behind before[1], in 1/GLIDE_STEP of a frame
    bend: isize,
    bent: usize,
    part: usize,
    before: [[f32; 2]; 2],
    glided: Vec<[f32; 2]>,
    // which path, for glitches.jsonl. fill and want at the moment it ran dry
    label: Option<Arc<str>>,
    starved_fill: usize,
    starved_want: usize,
}

// a source that is back within this long after running dry was late, not stopped
const STARVED_WINDOW: Duration = Duration::from_millis(300);
const CUSHION_STEP_MS: usize = 5;
const MAX_CUSHION_STEP_MS: usize = 20;
// 20 ms target plus this tops out near 60 ms, wave link sits around there too
const MAX_CUSHION_MS: usize = 40;
const ADAPTIVE_CAPACITY_MS: usize = 160;
const UNUSED_AFTER_MS: usize = 1_000;
// one frame in this many, 0.4 % or 7 cents. a cut can be heard even when it is faded
const GLIDE_STEP: usize = 240;
// more than this at once is cut, the pc stood still
const MAX_GLIDE_MS: usize = 40;
const CUT_FADE_FRAMES: usize = 192;
const CUSHION_DECAY: Duration = Duration::from_secs(600);
// a pc that needs the cushion again and again would hear every try to take it away
const MAX_CUSHION_DECAY: Duration = Duration::from_secs(4 * 3600);

impl DriftBuffer {
    pub(crate) fn labeled(mut self, label: String) -> Self {
        self.label = Some(Arc::from(label));
        self
    }

    pub(crate) fn adaptive(mut self) -> Self {
        let limit = frames_for_ms(SAMPLE_RATE, ADAPTIVE_CAPACITY_MS);
        if self.hard_limit < limit {
            self.hard_limit = limit;
            self.soft_high = limit * 3 / 4;
            self.frames.reserve(limit);
        }
        self.adaptive = true;
        self
    }

    fn note_arrival(&mut self) {
        let Some(at) = self.starved.take() else { return };
        let gap = at.elapsed();
        if let Some(label) = &self.label {
            openwave::health::record(openwave::health::Glitch {
                unix_ms: openwave::health::unix_ms(),
                path: label.clone(),
                kind: if gap > STARVED_WINDOW { "source_stopped" } else { "late" },
                gap_ms: Some(gap.as_millis().min(u32::MAX as u128) as u32),
                fill: self.starved_fill as u32,
                target: self.prime_frames as u32,
                want: self.starved_want as u32,
            });
        }
        if gap > STARVED_WINDOW {
            return;
        }
        openwave::health::bump(&openwave::health::PLAYBACK_GLITCHES);
        let max = frames_for_ms(SAMPLE_RATE, MAX_CUSHION_MS);
        if self.cushion < max {
            let step = (gap.as_millis() as usize + 2).clamp(CUSHION_STEP_MS, MAX_CUSHION_STEP_MS);
            self.cushion = (self.cushion + frames_for_ms(SAMPLE_RATE, step)).min(max);
            openwave::health::raise(
                &openwave::health::MAX_CUSHION_MS,
                (self.cushion * 1000 / SAMPLE_RATE) as u64,
            );
            self.fit_cushion();
        }
        if std::mem::take(&mut self.shrunk) {
            self.decay_after = (self.decay_after * 2).min(MAX_CUSHION_DECAY);
        }
        self.grown = Some(Instant::now());
    }

    fn decay_cushion(&mut self) {
        if self.cushion == 0 || self.grown.is_some_and(|at| at.elapsed() < self.decay_after) {
            return;
        }
        self.cushion = self.cushion.saturating_sub(frames_for_ms(SAMPLE_RATE, CUSHION_STEP_MS));
        self.shrunk = true;
        self.grown = Some(Instant::now());
        self.fit_cushion();
        if self.slack.is_some() {
            return;
        }
        // the extra latency goes now instead of whenever it drains
        let keep = self.prime_frames + self.soft_low;
        if !self.priming && self.frames.len() > keep {
            self.catch_up(keep);
        }
    }

    pub(crate) fn new(hard_limit: usize) -> Self {
        let hard_limit = hard_limit.max(MIN_QUEUE_FRAMES);
        Self::with_target(hard_limit, hard_limit / 2)
    }

    fn reset_monitor(&mut self, low_latency: bool, buffers: StreamFormat) {
        let rate = buffers.sample_rate;
        let (limit, prime) = if low_latency {
            (frames_for_ms(rate, MAX_TARGET_MS), frames_for_ms(rate, LOW_LATENCY_TARGET_MS))
        } else {
            let limit = buffers.capture_capacity();
            (limit, limit / 2)
        };
        if self.hard_limit != limit {
            *self = Self::with_target(limit, prime);
        } else {
            self.clear();
            self.set_prime_frames(prime);
        }
    }

    fn set_prime_frames(&mut self, frames: usize) {
        self.slack = None;
        self.base_prime = frames;
        self.fit_cushion();
    }

    fn fit_cushion(&mut self) {
        self.prime_frames = (self.base_prime + self.cushion).min(self.hard_limit / 2);
        // with a known reader the glide keeps it filled
        self.soft_low = if self.slack.is_some() { 0 } else { self.prime_frames / 3 };
    }

    /// for a reader that takes `period` at once
    pub(crate) fn set_virtual_target(&mut self, rate: usize, period: Option<usize>) {
        let margin = if self.adaptive { OUTPUT_MARGIN_MS } else { JITTER_MARGIN_MS };
        self.set_target(rate, period, margin);
    }

    fn set_target(&mut self, rate: usize, period: Option<usize>, margin_ms: usize) {
        let minimum = frames_for_ms(rate, LOW_LATENCY_TARGET_MS);
        let maximum = frames_for_ms(rate, MAX_TARGET_MS);
        let target = period.map_or(maximum, |frames| frames + frames_for_ms(rate, margin_ms));
        self.set_prime_frames(target.clamp(minimum, maximum));
        if self.adaptive {
            self.slack = period.map(|frames| self.base_prime.saturating_sub(frames));
            self.fit_cushion();
        }
    }

    fn reset_forward(&mut self, rate: usize, capture: Option<usize>, render: usize) {
        self.clear();
        let normal = self.hard_limit / 2;
        let target = capture
            .map_or(normal, |frames| frames + render + frames_for_ms(rate, JITTER_MARGIN_MS));
        self.set_prime_frames(target.min(normal));
    }

    fn queue_forward(&mut self, packet: &[[f32; 2]], render: usize) {
        if self.priming {
            let keep = self.prime_frames.max(packet.len() + render);
            let stale = (self.frames.len() + packet.len()).saturating_sub(keep);
            self.frames.drain(..stale);
        }
        self.queue_playback(packet, true);
    }

    fn catch_up_forward(&mut self, packet: usize, render: usize) {
        let keep = self.prime_frames.max(packet + render);
        if !self.priming && self.frames.len() > keep + packet.max(render) {
            self.catch_up(keep);
        }
    }

    fn mix_virtual(&mut self, mix: &mut [[f32; 2]], gain: f32) {
        let keep = self.prime_frames.max(mix.len());
        if self.frames.len() > self.most(keep, keep) {
            self.catch_up(keep);
        }
        self.glide(mix.len());
        self.mix_into(mix, gain);
        self.watch_spare(mix.len());
    }

    fn most(&self, keep: usize, over: usize) -> usize {
        match self.slack {
            Some(_) if !self.priming => keep + over.max(frames_for_ms(SAMPLE_RATE, MAX_GLIDE_MS)),
            _ => keep + over,
        }
    }

    // what is left over after every read for a while was never needed and is only delay: windows sends
    // two packets at once when a source starts, or the output runs a bit slower than we do. too little
    // left over is the same with an output that runs faster
    fn watch_spare(&mut self, read: usize) {
        let Some(slack) = self.slack.filter(|_| !self.priming) else {
            self.stop_glide();
            return;
        };
        if self.bend != 0 {
            return;
        }
        self.spare = self.spare.min(self.frames.len());
        self.spare_for += read;
        if self.spare_for < frames_for_ms(SAMPLE_RATE, UNUSED_AFTER_MS) {
            return;
        }
        let want = slack + self.cushion;
        if self.spare >= want + frames_for_ms(SAMPLE_RATE, 2) || self.spare + frames_for_ms(SAMPLE_RATE, 1) < want {
            self.bend = self.spare as isize - want as isize;
        }
        (self.spare, self.spare_for) = (usize::MAX, 0);
    }

    fn stop_glide(&mut self) {
        (self.spare, self.spare_for) = (usize::MAX, 0);
        (self.bend, self.bent, self.part) = (0, 0, 0);
    }

    // swaps what the next read takes for the same sound a touch faster or slower
    fn glide(&mut self, read: usize) {
        if self.bend == 0 {
            return;
        }
        if self.priming || self.frames.len() < read + read / GLIDE_STEP + 3 {
            self.stop_glide();
            return;
        }
        if self.part == 0 {
            let (last, next) = (self.last_frame, self.frames[0]);
            self.before = [[2.0 * last[0] - next[0], 2.0 * last[1] - next[1]], last];
        }
        let mut out = std::mem::take(&mut self.glided);
        out.clear();
        let mut at = self.part;
        for _ in 0..read {
            let way = self.bend.signum();
            at = (at + GLIDE_STEP).wrapping_add_signed(way);
            if way != 0 {
                self.bent += 1;
                if self.bent == GLIDE_STEP {
                    self.bent = 0;
                    self.bend -= way;
                }
            }
            // before[0], before[1], frames[0] ... and at counts from before[1]
            let frame = |i: usize| if i < 2 { self.before[i] } else { self.frames[i - 2] };
            let (i, part) = (at / GLIDE_STEP, at % GLIDE_STEP);
            out.push(if part == 0 {
                frame(i + 1)
            } else {
                let near = [frame(i), frame(i + 1), frame(i + 2), frame(i + 3)];
                let t = part as f32 / GLIDE_STEP as f32;
                [0, 1].map(|side| openwave::glide::between(near.map(|frame| frame[side]), t))
            });
        }
        let taken = at / GLIDE_STEP;
        self.part = at % GLIDE_STEP;
        for frame in self.frames.drain(..taken) {
            self.before = [self.before[1], frame];
        }
        for &frame in out.iter().rev() {
            self.frames.push_front(frame);
        }
        self.glided = out;
    }

    fn catch_up(&mut self, keep: usize) {
        let extra = self.frames.len() - keep;
        self.trim_phase = 0;
        self.stretch_phase = 0;
        self.stop_glide();
        if self.priming {
            self.frames.drain(..extra);
            self.start_playback();
            return;
        }
        if let Some(label) = &self.label {
            openwave::health::record(openwave::health::Glitch {
                unix_ms: openwave::health::unix_ms(),
                path: label.clone(),
                kind: "cut",
                gap_ms: Some((extra * 1000 / SAMPLE_RATE) as u32),
                fill: self.frames.len() as u32,
                target: self.prime_frames as u32,
                want: keep as u32,
            });
        }
        if self.slack.is_none() {
            // direct paths are after the shortest way back
            self.frames.drain(..extra);
            for (i, frame) in self.frames.iter_mut().take(FADE_FRAMES).enumerate() {
                let weight = (i + 1) as f32 / FADE_FRAMES as f32;
                for (sample, last) in frame.iter_mut().zip(self.last_frame) {
                    *sample = last * (1.0 - weight) + *sample * weight;
                }
            }
            return;
        }
        let fade = CUT_FADE_FRAMES.min(keep);
        for i in (0..fade).rev() {
            let weight = (i + 1) as f32 / (fade + 1) as f32;
            let from = self.frames[i];
            for (sample, old) in self.frames[extra + i].iter_mut().zip(from) {
                *sample = old * (1.0 - weight) + *sample * weight;
            }
        }
        self.frames.drain(..extra);
    }

    pub(crate) fn prepare_virtual_input(
        &mut self,
        rate: usize,
        period: Option<usize>,
        shortfall: usize,
    ) -> usize {
        let previous = self.prime_frames;
        self.set_target(rate, period, if self.adaptive { ARRIVAL_MARGIN_MS } else { JITTER_MARGIN_MS });
        self.soft_high = self.hard_limit * 3 / 4;
        let keep = self.prime_frames + shortfall;
        if self.prime_frames < previous && self.frames.len() > keep {
            self.catch_up(keep);
        }
        if let Some(packet) = period
            && packet >= self.prime_frames
        {
            let margin = frames_for_ms(rate, JITTER_MARGIN_MS);
            self.soft_high = self.soft_high.max((packet + margin).min(self.hard_limit));
            if self.priming {
                return margin;
            }
        } else if let Some(packet) = period
            && self.needs_priming()
        {
            // waiting for a second packet would keep a whole period of delay for good
            self.head = self.prime_frames - packet;
            return self.head;
        }
        0
    }

    fn with_target(hard_limit: usize, prime_frames: usize) -> Self {
        let soft_low = (prime_frames / 3).max(1);
        let soft_high = hard_limit * 3 / 4;
        Self {
            frames: VecDeque::with_capacity(hard_limit),
            prime_frames,
            soft_low,
            soft_high,
            hard_limit,
            trim_phase: 0,
            stretch_phase: 0,
            priming: true,
            fade_in_remaining: 0,
            last_frame: [0.0; 2],
            adaptive: false,
            cushion: 0,
            base_prime: prime_frames,
            starved: None,
            grown: None,
            decay_after: CUSHION_DECAY,
            shrunk: false,
            head: 0,
            slack: None,
            spare: usize::MAX,
            spare_for: 0,
            bend: 0,
            bent: 0,
            part: 0,
            before: [[0.0; 2]; 2],
            glided: Vec::new(),
            label: None,
            starved_fill: 0,
            starved_want: 0,
        }
    }

    pub(crate) fn needs_priming(&self) -> bool {
        self.priming && self.frames.is_empty()
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.frames.len()
    }

    pub(crate) fn clear(&mut self) {
        if self.needs_priming() {
            return;
        }
        self.frames.clear();
        self.soft_high = self.hard_limit * 3 / 4;
        self.trim_phase = 0;
        self.stretch_phase = 0;
        self.priming = true;
        self.head = 0;
        self.fade_in_remaining = 0;
        self.last_frame = [0.0; 2];
        self.stop_glide();
    }

    pub(crate) fn push(&mut self, frame: [f32; 2]) {
        if self.frames.len() >= self.hard_limit {
            self.blend_drop_oldest();
            self.trim_phase = 0;
        } else if self.frames.len() >= self.soft_high {
            self.trim_phase += 1;
            if self.trim_phase >= GENTLE_TRIM_INTERVAL {
                self.trim_phase = 0;
                self.blend_drop_oldest();
            }
        } else {
            self.trim_phase = 0;
        }
        self.frames.push_back(frame);
    }

    pub(crate) fn queue_playback(&mut self, samples: &[[f32; 2]], enabled: bool) {
        if !enabled {
            self.clear();
            return;
        }
        if self.adaptive {
            self.note_arrival();
            self.decay_cushion();
        }
        let count = self.soft_high.saturating_sub(self.frames.len()).min(samples.len());
        if count > 0 {
            self.trim_phase = 0;
            self.frames.extend(&samples[..count]);
        }
        for &sample in &samples[count..] {
            self.push(sample);
        }
    }

    pub(crate) fn queue_scaled_playback(&mut self, samples: &[[f32; 2]], scale: f32) {
        if scale == 1.0 {
            self.queue_playback(samples, true);
            return;
        }
        if self.adaptive {
            self.note_arrival();
            self.decay_cushion();
        }
        for &sample in samples {
            self.push([sample[0] * scale, sample[1] * scale]);
        }
    }

    pub(crate) fn queue_silence(&mut self, frames: usize) {
        for _ in 0..frames {
            self.push([0.0; 2]);
        }
    }

    fn blend_drop_oldest(&mut self) {
        if let Some(oldest) = self.frames.pop_front()
            && let Some(next) = self.frames.front_mut()
        {
            next[0] = (oldest[0] + next[0]) * 0.5;
            next[1] = (oldest[1] + next[1]) * 0.5;
        }
    }

    #[cfg(test)]
    #[cfg(test)]
    pub(crate) fn drain_all(&mut self) -> Vec<[f32; 2]> {
        self.frames.drain(..).collect()
    }

    fn drain(&mut self, count: usize) -> std::collections::vec_deque::Drain<'_, [f32; 2]> {
        self.frames.drain(..count)
    }

    pub(crate) fn read_into(&mut self, output: &mut [[f32; 2]]) {
        self.render_into(output, None);
    }

    pub(crate) fn read_virtual_input(&mut self, output: &mut [[f32; 2]], delay: &mut usize) {
        let keep = self.prime_frames + output.len();
        if self.frames.len() > self.most(keep, self.prime_frames) {
            if self.head > 0 {
                *delay = 0;
            }
            self.catch_up(keep);
        }
        // more than one packet at once needs that much less of a wait
        if self.priming && self.head > 0 && *delay == self.head {
            let packet = self.prime_frames.saturating_sub(self.head);
            *delay = delay.saturating_sub(self.frames.len().saturating_sub(packet));
        }
        self.glide(output.len());
        self.read_delayed(output, delay);
        self.watch_spare(output.len());
    }

    fn read_delayed(&mut self, output: &mut [[f32; 2]], delay: &mut usize) {
        let skip = (*delay).min(output.len());
        *delay -= skip;
        output[..skip].fill([0.0; 2]);
        self.read_into(&mut output[skip..]);
    }

    pub(crate) fn mix_into(&mut self, mix: &mut [[f32; 2]], gain: f32) {
        self.render_into(mix, Some(gain));
    }

    fn start_playback(&mut self) {
        self.priming = false;
        self.head = 0;
        self.fade_in_remaining = FADE_FRAMES;
        self.stretch_phase = 0;
    }

    fn render_into(&mut self, mut mix: &mut [[f32; 2]], gain: Option<f32>) {
        if mix.is_empty() {
            return;
        }
        let available = self.frames.len();
        let needed = mix.len();
        if !self.priming && self.fade_in_remaining == 0 && available >= needed + self.soft_low {
            self.last_frame = self.frames[needed - 1];
            self.stretch_phase = 0;
            let (front, back) = self.frames.as_slices();
            if let Some(gain) = gain {
                if gain > 0.0 {
                    mix_channel(mix, front, gain);
                    if front.len() < needed {
                        mix_channel(&mut mix[front.len()..], back, gain);
                    }
                }
            } else {
                let first = front.len().min(needed);
                mix[..first].copy_from_slice(&front[..first]);
                mix[first..].copy_from_slice(&back[..needed - first]);
            }
            self.frames.drain(..needed);
            return;
        }
        let gain = gain.unwrap_or_else(|| {
            mix.fill([0.0; 2]);
            1.0
        });
        if self.priming {
            if available + self.head < self.prime_frames {
                return;
            }
            if available > 2 * self.prime_frames && mix.len() <= available {
                let mut common = mix.len();
                let mut rest = available % common;
                while rest != 0 {
                    (common, rest) = (rest, common % rest);
                }
                let start = mix.len() - common;
                if available + start <= self.hard_limit {
                    self.soft_high = self.soft_high.max(available + start);
                    mix = &mut mix[start..];
                }
            }
            self.start_playback();
        }
        let underrun = available < mix.len();
        let fade_len = available.min(FADE_FRAMES);
        for (index, out) in mix.iter_mut().take(available).enumerate() {
            if !underrun && self.frames.len() <= self.soft_low {
                self.stretch_phase += 1;
            } else {
                self.stretch_phase = 0;
            }
            let sample = if self.stretch_phase >= GENTLE_STRETCH_INTERVAL {
                self.stretch_phase = 0;
                let next = self.frames[0];
                [(self.last_frame[0] + next[0]) * 0.5, (self.last_frame[1] + next[1]) * 0.5]
            } else {
                self.last_frame = self.frames.pop_front().unwrap_or_default();
                self.last_frame
            };
            let mut volume = gain;
            if self.fade_in_remaining > 0 {
                self.fade_in_remaining -= 1;
                volume *= (FADE_FRAMES - self.fade_in_remaining) as f32 / FADE_FRAMES as f32;
            }
            if underrun && index >= available - fade_len {
                volume *= (available - index - 1) as f32 / fade_len as f32;
            }
            if gain > 0.0 {
                out[0] += sample[0] * volume;
                out[1] += sample[1] * volume;
            }
        }
        if underrun {
            openwave::health::bump(&openwave::health::DRIFT_UNDERRUNS);
            if self.adaptive {
                self.starved = Some(Instant::now());
                self.starved_fill = available;
                self.starved_want = mix.len();
            }
            self.clear();
        }
    }
}

fn configure_virtual_mix(
    current: &mut Option<crate::vdev_mixer::Mixer>,
    graph: &crate::vdev_mixer::Graph,
    names: &[String],
    sources: &mut [(Reading, Option<Capture>)],
    rate: usize,
) {
    let mixer = current.get_or_insert_with(|| crate::vdev_mixer::Mixer::new(rate));
    mixer.configure(graph, names);
    for (_, capture) in sources.iter_mut() {
        if let Some(capture) = capture {
            if mixer.has_outputs() {
                capture.virtual_tap.get_or_insert_with(|| VirtualTap::new(rate));
            } else {
                capture.virtual_tap = None;
            }
        }
    }
}

struct VirtualTap {
    pending: DriftBuffer,
    samples: Vec<[f32; 2]>,
    margin: usize,
    delay: usize,
    packet: usize,
    retune: bool,
}

impl VirtualTap {
    fn new(rate: usize) -> Self {
        Self {
            pending: DriftBuffer::new(queue_capacity(rate)),
            samples: vec![[0.0; 2]; frames_for_ms(rate, DEFAULT_PERIOD_MS)],
            margin: 0,
            delay: 0,
            packet: 0,
            retune: false,
        }
    }

    fn set_latency(&mut self, rate: usize, enabled: bool) {
        let margin = if enabled { frames_for_ms(rate, JITTER_MARGIN_MS) } else { 0 };
        if self.margin != margin {
            self.retune = enabled && !self.pending.priming;
            self.pending.set_virtual_target(rate, enabled.then_some(0));
            self.margin = margin;
            self.delay = 0;
        }
    }

    fn queue(&mut self, packet: &[[f32; 2]]) {
        self.packet = self.packet.max(packet.len());
        if self.pending.needs_priming() && packet.len() >= self.pending.prime_frames {
            self.delay = self.margin;
        }
        self.pending.queue_playback(packet, true);
    }

    fn read(&mut self, frames: usize) {
        let packet = std::mem::take(&mut self.packet);
        if self.margin != 0 && packet != 0 && !self.pending.priming {
            let keep = (self.pending.prime_frames.max(packet + self.margin)
                + frames.saturating_sub(packet))
            .min(self.pending.hard_limit);
            let tolerance = if self.retune { 0 } else { packet.max(self.pending.prime_frames) };
            if self.pending.frames.len() > keep + tolerance {
                self.pending.catch_up(keep);
            }
            if self.retune {
                self.retune = self.pending.frames.len() < keep;
                self.pending.soft_low =
                    if self.retune { keep } else { self.pending.prime_frames / 3 };
            }
        }
        self.pending.read_delayed(&mut self.samples[..frames], &mut self.delay);
    }
}

pub(crate) struct Capture {
    rack: Option<Box<crate::mic_chain::CaptureRack>>,
    virtual_tap: Option<VirtualTap>,
    capture: AudioCaptureClient,
    client: AudioClient,
    buffer: Vec<[f32; 2]>,
    pending: DriftBuffer,
    after: [f32; 2],
    muted: bool,
    open: f32,
}

fn read_packet<'a>(
    capture: &AudioCaptureClient,
    buffer: &'a mut [[f32; 2]],
) -> Result<(&'a mut [[f32; 2]], wasapi::BufferInfo), WasapiError> {
    let (count, info) = capture.read_from_device(bytemuck::cast_slice_mut(buffer))?;
    Ok((&mut buffer[..count as usize], info))
}

impl Capture {
    fn open(device: &Device, buffers: StreamFormat) -> Result<Self, WasapiError> {
        let (client, capture, mut buffer) = retry_wasapi(|| {
            const MIN_CAPTURE_RING_MS: u32 = 20;
            let (client, _) = audio_client(
                device,
                Direction::Capture,
                buffers.sample_rate,
                buffers.input_ms.max(MIN_CAPTURE_RING_MS),
            )?;
            let frames = client.get_buffer_size()? as usize;
            let capture = client.get_audiocaptureclient()?;
            client.start_stream()?;
            Ok((client, capture, vec![[0.0; 2]; frames]))
        })?;
        const MAX_STALE_PACKETS: usize = 4;
        for _ in 0..MAX_STALE_PACKETS {
            match read_packet(&capture, &mut buffer) {
                Ok(([], _)) | Err(_) => break,
                Ok(_) => {}
            }
        }
        let pending_limit = buffers.capture_capacity();
        Ok(Self {
            capture,
            client,
            buffer,
            pending: DriftBuffer::new(pending_limit),
            rack: None,
            virtual_tap: None,
            after: [0.0; 2],
            muted: false,
            open: 1.0,
        })
    }

    pub(crate) fn prepare_virtual_frames(&mut self, frames: usize) {
        if let Some(tap) = &mut self.virtual_tap {
            tap.read(frames);
        }
    }

    pub(crate) fn virtual_frames(&self, frames: usize) -> &[[f32; 2]] {
        self.virtual_tap.as_ref().map_or(&[], |tap| &tap.samples[..frames])
    }

    fn read(
        &mut self,
        render: Option<usize>,
        mut filter: Option<&mut [LowCut; 2]>,
        mut dsp: Option<&mut BuiltinEffectChain>,
        mut sound_check: Option<&mut SoundCheck>,
        mut take: Option<&mut crate::take::Take>,
    ) -> Result<[f32; 2], WasapiError> {
        let mut peak = [0.0_f32; 2];
        let mut largest = 0;
        if render.is_none() {
            self.pending.clear();
        }
        let routed = render.is_some() || self.virtual_tap.is_some();
        loop {
            let (packet, _) = read_packet(&self.capture, &mut self.buffer)?;
            if packet.is_empty() {
                if largest > 0
                    && let Some(target) = render
                {
                    self.pending.catch_up_forward(largest, target);
                }
                return Ok(peak);
            }
            if !routed && sound_check.is_none() && take.is_none() {
                peak = scan_capture::<false>(packet, peak);
                continue;
            }
            // the loop is scanned as well, so the meter shows what the effects get
            if let Some(take) = take.as_deref_mut().filter(|take| take.playing()) {
                take.feed(packet);
                peak = scan_capture::<false>(packet, peak);
            } else {
                peak = scan_capture::<true>(packet, peak);
                if let Some(take) = take.as_deref_mut() {
                    take.feed(packet);
                }
            }
            if let Some(check) = sound_check.as_deref_mut() {
                for &frame in packet.iter() {
                    check.capture(frame);
                }
            }
            if !routed && take.is_none() {
                continue;
            }
            if let Some(filters) = &mut filter {
                for frame in packet.iter_mut() {
                    for (sample, filter) in frame.iter_mut().zip(filters.iter_mut()) {
                        *sample = filter.process(f64::from(*sample)) as f32;
                    }
                }
            }
            if let Some(chain) = &mut dsp {
                chain.process_frames(packet);
            }
            if let Some(rack) = &mut self.rack {
                rack.process(packet);
            }
            if let Some(take) = take.as_deref_mut() {
                take.hear(packet, self.rack.as_ref().map_or(0, |rack| rack.latency()));
            }
            // last, so the meter before the effects still shows that the mic works. 5 ms or it clicks
            if self.muted || self.open < 1.0 {
                let step = if self.muted { -1.0 / 240.0 } else { 1.0 / 240.0 };
                for frame in packet.iter_mut() {
                    self.open = (self.open + step).clamp(0.0, 1.0);
                    *frame = frame.map(|sample| sample * self.open);
                }
            }
            self.after = scan_capture::<false>(packet, self.after);
            if let Some(target) = render {
                largest = largest.max(packet.len());
                self.pending.queue_forward(packet, target);
            }
            if let Some(tap) = &mut self.virtual_tap {
                tap.queue(packet);
            }
        }
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        let _ = self.client.stop_stream();
    }
}

fn shared_render_buffer_hns(requested: i64, engine_period: i64) -> i64 {
    requested.max(engine_period * 2)
}

// AUDCLNT_STREAMFLAGS_PREVENT_LOOPBACK_CAPTURE. in the windows 10 sdk headers, not in the docs.
// everything the engine plays is a second copy of what an app plays already. discord and parsec leave
// out discord's own sound when they share a screen, but not our copy of it, so friends heard
// themselves. a recording of the whole output device still gets it
const HIDE_FROM_CAPTURE: u32 = 0x0100_0000;

fn audio_client(
    device: &Device,
    direction: Direction,
    sample_rate: usize,
    buffer_ms: u32,
) -> Result<(AudioClient, i64), WasapiError> {
    if direction == Direction::Render {
        // if a windows update ever refuses it, play the way it was before
        let hidden =
            audio_client_with(device, direction, sample_rate, buffer_ms, HIDE_FROM_CAPTURE);
        if hidden.is_ok() {
            return hidden;
        }
    }
    audio_client_with(device, direction, sample_rate, buffer_ms, 0)
}

fn audio_client_with(
    device: &Device,
    direction: Direction,
    sample_rate: usize,
    buffer_ms: u32,
    flags: u32,
) -> Result<(AudioClient, i64), WasapiError> {
    let mut client = device.get_iaudioclient()?;
    client.set_extra_streamflags(flags);
    let mut buffer_duration_hns = i64::from(buffer_ms) * HNS_PER_MS;
    if direction == Direction::Render {
        let period = client
            .get_device_period()
            .map_or(DEFAULT_PERIOD_MS as i64 * HNS_PER_MS, |(period, _)| period);
        buffer_duration_hns = shared_render_buffer_hns(buffer_duration_hns, period);
        let props =
            AudioClientProperties::new().set_offload(false).set_category(StreamCategory::Media);
        let _ = client.set_properties(props);
    }
    let format = WaveFormat::new(32, 32, SampleType::Float, sample_rate, 2, None);
    client.initialize_client(
        &format,
        direction,
        StreamMode::PollingShared { autoconvert: true, buffer_duration_hns },
        None,
    )?;
    Ok((client, buffer_duration_hns))
}

#[inline(always)]
fn scan_capture<const STORE: bool>(frames: &mut [[f32; 2]], mut peak: [f32; 2]) -> [f32; 2] {
    #[cfg(target_arch = "x86_64")]
    let frames = {
        use std::arch::x86_64::*;
        let (pairs, tail) = frames.as_chunks_mut::<2>();
        let mut lanes = [0.0; 4];
        unsafe {
            let mut max = _mm_setzero_ps();
            let mask = _mm_set1_epi32(i32::MAX);
            let infinity = _mm_set1_epi32(f32::INFINITY.to_bits() as i32);
            for pair in pairs {
                let ptr = pair.as_mut_ptr().cast();
                let samples = _mm_loadu_si128(ptr);
                let magnitude = _mm_and_si128(samples, mask);
                let finite = _mm_cmplt_epi32(magnitude, infinity);
                if STORE {
                    _mm_storeu_si128(ptr, _mm_and_si128(samples, finite));
                }
                max = _mm_max_ps(max, _mm_castsi128_ps(_mm_and_si128(magnitude, finite)));
            }
            _mm_storeu_ps(lanes.as_mut_ptr(), max);
        }
        peak[0] = peak[0].max(lanes[0]).max(lanes[2]);
        peak[1] = peak[1].max(lanes[1]).max(lanes[3]);
        tail
    };
    for frame in frames {
        for (sample, max) in frame.iter_mut().zip(&mut peak) {
            if sample.is_finite() {
                *max = max.max(sample.abs());
            } else if STORE {
                *sample = 0.0;
            }
        }
    }
    peak
}

#[cfg(test)]
fn pcm_frames(samples: &[u8]) -> impl Iterator<Item = [f32; 2]> + '_ {
    samples.as_chunks::<FRAME_BYTES>().0.iter().map(|&frame| {
        let left = [frame[0], frame[1], frame[2], frame[3]];
        let right = [frame[4], frame[5], frame[6], frame[7]];
        [left, right].map(|sample| {
            let value = f32::from_le_bytes(sample);
            if value.is_finite() { value } else { 0.0 }
        })
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RenderFormat {
    Float32,
    Int32,
    Int24Packed,
    Int16,
}

impl RenderFormat {
    const fn frame_bytes(self) -> usize {
        match self {
            Self::Float32 | Self::Int32 => 8,
            Self::Int24Packed => 6,
            Self::Int16 => 4,
        }
    }

    fn bytes(self, mix: &[[f32; 2]]) -> &[u8] {
        &bytemuck::cast_slice(mix)[..mix.len() * self.frame_bytes()]
    }

    fn encode(self, mix: &mut [[f32; 2]], master: f32) -> [f32; 2] {
        let peak = scale_float(mix, master);
        fn pack<const WIDTH: usize>(mix: &mut [[f32; 2]], convert: impl Fn(f32) -> [u8; WIDTH]) {
            let samples = mix.as_flattened_mut();
            for i in 0..samples.len() {
                let value = convert(samples[i]);
                let bytes: &mut [u8] = bytemuck::cast_slice_mut(samples);
                bytes.as_chunks_mut::<WIDTH>().0[i] = value;
            }
        }

        match self {
            Self::Float32 => {}
            Self::Int32 => pack(mix, |sample| {
                ((f64::from(sample) * f64::from(i32::MAX)).round() as i32).to_le_bytes()
            }),
            Self::Int24Packed => pack(mix, |sample| {
                let value = (f64::from(sample) * 8_388_607.0).round() as i32;
                let [low, mid, high, _] = value.to_le_bytes();
                [low, mid, high]
            }),
            Self::Int16 => {
                pack(mix, |sample| ((sample * f32::from(i16::MAX)).round() as i16).to_le_bytes())
            }
        }
        peak
    }
}

fn scale_float(mix: &mut [[f32; 2]], master: f32) -> [f32; 2] {
    #[cfg(not(target_arch = "x86_64"))]
    let mut peak = [0.0_f32; 2];
    #[cfg(target_arch = "x86_64")]
    let (mix, mut peak) = {
        use std::arch::x86_64::*;
        let (pairs, tail) = mix.as_chunks_mut::<2>();
        let mut lanes = [0.0; 4];
        unsafe {
            let mut max = _mm_setzero_ps();
            let gain = _mm_set1_ps(master);
            for pair in pairs {
                let ptr = pair.as_mut_ptr().cast();
                let scaled = _mm_mul_ps(_mm_loadu_ps(ptr), gain);
                let clipped = _mm_min_ps(_mm_set1_ps(1.0), _mm_max_ps(_mm_set1_ps(-1.0), scaled));
                _mm_storeu_ps(ptr, clipped);
                max = _mm_max_ps(_mm_andnot_ps(_mm_set1_ps(-0.0), clipped), max);
            }
            _mm_storeu_ps(lanes.as_mut_ptr(), max);
        }
        (tail, [lanes[0].max(lanes[2]), lanes[1].max(lanes[3])])
    };
    for frame in mix {
        for (sample, p) in frame.iter_mut().zip(&mut peak) {
            *sample = (*sample * master).clamp(-1.0, 1.0);
            *p = p.max(sample.abs());
        }
    }
    peak
}

struct Render {
    render: AudioRenderClient,
    client: AudioClient,
    format: RenderFormat,
    exclusive: bool,
    mode_label: &'static str,
    target_frames: usize,
    // what the device takes in one go, a shared stream empties by a whole device period
    pull_frames: usize,
    preview_cursor: usize,
    mix: Vec<[f32; 2]>,
    // writes so far, the first few can see an empty device legitimately
    writes: u32,
}

impl Render {
    fn restart_forward(mut self) -> Option<Self> {
        self.mix.fill([0.0; 2]);
        self.render.write_to_device(self.format.bytes(&self.mix), None).ok()?;
        self.client.start_stream().ok()?;
        Some(self)
    }

    fn open(device: &Device, buffers: StreamFormat) -> Result<Self, WasapiError> {
        Self::open_shared(device, buffers, None)
    }

    fn open_shared(
        device: &Device,
        buffers: StreamFormat,
        mut preview: Option<Preview<'_>>,
    ) -> Result<Self, WasapiError> {
        let mut mix = Vec::new();
        let (client, render, target_frames) = retry_wasapi(|| {
            let (client, duration) =
                audio_client(device, Direction::Render, buffers.sample_rate, buffers.output_ms)?;
            let target_frames = frames_for_hns(buffers.sample_rate, duration)
                .min(client.get_buffer_size()? as usize);
            let render = client.get_audiorenderclient()?;
            let first = prime_shared(&mut mix, target_frames, preview.as_mut());
            render.write_to_device(RenderFormat::Float32.bytes(first), None)?;
            client.start_stream()?;
            Ok((client, render, target_frames))
        })?;
        let pull_frames = device_period_frames(&client, buffers.sample_rate).min(target_frames);
        Ok(Self {
            render,
            client,
            format: RenderFormat::Float32,
            exclusive: false,
            mode_label: "Shared",
            target_frames,
            pull_frames,
            preview_cursor: target_frames,
            writes: 0,
            mix,
        })
    }

    fn open_low_latency_shared(
        device: &Device,
        buffers: StreamFormat,
    ) -> Result<Self, WasapiError> {
        for raw in [true, false] {
            let mut client = device.get_iaudioclient()?;
            let mut props =
                AudioClientProperties::new().set_offload(false).set_category(StreamCategory::Media);
            if raw {
                props = props.set_option(StreamOption::Raw);
            }
            let _ = client.set_properties(props);
            let Some(period) =
                init_low_latency_shared(&mut client, buffers.sample_rate, TimingMode::Polling)
            else {
                continue;
            };
            let buf_frames = client.get_buffer_size()? as usize;
            let target_frames = period
                .max(frames_for_ms(buffers.sample_rate, LOW_LATENCY_TARGET_MS))
                .clamp(1, buf_frames);
            let render = client.get_audiorenderclient()?;
            let mix = vec![[0.0; 2]; target_frames];
            render.write_to_device(RenderFormat::Float32.bytes(&mix), None)?;
            client.start_stream()?;
            return Ok(Self {
                render,
                client,
                format: RenderFormat::Float32,
                exclusive: false,
                mode_label: if raw { "ULL IAudioClient3 Raw" } else { "ULL IAudioClient3" },
                target_frames,
                pull_frames: target_frames,
                preview_cursor: target_frames,
                writes: 0,
                mix,
            });
        }
        Err(WasapiError::UnsupportedFormat)
    }

    fn open_exclusive(
        device: &Device,
        buffers: StreamFormat,
        ultra_low_latency: bool,
    ) -> Result<Self, WasapiError> {
        let duration =
            if ultra_low_latency { 0 } else { i64::from(buffers.output_ms) * HNS_PER_MS };
        let mut last_error = None;
        for (render_fmt, desired) in exclusive_formats(buffers.sample_rate) {
            let client = device.get_iaudioclient()?;
            let client =
                match init_exclusive(device, client, &desired, TimingMode::Polling, duration) {
                    Ok(client) => client,
                    Err(error) => {
                        last_error = Some(error);
                        continue;
                    }
                };
            let buf_frames = match client.get_buffer_size() {
                Ok(n) if n > 0 => n as usize,
                Ok(_) => continue,
                Err(e) => {
                    last_error = Some(e);
                    continue;
                }
            };
            let target_frames = if ultra_low_latency {
                buf_frames
            } else {
                frames_for_ms(buffers.sample_rate, buffers.output_ms as usize).clamp(1, buf_frames)
            };
            let render = match client.get_audiorenderclient() {
                Ok(r) => r,
                Err(e) => {
                    last_error = Some(e);
                    continue;
                }
            };
            let mix = vec![[0.0; 2]; target_frames];
            if let Err(e) = render.write_to_device(render_fmt.bytes(&mix), None) {
                last_error = Some(e);
                continue;
            }
            if let Err(e) = client.start_stream() {
                last_error = Some(e);
                continue;
            }
            return Ok(Self {
                render,
                client,
                format: render_fmt,
                exclusive: true,
                mode_label: if ultra_low_latency { "ULL Exclusive" } else { "Exclusive" },
                target_frames,
                pull_frames: target_frames,
                preview_cursor: target_frames,
                writes: 0,
                mix,
            });
        }
        Err(last_error.unwrap_or_else(|| WasapiError::UnsupportedFormat))
    }

    fn write(
        &mut self,
        sources: &mut [(Reading, Option<Capture>)],
        audition: Bus,
        master: f32,
        virtual_inputs: &mut [crate::vdev_mixer::Input],
    ) -> Result<[f32; 2], WasapiError> {
        let frames = self.available()?;
        if frames == 0 {
            return Ok([0.0; 2]);
        }
        let mix = &mut self.mix[..frames];
        mix.fill([0.0; 2]);
        for (reading, stream) in sources {
            if let Some(stream) = stream {
                let level = if audition == Bus::Stream { reading.stream } else { reading.monitor };
                stream.pending.mix_into(mix, level.effective());
            }
        }
        for input in virtual_inputs {
            input.monitor.mix_virtual(mix, input.mix.gain(audition));
        }
        self.write_mix(frames, master)
    }

    fn available(&self) -> Result<usize, WasapiError> {
        let padding = self.client.get_current_padding()? as usize;
        // shared mode only: an empty device buffer after warmup means we missed the deadline
        // and the device played silence, a glitch on the physical output itself
        if padding == 0 && !self.exclusive && self.writes > 50 {
            openwave::health::bump(&openwave::health::RENDER_UNDERFLOWS);
            openwave::health::record(openwave::health::Glitch {
                unix_ms: openwave::health::unix_ms(),
                path: Arc::from(format!("render:{}", self.mode_label)),
                kind: "render_underflow",
                gap_ms: None,
                fill: 0,
                target: self.target_frames as u32,
                want: self.target_frames as u32,
            });
        }
        Ok(self.target_frames.saturating_sub(padding))
    }

    fn forward(&mut self, source: &mut Capture) -> Result<[f32; 2], WasapiError> {
        self.forward_mix(source, &mut [], Bus::Stream, 1.0, false)
    }

    fn forward_mix(
        &mut self,
        source: &mut Capture,
        virtual_inputs: &mut [crate::vdev_mixer::Input],
        bus: Bus,
        master: f32,
        stream_playback: bool,
    ) -> Result<[f32; 2], WasapiError> {
        let peak = source.read(Some(self.target_frames), None, None, None, None)?;
        let frames = self.available()?;
        if frames == 0 {
            return Ok(peak);
        }
        let mix = &mut self.mix[..frames];
        source.pending.read_into(mix);
        for input in virtual_inputs {
            let buffer =
                if stream_playback { &mut input.stream_playback } else { &mut input.monitor };
            buffer.mix_virtual(mix, input.mix.gain(bus) * master);
        }
        let output = self.write_mix(frames, 1.0)?;
        Ok([peak[0].max(output[0]), peak[1].max(output[1])])
    }

    fn queued_preview(&self) -> usize {
        self.target_frames + (self.mix.len() - self.preview_cursor)
    }

    fn preview(
        &mut self,
        check: &mut SoundCheck,
        dsp: &mut BuiltinEffectChain,
    ) -> Result<(), WasapiError> {
        let frames = self.available()?;
        if frames > 0 {
            let fresh = preview_refill(&mut self.mix, &mut self.preview_cursor, frames);
            if !fresh.is_empty() {
                render_sound_check_preview(check, dsp, fresh);
            }
            self.write_mix(frames, 1.0)?;
        }
        Ok(())
    }

    fn write_virtual(&mut self, buf: &mut DriftBuffer) -> Result<[f32; 2], WasapiError> {
        let frames = self.available()?;
        if frames == 0 {
            return Ok([0.0; 2]);
        }
        let mix = &mut self.mix[..frames];
        mix.fill([0.0; 2]);
        buf.mix_virtual(mix, 1.0);
        self.write_mix(frames, 1.0)
    }

    fn write_mix(&mut self, frames: usize, master: f32) -> Result<[f32; 2], WasapiError> {
        let mix = &mut self.mix[..frames];
        let peak = self.format.encode(mix, master);
        self.render.write_to_device(self.format.bytes(mix), None)?;
        self.writes = self.writes.saturating_add(1);
        Ok(peak)
    }
}

impl Drop for Render {
    fn drop(&mut self) {
        let _ = self.client.stop_stream();
    }
}

fn exclusive_formats(sample_rate: usize) -> [(RenderFormat, WaveFormat); 5] {
    use RenderFormat::*;
    [
        (Float32, 32, 32, SampleType::Float),
        (Int32, 32, 32, SampleType::Int),
        (Int32, 32, 24, SampleType::Int),
        (Int24Packed, 24, 24, SampleType::Int),
        (Int16, 16, 16, SampleType::Int),
    ]
    .map(|(format, bits, valid, kind)| {
        (format, WaveFormat::new(bits, valid, kind, sample_rate, 2, None))
    })
}

fn init_exclusive(
    device: &Device,
    mut client: AudioClient,
    desired: &WaveFormat,
    timing: TimingMode,
    requested_hns: i64,
) -> Result<AudioClient, WasapiError> {
    let format = client.is_supported_exclusive_with_quirks(desired)?;
    let minimum =
        client.get_device_period().map_or(FALLBACK_MIN_PERIOD_HNS, |(_, minimum)| minimum);
    let mode = |duration| match timing {
        TimingMode::Events => StreamMode::EventsExclusive { period_hns: duration },
        TimingMode::Polling => {
            StreamMode::PollingExclusive { buffer_duration_hns: duration, period_hns: 0 }
        }
    };
    let initial = mode(requested_hns.max(minimum));
    let Err(error) = client.initialize_client(&format, Direction::Render, initial, None) else {
        return Ok(client);
    };
    if is_buffer_not_aligned(&error)
        && let Ok(frames) = client.get_buffer_size()
        && frames > 0
        && let Ok(mut retry) = device.get_iaudioclient()
    {
        let aligned =
            calculate_period_100ns(i64::from(frames), i64::from(desired.get_samplespersec()));
        if retry.initialize_client(&format, Direction::Render, mode(aligned), None).is_ok() {
            return Ok(retry);
        }
    }
    Err(error)
}

fn is_buffer_not_aligned(error: &WasapiError) -> bool {
    matches!(
        error,
        WasapiError::Windows(w) if w.code() == AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED
    )
}

fn is_invalidation_error(error: &WasapiError) -> bool {
    matches!(
        error,
        WasapiError::Windows(w)
            if matches!(w.code(), AUDCLNT_E_DEVICE_INVALIDATED | AUDCLNT_E_RESOURCES_INVALIDATED | AUDCLNT_E_SERVICE_NOT_RUNNING)
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Latency {
    label: &'static str,
    frames: Option<usize>,
    sample_rate: usize,
    asio_frames: u32,
}

impl Latency {
    fn current(
        direct: bool,
        bridge: Option<&EventBridge>,
        monitor: Option<&Render>,
        sample_rate: usize,
    ) -> Self {
        let (label, frames) = if direct {
            ("Direct Kernel (~2.7 ms)", None)
        } else if let Some(bridge) = bridge {
            (bridge.mode_label, Some(bridge.period_frames))
        } else if let Some(render) = monitor {
            (render.mode_label, Some(render.target_frames))
        } else {
            ("Monitor off", None)
        };
        Self {
            label,
            frames,
            sample_rate,
            asio_frames: crate::asio::active_buffer_frames(),
        }
    }
}

impl std::fmt::Display for Latency {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let ms = |frames: usize| frames as f64 * 1000.0 / self.sample_rate.max(1) as f64;
        f.write_str(self.label)?;
        if let Some(frames) = self.frames {
            write!(f, " ({:.1} ms)", ms(frames))?;
        }
        if self.asio_frames > 0 {
            write!(f, ", ASIO {}f ({:.1} ms)", self.asio_frames, ms(self.asio_frames as usize))?;
        }
        Ok(())
    }
}

struct AudioEvent(OwnedHandle);

impl AudioEvent {
    fn new(manual_reset: bool) -> Result<Self, String> {
        let handle = unsafe { CreateEventW(None, manual_reset, false, None) }
            .map_err(|e| format!("Could not create audio event: {e}"))?;
        Ok(Self(unsafe { OwnedHandle::from_raw_handle(handle.0) }))
    }

    fn signal(&self) {
        let _ = unsafe { SetEvent(self.raw()) };
    }

    fn raw(&self) -> HANDLE {
        HANDLE(self.0.as_raw_handle())
    }
}

#[derive(Default)]
struct MonitorBridge {
    active: Option<(Bus, EventBridge)>,
    failed_bus: Option<Bus>,
}

impl MonitorBridge {
    fn bus(&self) -> Option<Bus> {
        self.active.as_ref().map(|(bus, _)| *bus)
    }

    fn sync(
        &mut self,
        bus: Bus,
        endpoints: Option<(&str, &Device)>,
        monitor: &mut Option<Render>,
        sample_rate: usize,
        exclusive: bool,
    ) -> bool {
        let Some((output_id, capture)) = endpoints.filter(|_| self.failed_bus != Some(bus)) else {
            return self.active.take().is_some();
        };
        if self.bus() == Some(bus) {
            return false;
        }
        *monitor = None;
        self.active = None;
        let result = capture.get_id().map_err(|error| error.to_string()).and_then(|input_id| {
            EventBridge::start(input_id, output_id.to_owned(), sample_rate, exclusive)
        });
        match result {
            Ok(worker) => self.active = Some((bus, worker)),
            Err(error) => self.fallback(bus, &error),
        }
        true
    }

    fn poll(&mut self, peak: &mut [f32; 2], topology_changed: &AtomicBool) -> bool {
        let Some((bus, worker)) = &mut self.active else { return false };
        let bus = *bus;
        hold_peak(peak, worker.take_peak());
        let Some(error) = worker.take_error() else { return false };
        if error.invalidated {
            topology_changed.store(true, Ordering::Release);
        }
        self.fallback(bus, &error.message);
        true
    }

    fn fallback(&mut self, bus: Bus, error: &str) {
        eprintln!("Ultra-low-latency EventBridge fallback: {error}");
        self.active = None;
        self.failed_bus = Some(bus);
    }
}

struct BridgeError {
    message: String,
    invalidated: bool,
}

struct EventBridge {
    stop: Arc<AudioEvent>,
    worker: Option<thread::JoinHandle<Option<BridgeError>>>,
    peak: Arc<[AtomicU32; 2]>,
    mode_label: &'static str,
    period_frames: usize,
}

impl EventBridge {
    fn start(
        capture_id: String,
        render_id: String,
        sample_rate: usize,
        exclusive_requested: bool,
    ) -> Result<Self, String> {
        let stop = Arc::new(AudioEvent::new(true)?);
        let peak = Arc::new([AtomicU32::new(0), AtomicU32::new(0)]);
        let (ready_tx, ready_rx) = mpsc::sync_channel(1);

        let stop_t = Arc::clone(&stop);
        let peak_t = Arc::clone(&peak);

        let worker = thread::spawn(move || {
            let _rt_guard = AudioThreadGuard::enter();
            if let Err(err) = wasapi::initialize_mta().ok() {
                let _ = ready_tx.send(Err(err.to_string()));
                return None;
            }
            let run_result = run_event_bridge(
                &capture_id,
                &render_id,
                sample_rate,
                exclusive_requested,
                &stop_t,
                &peak_t,
                &ready_tx,
            );
            unsafe { wasapi::deinitialize() };
            run_result.err().map(|(message, invalidated)| BridgeError { message, invalidated })
        });

        match ready_rx.recv_timeout(Duration::from_secs(2)) {
            Ok(Ok((mode_label, period_frames))) => {
                Ok(Self { stop, worker: Some(worker), peak, mode_label, period_frames })
            }
            Ok(Err(err)) => {
                stop.signal();
                let _ = worker.join();
                Err(err)
            }
            Err(_) => {
                stop.signal();
                let _ = worker.join();
                Err("Timed out starting event-driven audio bridge".into())
            }
        }
    }

    fn take_peak(&self) -> [f32; 2] {
        [
            f32::from_bits(self.peak[0].swap(0, Ordering::Relaxed)),
            f32::from_bits(self.peak[1].swap(0, Ordering::Relaxed)),
        ]
    }

    fn take_error(&mut self) -> Option<BridgeError> {
        if !self.worker.as_ref()?.is_finished() {
            return None;
        }
        self.worker.take()?.join().ok().flatten().or_else(|| {
            Some(BridgeError {
                message: "Audio bridge stopped unexpectedly".into(),
                invalidated: false,
            })
        })
    }
}

impl Drop for EventBridge {
    fn drop(&mut self) {
        self.stop.signal();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

fn init_low_latency_shared(
    client: &mut AudioClient,
    sample_rate: usize,
    timing: TimingMode,
) -> Option<usize> {
    let format = client.get_mixformat().ok()?;
    if format.get_nchannels() != 2
        || format.get_bitspersample() != 32
        || format.get_subformat().ok() != Some(SampleType::Float)
        || format.get_samplespersec() as usize != sample_rate
    {
        return None;
    }
    let period = client.get_shared_mode_engine_period(&format).ok()?.min;
    if period == 0 {
        return None;
    }
    client.initialize_shared_audio_stream(&format, timing, period).ok()?;
    Some(period as usize)
}

fn open_ull_capture(
    device: &Device,
    sample_rate: usize,
) -> Result<(AudioClient, AudioCaptureClient, wasapi::Handle, usize), WasapiError> {
    for raw in [true, false] {
        let Ok(mut client) = device.get_iaudioclient() else {
            break;
        };
        if raw {
            let props =
                AudioClientProperties::new().set_offload(false).set_option(StreamOption::Raw);
            let _ = client.set_properties(props);
        }
        let Some(period) = init_low_latency_shared(&mut client, sample_rate, TimingMode::Events)
        else {
            continue;
        };
        if let (Ok(event), Ok(capture)) =
            (client.set_get_eventhandle(), client.get_audiocaptureclient())
        {
            return Ok((client, capture, event, period));
        }
    }

    let mut client = device.get_iaudioclient()?;
    let format = WaveFormat::new(32, 32, SampleType::Float, sample_rate, 2, None);
    client.initialize_client(
        &format,
        Direction::Capture,
        StreamMode::EventsShared { autoconvert: true, buffer_duration_hns: 0 },
        None,
    )?;
    let event = client.set_get_eventhandle()?;
    let capture = client.get_audiocaptureclient()?;
    const MIN_CAPTURE_PERIOD_FRAMES: usize = 128;
    let period_frames =
        frames_for_ms(sample_rate, DEFAULT_PERIOD_MS).max(MIN_CAPTURE_PERIOD_FRAMES);
    Ok((client, capture, event, period_frames))
}

struct UllRenderOpened {
    client: AudioClient,
    render: AudioRenderClient,
    event: wasapi::Handle,
    format: RenderFormat,
    exclusive: bool,
    mix: Vec<[f32; 2]>,
    period_frames: usize,
    mode_label: &'static str,
}

fn event_render_target(capacity: usize, period: usize) -> usize {
    capacity.min(period.saturating_mul(2))
}

impl UllRenderOpened {
    fn prime(
        client: AudioClient,
        format: RenderFormat,
        shared_period: Option<usize>,
        mode_label: &'static str,
    ) -> Result<Self, WasapiError> {
        let capacity = client.get_buffer_size()? as usize;
        if capacity == 0 {
            return Err(WasapiError::UnsupportedFormat);
        }
        let period_frames = shared_period.unwrap_or(capacity).clamp(1, capacity);
        let target_frames = event_render_target(capacity, period_frames);
        let event = client.set_get_eventhandle()?;
        let render = client.get_audiorenderclient()?;
        let mix = vec![[0.0; 2]; target_frames];
        render.write_to_device(format.bytes(&mix[..period_frames]), None)?;
        Ok(Self {
            client,
            render,
            event,
            format,
            exclusive: shared_period.is_none(),
            mix,
            period_frames,
            mode_label,
        })
    }
}

fn open_ull_render(
    device: &Device,
    sample_rate: usize,
    exclusive_requested: bool,
) -> Result<UllRenderOpened, WasapiError> {
    if exclusive_requested {
        for (render_fmt, desired) in exclusive_formats(sample_rate) {
            let Ok(client) = device.get_iaudioclient() else {
                break;
            };
            let Ok(client) = init_exclusive(device, client, &desired, TimingMode::Events, 0) else {
                continue;
            };
            if let Ok(opened) =
                UllRenderOpened::prime(client, render_fmt, None, "ULL Exclusive Event")
            {
                return Ok(opened);
            }
        }
    }

    for raw in [true, false] {
        let Ok(mut client) = device.get_iaudioclient() else {
            break;
        };
        let mut props =
            AudioClientProperties::new().set_offload(false).set_category(StreamCategory::Media);
        if raw {
            props = props.set_option(StreamOption::Raw);
        }
        let _ = client.set_properties(props);
        let Some(period) = init_low_latency_shared(&mut client, sample_rate, TimingMode::Events)
        else {
            continue;
        };
        let label = if raw { "ULL IAudioClient3 Raw" } else { "ULL IAudioClient3" };
        if let Ok(opened) =
            UllRenderOpened::prime(client, RenderFormat::Float32, Some(period), label)
        {
            return Ok(opened);
        }
    }

    let mut client = device.get_iaudioclient()?;
    let _ = client.set_properties(
        AudioClientProperties::new().set_offload(false).set_category(StreamCategory::Media),
    );
    let format = WaveFormat::new(32, 32, SampleType::Float, sample_rate, 2, None);
    client.initialize_client(
        &format,
        Direction::Render,
        StreamMode::EventsShared { autoconvert: true, buffer_duration_hns: 0 },
        None,
    )?;
    let period = device_period_frames(&client, sample_rate);
    UllRenderOpened::prime(client, RenderFormat::Float32, Some(period), "ULL Event Shared")
}

fn publish_bridge_peak(slots: &[AtomicU32; 2], peak: [f32; 2]) {
    for (slot, val) in slots.iter().zip(peak) {
        if val > f32::from_bits(slot.load(Ordering::Relaxed)) {
            slot.fetch_max(val.to_bits(), Ordering::Relaxed);
        }
    }
}

fn run_event_bridge(
    capture_id: &str,
    render_id: &str,
    sample_rate: usize,
    exclusive_requested: bool,
    stop: &AudioEvent,
    peak_out: &[AtomicU32; 2],
    ready_tx: &mpsc::SyncSender<Result<(&'static str, usize), String>>,
) -> Result<(), (String, bool)> {
    let enumerator = DeviceEnumerator::new().map_err(|e| {
        let msg = e.to_string();
        let _ = ready_tx.send(Err(msg.clone()));
        (msg, false)
    })?;
    let startup_error = |error: WasapiError| {
        let message = error.to_string();
        let _ = ready_tx.send(Err(message.clone()));
        (message, is_invalidation_error(&error))
    };
    let cap_dev = enumerator.get_device(capture_id).map_err(startup_error)?;
    let ren_dev = enumerator.get_device(render_id).map_err(startup_error)?;
    let (cap_client, cap_stream, cap_event, cap_period) =
        open_ull_capture(&cap_dev, sample_rate).map_err(startup_error)?;
    let mut ren =
        open_ull_render(&ren_dev, sample_rate, exclusive_requested).map_err(startup_error)?;

    const FALLBACK_CAPTURE_FRAMES: u32 = 1024;
    const MIN_PACKET_FRAMES: usize = 256;
    let cap_buf_frames = cap_client.get_buffer_size().unwrap_or(FALLBACK_CAPTURE_FRAMES) as usize;
    let mut packet = vec![[0.0_f32; 2]; cap_buf_frames.max(MIN_PACKET_FRAMES)];

    let margin = frames_for_ms(sample_rate, 1);
    let target_frames = cap_period.max(ren.period_frames) + margin;
    let max_frames = (target_frames * 4).max(queue_capacity(sample_rate));
    let mut ring = AdaptiveRingBuffer::new(target_frames, max_frames, sample_rate);

    cap_client.start_stream().map_err(startup_error)?;
    if let Err(error) = ren.client.start_stream() {
        let _ = cap_client.stop_stream();
        return Err(startup_error(error));
    }

    let _ = ready_tx.send(Ok((ren.mode_label, ren.period_frames)));

    let handles = [stop.raw(), HANDLE(ren.event.as_handle().0), HANDLE(cap_event.as_handle().0)];

    let loop_result: Result<(), WasapiError> = (|| {
        loop {
            let wait = unsafe { WaitForMultipleObjects(&handles, false, 100) };
            if wait == WAIT_OBJECT_0 {
                break;
            }

            let mut peak = [0.0; 2];
            loop {
                let (slice, _) = read_packet(&cap_stream, &mut packet)?;
                if slice.is_empty() {
                    break;
                }
                peak = scan_capture::<true>(slice, peak);
                ring.push_slice(slice);
            }

            if wait.0 == WAIT_OBJECT_0.0 + 1 {
                let frames_to_write = if ren.exclusive {
                    ren.mix.len()
                } else {
                    let padding = ren.client.get_current_padding()? as usize;
                    ren.mix.len().saturating_sub(padding)
                };
                if frames_to_write > 0 {
                    let slice = &mut ren.mix[..frames_to_write];
                    ring.read_periods(slice, ren.period_frames);
                    let output = ren.format.encode(slice, 1.0);
                    peak = [peak[0].max(output[0]), peak[1].max(output[1])];
                    ren.render.write_to_device(ren.format.bytes(slice), None)?;
                }
            }
            publish_bridge_peak(peak_out, peak);
        }
        Ok(())
    })();

    let _ = ren.client.stop_stream();
    let _ = cap_client.stop_stream();
    loop_result.map_err(|e| (e.to_string(), is_invalidation_error(&e)))
}

fn prime_shared<'a>(
    mix: &'a mut Vec<[f32; 2]>,
    frames: usize,
    preview: Option<&mut Preview<'_>>,
) -> &'a [[f32; 2]] {
    let ready = mix.len();
    if frames > ready {
        mix.resize(frames, [0.0; 2]);
        if let Some((check, dsp)) = preview {
            let tail = &mut mix[ready..];
            render_sound_check_preview(check, dsp, tail);
            scale_float(tail, 1.0);
        }
    }
    &mix[..frames]
}

fn preview_refill<'a>(
    mix: &'a mut [[f32; 2]],
    cursor: &mut usize,
    frames: usize,
) -> &'a mut [[f32; 2]] {
    let cached = (mix.len() - *cursor).min(frames);
    if cached != 0 {
        mix.copy_within(*cursor..*cursor + cached, 0);
        *cursor += cached;
    }
    &mut mix[cached..frames]
}

fn render_sound_check_preview(
    check: &mut SoundCheck,
    dsp: &mut BuiltinEffectChain,
    output: &mut [[f32; 2]],
) {
    check.render(output);
    if check.uses_live_builtin_dsp() {
        dsp.process_frames(output);
    }
}

#[cfg(test)]
mod tests;

pub fn probe_vdev() -> Result<(), Box<dyn std::error::Error>> {
    use crate::usbip_installer::SetupOutcome;
    use openwave::vdev::{
        UsbipVirtualBackend, VirtualBackend, VirtualDeviceSpec, VirtualDirection,
    };
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};

    fn process_time() -> windows::core::Result<Duration> {
        let mut created = FILETIME::default();
        let mut exited = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        unsafe {
            GetProcessTimes(GetCurrentProcess(), &mut created, &mut exited, &mut kernel, &mut user)?
        };
        let ticks =
            |time: FILETIME| (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime);
        Ok(Duration::from_nanos((ticks(kernel) + ticks(user)) * 100))
    }

    let restart_message =
        "Restart Windows to finish virtual audio setup, then run the probe again.";
    let restart_requested = match crate::usbip_installer::ensure_installed(&AtomicBool::new(false))?
    {
        SetupOutcome::Ready { restart_requested } => restart_requested,
        SetupOutcome::RestartRequired => return Err(restart_message.into()),
    };
    let attach_error = |error: String| {
        if restart_requested { format!("{error}. {restart_message}") } else { error }
    };
    let mut backend = UsbipVirtualBackend::start(wave_endpoints::rename_virtual_endpoint)?;
    wasapi::initialize_mta().ok()?;
    let result = (move || {
        let sentinel = crate::config::config_path()
            .ok_or("App data folder unavailable")?
            .with_file_name("vdev-probe-session.json");
        let _defaults = crate::vdev_failsafe::SessionDefaults::begin(sentinel, true, true)?;
        let spec = |direction, name: &str| -> windows::core::Result<_> {
            let id = unsafe { windows::Win32::System::Com::CoCreateGuid()? };
            Ok(VirtualDeviceSpec {
                id: format!("{:?}", id).trim_matches(['{', '}']).to_ascii_lowercase(),
                name: name.into(),
                direction,
                sample_rate: SAMPLE_RATE as u32,
                channels: 2,
            })
        };
        let input = spec(VirtualDirection::Input, "Setsu Mix Probe Speaker")?;
        let output = spec(VirtualDirection::Output, "Setsu Mix Probe Microphone")?;
        let received = backend.create_device(input.clone()).map_err(attach_error)?;
        let transmitted = backend.create_device(output.clone()).map_err(attach_error)?;
        let timer = HighResTimer::new();
        let format = StreamFormat::new(Buffers::default(), SAMPLE_RATE);
        let mut render = Render::open(
            &wave_endpoints::wait_virtual_endpoint(&input).map_err(attach_error)?,
            format,
        )?;
        let mut capture = Capture::open(
            &wave_endpoints::wait_virtual_endpoint(&output).map_err(attach_error)?,
            format,
        )?;
        const TONE_HZ: usize = 1_000;
        const FRAMES_PER_CYCLE: usize = SAMPLE_RATE / TONE_HZ;
        const TONE_AMPLITUDE: f32 = 0.125;
        const INPUT_THRESHOLD_PCM: u16 = 200;
        const OUTPUT_THRESHOLD: f32 = 0.025;
        const EXPECTED_CROSSINGS: std::ops::RangeInclusive<u64> = 1_500..=2_200;
        let mut phase = 0;
        let mut cursor = 0;
        let mut input_frames = 0;
        let mut output_frames = 0;
        let mut crossing_count = 0_u64;
        let mut former = 0.0;
        let mut first_signal = None;
        let cpu = process_time()?;
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(2) {
            let available = render.available()?;
            for frame in &mut render.mix[..available] {
                let sample = TONE_AMPLITUDE
                    * (phase as f32 * std::f32::consts::TAU / FRAMES_PER_CYCLE as f32).sin();
                *frame = [sample; 2];
                phase = (phase + 1) % FRAMES_PER_CYCLE;
            }
            if available > 0 {
                render.write_mix(available, 1.0)?;
            }
            while let Some(frame) = received.pop(&mut cursor) {
                input_frames += usize::from(frame[0].unsigned_abs() > INPUT_THRESHOLD_PCM);
                transmitted.push(frame);
            }
            let (packet, _) = read_packet(&capture.capture, &mut capture.buffer)?;
            scan_capture::<true>(packet, [0.0; 2]);
            for frame in packet {
                if frame[0].abs() > OUTPUT_THRESHOLD {
                    first_signal.get_or_insert_with(|| start.elapsed());
                    output_frames += 1;
                    if former < 0.0 && frame[0] > 0.0 {
                        crossing_count += 1;
                    }
                    former = frame[0];
                }
            }
            timer.sleep(Duration::from_millis(1));
        }
        let elapsed = start.elapsed().as_secs_f64();
        if input_frames < SAMPLE_RATE
            || output_frames < SAMPLE_RATE
            || !EXPECTED_CROSSINGS.contains(&crossing_count)
        {
            return Err(format!("The 1 kHz round trip failed: {input_frames} input samples, {output_frames} output samples, and {crossing_count} positive crossings").into());
        }
        let latency =
            first_signal.ok_or("No signal from the virtual microphone")?.as_secs_f64() * 1000.0;
        let core_pct = 100.0 * process_time()?.saturating_sub(cpu).as_secs_f64() / elapsed;
        println!(
            "1 kHz round trip passed. First signal {latency:.1} ms after render start. Setsu Mix CPU {core_pct:.1}% of one core."
        );
        Ok(())
    })();
    unsafe { wasapi::deinitialize() };
    result
}

// eval only: N virtual speakers + M virtual mics streaming for `secs`, run elevated so attach needs no prompt.
// render k loops back into mic k (k < M). prints READY when streaming starts so an outside sampler can line up.
pub fn bench_vdev(
    renders: usize,
    captures: usize,
    secs: u64,
) -> Result<(), Box<dyn std::error::Error>> {
    use openwave::vdev::{
        UsbipVirtualBackend, VirtualBackend, VirtualDeviceSpec, VirtualDirection,
    };
    use std::io::Write as _;
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};

    fn process_time() -> windows::core::Result<Duration> {
        let (mut a, mut b, mut kernel, mut user) =
            (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
        unsafe { GetProcessTimes(GetCurrentProcess(), &mut a, &mut b, &mut kernel, &mut user)? };
        let ticks = |t: FILETIME| (u64::from(t.dwHighDateTime) << 32) | u64::from(t.dwLowDateTime);
        Ok(Duration::from_nanos((ticks(kernel) + ticks(user)) * 100))
    }

    let mut backend = UsbipVirtualBackend::start(wave_endpoints::rename_virtual_endpoint)?;
    wasapi::initialize_mta().ok()?;
    let result = (move || -> Result<(), Box<dyn std::error::Error>> {
        let sentinel = crate::config::config_path()
            .ok_or("App data folder unavailable")?
            .with_file_name("vdev-bench-session.json");
        let _defaults = crate::vdev_failsafe::SessionDefaults::begin(sentinel, true, true)?;
        let spec = |direction, name: String| -> windows::core::Result<_> {
            let id = unsafe { windows::Win32::System::Com::CoCreateGuid()? };
            Ok(VirtualDeviceSpec {
                id: format!("{:?}", id).trim_matches(['{', '}']).to_ascii_lowercase(),
                name,
                direction,
                sample_rate: SAMPLE_RATE as u32,
                channels: 2,
            })
        };
        let format = StreamFormat::new(Buffers::default(), SAMPLE_RATE);
        let setup = Instant::now();
        let mut speakers = Vec::new();
        for k in 0..renders {
            let s = spec(VirtualDirection::Input, format!("OW Bench Speaker {}", k + 1))?;
            let ring = backend.create_device(s.clone())?;
            let render = Render::open(&wave_endpoints::wait_virtual_endpoint(&s)?, format)?;
            speakers.push((ring, render, 0_u32));
        }
        let mut created = Vec::new();
        for k in 0..captures {
            let s = spec(VirtualDirection::Output, format!("OW Bench Mic {}", k + 1))?;
            let ring = backend.create_device(s.clone())?;
            let endpoint = wave_endpoints::wait_virtual_endpoint(&s)?;
            if std::env::var_os("OW_KEEP_FX").is_none() {
                println!(
                    "disable effects mic {}: {:?}",
                    k + 1,
                    wave_endpoints::disable_effects(&endpoint)
                );
            }
            created.push((s, ring));
        }
        // the fx change restarts the endpoint (open streams get AUDCLNT_E_DEVICE_INVALIDATED), so settle and resolve again
        if std::env::var_os("OW_KEEP_FX").is_none() && captures > 0 {
            std::thread::sleep(Duration::from_secs(2));
        }
        let mut mics = Vec::new();
        for (s, ring) in created {
            let capture = Capture::open(&wave_endpoints::wait_virtual_endpoint(&s)?, format)?;
            mics.push((ring, capture, 0_u64, 0_u64, 0_f32, 0_u64));
        }
        for (ring, _, cursor) in &mut speakers {
            *cursor = ring.cursor();
        }
        println!(
            "setup {:.1} s for {renders} speakers + {captures} mics",
            setup.elapsed().as_secs_f64()
        );
        println!("READY");
        let _ = std::io::stdout().flush();
        let timer = HighResTimer::new();
        // short arpeggio, 250 ms a note with 10 ms fades: listenable, and not a steady tone a noise suppressor eats
        const NOTES: [f64; 6] = [261.63, 329.63, 392.0, 523.25, 392.0, 329.63];
        const NOTE: u64 = SAMPLE_RATE as u64 / 4;
        let mut clock = vec![0_u64; renders];
        let mut phase = vec![0.0_f64; renders];
        let wav_dir = std::env::var_os("OW_WAV_DIR").map(std::path::PathBuf::from);
        const WAV_FRAMES: usize = SAMPLE_RATE * 15;
        let mut wav_in: Vec<Vec<[i16; 2]>> = vec![Vec::new(); renders];
        let mut wav_out: Vec<Vec<[i16; 2]>> = vec![Vec::new(); captures];
        // OW_SRC_DIR/src{k}.wav (48 kHz s16 stereo, 44 byte header) replaces the arpeggio on speaker k
        let sources: Vec<Option<Vec<[f32; 2]>>> = (0..renders)
            .map(|k| {
                let dir = std::path::PathBuf::from(std::env::var_os("OW_SRC_DIR")?);
                let bytes = std::fs::read(dir.join(format!("src{}.wav", k + 1))).ok()?;
                Some(
                    bytes
                        .get(44..)?
                        .chunks_exact(4)
                        .map(|b| {
                            [i16::from_le_bytes([b[0], b[1]]), i16::from_le_bytes([b[2], b[3]])]
                                .map(|x| f32::from(x) / 32768.0)
                        })
                        .collect(),
                )
            })
            .collect();
        let mut energy_in = vec![0.0_f64; renders];
        let mut energy_out = vec![0.0_f64; captures];
        let mut looped = vec![0_u64; renders];
        let mut loud_in = vec![0_u64; renders];
        let cpu = process_time()?;
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(secs) {
            for (k, (ring, render, cursor)) in speakers.iter_mut().enumerate() {
                let available = render.available()?;
                for frame in &mut render.mix[..available] {
                    let n = clock[k];
                    if let Some(Some(source)) =
                        sources.get(k).filter(|s| s.as_ref().is_some_and(|s| !s.is_empty()))
                    {
                        *frame = source[(n as usize) % source.len()];
                        clock[k] += 1;
                        continue;
                    }
                    let note = NOTES[((n / NOTE) as usize + k) % NOTES.len()];
                    let at = (n % NOTE) as f64;
                    let fade = (at / 480.0).min((NOTE as f64 - at) / 480.0).min(1.0);
                    phase[k] = (phase[k] + note / SAMPLE_RATE as f64).fract();
                    *frame = [(0.2 * fade * (phase[k] * std::f64::consts::TAU).sin()) as f32; 2];
                    clock[k] += 1;
                }
                if available > 0 {
                    render.write_mix(available, 1.0)?;
                }
                while let Some(frame) = ring.pop(cursor) {
                    loud_in[k] += u64::from(frame[0].unsigned_abs() > 200);
                    energy_in[k] += (f64::from(frame[0]) / 32768.0).powi(2);
                    if wav_in[k].len() < WAV_FRAMES {
                        wav_in[k].push(frame);
                    }
                    if let Some((mic, ..)) = mics.get(k) {
                        mic.push(frame);
                        looped[k] += 1;
                    }
                }
            }
            for (m, (_, capture, heard, zeros, peak, total)) in mics.iter_mut().enumerate() {
                let (packet, _) = read_packet(&capture.capture, &mut capture.buffer)?;
                scan_capture::<true>(packet, [0.0; 2]);
                *heard += packet.iter().filter(|f| f[0].abs() > 0.025).count() as u64;
                *zeros += packet.iter().filter(|f| f[0] == 0.0).count() as u64;
                *total += packet.len() as u64;
                *peak = packet.iter().fold(*peak, |p, f| p.max(f[0].abs()));
                energy_out[m] += packet.iter().map(|f| f64::from(f[0]).powi(2)).sum::<f64>();
                if wav_out[m].len() < WAV_FRAMES {
                    wav_out[m].extend(
                        packet.iter().map(|f| f.map(|x| (x.clamp(-1.0, 1.0) * 32767.0) as i16)),
                    );
                }
            }
            timer.sleep(Duration::from_millis(1));
        }
        let elapsed = start.elapsed().as_secs_f64();
        let core_pct = 100.0 * process_time()?.saturating_sub(cpu).as_secs_f64() / elapsed;
        println!("streamed {elapsed:.1} s. bench process CPU {core_pct:.2}% of one core");
        for k in 0..renders {
            println!("speaker {}: {} loud frames from windows", k + 1, loud_in[k]);
        }
        for (k, (_, _, heard, zeros, peak, total)) in mics.iter().enumerate() {
            println!(
                "mic {}: {} frames captured, {} exact zero, peak {:.4}, level out vs in {:+.1} dB",
                k + 1,
                total,
                zeros,
                peak,
                10.0 * (energy_out[k] / energy_in[k].max(1e-12)).log10()
            );
            println!(
                "mic {}: {} frames looped in, {} loud frames captured ({:.0}%)",
                k + 1,
                looped[k],
                heard,
                100.0 * *heard as f64 / (elapsed * SAMPLE_RATE as f64)
            );
        }
        if let Some(dir) = wav_dir {
            for (k, frames) in wav_in.iter().enumerate() {
                write_wav(&dir.join(format!("speaker{}-in.wav", k + 1)), frames)?;
            }
            for (k, frames) in wav_out.iter().enumerate() {
                write_wav(&dir.join(format!("mic{}-out.wav", k + 1)), frames)?;
            }
            println!("wav written to {}", dir.display());
        }
        Ok(())
    })();
    unsafe { wasapi::deinitialize() };
    result
}

fn write_wav(path: &std::path::Path, frames: &[[i16; 2]]) -> std::io::Result<()> {
    let data = (frames.len() * 4) as u32;
    let mut out = Vec::with_capacity(44 + data as usize);
    out.extend(b"RIFF");
    out.extend((36 + data).to_le_bytes());
    out.extend(b"WAVEfmt ");
    out.extend(16_u32.to_le_bytes());
    out.extend(1_u16.to_le_bytes());
    out.extend(2_u16.to_le_bytes());
    out.extend((SAMPLE_RATE as u32).to_le_bytes());
    out.extend((SAMPLE_RATE as u32 * 4).to_le_bytes());
    out.extend(4_u16.to_le_bytes());
    out.extend(16_u16.to_le_bytes());
    out.extend(b"data");
    out.extend(data.to_le_bytes());
    for frame in frames {
        out.extend(frame[0].to_le_bytes());
        out.extend(frame[1].to_le_bytes());
    }
    std::fs::write(path, out)
}

#[cfg(test)]
#[test]
#[ignore = "requires usbip-win2 and a Windows audio session"]
fn vdev_round_trips_tone_over_usbip() -> Result<(), Box<dyn std::error::Error>> {
    probe_vdev()
}
