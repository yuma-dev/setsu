use crate::driver_mix::{Bus, CHANNELS, SUMMED_SCALE, SumGains};
use crate::effect_rack::{Rack, RackAudio};
use crate::low_cut::LowCut;
use crate::plugins::{EffectInfo, RackCommand};
use crate::speech::{AtomicStrength, SpeechEnhancer};
use openwave::builtin_dsp::{BuiltinEffectChain, BuiltinEffectConfig, BuiltinEffectMeters};
use std::ffi::c_void;
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, LazyLock, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const WAVE_LINK_ASIO: Guid =
    Guid(0xdf97fa2f, 0xf5c8, 0x4f45, [0xbc, 0x38, 0xd4, 0x31, 0x6c, 0xb5, 0xc5, 0xdc]);
const INT32_LE: i32 = 18;
const TONE_HZ: f64 = 1_000.0;
const TONE_PEAK: f64 = 0.005;

static SESSION: Mutex<()> = Mutex::new(());
static CALLBACK: Mutex<Option<Signal>> = Mutex::new(None);
static CALLBACK_COUNT: AtomicU32 = AtomicU32::new(0);
static CALLBACK_RATE: AtomicU32 = AtomicU32::new(0);
static ACTIVE_BUFFER_FRAMES: AtomicU32 = AtomicU32::new(0);
static ULTRA_LOW_LATENCY: AtomicBool = AtomicBool::new(false);
static RESTART_REQUESTED: AtomicBool = AtomicBool::new(false);
static BUILTIN_CONFIGS: LazyLock<Mutex<[BuiltinEffectConfig; CHANNELS.len()]>> =
    LazyLock::new(|| Mutex::new(std::array::from_fn(|_| BuiltinEffectConfig::default())));
static BUILTIN_DIRTY: [AtomicBool; CHANNELS.len()] =
    [const { AtomicBool::new(false) }; CHANNELS.len()];
static BUILTIN_METERS: [AtomicBuiltinMeters; CHANNELS.len()] =
    [const { AtomicBuiltinMeters::new() }; CHANNELS.len()];

struct AtomicBuiltinMeters {
    gate_open: AtomicBool,
    gate_attenuation_bits: AtomicU32,
    gate_level_bits: AtomicU32,
    compressor_gr_bits: AtomicU32,
    compressor_level_bits: AtomicU32,
}

impl AtomicBuiltinMeters {
    const fn new() -> Self {
        Self {
            gate_open: AtomicBool::new(true),
            gate_attenuation_bits: AtomicU32::new(0),
            gate_level_bits: AtomicU32::new(0),
            compressor_gr_bits: AtomicU32::new(0),
            compressor_level_bits: AtomicU32::new(0),
        }
    }

    fn store(&self, meters: BuiltinEffectMeters) {
        self.gate_open.store(meters.gate_open, Ordering::Relaxed);
        self.gate_attenuation_bits.store(meters.gate_attenuation_db.to_bits(), Ordering::Relaxed);
        self.gate_level_bits.store(meters.gate_level_db.to_bits(), Ordering::Relaxed);
        self.compressor_gr_bits
            .store(meters.compressor_gain_reduction_db.to_bits(), Ordering::Relaxed);
        self.compressor_level_bits.store(meters.compressor_level_db.to_bits(), Ordering::Relaxed);
    }

    fn load(&self) -> BuiltinEffectMeters {
        BuiltinEffectMeters {
            gate_open: self.gate_open.load(Ordering::Relaxed),
            gate_attenuation_db: f32::from_bits(self.gate_attenuation_bits.load(Ordering::Relaxed)),
            gate_level_db: f32::from_bits(self.gate_level_bits.load(Ordering::Relaxed)),
            compressor_gain_reduction_db: f32::from_bits(
                self.compressor_gr_bits.load(Ordering::Relaxed),
            ),
            compressor_level_db: f32::from_bits(self.compressor_level_bits.load(Ordering::Relaxed)),
        }
    }
}

pub fn sync_all_builtin_dsp(configs: &[BuiltinEffectConfig; CHANNELS.len()]) {
    let mut target = BUILTIN_CONFIGS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    for (index, config) in configs.iter().enumerate() {
        let sanitized = config.sanitize();
        if target[index] != sanitized {
            target[index] = sanitized;
            BUILTIN_DIRTY[index].store(true, Ordering::Release);
        }
    }
}

pub fn builtin_dsp_meters(channel: usize) -> BuiltinEffectMeters {
    BUILTIN_METERS.get(channel).map(AtomicBuiltinMeters::load).unwrap_or(BuiltinEffectMeters {
        gate_open: true,
        gate_attenuation_db: 0.0,
        gate_level_db: 0.0,
        compressor_gain_reduction_db: 0.0,
        compressor_level_db: 0.0,
    })
}

pub fn set_ultra_low_latency(enabled: bool) {
    let previous = ULTRA_LOW_LATENCY.swap(enabled, Ordering::AcqRel);
    if previous != enabled && CALLBACK_RATE.load(Ordering::Acquire) != 0 {
        RESTART_REQUESTED.store(true, Ordering::Release);
    }
}

pub fn active_buffer_frames() -> u32 {
    ACTIVE_BUFFER_FRAMES.load(Ordering::Relaxed)
}

const BUFFER_FRAMES: std::ops::RangeInclusive<i32> = 32..=4096;
const MAX_CHANNELS: i32 = 128;
const LOW_LATENCY_FLOOR_FRAMES: i32 = 64;
const POWER_OF_TWO_GRANULARITY: i32 = -1;

fn select_asio_buffer_size(
    min: i32,
    max: i32,
    preferred: i32,
    granularity: i32,
    ultra_low_latency: bool,
) -> i32 {
    if !ultra_low_latency || min >= preferred {
        return preferred;
    }
    let floor = min.max(LOW_LATENCY_FLOOR_FRAMES).min(max);
    let candidate = match granularity {
        POWER_OF_TWO_GRANULARITY => {
            let mut size = min.max(1);
            while size < floor && size <= max / 2 {
                size *= 2;
            }
            size
        }
        step if step > 0 => {
            let steps = (floor - min + step - 1) / step;
            min.saturating_add(steps.saturating_mul(step))
        }
        _ if BUFFER_FRAMES.contains(&min) => min,
        _ => preferred,
    };
    if (min..=max).contains(&candidate) && candidate <= preferred { candidate } else { preferred }
}

const SELECTOR_SUPPORTED: i32 = 1;
const ENGINE_VERSION: i32 = 2;
const RESET_REQUEST: i32 = 3;
const RESYNC_REQUEST: i32 = 5;

#[repr(C)]
struct Guid(u32, u16, u16, [u8; 8]);

#[link(name = "ole32")]
unsafe extern "system" {
    fn CoCreateInstance(
        class: *const Guid,
        outer: *mut c_void,
        context: u32,
        interface: *const Guid,
        instance: *mut *mut DriverObject,
    ) -> i32;
}

#[repr(C)]
struct DriverObject {
    methods: *const Methods,
}

#[repr(C)]
struct Methods {
    _unknown: [usize; 2],
    release: unsafe extern "system" fn(*mut DriverObject) -> u32,
    init: unsafe extern "system" fn(*mut DriverObject, *mut c_void) -> i32,
    _driver_details: [usize; 3],
    start: unsafe extern "system" fn(*mut DriverObject) -> i32,
    stop: unsafe extern "system" fn(*mut DriverObject) -> i32,
    channels: unsafe extern "system" fn(*mut DriverObject, *mut i32, *mut i32) -> i32,
    _latency: usize,
    buffer_size:
        unsafe extern "system" fn(*mut DriverObject, *mut i32, *mut i32, *mut i32, *mut i32) -> i32,
    _check_rate: usize,
    sample_rate: unsafe extern "system" fn(*mut DriverObject, *mut f64) -> i32,
    _configure_clock: [usize; 4],
    channel_info: unsafe extern "system" fn(*mut DriverObject, *mut ChannelInfo) -> i32,
    create_buffers: unsafe extern "system" fn(
        *mut DriverObject,
        *mut Buffer,
        i32,
        i32,
        *const Callbacks,
    ) -> i32,
    dispose_buffers: unsafe extern "system" fn(*mut DriverObject) -> i32,
}

#[repr(C)]
#[derive(Default)]
struct ChannelInfo {
    index: i32,
    input: i32,
    active: i32,
    group: i32,
    format: i32,
    name: [u8; 32],
}

impl ChannelInfo {
    fn name(&self) -> String {
        let length = self.name.iter().position(|&byte| byte == 0).unwrap_or(self.name.len());
        String::from_utf8_lossy(&self.name[..length]).into_owned()
    }
}

#[repr(C)]
struct Buffer {
    input: i32,
    channel: i32,
    slots: [*mut i32; 2],
}

#[repr(C)]
struct Callbacks {
    buffer: extern "C" fn(i32, i32),
    sample_rate: extern "C" fn(f64),
    message: extern "C" fn(i32, i32, *mut c_void, *mut f64) -> i32,
    time_info: Option<extern "C" fn(*mut c_void, i32, i32) -> *mut c_void>,
}

static CALLBACKS: Callbacks = Callbacks {
    buffer: buffer_switch,
    sample_rate: sample_rate_changed,
    message: handle_message,
    time_info: None,
};

const PCM_SCALE: f64 = 2_147_483_648.0;

#[inline]
fn pcm_i32(sample: f32) -> i32 {
    let scaled = f64::from(sample) * PCM_SCALE;
    (scaled + 0.5_f64.copysign(scaled)) as i32
}

fn read_pcm(input: &[i32], output: &mut [f32]) {
    debug_assert_eq!(input.len(), output.len());
    const SCALE: f32 = 1.0 / PCM_SCALE as f32;
    #[cfg(target_arch = "x86_64")]
    let (input, output) = {
        use std::arch::x86_64::*;
        let (src, tail) = input.as_chunks::<4>();
        let (dst, rest) = output.as_chunks_mut::<4>();
        for (samples, out) in src.iter().zip(dst) {
            unsafe {
                let x = _mm_loadu_si128(samples.as_ptr().cast());
                _mm_storeu_ps(out.as_mut_ptr(), _mm_mul_ps(_mm_cvtepi32_ps(x), _mm_set1_ps(SCALE)));
            }
        }
        (tail, rest)
    };
    for (&sample, value) in input.iter().zip(output) {
        *value = sample as f32 * SCALE;
    }
}

fn write_pcm(output: &mut [i32], input: &[f32]) {
    #[cfg(target_arch = "x86_64")]
    let (output, input) = {
        use std::arch::x86_64::*;
        let (src, tail) = input.as_chunks::<4>();
        let (dst, rest) = output.as_chunks_mut::<4>();
        for (out, samples) in dst.iter_mut().zip(src) {
            unsafe {
                let x = _mm_loadu_ps(samples.as_ptr());
                let ordered = _mm_and_ps(x, _mm_cmpord_ps(x, x));
                let one = _mm_set1_ps(1.0);
                let clipped = _mm_max_ps(_mm_min_ps(ordered, one), _mm_set1_ps(-1.0));
                let full = _mm_cmpeq_ps(clipped, one);
                let scaled =
                    _mm_mul_ps(_mm_andnot_ps(full, clipped), _mm_set1_ps(PCM_SCALE as f32));
                let whole = _mm_cvttps_epi32(scaled);
                let frac = _mm_sub_ps(scaled, _mm_cvtepi32_ps(whole));
                let up = _mm_castps_si128(_mm_cmpge_ps(frac, _mm_set1_ps(0.5)));
                let down = _mm_castps_si128(_mm_cmple_ps(frac, _mm_set1_ps(-0.5)));
                let rounded = _mm_add_epi32(whole, _mm_sub_epi32(down, up));
                let peak = _mm_srli_epi32::<1>(_mm_castps_si128(full));
                _mm_storeu_si128(out.as_mut_ptr().cast(), _mm_or_si128(rounded, peak));
            }
        }
        (rest, tail)
    };
    for (value, &sample) in output.iter_mut().zip(input) {
        *value = pcm_i32(sample);
    }
}

#[derive(Clone, Copy, PartialEq)]
enum MixLayout {
    Silent,
    Mono,
    Stereo,
}

impl MixLayout {
    fn add(&mut self, [left, right]: &mut [Vec<f32>; 2], [l, r]: [&[f32]; 2], gain: f32) {
        let mono = *self != Self::Stereo && std::ptr::eq(l, r);
        if *self == Self::Mono && !mono {
            right.copy_from_slice(left);
        }
        let first = *self == Self::Silent;
        let mix = |output: &mut [f32], input: &[f32]| {
            if first {
                for (value, &sample) in output.iter_mut().zip(input) {
                    *value = if sample.is_finite() { sample.clamp(-1.0, 1.0) * gain } else { 0.0 };
                }
            } else {
                for (value, &sample) in output.iter_mut().zip(input) {
                    if sample.is_finite() {
                        *value += sample.clamp(-1.0, 1.0) * gain;
                    }
                }
            }
        };
        mix(left, l);
        if !mono {
            mix(right, r);
        }
        *self = if mono { Self::Mono } else { Self::Stereo };
    }

    fn write(self, [left, right]: [&mut [i32]; 2], samples: &[Vec<f32>; 2]) {
        if self == Self::Silent {
            left.fill(0);
            right.fill(0);
            return;
        }
        write_pcm(left, &samples[0]);
        if self == Self::Mono {
            right.copy_from_slice(left);
        } else {
            write_pcm(right, &samples[1]);
        }
    }
}

struct Signal {
    frames: usize,
    source: Source,
}

struct ChannelSignal {
    input: [[usize; 2]; 2],
    output: [[usize; 2]; 2],
    builtin: BuiltinEffectChain,
    rack: RackAudio,
}

#[derive(Default)]
struct MixerUpdates {
    strength: Arc<AtomicStrength>,
    low_cut: AtomicBool,
    low_cut_80: AtomicBool,
    pending: AtomicBool,
    latest: Mutex<SumGains>,
}

impl MixerUpdates {
    fn apply_low_cut(&self, enabled: &mut bool, filter: &mut LowCut) {
        let next = self.low_cut.load(Ordering::Acquire);
        filter.select(self.low_cut_80.load(Ordering::Relaxed));
        if *enabled != next {
            filter.reset();
            *enabled = next;
        }
    }

    fn publish(&self, gains: SumGains) {
        let mut latest = self.latest.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if *latest != gains {
            *latest = gains;
            self.pending.store(true, Ordering::Release);
        }
    }

    fn apply(&self, gains: &mut SumGains) {
        if self.pending.load(Ordering::Acquire)
            && let Ok(latest) = self.latest.try_lock()
        {
            *gains = *latest;
            self.pending.store(false, Ordering::Relaxed);
        }
    }
}

enum Source {
    Tone {
        output: [[usize; 2]; 2],
        samples: Vec<i32>,
        position: usize,
    },
    Mixer {
        channels: Box<[ChannelSignal; CHANNELS.len()]>,
        block: [Vec<f32>; 2],
        outputs: Box<[[Vec<f32>; 2]; Bus::ALL.len()]>,
        gains: SumGains,
        updates: Arc<MixerUpdates>,
        filter: LowCut,
        low_cut: bool,
        speech: Option<Box<SpeechEnhancer>>,
    },
}

extern "C" fn buffer_switch(index: i32, _direct: i32) {
    let Ok(slot @ 0..=1) = usize::try_from(index) else {
        return;
    };
    let Ok(mut state) = CALLBACK.try_lock() else {
        return;
    };
    let Some(signal) = &mut *state else { return };
    match &mut signal.source {
        Source::Tone { output, samples, position } => {
            let [left, right] = output.map(|channel| unsafe {
                std::slice::from_raw_parts_mut(channel[slot] as *mut i32, signal.frames)
            });
            for sample in &mut *left {
                *sample = samples[*position];
                *position = (*position + 1) % samples.len();
            }
            right.copy_from_slice(left);
        }
        Source::Mixer {
            channels,
            block,
            outputs,
            gains,
            updates,
            filter,
            low_cut,
            speech,
        } => {
            updates.apply(gains);
            updates.apply_low_cut(low_cut, filter);
            const GROUP: usize = SUMMED_SCALE as usize;
            const _: () = assert!(GROUP == Bus::ALL.len() && CHANNELS.len().is_multiple_of(GROUP));
            for (bank, group) in channels.as_chunks_mut::<GROUP>().0.iter_mut().enumerate() {
                let mut layouts = [MixLayout::Silent; Bus::ALL.len()];
                for (offset, channel) in group.iter_mut().enumerate() {
                    let index = bank * GROUP + offset;
                    if BUILTIN_DIRTY[index].load(Ordering::Acquire)
                        && let Ok(configs) = BUILTIN_CONFIGS.try_lock()
                    {
                        channel.builtin.apply_config(&configs[index]);
                        BUILTIN_METERS[index].store(channel.builtin.meters());
                        BUILTIN_DIRTY[index].store(false, Ordering::Release);
                    }
                    let builtin_active = channel.builtin.is_active();
                    let voice_processing = index == 0 && (*low_cut || speech.is_some());
                    if !channel.rack.is_active() && !builtin_active && !voice_processing {
                        continue;
                    }
                    let input = channel.input.map(|plane| unsafe {
                        std::slice::from_raw_parts(plane[slot] as *const i32, signal.frames)
                    });
                    let (stereo, enhanced) = if index == 0 {
                        let [mono, enhanced] = &mut *block;
                        if *low_cut {
                            for (&sample, value) in input[0].iter().zip(mono.iter_mut()) {
                                *value = filter.process(f64::from(sample) / PCM_SCALE) as f32;
                            }
                        } else {
                            read_pcm(input[0], mono);
                        }
                        if builtin_active {
                            for sample in mono.iter_mut() {
                                let (processed, _) =
                                    channel.builtin.process_frame(*sample, *sample);
                                *sample = processed;
                            }
                        }
                        let dry = [mono.as_slice(); 2];
                        let wet = if let Some(speech) = speech.as_mut() {
                            speech.sync_strength(&updates.strength);
                            speech.process_block(mono, enhanced);
                            [enhanced.as_slice(); 2]
                        } else {
                            dry
                        };
                        (dry, wet)
                    } else {
                        for (input, block) in input.into_iter().zip(&mut *block) {
                            read_pcm(input, block);
                        }
                        if builtin_active {
                            let [left, right] = &mut *block;
                            channel.builtin.process_stereo(left, right);
                        }
                        let stereo = block.each_ref().map(Vec::as_slice);
                        (stereo, stereo)
                    };
                    if builtin_active {
                        BUILTIN_METERS[index].store(channel.builtin.meters());
                    }
                    let mixes = channel.rack.process(stereo, enhanced);
                    for (bus, channels) in gains.iter().enumerate() {
                        let gain = channels[index] / SUMMED_SCALE as f32;
                        if gain == 0.0 {
                            continue;
                        }
                        layouts[bus].add(&mut outputs[bus], mixes[bus], gain);
                    }
                }
                for ((channel, stereo), layout) in group.iter().zip(outputs.iter()).zip(layouts) {
                    let output = channel.output.map(|plane| unsafe {
                        std::slice::from_raw_parts_mut(plane[slot] as *mut i32, signal.frames)
                    });
                    layout.write(output, stereo);
                }
            }
        }
    }
    CALLBACK_COUNT.fetch_add(1, Ordering::Relaxed);
}

extern "C" fn sample_rate_changed(rate: f64) {
    if rate.round() as u32 != CALLBACK_RATE.load(Ordering::Acquire) {
        RESTART_REQUESTED.store(true, Ordering::Release);
    }
}

extern "C" fn handle_message(
    selector: i32,
    value: i32,
    _message: *mut c_void,
    _extra: *mut f64,
) -> i32 {
    match (selector, value) {
        (SELECTOR_SUPPORTED, ENGINE_VERSION | RESET_REQUEST | RESYNC_REQUEST) => 1,
        (ENGINE_VERSION, _) => 2,
        (RESET_REQUEST | RESYNC_REQUEST, _) => {
            RESTART_REQUESTED.store(true, Ordering::Release);
            1
        }
        _ => 0,
    }
}

struct Apartment;

#[cfg(test)]
pub(crate) fn request_test_reset() {
    assert_eq!(handle_message(RESET_REQUEST, 0, ptr::null_mut(), ptr::null_mut()), 1);
}

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { wasapi::deinitialize() };
    }
}

struct Driver(*mut DriverObject);

impl Driver {
    fn open() -> Result<Self, String> {
        let mut object = ptr::null_mut();
        let result = unsafe {
            CoCreateInstance(&WAVE_LINK_ASIO, ptr::null_mut(), 1, &WAVE_LINK_ASIO, &mut object)
        };
        if result < 0 || object.is_null() {
            return Err(format!("Could not open Wave Link ASIO (HRESULT 0x{:08X})", result as u32));
        }
        let driver = Self(object);
        if unsafe { (driver.methods().init)(object, ptr::null_mut()) } == 0 {
            return Err("The Wave Link ASIO driver is unavailable or in use".into());
        }
        Ok(driver)
    }

    fn methods(&self) -> &Methods {
        unsafe { &*(*self.0).methods }
    }

    fn channel(&self, input: i32, index: i32) -> Result<ChannelInfo, String> {
        let mut info = ChannelInfo { index, input, ..ChannelInfo::default() };
        status("read ASIO channel", unsafe { (self.methods().channel_info)(self.0, &mut info) })?;
        Ok(info)
    }
}

impl Drop for Driver {
    fn drop(&mut self) {
        unsafe { (self.methods().release)(self.0) };
    }
}

pub fn probe() -> Result<u32, String> {
    run(None, |_, _| thread::sleep(Duration::from_secs(1)))
}

pub fn probe_layout() -> Result<(), String> {
    let _session = SESSION.try_lock().map_err(|_| "Wave Link ASIO is already active")?;
    wasapi::initialize_sta().ok().map_err(|error| error.to_string())?;
    let _apartment = Apartment;
    let driver = Driver::open()?;
    let (mut inputs, mut outputs) = (0, 0);
    status("read ASIO channel counts", unsafe {
        (driver.methods().channels)(driver.0, &mut inputs, &mut outputs)
    })?;
    if !(0..=MAX_CHANNELS).contains(&inputs) || !(0..=MAX_CHANNELS).contains(&outputs) {
        return Err("The ASIO driver reported unexpected channel counts".into());
    }
    for (input, total) in [(1, inputs), (0, outputs)] {
        for channel in 0..total {
            let info = driver.channel(input, channel)?;
            println!(
                "{} {channel:02}: {} ({})",
                if input == 1 { "In " } else { "Out" },
                info.name(),
                info.format
            );
        }
    }
    Ok(())
}

enum Command {
    Speech(f32),
    Rack(usize, RackCommand),
}

type Reply = Result<Vec<EffectInfo>, String>;
type Request = (Command, mpsc::SyncSender<Reply>);

pub struct MicSession {
    updates: Arc<MixerUpdates>,
    commands: Option<Sender<Request>>,
    worker: Option<JoinHandle<Result<u32, String>>>,
}

impl MicSession {
    pub fn open(strength: Arc<AtomicStrength>) -> Result<Self, String> {
        let (ready, opened) = mpsc::sync_channel(1);
        let (commands, requests) = mpsc::channel::<Request>();
        let updates = Arc::new(MixerUpdates { strength, ..Default::default() });
        let callback_updates = updates.clone();
        let worker = thread::spawn(move || {
            let result = run(Some(callback_updates), |rate, frames| {
                let mut racks = std::array::from_fn(|_| Rack::default());
                let _ = ready.send(Ok(()));
                let mut last_count = CALLBACK_COUNT.load(Ordering::Relaxed);
                let mut last_buffer = Instant::now();
                let mut next_check = last_buffer + Duration::from_millis(100);
                loop {
                    if RESTART_REQUESTED.load(Ordering::Acquire) {
                        break;
                    }
                    match requests
                        .recv_timeout(next_check.saturating_duration_since(Instant::now()))
                    {
                        Ok((command, reply)) => {
                            let _ = reply.send(apply(command, &mut racks, rate, frames));
                        }
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                        Err(mpsc::RecvTimeoutError::Timeout) => {}
                    }
                    next_check = Instant::now() + Duration::from_millis(100);
                    Rack::update_state(&mut racks, &mut next_check, |warning| {
                        eprintln!("VST rack sync warning: {warning}");
                    });
                    let count = CALLBACK_COUNT.load(Ordering::Relaxed);
                    if count != last_count {
                        last_count = count;
                        last_buffer = Instant::now();
                    } else if last_buffer.elapsed() >= Duration::from_secs(2) {
                        break;
                    }
                }
                for channel in 0..CHANNELS.len() {
                    let _ = change_rack(channel, std::mem::take);
                }
                drop(racks);
            });
            if let Err(error) = &result {
                let _ = ready.send(Err(error.clone()));
            }
            result
        });
        let session = Self { updates, commands: Some(commands), worker: Some(worker) };
        opened.recv_timeout(Duration::from_secs(5)).map_err(|error| error.to_string())??;
        Ok(session)
    }

    fn send(&self, command: Command) -> Reply {
        let (reply, result) = mpsc::sync_channel(1);
        self.commands
            .as_ref()
            .ok_or("Microphone processing is disconnected")?
            .send((command, reply))
            .map_err(|error| error.to_string())?;
        result.recv().map_err(|error| error.to_string())?
    }

    pub fn low_cut(&self, enabled: bool, hz80: bool) {
        self.updates.low_cut_80.store(hz80, Ordering::Relaxed);
        self.updates.low_cut.store(enabled, Ordering::Release);
    }

    pub fn speech(&self, strength: f32) -> Result<(), String> {
        self.send(Command::Speech(strength)).map(|_| ())
    }

    pub fn rack(&self, channel: usize, command: RackCommand) -> Reply {
        self.send(Command::Rack(channel, command))
    }

    pub fn set_gains(&self, sum_gains: SumGains) {
        self.updates.publish(sum_gains);
    }

    pub fn ended(&self) -> bool {
        self.worker.as_ref().is_some_and(|worker| worker.is_finished())
    }

    pub fn take_failure(&mut self) -> Option<String> {
        if !self.ended() {
            return None;
        }
        self.worker.take()?.join().ok()?.err()
    }
}

impl Drop for MicSession {
    fn drop(&mut self) {
        self.commands.take();
        if let Some(worker) = self.worker.take()
            && let Ok(Err(error)) = worker.join()
        {
            eprintln!("{error}");
        }
    }
}

fn apply(command: Command, racks: &mut [Rack; CHANNELS.len()], rate: u32, frames: u32) -> Reply {
    match command {
        Command::Speech(strength) => {
            let rack = &mut racks[0];
            let pending = rack.prepare_speech(strength > 0.0, rate, frames)?;
            if let Some(mut pending) = pending {
                let replacement =
                    (strength > 0.0).then(|| Box::new(SpeechEnhancer::new(rate, strength)));
                let mut state = CALLBACK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                if let Some(Signal { source: Source::Mixer { channels, speech, .. }, .. }) =
                    &mut *state
                {
                    pending.install_audio(&mut channels[0].rack);
                    let retired_speech = std::mem::replace(speech, replacement);
                    drop(state);
                    pending.finish(rack);
                    drop(retired_speech);
                } else {
                    return Err("The ASIO microphone is unavailable".into());
                }
            }
        }
        Command::Rack(channel, command) => {
            let rack = racks.get_mut(channel).ok_or("Unknown ASIO input")?;
            if let Some(mut pending) = rack.prepare(command, rate, frames)? {
                change_rack(channel, |audio| pending.install_audio(audio))?;
                pending.finish(rack);
            }
            return Ok(rack.info());
        }
    }
    Ok(Vec::new())
}

fn change_rack<T>(channel: usize, update: impl FnOnce(&mut RackAudio) -> T) -> Result<T, String> {
    let mut state = CALLBACK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(Signal { source: Source::Mixer { channels, .. }, .. }) = &mut *state {
        let channel = channels.get_mut(channel).ok_or("Unknown ASIO input")?;
        Ok(update(&mut channel.rack))
    } else {
        Err("The ASIO microphone is unavailable".into())
    }
}

fn run(updates: Option<Arc<MixerUpdates>>, process: impl FnOnce(u32, u32)) -> Result<u32, String> {
    let full_mixer = updates.is_some();
    let _session = SESSION.try_lock().map_err(|_| "Wave Link ASIO is already active")?;
    wasapi::initialize_sta().ok().map_err(|error| error.to_string())?;
    let _apartment = Apartment;
    let driver = Driver::open()?;
    let object = driver.0;
    let methods = driver.methods();
    let mut rate = 0.0;
    status("read ASIO sample rate", unsafe { (methods.sample_rate)(object, &mut rate) })?;
    if rate != 48_000.0 && rate != 96_000.0 {
        return Err(format!("Unsupported Wave Link ASIO sample rate {rate}"));
    }
    let (mut min, mut max, mut preferred, mut granularity) = (0, 0, 0, 0);
    status("read ASIO buffer size", unsafe {
        (methods.buffer_size)(object, &mut min, &mut max, &mut preferred, &mut granularity)
    })?;
    if !BUFFER_FRAMES.contains(&preferred) || !(min..=max).contains(&preferred) {
        return Err(format!("Unsupported Wave Link ASIO buffer size {preferred}"));
    }
    let chosen_frames = select_asio_buffer_size(
        min,
        max,
        preferred,
        granularity,
        ULTRA_LOW_LATENCY.load(Ordering::Acquire),
    );
    let active_channels = if full_mixer { CHANNELS.len() } else { 1 };
    let mut buffers = Vec::with_capacity(CHANNELS.len() * 4 - 1);
    let mut add = |input, channel, name: &str| {
        let info = driver.channel(input, channel)?;
        if info.format != INT32_LE || info.name() != name {
            return Err(format!("The Wave Link ASIO channel layout did not match {name}"));
        }
        buffers.push(Buffer { input, channel, slots: [ptr::null_mut(); 2] });
        Ok(())
    };
    let asio_names = CHANNELS.map(|name| match name {
        "Mic In" => "Microphone",
        "Aux 1" => "Aux_1",
        "Aux 2" => "Aux_2",
        _ => name,
    });
    for (index, name) in asio_names.into_iter().take(active_channels).enumerate() {
        for side in 0..2 {
            add(0, (index * 2 + side) as i32, &format!("ASIO {name} Out {}", side + 1))?;
        }
    }
    if full_mixer {
        add(1, 16, "Microphone")?;
        for (index, name) in asio_names.into_iter().skip(1).enumerate() {
            for side in 0..2 {
                add(1, (index * 2 + side) as i32, &format!("ASIO {name} In {}", side + 1))?;
            }
        }
    }
    status("create ASIO output buffers", unsafe {
        (methods.create_buffers)(
            object,
            buffers.as_mut_ptr(),
            buffers.len() as i32,
            chosen_frames,
            &CALLBACKS,
        )
    })?;

    let outcome = if buffers.iter().enumerate().any(|(index, buffer)| {
        buffer.slots.iter().any(|slot| slot.is_null())
            || buffers[..index]
                .iter()
                .any(|other| buffer.slots[0] == other.slots[0] || buffer.slots[1] == other.slots[1])
    }) {
        Err("The Wave Link ASIO driver returned invalid channel buffers".into())
    } else {
        let slots = |index: usize| buffers[index].slots.map(|slot| slot as usize);
        let source = if let Some(updates) = updates {
            let first_input = active_channels * 2;
            let initial_builtin =
                BUILTIN_CONFIGS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            let channels = Box::new(std::array::from_fn(|channel| {
                let input = if channel == 0 {
                    [slots(first_input); 2]
                } else {
                    [0, 1].map(|side| slots(first_input + channel * 2 - 1 + side))
                };
                BUILTIN_DIRTY[channel].store(false, Ordering::Release);
                let builtin = BuiltinEffectChain::new(rate, initial_builtin[channel].clone());
                BUILTIN_METERS[channel].store(builtin.meters());
                ChannelSignal {
                    input,
                    output: [0, 1].map(|side| slots(channel * 2 + side)),
                    builtin,
                    rack: RackAudio::default(),
                }
            }));
            Source::Mixer {
                channels,
                block: std::array::from_fn(|_| vec![0.0; chosen_frames as usize]),
                outputs: Box::new(std::array::from_fn(|_| {
                    std::array::from_fn(|_| vec![0.0; chosen_frames as usize])
                })),
                gains: [[0.0; CHANNELS.len()]; Bus::ALL.len()],
                updates,
                filter: LowCut::new(rate),
                low_cut: false,
                speech: None,
            }
        } else {
            let samples = (0..(rate / TONE_HZ) as usize)
                .map(|i| {
                    (i32::MAX as f64
                        * TONE_PEAK
                        * (std::f64::consts::TAU * TONE_HZ * i as f64 / rate).sin())
                    .round() as i32
                })
                .collect();
            Source::Tone { output: [slots(0), slots(1)], samples, position: 0 }
        };
        CALLBACK_COUNT.store(0, Ordering::Relaxed);
        CALLBACK_RATE.store(rate.round() as u32, Ordering::Release);
        ACTIVE_BUFFER_FRAMES.store(chosen_frames as u32, Ordering::Release);
        RESTART_REQUESTED.store(false, Ordering::Release);
        *CALLBACK.lock().unwrap_or_else(std::sync::PoisonError::into_inner) =
            Some(Signal { frames: chosen_frames as usize, source });
        let outcome =
            status("start ASIO output", unsafe { (methods.start)(object) }).and_then(|()| {
                process(rate as u32, chosen_frames as u32);
                status("stop ASIO output", unsafe { (methods.stop)(object) })?;
                let callbacks = CALLBACK_COUNT.load(Ordering::Relaxed);
                if callbacks == 0 {
                    Err("The ASIO output delivered no callbacks".into())
                } else {
                    Ok(callbacks)
                }
            });
        ACTIVE_BUFFER_FRAMES.store(0, Ordering::Release);
        CALLBACK_RATE.store(0, Ordering::Release);
        CALLBACK.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take();
        outcome
    };
    let disposed =
        status("dispose ASIO output buffers", unsafe { (methods.dispose_buffers)(object) });
    let callbacks = outcome?;
    disposed?;
    Ok(callbacks)
}

fn status(operation: &str, result: i32) -> Result<(), String> {
    if result == 0 { Ok(()) } else { Err(format!("Could not {operation} (ASIO status {result})")) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn low_cut_keeps_history_until_the_next_switch() {
        let updates = MixerUpdates::default();
        let mut filter = LowCut::new(48_000.0);
        let mut enabled = false;
        updates.low_cut.store(true, Ordering::Relaxed);
        updates.apply_low_cut(&mut enabled, &mut filter);
        assert!(enabled);
        filter.process(1.0);
        updates.apply_low_cut(&mut enabled, &mut filter);
        assert_ne!(filter.process(0.0), 0.0);
        updates.low_cut.store(false, Ordering::Relaxed);
        updates.apply_low_cut(&mut enabled, &mut filter);
        assert!(!enabled);
        updates.low_cut.store(true, Ordering::Relaxed);
        updates.apply_low_cut(&mut enabled, &mut filter);
        assert_eq!(filter.process(0.0), 0.0);
    }

    #[test]
    fn concurrent_gain_changes_never_mix_two_snapshots() {
        let updates = Arc::new(MixerUpdates::default());
        let producer = updates.clone();
        let worker = thread::spawn(move || {
            for step in 1..=10_000 {
                producer.publish([[step as f32 / 10_000.0; CHANNELS.len()]; Bus::ALL.len()]);
            }
        });
        let mut active = SumGains::default();
        while !worker.is_finished() {
            updates.apply(&mut active);
            assert!(active.iter().flatten().all(|gain| *gain == active[0][0]));
        }
        worker.join().unwrap();
        updates.apply(&mut active);
        assert_eq!(active, [[1.0; CHANNELS.len()]; Bus::ALL.len()]);
    }

    #[test]
    fn gain_contention_keeps_the_previous_block_and_retries_the_latest_mix() {
        let updates = MixerUpdates::default();
        let mut active = SumGains::default();
        let mut next = active;
        next[0][1] = 0.25;
        updates.publish(next);
        next[1][2] = 0.75;
        updates.publish(next);
        let writing = updates.latest.lock().unwrap();
        updates.apply(&mut active);
        assert_eq!(active, SumGains::default());
        drop(writing);
        updates.apply(&mut active);
        assert_eq!(active, next);
        updates.publish(next);
        assert!(!updates.pending.load(Ordering::Acquire));
    }

    #[test]
    fn mix_layout_matches_independent_stereo_accumulation() {
        let a = [0.25, -0.75, f32::NAN, 1.5, -2.0, f32::INFINITY, 0.0];
        let b = [-0.5, 0.5, 0.75, -0.5, 0.25, 1.0, f32::NEG_INFINITY];
        let mono = [a.as_slice(); 2];
        let stereo = [a.as_slice(), b.as_slice()];
        let mut buffers = [vec![f32::NAN; 7], vec![1.0; 7]];
        for sources in [
            &[mono][..],
            &[stereo],
            &[mono, mono],
            &[mono, stereo],
            &[stereo, mono],
            &[mono, mono, stereo],
            &[stereo, stereo, mono],
            &[],
        ] {
            let mut layout = MixLayout::Silent;
            let mut expected = [[0.0; 7]; 2];
            for (&source, gain) in sources.iter().zip([0.75, 0.5, 0.125]) {
                layout.add(&mut buffers, source, gain);
                for (plane, input) in expected.iter_mut().zip(source) {
                    for (value, &sample) in plane.iter_mut().zip(input) {
                        if sample.is_finite() {
                            *value += sample.clamp(-1.0, 1.0) * gain;
                        }
                    }
                }
            }
            let mut actual = [[42; 7]; 2];
            let [left, right] = &mut actual;
            layout.write([left, right], &buffers);
            assert_eq!(actual, expected.map(|plane| plane.map(pcm_i32)));
        }
    }

    #[test]
    fn pcm_input_matches_double_precision_scaling() {
        let mut input = vec![i32::MIN, i32::MAX, 0, 1, -1, 16_777_217, -16_777_219];
        input.extend((0..65536i32).map(|i| i.wrapping_mul(-1_640_531_527)));
        let mut output = vec![0.0; input.len()];
        for start in 0..4 {
            output.fill(f32::NAN);
            read_pcm(&input[start..], &mut output[start..]);
            assert!(output[..start].iter().all(|x| x.is_nan()));
            for (&sample, &value) in input[start..].iter().zip(&output[start..]) {
                assert_eq!(value.to_bits(), ((f64::from(sample) / PCM_SCALE) as f32).to_bits());
            }
        }
    }

    #[test]
    fn pcm_blocks_match_scalar_rounding_and_saturation() {
        let mut input = vec![0.0, -0.0, f32::NAN, f32::INFINITY, f32::NEG_INFINITY];
        for value in [0.5, 1.5, 1024.5, 4_194_303.5, 8_388_608.0, PCM_SCALE] {
            let x = (value / PCM_SCALE) as f32;
            for sample in [x.next_down(), x, x.next_up()] {
                input.extend([sample, -sample]);
            }
        }
        input.extend((0..65536u32).map(|i| f32::from_bits(i.wrapping_mul(0x9e3779b9))));
        let expected: Vec<_> = input.iter().copied().map(pcm_i32).collect();
        let mut output = vec![0; input.len()];
        for start in 0..4 {
            output.fill(42);
            write_pcm(&mut output[start..], &input[start..]);
            assert_eq!(output[start..], expected[start..]);
            assert!(output[..start].iter().all(|&x| x == 42));
        }
    }

    #[test]
    fn pcm_conversion_rounds_half_away_from_zero_and_saturates() {
        for value in [0.0, 0.5, 1.5, 1024.5, 4_194_303.5, 8_388_608.0, 2_147_483_648.0] {
            let sample = (value / PCM_SCALE) as f32;
            for input in [sample.next_down(), sample, sample.next_up(), f32::INFINITY, f32::NAN] {
                for signed in [input, -input] {
                    assert_eq!(pcm_i32(signed), (f64::from(signed) * PCM_SCALE).round() as i32);
                }
            }
        }
    }

    #[test]
    fn atomic_builtin_meters_round_trip() {
        let storage = AtomicBuiltinMeters::new();
        let initial = storage.load();
        assert!(initial.gate_open);
        assert_eq!(initial.gate_attenuation_db, 0.0);
        assert_eq!(initial.compressor_gain_reduction_db, 0.0);

        let sample = BuiltinEffectMeters {
            gate_open: false,
            gate_attenuation_db: 42.5,
            gate_level_db: -51.0,
            compressor_gain_reduction_db: 6.25,
            compressor_level_db: -18.0,
        };
        storage.store(sample);
        assert_eq!(storage.load(), sample);
    }

    #[test]
    fn builtin_dsp_config_sync_and_meters_update() {
        let mut cfg = BuiltinEffectConfig::default();
        cfg.compressor.enabled = true;
        cfg.compressor.threshold_db = -24.0;
        cfg.compressor.ratio = 4.0;
        cfg.compressor.attack_ms = 1.0;
        let mut configs = std::array::from_fn(|_| BuiltinEffectConfig::default());
        configs[1] = cfg;
        sync_all_builtin_dsp(&configs);
        assert!(BUILTIN_DIRTY[1].load(Ordering::Acquire));

        let mut chain = BuiltinEffectChain::new(48_000.0, BuiltinEffectConfig::default());
        {
            let configs = BUILTIN_CONFIGS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            chain.apply_config(&configs[1]);
            BUILTIN_DIRTY[1].store(false, Ordering::Release);
        }
        assert!(chain.is_active());

        let mut left = vec![0.5_f32; 480];
        let mut right = vec![0.5_f32; 480];
        chain.process_stereo(&mut left, &mut right);
        BUILTIN_METERS[1].store(chain.meters());
        let meters = builtin_dsp_meters(1);
        assert!(meters.compressor_gain_reduction_db > 0.0);
        assert!(meters.gate_open);
        sync_all_builtin_dsp(&configs);
        assert!(!BUILTIN_DIRTY[1].load(Ordering::Acquire));

        configs[1] = BuiltinEffectConfig::default();
        sync_all_builtin_dsp(&configs);
    }

    #[test]
    fn speech_block_path_uses_lock_free_strength_at_30ms_latency() {
        let shared = AtomicStrength::new(0.5);
        let mut enhancer = SpeechEnhancer::new(48_000, shared.load());
        let input = vec![0.0_f32; 480];
        let mut output = vec![0.0_f32; 480];
        shared.store(0.8);
        enhancer.sync_strength(&shared);
        enhancer.process_block(&input, &mut output);
        assert_eq!(enhancer.latency_samples(), 1440);
    }

    #[test]
    fn select_asio_buffer_size_respects_granularity_and_mode() {
        assert_eq!(select_asio_buffer_size(32, 2048, 512, -1, false), 512);
        assert_eq!(select_asio_buffer_size(48, 1920, 480, 48, false), 480);

        assert_eq!(select_asio_buffer_size(32, 2048, 512, -1, true), 64);
        assert_eq!(select_asio_buffer_size(128, 2048, 512, -1, true), 128);

        assert_eq!(select_asio_buffer_size(48, 1920, 480, 48, true), 96);
        assert_eq!(select_asio_buffer_size(64, 1024, 512, 64, true), 64);

        assert_eq!(select_asio_buffer_size(480, 480, 480, 0, true), 480);
    }
}
