use std::cell::OnceCell;
use std::collections::{BTreeMap, VecDeque};
use std::ffi::c_void;
use std::path::Path;
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex};

use wasapi::{Device, DeviceEnumerator, DeviceState, Direction, SessionState};
use windows::Win32::Foundation::{ERROR_INSUFFICIENT_BUFFER, GetLastError};

use crate::driver_mix;

const POLICY_IDS: [Guid; 2] = [
    // Windows 11 21H2+ (build 21390+)
    Guid(0xab3d4648, 0xe242, 0x459f, [0xb0, 0x2f, 0x54, 0x1c, 0x70, 0x30, 0x63, 0x24]),
    // Windows 10 (1803-22H2)
    Guid(0x2a59116d, 0x6c4f, 0x45e0, [0xa7, 0x4f, 0x70, 0x7e, 0x3f, 0xef, 0x92, 0x58]),
];
const E_NOINTERFACE: u32 = 0x80004002;
const ENDPOINT_PREFIX: &str = r"\\?\SWD#MMDEVAPI#";
const RENDER_SUFFIX: &str = "#{e6327cad-dcec-4949-ae8a-991e976a79d2}";
const ROLES: [i32; 3] = [0, 1, 2];

#[derive(Clone)]
pub struct Application {
    pub pid: u32,
    pub name: String,
    path: String,
    instances: Vec<u32>,
    pub route: Option<String>,
    /// a session of this app is playing right now, not just open
    pub active: bool,
}

impl Application {
    pub(crate) fn new(pid: u32, path: String) -> Self {
        let name = Path::new(&path)
            .file_stem()
            .and_then(|name| name.to_str())
            .unwrap_or("Application")
            .to_owned();
        Self { pid, name, path, instances: vec![pid], route: None, active: false }
    }

    pub fn exe_path(&self) -> &Path {
        Path::new(&self.path)
    }

    pub fn contains_process(&self, pid: u32) -> bool {
        self.instances.contains(&pid)
    }

    pub fn matches_restore(&self, rule: &SavedRoute) -> bool {
        // wave link only keeps the exe name, those rules match any install path
        if !rule.executable.contains(['\\', '/']) {
            return std::path::Path::new(&self.path)
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.eq_ignore_ascii_case(&rule.executable));
        }
        self.path.eq_ignore_ascii_case(&rule.executable)
    }

    fn running_processes(&self) -> Vec<u32> {
        self.instances
            .iter()
            .copied()
            .filter(|&pid| {
                process_path(pid).is_some_and(|path| path.eq_ignore_ascii_case(&self.path))
            })
            .collect()
    }
}

pub struct State {
    pub applications: Vec<Application>,
}

type Change = (Application, Option<String>);
type Pending = Mutex<Option<VecDeque<Change>>>;

pub struct Update {
    pub result: Receiver<Result<State, String>>,
    pending: Arc<Pending>,
}

impl Update {
    pub fn poll(&self) -> Option<Result<State, String>> {
        match self.result.try_recv() {
            Ok(result) => Some(result),
            Err(mpsc::TryRecvError::Disconnected) => {
                Some(Err("Application routing stopped".into()))
            }
            Err(mpsc::TryRecvError::Empty) => None,
        }
    }

    pub fn route(active: &mut Option<Self>, change: Change) {
        if let Some(worker) = active
            && let Some(queue) = worker.pending.lock().unwrap().as_mut()
        {
            queue.retain(|(app, _)| !app.path.eq_ignore_ascii_case(&change.0.path));
            queue.push_back(change);
            return;
        }
        *active = Some(update(Some(change)));
    }
}

fn apply_pending(
    pending: &Pending,
    mut apply: impl FnMut(Change) -> Result<(), String>,
) -> Result<(), String> {
    let mut result = Ok(());
    loop {
        let change = {
            let mut queue = pending.lock().unwrap();
            let Some(change) = queue.as_mut().and_then(VecDeque::pop_front) else {
                *queue = None;
                return result;
            };
            change
        };
        result = result.and(apply(change));
    }
}

pub struct Restore {
    pub result: Receiver<Result<Vec<SavedRoute>, String>>,
    cancelled: Arc<AtomicBool>,
}

impl Drop for Restore {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Release);
    }
}
type Applications = BTreeMap<u32, Application>;
type Targets = BTreeMap<String, String>;

#[derive(Clone, PartialEq, serde::Deserialize, serde::Serialize)]
pub struct SavedRoute {
    pub executable: String,
    pub channel: String,
}

pub fn snapshot_wave_routes() -> Result<Vec<SavedRoute>, String> {
    let _apartment = Apartment::open()?;
    let policy = Policy::open()?;
    let outputs = Outputs::open()?;
    let apps = outputs.applications();
    let mut routes = BTreeMap::new();
    for app in apps.into_values() {
        if process_path(app.pid).as_deref() != Some(&app.path) {
            continue;
        }
        if let Some(endpoint) = policy.get(app.pid, 1).ok().flatten()
            && let Some(channel) = outputs.channel(&endpoint)
        {
            routes.insert(
                app.path.to_lowercase(),
                SavedRoute { executable: app.path, channel: channel.to_owned() },
            );
        }
    }
    Ok(routes.into_values().collect())
}

pub fn restore_saved(rules: Vec<SavedRoute>) -> Restore {
    let (sender, receiver) = mpsc::channel();
    let cancelled = Arc::new(AtomicBool::new(false));
    let stop = cancelled.clone();
    std::thread::spawn(move || {
        let result = (|| {
            let _apartment = Apartment::open()?;
            let policy = Policy::open()?;
            let outputs = Outputs::open()?;
            let apps = outputs.applications();
            let mut pending = Vec::new();
            for rule in rules {
                if stop.load(Ordering::Acquire) {
                    break;
                }
                let mut matching =
                    apps.values().filter(|app| app.matches_restore(&rule)).peekable();
                let Some(target) =
                    matching.peek().and_then(|_| outputs.targets().get(&rule.channel))
                else {
                    pending.push(rule);
                    continue;
                };
                let mut routed_any = false;
                let mut all_ok = true;
                for app in matching {
                    if process_path(app.pid).as_deref() != Some(&app.path) {
                        continue;
                    }
                    routed_any = true;
                    let already_routed = ROLES.iter().all(|&role| {
                        policy
                            .get(app.pid, role)
                            .ok()
                            .flatten()
                            .is_some_and(|id| id.eq_ignore_ascii_case(target))
                    });
                    if !already_routed && policy.set(app.pid, Some(target)).is_err() {
                        all_ok = false;
                    }
                }
                if !routed_any || !all_ok {
                    pending.push(rule);
                }
            }
            Ok(pending)
        })();
        let _ = sender.send(result);
    });
    Restore { result: receiver, cancelled }
}

fn foreground_window() -> Option<(*mut c_void, u32)> {
    let mut pid = 0u32;
    let window = unsafe { GetForegroundWindow() };
    (!window.is_null()
        && unsafe { GetWindowThreadProcessId(window, &mut pid) } != 0
        && pid != std::process::id())
    .then_some((window, pid))
}

pub fn route_foreground(channel: &str) -> Result<(), String> {
    let (window, pid) = foreground_window().ok_or("No foreground application is available")?;
    let path = process_path(pid).ok_or("The foreground application is unavailable")?;
    let _apartment = Apartment::open()?;
    let policy = Policy::open()?;
    let outputs = Outputs::open()?;
    let target =
        outputs.targets().get(channel).ok_or("The selected playback channel is unavailable")?;
    if process_path(pid).as_deref() != Some(&path) || unsafe { GetForegroundWindow() } != window {
        return Err("The foreground application changed during routing".into());
    }
    policy.set(pid, Some(target))?;
    if !policy.get(pid, 1)?.is_some_and(|id| id.eq_ignore_ascii_case(target)) {
        return Err("Windows did not retain the foreground application route".into());
    }
    Ok(())
}

#[derive(Default, PartialEq, Eq)]
pub struct Foreground {
    pub channel: Option<String>,
    pub name: String,
}

pub fn foreground() -> Foreground {
    let Some((window, pid)) = foreground_window() else {
        return Foreground::default();
    };
    let Some(path) = process_path(pid) else {
        return Foreground::default();
    };
    let name =
        Path::new(&path).file_stem().and_then(|name| name.to_str()).unwrap_or_default().to_owned();
    let channel = foreground_route(pid).ok().flatten();
    if unsafe { GetForegroundWindow() } != window {
        return Foreground::default();
    }
    Foreground { channel, name }
}

fn foreground_route(pid: u32) -> Result<Option<String>, String> {
    let _apartment = Apartment::open()?;
    let policy = Policy::open()?;
    let enumerator = DeviceEnumerator::new().map_err(|error| error.to_string())?;
    let device = if let Some(target) = policy.get(pid, 1)? {
        unpack(&target)
            .and_then(|id| enumerator.get_device(id).ok())
            .filter(|device| matches!(device.get_state(), Ok(DeviceState::Active)))
    } else {
        enumerator.get_default_device_for_role(Direction::Render, wasapi::Role::Multimedia).ok()
    };
    Ok(device.and_then(|device| {
        crate::wave_endpoints::channel_name(&device)
            .filter(|name| driver_mix::channel(name).is_some())
            .map(str::to_owned)
            .or_else(|| crate::wave_endpoints::virtual_serial_from_id(&device.get_id().ok()?))
    }))
}

pub fn update(change: Option<Change>) -> Update {
    let (sender, receiver) = mpsc::channel();
    let pending = Arc::new(Mutex::new(Some(change.into_iter().collect())));
    let update = Update { result: receiver, pending: pending.clone() };
    std::thread::spawn(move || {
        let result = (|| {
            let _apartment = Apartment::open()?;
            let policy = Policy::open()?;
            let outputs = Outputs::open()?;
            let apps = outputs.applications();
            apply_pending(&pending, |(app, target)| {
                let mut pids = app.running_processes();
                for live in apps.values() {
                    if live.path.eq_ignore_ascii_case(&app.path)
                        && !pids.contains(&live.pid)
                        && process_path(live.pid).is_some_and(|p| p.eq_ignore_ascii_case(&app.path))
                    {
                        pids.push(live.pid);
                    }
                }
                if pids.is_empty() {
                    return Err(
                        "The selected application has closed. Refresh the list and try again."
                            .into(),
                    );
                }
                let endpoint = target
                    .as_deref()
                    .map(|name| {
                        outputs
                            .targets()
                            .get(name)
                            .ok_or("The selected playback channel is unavailable")
                    })
                    .transpose()?;
                for pid in pids {
                    policy.set(pid, endpoint.map(String::as_str))?;
                }
                Ok(())
            })?;
            let mut grouped = BTreeMap::<(String, Option<String>), Application>::new();
            for mut app in apps.into_values() {
                let selected = policy.get(app.pid, 1).ok().flatten();
                let key = (app.path.to_lowercase(), selected);
                grouped
                    .entry(key)
                    .and_modify(|group| {
                        group.instances.push(app.pid);
                        group.active |= app.active;
                    })
                    .or_insert_with_key(|(_, selected)| {
                        app.route = selected.as_deref().map(|endpoint| {
                            outputs.channel(endpoint).unwrap_or("Other Windows device").to_owned()
                        });
                        app
                    });
            }
            let mut applications: Vec<_> = grouped.into_values().collect();
            applications.sort_by_cached_key(|app| (app.name.to_lowercase(), app.pid));
            Ok(State { applications })
        })();
        pending.lock().unwrap().take();
        let _ = sender.send(result);
    });
    update
}

struct Outputs {
    devices: Vec<Device>,
    targets: OnceCell<Targets>,
}

impl Outputs {
    fn open() -> Result<Self, String> {
        let collection = DeviceEnumerator::new()
            .and_then(|enumerator| enumerator.get_device_collection(Direction::Render))
            .map_err(|error| error.to_string())?;
        Ok(Self {
            devices: (&collection).into_iter().flatten().collect(),
            targets: OnceCell::new(),
        })
    }

    fn targets(&self) -> &Targets {
        self.targets.get_or_init(|| {
            self.devices
                .iter()
                .filter_map(|device| {
                    let id = device.get_id().ok()?;
                    let name = crate::wave_endpoints::channel_name(device)
                        .filter(|name| driver_mix::channel(name).is_some())
                        .map(str::to_owned)
                        .or_else(|| crate::wave_endpoints::virtual_serial_from_id(&id))?;
                    Some((name, pack(&id)))
                })
                .collect()
        })
    }

    fn channel(&self, endpoint: &str) -> Option<&str> {
        self.targets()
            .iter()
            .find_map(|(name, id)| id.eq_ignore_ascii_case(endpoint).then_some(name.as_str()))
    }

    fn applications(&self) -> Applications {
        let mut apps = BTreeMap::<u32, Application>::new();
        for device in &self.devices {
            let Ok(sessions) = device
                .get_iaudiosessionmanager()
                .and_then(|manager| manager.get_audiosessionenumerator())
            else {
                continue;
            };
            for session in (&sessions).into_iter().flatten() {
                let state = session.get_state();
                if matches!(state, Ok(SessionState::Expired)) {
                    continue;
                }
                let active = matches!(state, Ok(SessionState::Active));
                let Ok(pid) = session.get_process_id() else { continue };
                if pid == 0 || pid == std::process::id() {
                    continue;
                }
                if let Some(app) = apps.get_mut(&pid) {
                    app.active |= active;
                } else if let Some(path) = process_path(pid) {
                    let mut app = Application::new(pid, path);
                    app.active = active;
                    apps.insert(pid, app);
                }
            }
        }
        apps
    }
}

fn process_path(pid: u32) -> Option<String> {
    let process = unsafe { OpenProcess(0x1000, 0, pid) };
    if process.is_null() {
        return None;
    }
    let query = |path: &mut [u16]| {
        let mut len = path.len() as u32;
        let ok = unsafe { QueryFullProcessImageNameW(process, 0, path.as_mut_ptr(), &mut len) };
        (ok != 0).then(|| String::from_utf16_lossy(&path[..len as usize]))
    };
    let mut path = query(&mut [0; 512]);
    if path.is_none() && unsafe { GetLastError() } == ERROR_INSUFFICIENT_BUFFER {
        path = query(&mut vec![0; 32_768]);
    }
    unsafe { CloseHandle(process) };
    path
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
    fn QueryFullProcessImageNameW(
        process: *mut c_void,
        flags: u32,
        path: *mut u16,
        len: *mut u32,
    ) -> i32;
    fn CloseHandle(handle: *mut c_void) -> i32;
}

#[link(name = "user32")]
unsafe extern "system" {
    fn GetForegroundWindow() -> *mut c_void;
    fn GetWindowThreadProcessId(window: *mut c_void, pid: *mut u32) -> u32;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(C)]
struct Guid(u32, u16, u16, [u8; 8]);

#[repr(C)]
struct Object {
    methods: *const Methods,
}

#[repr(C)]
struct Methods {
    _query_and_add_ref: [usize; 2],
    release: unsafe extern "system" fn(*mut Object) -> u32,
    _inspectable_and_policy_methods: [usize; 22],
    set_endpoint: unsafe extern "system" fn(*mut Object, u32, i32, i32, *const c_void) -> i32,
    get_endpoint: unsafe extern "system" fn(*mut Object, u32, i32, i32, *mut *mut c_void) -> i32,
}

#[link(name = "runtimeobject")]
unsafe extern "system" {
    fn RoInitialize(kind: u32) -> i32;
    fn RoUninitialize();
    fn RoGetActivationFactory(
        name: *const c_void,
        interface: *const Guid,
        object: *mut *mut Object,
    ) -> i32;
    fn WindowsCreateString(source: *const u16, len: u32, string: *mut *mut c_void) -> i32;
    fn WindowsDeleteString(string: *mut c_void) -> i32;
    fn WindowsGetStringRawBuffer(string: *const c_void, len: *mut u32) -> *const u16;
}

struct Apartment;

impl Apartment {
    fn open() -> Result<Self, String> {
        status("initialize Windows Runtime", unsafe { RoInitialize(1) })?;
        Ok(Self)
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { RoUninitialize() };
    }
}

struct HString(*mut c_void);

impl HString {
    fn new(value: Option<&str>) -> Result<Self, String> {
        let mut string = Self(ptr::null_mut());
        if let Some(value) = value {
            let words = value.encode_utf16().collect::<Vec<_>>();
            status("create Windows endpoint identifier", unsafe {
                WindowsCreateString(words.as_ptr(), words.len() as u32, &mut string.0)
            })?;
        }
        Ok(string)
    }

    fn text(&self) -> Option<String> {
        if self.0.is_null() {
            return None;
        }
        let mut len = 0;
        let buffer = unsafe { WindowsGetStringRawBuffer(self.0, &mut len) };
        if buffer.is_null() || len == 0 {
            return None;
        }
        Some(String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(buffer, len as usize) }))
    }
}

impl Drop for HString {
    fn drop(&mut self) {
        unsafe { WindowsDeleteString(self.0) };
    }
}

struct Policy(*mut Object);

impl Policy {
    fn open() -> Result<Self, String> {
        let name = HString::new(Some("Windows.Media.Internal.AudioPolicyConfig"))?;
        Self::open_with(|guid| {
            let mut object = ptr::null_mut();
            let code = unsafe { RoGetActivationFactory(name.0, guid, &mut object) };
            (code, object)
        })
    }

    fn open_with(mut activate: impl FnMut(&Guid) -> (i32, *mut Object)) -> Result<Self, String> {
        let mut last_error = None;
        for guid in &POLICY_IDS {
            let (code, object) = activate(guid);
            if code >= 0 {
                if !object.is_null() {
                    return Ok(Self(object));
                }
                return Err("Windows app routing is unavailable".into());
            }
            if code as u32 == E_NOINTERFACE {
                last_error = Some(code);
                continue;
            }
            status("open Windows app routing", code)?;
        }
        if let Some(code) = last_error {
            status("open Windows app routing", code)?;
        }
        Err("Windows app routing is unavailable".into())
    }

    fn methods(&self) -> &Methods {
        unsafe { &*(*self.0).methods }
    }

    fn set(&self, pid: u32, endpoint: Option<&str>) -> Result<(), String> {
        let mut backups = Vec::with_capacity(ROLES.len());
        for role in ROLES {
            let previous = self.get(pid, role)?;
            backups.push((role, HString::new(previous.as_deref())?));
        }
        let target = HString::new(endpoint)?;
        for (applied, &role) in ROLES.iter().enumerate() {
            if let Err(error) = self.write(pid, role, &target) {
                for &(prev_role, ref backup) in &backups[..applied] {
                    if let Err(restore) = self.write(pid, prev_role, backup) {
                        return Err(format!("{error}; restore failed: {restore}"));
                    }
                }
                return Err(error);
            }
        }
        Ok(())
    }

    fn get(&self, pid: u32, role: i32) -> Result<Option<String>, String> {
        let mut returned = HString(ptr::null_mut());
        let result =
            unsafe { (self.methods().get_endpoint)(self.0, pid, 0, role, &mut returned.0) };
        if result as u32 == 0x80070490 {
            return Ok(None);
        }
        status("read application output", result)?;
        Ok(returned.text())
    }

    fn write(&self, pid: u32, role: i32, endpoint: &HString) -> Result<(), String> {
        status("change application output", unsafe {
            (self.methods().set_endpoint)(self.0, pid, 0, role, endpoint.0)
        })
    }
}

impl Drop for Policy {
    fn drop(&mut self) {
        unsafe { (self.methods().release)(self.0) };
    }
}

fn pack(endpoint: &str) -> String {
    format!("{ENDPOINT_PREFIX}{endpoint}{RENDER_SUFFIX}")
}

fn unpack(endpoint: &str) -> Option<&str> {
    let (prefix, rest) = endpoint.split_at_checked(ENDPOINT_PREFIX.len())?;
    let (id, suffix) = rest.split_at_checked(rest.len().checked_sub(RENDER_SUFFIX.len())?)?;
    (prefix.eq_ignore_ascii_case(ENDPOINT_PREFIX)
        && suffix.eq_ignore_ascii_case(RENDER_SUFFIX)
        && !id.is_empty())
    .then_some(id)
}

fn status(operation: &str, code: i32) -> Result<(), String> {
    if code >= 0 {
        Ok(())
    } else {
        Err(format!("Could not {operation} (HRESULT 0x{:08X})", code as u32))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rapid_drops_keep_latest_destination_and_continue_after_failure() {
        let change = |path: &str, target: Option<&str>| {
            let app = Application::new(0, path.into());
            (app, target.map(str::to_owned))
        };
        let (sender, result) = mpsc::channel();
        let pending = Arc::new(Mutex::new(Some(VecDeque::new())));
        let mut active = Some(Update { result, pending: pending.clone() });
        assert!(active.as_ref().unwrap().poll().is_none());
        Update::route(&mut active, change("first.exe", Some("Game")));
        Update::route(&mut active, change("second.exe", Some("Music")));
        let mut applied = Vec::new();
        let result = apply_pending(&pending, |(app, target)| {
            applied.push((app.path, target));
            if applied.len() == 1 {
                Update::route(&mut active, change("SECOND.exe", Some("Voice")));
                Update::route(&mut active, change("first.exe", None));
                return Err("unavailable".into());
            }
            Ok(())
        });
        assert_eq!(result, Err("unavailable".into()));
        assert_eq!(
            applied,
            [
                ("first.exe".into(), Some("Game".into())),
                ("SECOND.exe".into(), Some("Voice".into())),
                ("first.exe".into(), None),
            ]
        );
        assert!(pending.lock().unwrap().is_none());
        drop(sender);
        assert!(matches!(active.unwrap().poll(), Some(Err(_))));
    }

    #[test]
    fn packs_the_render_interface_id_for_windows_policy() {
        let id = "{0.0.0.00000000}.{f0000000-0000-0000-0000-000000000001}";
        assert_eq!(unpack(&pack(id)), Some(id));
        assert_eq!(unpack(&pack(id).to_uppercase()), Some(id.to_uppercase().as_str()));
        assert_eq!(unpack(id), None);
        assert_eq!(unpack(&pack("")), None);
        assert_eq!(
            pack(id),
            r"\\?\SWD#MMDEVAPI#{0.0.0.00000000}.{f0000000-0000-0000-0000-000000000001}#{e6327cad-dcec-4949-ae8a-991e976a79d2}"
        );
    }

    #[test]
    fn policy_roles_cover_console_multimedia_and_communications() {
        assert_eq!(ROLES, [0, 1, 2]);
    }

    #[test]
    fn policy_open_falls_back_to_windows_10_interface_on_nointerface() {
        let mut tried = Vec::new();
        let mut fake = Object { methods: ptr::null() };
        let result = Policy::open_with(|guid| {
            tried.push(*guid);
            if *guid == POLICY_IDS[0] {
                (E_NOINTERFACE as i32, ptr::null_mut())
            } else {
                (0, &raw mut fake)
            }
        });
        assert_eq!(tried, POLICY_IDS);
        let policy = result.expect("Windows 10 fallback should succeed");
        assert_eq!(policy.0, &raw mut fake);
        std::mem::forget(policy);
    }

    #[test]
    fn policy_open_stops_immediately_on_non_nointerface_error() {
        let mut tried = Vec::new();
        let regdb_e_classnotreg = 0x80040154_u32 as i32;
        let result = Policy::open_with(|guid| {
            tried.push(*guid);
            (regdb_e_classnotreg, ptr::null_mut())
        });
        assert_eq!(tried, [POLICY_IDS[0]]);
        assert!(result.err().unwrap().contains("0x80040154"));
    }
}
