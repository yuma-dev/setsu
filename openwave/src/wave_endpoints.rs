use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};
use wasapi::{Device, DeviceEnumerator, DeviceEventCallbacks, DeviceState, Direction, Role};
use windows::Win32::Devices::DeviceAndDriverInstallation::{
    CM_Get_Device_IDW, CM_Get_Parent, CM_LOCATE_DEVNODE_NORMAL, CM_Locate_DevNodeW, CR_SUCCESS,
};
use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_DeviceDesc;
use windows::Win32::Foundation::PROPERTYKEY;
use windows::Win32::Media::Audio::AUDIO_VOLUME_NOTIFICATION_DATA;
use windows::Win32::Media::Audio::Endpoints::{
    IAudioEndpointVolume, IAudioEndpointVolumeCallback, IAudioEndpointVolumeCallback_Impl,
};
use windows::Win32::Media::Audio::{
    DEVICE_STATE, DEVICE_STATEMASK_ALL, IMMDeviceEnumerator, MMDeviceEnumerator, eRender,
};
use windows::Win32::System::Com::StructuredStorage::{
    PROPVARIANT, PVCHF_DEFAULT, PropVariantChangeType,
};
use windows::Win32::System::Com::{CLSCTX_ALL, CoCreateInstance, STGM_READ};
use windows::Win32::System::Variant::VT_LPWSTR;
use windows::core::{
    BOOL, BSTR, GUID, HRESULT, HSTRING, IUnknown, IUnknown_Vtbl, Interface, PCWSTR,
};

const ADAPTER: &str = "Elgato Wave:3";
const POLICY: GUID = GUID::from_u128(0x870af99c_171d_4f9e_af0d_e63df40c2bc9);
const KS_PATH: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID::from_u128(0x233164c8_1b2c_4c7d_bc68_b671687a2567),
    pid: 1,
};
const GAIN_LOCK_EVENT: GUID = GUID::from_u128(0xad190c95_21cf_4e03_b741_76909f0371c1);

#[windows::core::implement(IAudioEndpointVolumeCallback)]
struct VolumeChanges(Arc<AtomicBool>, Option<std::thread::Thread>);

impl IAudioEndpointVolumeCallback_Impl for VolumeChanges_Impl {
    fn OnNotify(&self, data: *mut AUDIO_VOLUME_NOTIFICATION_DATA) -> windows::core::Result<()> {
        if unsafe { data.as_ref() }.is_some_and(|change| change.guidEventContext != GAIN_LOCK_EVENT)
        {
            self.0.store(true, Ordering::Release);
            if let Some(waiting) = &self.1 {
                waiting.unpark();
            }
        }
        Ok(())
    }
}

pub struct MicGainLock {
    volume: IAudioEndpointVolume,
    callback: IAudioEndpointVolumeCallback,
    pending: Arc<AtomicBool>,
    gain: f32,
}

impl MicGainLock {
    pub fn open(device: &Device) -> windows::core::Result<Self> {
        let volume: IAudioEndpointVolume =
            unsafe { device.as_immdevice().Activate(CLSCTX_ALL, None)? };
        let gain = unsafe { volume.GetMasterVolumeLevelScalar()? };
        let pending = Arc::new(AtomicBool::new(true));
        let callback = VolumeChanges(pending.clone(), None).into();
        unsafe { volume.RegisterControlChangeNotify(&callback)? };
        Ok(Self { volume, callback, pending, gain })
    }

    pub fn maintain(&self) -> windows::core::Result<bool> {
        if !self.pending.swap(false, Ordering::AcqRel) {
            return Ok(false);
        }
        let current = unsafe { self.volume.GetMasterVolumeLevelScalar()? };
        if (self.gain - current).abs() > 0.0001 {
            unsafe { self.volume.SetMasterVolumeLevelScalar(self.gain, &GAIN_LOCK_EVENT)? };
        }
        Ok(true)
    }
}

impl Drop for MicGainLock {
    fn drop(&mut self) {
        let _ = unsafe { self.volume.UnregisterControlChangeNotify(&self.callback) };
    }
}

/// wakes the thread that made it when a device comes or goes. at boot the engine can be up before
/// windows' audio is and signing up fails, it has to be asked for again
pub(crate) struct DeviceWatch {
    changed: Arc<AtomicBool>,
    thread: std::thread::Thread,
    live: Option<(DeviceEnumerator, wasapi::DeviceEventRegistration)>,
}

impl DeviceWatch {
    pub fn new() -> Self {
        Self { changed: Arc::new(AtomicBool::new(true)), thread: std::thread::current(), live: None }
    }

    fn wake(&self) -> impl Fn() + Send + Sync + 'static {
        let (changed, thread) = (self.changed.clone(), self.thread.clone());
        move || {
            changed.store(true, Ordering::Release);
            thread.unpark();
        }
    }

    /// false when windows does not tell us yet, ask again in a second
    pub fn listen(&mut self) -> bool {
        if self.live.is_some() {
            return true;
        }
        let mut callbacks = DeviceEventCallbacks::new();
        let added = self.wake();
        callbacks.set_device_added_callback(move |_| added());
        let state = self.wake();
        callbacks.set_device_state_callback(move |_, _| state());
        let live = DeviceEnumerator::new()
            .and_then(|e| e.register_notification_callback(callbacks).map(|registration| (e, registration)));
        match live {
            Ok(live) => self.live = Some(live),
            Err(error) => eprintln!("device changes: {error}"),
        }
        // whatever came before this was not told
        self.changed.store(true, Ordering::Release);
        self.live.is_some()
    }

    pub fn changed(&self) -> bool {
        self.changed.swap(false, Ordering::AcqRel)
    }

    pub fn look_again(&self) {
        self.changed.store(true, Ordering::Release);
    }
}

/// keeps the windows volume of our own mics at 0 db. apps with automatic gain (anything on chrome's
/// voice code) turn the default mic down while they listen and leave it there. the mix fader is the
/// volume, it sits before this
pub fn hold_mix_volumes() {
    let held = std::thread::Builder::new().name("mic volumes".into()).spawn(|| {
        let _ = wasapi::initialize_mta().ok();
        let pending = Arc::new(AtomicBool::new(true));
        // asleep until windows says a volume or a device changed, nothing in here polls
        let mut watch = DeviceWatch::new();
        let mut mics = Vec::new();
        loop {
            let mut retry = !watch.listen();
            if watch.changed()
                && let Err(error) = find_mix_volumes(&mut mics, &pending)
            {
                eprintln!("mic volumes: {error}");
                watch.look_again();
                retry = true;
            }
            if pending.swap(false, Ordering::AcqRel) {
                mics.retain(|mic: &MixVolume| mic.reset().is_ok());
            }
            // a device with its own range (uac2.rs) plays on unchanged while an app moves this, on
            // one from before that the app's volume is heard until it is back
            if retry {
                std::thread::park_timeout(Duration::from_secs(1));
            } else {
                std::thread::park();
            }
        }
    });
    if let Err(error) = held {
        eprintln!("mic volumes: {error}");
    }
}

struct MixVolume {
    id: String,
    volume: IAudioEndpointVolume,
    callback: IAudioEndpointVolumeCallback,
}

impl MixVolume {
    fn reset(&self) -> windows::core::Result<()> {
        let (mut low, mut high, mut step) = (0.0, 0.0, 0.0);
        unsafe {
            self.volume.GetVolumeRange(&mut low, &mut high, &mut step)?;
            let flat = 0.0_f32.clamp(low, high.max(low));
            if (self.volume.GetMasterVolumeLevel()? - flat).abs() > 0.05 {
                self.volume.SetMasterVolumeLevel(flat, &GAIN_LOCK_EVENT)?;
            }
        }
        Ok(())
    }
}

impl Drop for MixVolume {
    fn drop(&mut self) {
        let _ = unsafe { self.volume.UnregisterControlChangeNotify(&self.callback) };
    }
}

fn find_mix_volumes(
    mics: &mut Vec<MixVolume>,
    pending: &Arc<AtomicBool>,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut seen = Vec::new();
    for device in &DeviceEnumerator::new()?.get_device_collection(Direction::Capture)? {
        let device = device?;
        let id = device.get_id()?;
        let known = mics.iter().any(|mic| mic.id == id);
        if !known && virtual_serial(&device).is_none() {
            continue;
        }
        if !known {
            let volume: IAudioEndpointVolume =
                unsafe { device.as_immdevice().Activate(CLSCTX_ALL, None)? };
            let callback = VolumeChanges(pending.clone(), Some(std::thread::current())).into();
            unsafe { volume.RegisterControlChangeNotify(&callback)? };
            mics.push(MixVolume { id: id.clone(), volume, callback });
            pending.store(true, Ordering::Release);
        }
        seen.push(id);
    }
    mics.retain(|mic| seen.contains(&mic.id));
    Ok(())
}

#[repr(transparent)]
#[derive(Clone)]
struct IEndpointPolicy(IUnknown);

unsafe impl Interface for IEndpointPolicy {
    type Vtable = EndpointPolicyVtbl;
    const IID: GUID = GUID::from_u128(0xf8679f50_850a_41cf_9c72_430f290290c8);
}

#[repr(C)]
struct EndpointPolicyVtbl {
    base: IUnknown_Vtbl,
    _methods: [usize; 9],
    set_property: unsafe extern "system" fn(
        *mut std::ffi::c_void,
        PCWSTR,
        BOOL,
        *const PROPERTYKEY,
        *const PROPVARIANT,
    ) -> HRESULT,
    set_default: unsafe extern "system" fn(*mut std::ffi::c_void, PCWSTR, i32) -> HRESULT,
    visible: unsafe extern "system" fn(*mut std::ffi::c_void, PCWSTR, BOOL) -> HRESULT,
}

pub enum Edit {
    Rename(String),
    Visible(bool),
}

#[derive(Clone)]
pub struct Endpoint {
    pub label: String,
    pub visible: bool,
}

const PIN_CHANNELS: [(&str, &str); 13] = [
    ("pcm_out_01_c_00", "Headphones"),
    ("pcm_out_01_v_00", "System"),
    ("pcm_out_01_v_02", "Music"),
    ("pcm_out_01_v_04", "Browser"),
    ("pcm_out_01_v_06", "Voice Chat"),
    ("pcm_out_01_v_08", "SFX"),
    ("pcm_out_01_v_10", "Game"),
    ("pcm_out_01_v_12", "Aux 1"),
    ("pcm_out_01_v_14", "Aux 2"),
    ("pcm_in_01_c_00", "Mic In"),
    ("pcm_in_01_v_00", "Wave Link Stream"),
    ("pcm_in_01_v_02", "Wave Link Monitor"),
    ("pcm_in_01_v_20", "Wave Link MicrophoneFX"),
];

pub(crate) fn channel_name_from_ks_path(path: &str) -> Option<&'static str> {
    let lower = path.to_ascii_lowercase();
    let after_pid = lower.split_once("#vid_0fd9&pid_")?.1;
    if !after_pid.contains("&ks#") {
        return None;
    }
    let pin = lower.rsplit('\\').next()?;
    for (prefix, channel) in PIN_CHANNELS {
        if let Some(rest) = pin.strip_prefix(prefix)
            && (rest.is_empty() || rest.starts_with('_'))
        {
            return Some(channel);
        }
    }
    None
}

pub fn channel_name(device: &Device) -> Option<&'static str> {
    channel_name_from_ks_path(&ks_path(device)?)
}

pub(crate) fn wave_instance(path: &str) -> Option<String> {
    let path = path.to_ascii_uppercase();
    let (device, rest) = path.split_once("&KS#")?;
    let instance = rest.split_once('#')?.0;
    let device = device.rsplit('\\').next()?.replace('#', "\\");
    Some(format!("{device}\\{instance}"))
}

pub(crate) fn ks_path(device: &Device) -> Option<String> {
    let store = unsafe { device.as_immdevice().OpenPropertyStore(STGM_READ) }.ok()?;
    let property = unsafe { store.GetValue(&KS_PATH) }.ok()?;
    let path = BSTR::try_from(&property).ok()?.to_string();
    Some(path)
}

pub fn virtual_serial(device: &Device) -> Option<String> {
    virtual_serial_from_id(&device.get_id().ok()?)
}

pub(crate) fn virtual_serial_from_id(endpoint: &str) -> Option<String> {
    let id = HSTRING::from(format!("SWD\\MMDEVAPI\\{endpoint}"));
    let mut node = 0;
    if unsafe { CM_Locate_DevNodeW(&mut node, &id, CM_LOCATE_DEVNODE_NORMAL) } != CR_SUCCESS {
        return None;
    }
    let prefix = format!("usb\\{}\\", openwave::vdev::USB_VID_PID);
    for _ in 0..12 {
        let mut path = [0; 200];
        if unsafe { CM_Get_Device_IDW(node, &mut path, 0) } != CR_SUCCESS {
            return None;
        }
        let len = path.iter().position(|&unit| unit == 0)?;
        if len == prefix.len() + 36 {
            let mut path = String::from_utf16_lossy(&path[..len]);
            path.make_ascii_lowercase();
            if let Some(serial) = path.strip_prefix(&prefix)
                && openwave::vdev::valid_virtual_id(serial)
            {
                return Some(serial.to_owned());
            }
        }
        let mut parent = 0;
        if unsafe { CM_Get_Parent(&mut parent, node, 0) } != CR_SUCCESS {
            return None;
        }
        node = parent;
    }
    None
}

pub(crate) fn virtual_endpoint(
    enumerator: &DeviceEnumerator,
    spec: &openwave::vdev::VirtualDeviceSpec,
) -> Result<Device, String> {
    let direction = match spec.direction {
        openwave::vdev::VirtualDirection::Input => Direction::Render,
        openwave::vdev::VirtualDirection::Output => Direction::Capture,
    };
    let collection =
        enumerator.get_device_collection(direction).map_err(|error| error.to_string())?;
    (&collection)
        .into_iter()
        .flatten()
        .find(|device| virtual_serial(device).as_deref() == Some(&spec.id))
        .ok_or_else(|| format!("Windows audio endpoint for {} is unavailable", spec.name))
}

pub fn wait_virtual_endpoint(spec: &openwave::vdev::VirtualDeviceSpec) -> Result<Device, String> {
    // eleven devices attach at once now, windows can take well over 8 s for the first
    let deadline = Instant::now() + Duration::from_secs(20);
    let (wake, changes) = mpsc::sync_channel(1);
    let mut callbacks = DeviceEventCallbacks::new();
    let added = wake.clone();
    callbacks.set_device_added_callback(move |_| {
        let _ = added.try_send(());
    });
    let active = wake.clone();
    callbacks.set_device_state_callback(move |_, state| {
        if matches!(state, DeviceState::Active) {
            let _ = active.try_send(());
        }
    });
    let enumerator = DeviceEnumerator::new().ok();
    let _registration =
        enumerator.as_ref().and_then(|e| e.register_notification_callback(callbacks).ok());
    wait_for_endpoint(changes, deadline, || match &enumerator {
        Some(e) => virtual_endpoint(e, spec),
        None => virtual_endpoint(&DeviceEnumerator::new().map_err(|err| err.to_string())?, spec),
    })
}

fn wait_for_endpoint<T>(
    changes: mpsc::Receiver<()>,
    deadline: Instant,
    mut find: impl FnMut() -> Result<T, String>,
) -> Result<T, String> {
    loop {
        match find() {
            Ok(device) => return Ok(device),
            Err(error) if Instant::now() >= deadline => return Err(error),
            Err(_) => {
                let retry = deadline
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(100));
                let _ = changes.recv_timeout(retry);
            }
        }
    }
}

pub fn rename_virtual_endpoint(
    spec: &openwave::vdev::VirtualDeviceSpec,
    name: &str,
) -> Result<(), String> {
    let enumerator = DeviceEnumerator::new().map_err(|error| error.to_string())?;
    let device = virtual_endpoint(&enumerator, spec)?;
    brand_label(&device, name)?;
    restore_kind(&device, spec.direction)
}

// the part before the bracket in "Speakers (Music (Setsu Mix))". renames up to eval.27 wrote the name
// there too, "Games (Games (Setsu Mix))". windows has the word in its own language, so take it from a
// device of ours that still has it
fn restore_kind(
    device: &Device,
    direction: openwave::vdev::VirtualDirection,
) -> Result<(), String> {
    let (flow, english) = match direction {
        openwave::vdev::VirtualDirection::Input => (Direction::Render, "Speakers"),
        openwave::vdev::VirtualDirection::Output => (Direction::Capture, "Microphone"),
    };
    let devices = DeviceEnumerator::new()
        .and_then(|e| e.get_device_collection(flow))
        .map_err(|error| error.to_string())?;
    let kind = (&devices)
        .into_iter()
        .flatten()
        .filter(|other| virtual_serial(other).is_some())
        .filter_map(|other| Some((other.get_description().ok()?, other.get_interface_friendlyname().ok()?)))
        .find(|(kind, label)| !label.starts_with(kind.as_str()))
        .map_or_else(|| english.to_owned(), |(kind, _)| kind);
    if device.get_description().ok().as_deref() == Some(kind.as_str()) {
        return Ok(());
    }
    set_description(&device.get_id().map_err(|error| error.to_string())?, &kind)
}

pub fn repair_label(spec: &openwave::vdev::VirtualDeviceSpec, device: &Device) -> Result<(), String> {
    brand_label(device, &spec.name)?;
    if device.get_description().is_ok_and(|kind| kind == spec.name) {
        restore_kind(device, spec.direction)?;
    }
    Ok(())
}

// the "(Setsu Mix)" in "Speakers (Music (Setsu Mix))". the service names the
// device before it attaches (vdev/naming.rs), this is for a service from before that and for a
// rename while it is plugged in
pub fn brand_label(device: &Device, name: &str) -> Result<(), String> {
    const ADAPTER_LABEL: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0xb3f8fa53_0004_438e_9003_51a46e139bfc),
        pid: 6,
    };
    let want = format!("{name} (Setsu Mix)");
    let store = unsafe { device.as_immdevice().OpenPropertyStore(STGM_READ) }
        .map_err(|error| error.to_string())?;
    let current = unsafe { store.GetValue(&ADAPTER_LABEL) }
        .ok()
        .and_then(|value| BSTR::try_from(&value).ok())
        .map(|value| value.to_string());
    if current.as_deref() == Some(want.as_str()) {
        return Ok(());
    }
    let id = HSTRING::from(device.get_id().map_err(|error| error.to_string())?);
    let policy: IEndpointPolicy = unsafe { CoCreateInstance(&POLICY, None, CLSCTX_ALL) }
        .map_err(|error| error.to_string())?;
    let text = PROPVARIANT::from(want.as_str());
    let mut property = PROPVARIANT::default();
    unsafe {
        PropVariantChangeType(&mut property, &text, PVCHF_DEFAULT, VT_LPWSTR)
            .map_err(|error| format!("convert: {error}"))?;
        (policy.vtable().set_property)(
            policy.as_raw(),
            PCWSTR(id.as_ptr()),
            BOOL(0),
            &ADAPTER_LABEL,
            &property,
        )
        .ok()
        .map_err(|error| error.to_string())
    }
}

// win11 puts Voice Clarity (VocaEffectPack) on every new mic endpoint, which noise-suppresses whole mixes.
// same switch as "audio enhancements: off": PKEY_AudioEndpoint_Disable_SysFx = 1, written to both stores
pub fn disable_effects(device: &Device) -> Result<(), String> {
    const DISABLE_SYSFX: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0x1da5d803_d492_4edd_8c23_e0c0ffee7f0e),
        pid: 5,
    };
    let id = device.get_id().map_err(|error| error.to_string())?;
    let native_id = HSTRING::from(id);
    let policy: IEndpointPolicy = unsafe { CoCreateInstance(&POLICY, None, CLSCTX_ALL) }
        .map_err(|error| error.to_string())?;
    let value = PROPVARIANT::from(1_u32);
    let mut last = Ok(());
    for fx_store in [1, 0] {
        let result = unsafe {
            (policy.vtable().set_property)(
                policy.as_raw(),
                PCWSTR(native_id.as_ptr()),
                BOOL(fx_store),
                &DISABLE_SYSFX,
                &value,
            )
        };
        if let Err(error) = result.ok() {
            last = Err(format!("fx store {fx_store}: {error}"));
        }
    }
    last
}

fn set_description(id: &str, description: &str) -> Result<(), String> {
    let native_id = HSTRING::from(id);
    let policy: IEndpointPolicy = unsafe { CoCreateInstance(&POLICY, None, CLSCTX_ALL) }
        .map_err(|error| error.to_string())?;
    let text = PROPVARIANT::from(description);
    let mut property = PROPVARIANT::default();
    unsafe {
        PropVariantChangeType(&mut property, &text, PVCHF_DEFAULT, VT_LPWSTR)
            .map_err(|error| format!("convert: {error}"))?;
        (policy.vtable().set_property)(
            policy.as_raw(),
            PCWSTR(native_id.as_ptr()),
            BOOL(0),
            &PKEY_Device_DeviceDesc,
            &property,
        )
        .ok()
        .map_err(|error| error.to_string())
    }
}

pub fn set_default_endpoint(id: &str, role: Role) -> Result<(), String> {
    let policy: IEndpointPolicy = unsafe { CoCreateInstance(&POLICY, None, CLSCTX_ALL) }
        .map_err(|error| error.to_string())?;
    let id = HSTRING::from(id);
    let role = match role {
        Role::Console => 0,
        Role::Multimedia => 1,
        Role::Communications => 2,
    };
    unsafe { (policy.vtable().set_default)(policy.as_raw(), PCWSTR(id.as_ptr()), role) }
        .ok()
        .map_err(|error| error.to_string())
}

type RenderChannels = [Option<(Device, Endpoint)>; crate::driver_mix::CHANNELS.len()];

fn render_channels() -> Result<RenderChannels, String> {
    let enumerator: IMMDeviceEnumerator =
        unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }
            .map_err(|error| error.to_string())?;
    let devices =
        unsafe { enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE(DEVICE_STATEMASK_ALL)) }
            .map_err(|error| error.to_string())?;
    let count = unsafe { devices.GetCount() }.map_err(|error| error.to_string())?;
    let mut result = std::array::from_fn(|_| None);
    for index in 0..count {
        let Ok(device) = (unsafe { devices.Item(index) }) else {
            continue;
        };
        let Ok(device) = Device::from_immdevice(device) else {
            continue;
        };
        let Some(channel) = channel_name(&device).and_then(crate::driver_mix::channel) else {
            continue;
        };
        if channel == 0 {
            continue;
        }
        let Ok(label) = device.get_friendlyname() else {
            continue;
        };
        let visible = match device.get_state() {
            Ok(DeviceState::Active | DeviceState::Unplugged) => true,
            Ok(DeviceState::Disabled) => false,
            _ => continue,
        };
        result[channel] = Some((device, Endpoint { label, visible }));
    }
    Ok(result)
}

pub fn snapshot() -> Arc<[Option<Endpoint>]> {
    render_channels().map_or_else(
        |_| Arc::new([]) as Arc<[_]>,
        |channels| channels.into_iter().map(|channel| channel.map(|(_, info)| info)).collect(),
    )
}

impl Endpoint {
    pub fn name(&self) -> &str {
        name_from_label(&self.label)
    }
}

pub fn name_from_label(label: &str) -> &str {
    if let Some((name, suffix)) = label.rsplit_once(" (")
        && suffix.ends_with(')')
    {
        name
    } else {
        label
    }
}

fn adapter_from_label(label: &str) -> Option<&str> {
    let (_, suffix) = label.rsplit_once(" (")?;
    suffix.strip_suffix(')')
}

pub fn valid_name(name: &str) -> bool {
    name.trim().encode_utf16().count() <= 64 && !name.trim().chars().any(char::is_control)
}

pub fn edit(channel: usize, edit: Edit) -> Result<(), String> {
    let mut channels = render_channels()?;
    let (device, endpoint) = channels
        .get_mut(channel)
        .and_then(Option::take)
        .ok_or("The Wave Link playback endpoint is unavailable")?;
    let id = device.get_id().map_err(|error| error.to_string())?;
    let native_id = HSTRING::from(&id);
    let policy: IEndpointPolicy = unsafe { CoCreateInstance(&POLICY, None, CLSCTX_ALL) }
        .map_err(|error| error.to_string())?;
    match edit {
        Edit::Rename(name) => {
            let name = name.trim();
            if !valid_name(name) {
                return Err("Use up to 64 characters without control characters".into());
            }
            let name = if name.is_empty() { crate::driver_mix::CHANNELS[channel] } else { name };
            let adapter = adapter_from_label(&endpoint.label).unwrap_or(ADAPTER);
            let label = format!("{name} ({adapter})");
            set_description(&id, name)?;
            if device.get_friendlyname().map_err(|error| error.to_string())? != label {
                return Err("Windows did not retain the endpoint name".into());
            }
        }
        Edit::Visible(visible) => {
            if !visible {
                let enumerator = DeviceEnumerator::new().map_err(|error| error.to_string())?;
                for role in [Role::Console, Role::Multimedia, Role::Communications] {
                    if enumerator
                        .get_default_device_for_role(Direction::Render, role)
                        .and_then(|device| device.get_id())
                        .is_ok_and(|default| default == id)
                    {
                        return Err("Select a different Windows default playback device before hiding this input".into());
                    }
                }
            }
            unsafe {
                (policy.vtable().visible)(
                    policy.as_raw(),
                    PCWSTR(native_id.as_ptr()),
                    BOOL::from(visible),
                )
                .ok()
                .map_err(|error| error.to_string())?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_wait_observes_changes_during_lookup_and_retries_missed_events() {
        let (wake, changes) = mpsc::sync_channel(1);
        let mut probes = 0;
        let result = wait_for_endpoint(changes, Instant::now() + Duration::from_secs(2), || {
            probes += 1;
            wake.try_send(()).unwrap();
            if probes < 3 { Err("pending".into()) } else { Ok(42) }
        });
        assert_eq!(result, Ok(42));
        let (_wake, changes) = mpsc::sync_channel(1);
        let mut probes = 0;
        let result = wait_for_endpoint(changes, Instant::now() + Duration::from_millis(10), || {
            probes += 1;
            Err::<(), _>("unavailable".into())
        });
        assert_eq!(result, Err("unavailable".into()));
        assert!(probes >= 2);
    }

    #[test]
    fn resolves_universal_elgato_wave_endpoints_ignoring_sd_suffix() {
        assert_eq!(
            channel_name_from_ks_path(
                r"\\?\usb#vid_0fd9&pid_006e&ks#6&1a2b&0&0000#{6994ad04-93ef-11d0-a3cc-00a0c9223196}\pcm_in_01_c_00_sd1_wave"
            ),
            Some("Mic In")
        );
        assert_eq!(
            channel_name_from_ks_path(
                r"\\?\usb#vid_0fd9&pid_006e&ks#6&1a2b&0&0000#{6994ad04-93ef-11d0-a3cc-00a0c9223196}\pcm_out_01_v_00_sd2_wave"
            ),
            Some("System")
        );
        assert_eq!(
            channel_name_from_ks_path(
                r"\\?\USB#VID_0FD9&PID_0070&KS#6&3c4d&0&0000#{6994ad04-93ef-11d0-a3cc-00a0c9223196}\PCM_OUT_01_V_10_SD7_WAVE"
            ),
            Some("Game")
        );
        assert_eq!(
            channel_name_from_ks_path(
                r"\\?\usb#vid_0fd9&pid_0070&ks#6&3c4d&0&0000#{6994ad04-93ef-11d0-a3cc-00a0c9223196}\pcm_out_01_c_00_sd1_wave"
            ),
            Some("Headphones")
        );
        assert_eq!(
            channel_name_from_ks_path(
                r"\\?\usb#vid_0fd9&pid_007d&ks#7&abcd&0&0000#{6994ad04-93ef-11d0-a3cc-00a0c9223196}\pcm_out_01_v_06_sd5_wave"
            ),
            Some("Voice Chat")
        );
        assert_eq!(
            channel_name_from_ks_path(
                r"\\?\usb#vid_0fd9&pid_007d&ks#7&abcd&0&0000#{6994ad04-93ef-11d0-a3cc-00a0c9223196}\pcm_in_01_v_20_sd4_wave"
            ),
            Some("Wave Link MicrophoneFX")
        );
        assert_eq!(
            channel_name_from_ks_path(
                r"\\?\usb#vid_0fd9&pid_0098&ks#6&1111&0&0000#{6994ad04-93ef-11d0-a3cc-00a0c9223196}\pcm_out_01_v_02_sd3_wave"
            ),
            Some("Music")
        );
        assert_eq!(
            channel_name_from_ks_path(
                r"\\?\usb#vid_0fd9&pid_00a6&ks#6&2222&0&0000#{6994ad04-93ef-11d0-a3cc-00a0c9223196}\pcm_out_01_v_14_sd9_wave"
            ),
            Some("Aux 2")
        );
        assert_eq!(
            channel_name_from_ks_path(
                r"\\?\root#vid_0fd9&pid_0096&ks#0000#{6994ad04-93ef-11d0-a3cc-00a0c9223196}\pcm_out_01_v_00_sd1_wave"
            ),
            Some("System")
        );
        assert_eq!(
            channel_name_from_ks_path(
                r"\\?\root#vid_0fd9&pid_0096&ks#0000#{6994ad04-93ef-11d0-a3cc-00a0c9223196}\pcm_out_01_v_14_sd8_wave"
            ),
            Some("Aux 2")
        );
        assert_eq!(
            channel_name_from_ks_path(
                r"\\?\root#vid_0fd9&pid_0096&ks#0000#{6994ad04-93ef-11d0-a3cc-00a0c9223196}\pcm_in_01_v_00_sd1_wave"
            ),
            Some("Wave Link Stream")
        );
        assert_eq!(
            channel_name_from_ks_path(
                r"\\?\root#vid_0fd9&pid_0096&ks#0000#{6994ad04-93ef-11d0-a3cc-00a0c9223196}\pcm_in_01_v_02_sd2_wave"
            ),
            Some("Wave Link Monitor")
        );
        assert_eq!(
            channel_name_from_ks_path(
                r"\\?\usb#vid_0fd9&pid_00ff&ks#6&9999&0&0000#{6994ad04-93ef-11d0-a3cc-00a0c9223196}\pcm_out_01_v_04_sd4_wave"
            ),
            Some("Browser")
        );
        assert_eq!(
            channel_name_from_ks_path(
                r"\\?\usb#vid_1234&pid_0070&ks#6&3c4d&0&0000#{6994ad04-93ef-11d0-a3cc-00a0c9223196}\pcm_out_01_v_00_sd2_wave"
            ),
            None
        );
    }

    #[test]
    fn derives_name_and_adapter_dynamically_from_label() {
        assert_eq!(name_from_label("System (Elgato Wave:3)"), "System");
        assert_eq!(name_from_label("Game (Elgato Wave:XLR)"), "Game");
        assert_eq!(name_from_label("Music (Elgato Virtual Audio)"), "Music");
        assert_eq!(name_from_label("Aux (2) (Elgato Wave:1)"), "Aux (2)");
        assert_eq!(name_from_label("Plain Label"), "Plain Label");
        assert_eq!(adapter_from_label("Game (Elgato Wave:XLR)"), Some("Elgato Wave:XLR"));
        assert_eq!(
            adapter_from_label("System (Elgato Virtual Audio)"),
            Some("Elgato Virtual Audio")
        );
        assert_eq!(adapter_from_label("Plain Label"), None);
    }

    #[test]
    #[ignore = "requires an installed, visible Wave:3 Aux 2 endpoint with its stock name"]
    fn windows_endpoint_edit_round_trip() {
        wasapi::initialize_mta().ok().unwrap();
        let channel = crate::driver_mix::channel("Aux 2").unwrap();
        let read = || render_channels().unwrap()[channel].take().unwrap();
        let (_, before) = read();
        assert_eq!(before.label, "Aux 2 (Elgato Wave:3)");
        assert!(before.visible);
        let renamed = edit(channel, Edit::Rename("OpenWave test".into()));
        let observed = read();
        let restored_name = edit(channel, Edit::Rename(String::new()));
        renamed.unwrap();
        restored_name.unwrap();
        assert_eq!(channel_name(&observed.0), Some("Aux 2"));
        assert_eq!(observed.1.label, "OpenWave test (Elgato Wave:3)");
        edit(channel, Edit::Visible(false)).unwrap();
        let (_, hidden) = read();
        edit(channel, Edit::Visible(true)).unwrap();
        assert!(!hidden.visible);
        assert!(read().1.visible);
    }
}
