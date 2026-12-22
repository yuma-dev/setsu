// the service keeps the virtual devices and their rings, the engine only maps the rings. an
// engine restart, crash or update then never removes a device, apps play into a ring nobody
// reads for a moment instead of falling back to the speakers at full volume
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use super::backend::{VirtualDeviceSpec, validate_name};
use super::ipc::Attach;
use super::usbip::{Export, Pcm, Server};

pub(crate) const MAGIC: &[u8; 4] = b"OWJ1";
const MAX_EXPORTS: u16 = 30;
// no engine for this long and the devices go, so windows falls back to real hardware. a
// restart or an update takes seconds, this only catches an engine that is gone for good
pub const ORPHAN_GRACE: Duration = Duration::from_secs(120);
// relaunches of an engine that died without saying goodbye, per window
const LAUNCHES: usize = 3;
const LAUNCH_WINDOW: Duration = Duration::from_secs(300);
const LAUNCH_DELAY: Duration = Duration::from_secs(2);

#[derive(Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "op", rename_all = "snake_case")]
pub(crate) enum Request {
    // the engine starts. the pid must be the pipe client, the service watches that process
    Hello { pid: u32 },
    List,
    Ensure { spec: VirtualDeviceSpec },
    Remove { id: String },
    Rename { id: String, name: String },
    // a real quit, the devices go now
    Release,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub(crate) struct Reply {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default)]
    pub devices: Vec<VirtualDeviceSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ring: Option<String>,
    #[serde(default)]
    pub created: bool,
}

impl Reply {
    fn error(error: impl Into<String>) -> Self {
        Self { error: Some(error.into()), ..Default::default() }
    }
}

pub(crate) fn encode<T: Serialize>(value: &T) -> Vec<u8> {
    let mut bytes = MAGIC.to_vec();
    bytes.extend(serde_json::to_vec(value).unwrap_or_default());
    bytes
}

pub(crate) fn decode<T: for<'a> Deserialize<'a>>(bytes: &[u8]) -> Option<T> {
    serde_json::from_slice(bytes.strip_prefix(MAGIC)?).ok()
}

pub(crate) type AttachFn = Box<dyn Fn(Attach) -> Result<(), String> + Send + Sync>;
pub(crate) type LaunchFn = Box<dyn Fn() -> Result<(), String> + Send + Sync>;

pub(crate) struct Host {
    // section names start with this, Global\ in the service so a user can not squat a name
    prefix: String,
    // account that may map the rings, none in tests
    owner: Option<String>,
    attach: AttachFn,
    launch: LaunchFn,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    server: Option<Server>,
    generation: u64,
    rings: Vec<(String, String)>,
    engine: Option<Engine>,
    // when the last engine went away without a release
    orphaned: Option<Instant>,
    launches: Vec<Instant>,
}

struct Engine {
    #[cfg_attr(not(test), allow(dead_code))]
    pid: u32,
    process: std::os::windows::io::OwnedHandle,
}

impl Host {
    pub(crate) fn new(prefix: String, owner: Option<String>, attach: AttachFn, launch: LaunchFn) -> Self {
        Self { prefix, owner, attach, launch, state: Mutex::new(State::default()) }
    }

    pub(crate) fn handle(&self, request: Request, client_pid: u32) -> Reply {
        let Ok(mut state) = self.state.lock() else { return Reply::error("device host unavailable") };
        let result = match request {
            Request::Hello { pid } if pid != client_pid => Err("hello from a different process".into()),
            Request::Hello { pid } => open_process(pid).map(|process| {
                state.engine = Some(Engine { pid, process });
                state.orphaned = None;
                Reply { devices: list(&state), ..Default::default() }
            }),
            Request::List => Ok(Reply { devices: list(&state), ..Default::default() }),
            Request::Ensure { spec } => self.ensure(&mut state, spec),
            Request::Remove { id } => remove(&mut state, &id).map(|()| Reply::default()),
            Request::Rename { id, name } => rename(&state, &id, &name).map(|()| Reply::default()),
            Request::Release => {
                for id in list(&state).into_iter().map(|spec| spec.id) {
                    let _ = remove(&mut state, &id);
                }
                state.engine = None;
                state.orphaned = None;
                Ok(Reply::default())
            }
        };
        result.unwrap_or_else(Reply::error)
    }

    // only the service has an owner, tests stay off the real devices
    fn name(&self, spec: &VirtualDeviceSpec) {
        if self.owner.is_some() {
            super::naming::name_before_attach(spec);
        }
    }

    fn ensure(&self, state: &mut State, spec: VirtualDeviceSpec) -> Result<Reply, String> {
        spec.validate()?;
        if let Some(export) = find(state, &spec.id) {
            let mut current = export.spec.lock().map_err(|_| "device unavailable")?;
            if current.direction == spec.direction
                && current.sample_rate == spec.sample_rate
                && current.channels == spec.channels
            {
                // the descriptor name only shows on the next enumeration, the engine renames
                // the windows endpoint itself
                current.name.clone_from(&spec.name);
                drop(current);
                // windows dropped it while the ring stayed, attach the same export again
                if !export.is_connected() {
                    self.name(&spec);
                    let port = state.server.as_ref().ok_or("USB/IP server unavailable")?.port;
                    Attach::new(port, export.bus).and_then(|request| (self.attach)(request))?;
                }
                let ring = state.rings.iter().find(|(id, _)| *id == spec.id).map(|(_, r)| r.clone());
                return Ok(Reply { ring, created: false, ..Default::default() });
            }
            drop(current);
            remove(state, &spec.id)?;
        }
        if state.server.is_none() {
            state.server = Some(
                Server::start().map_err(|e| format!("Could not start the USB/IP server: {e}"))?,
            );
        }
        let server = state.server.as_ref().ok_or("USB/IP server unavailable")?;
        let bus = {
            let exports = server.exports.lock().map_err(|_| "devices unavailable")?;
            (1..=MAX_EXPORTS)
                .find(|bus| exports.iter().all(|e| e.bus != *bus))
                .ok_or("The USB/IP controller has no available ports")?
        };
        // a fresh name each time, the engine may still map the ring of a removed device
        state.generation += 1;
        let ring = format!("{}{}-{}", self.prefix, spec.id, state.generation);
        let pcm = Pcm::create_section(&ring, self.owner.as_deref())
            .map_err(|e| format!("Could not create the device ring: {e}"))?;
        self.name(&spec);
        let id = spec.id.clone();
        let export = Arc::new(Export::with_pcm(bus, spec, Arc::new(pcm)));
        server.exports.lock().map_err(|_| "devices unavailable")?.push(export);
        let port = server.port;
        state.rings.push((id.clone(), ring.clone()));
        if let Err(error) = Attach::new(port, bus).and_then(|request| (self.attach)(request)) {
            let _ = remove(state, &id);
            return Err(error);
        }
        Ok(Reply { ring: Some(ring), created: true, ..Default::default() })
    }

    /// once a second from the service. notices a dead engine, relaunches it, and drops the
    /// devices once no engine came back within ORPHAN_GRACE
    pub(crate) fn watch(&self, now: Instant) {
        let Ok(mut state) = self.state.lock() else { return };
        if state.engine.as_ref().is_some_and(|engine| exited(&engine.process)) {
            state.engine = None;
            state.orphaned = Some(now);
        }
        let Some(since) = state.orphaned else { return };
        if now.duration_since(since) >= ORPHAN_GRACE {
            for id in list(&state).into_iter().map(|spec| spec.id) {
                let _ = remove(&mut state, &id);
            }
            state.orphaned = None;
            return;
        }
        state.launches.retain(|at| now.duration_since(*at) < LAUNCH_WINDOW);
        let tried = state.launches.last().is_some_and(|at| *at >= since);
        if !tried && now.duration_since(since) >= LAUNCH_DELAY && state.launches.len() < LAUNCHES {
            state.launches.push(now);
            drop(state);
            let _ = (self.launch)();
        }
    }

    pub(crate) fn has_engine(&self) -> bool {
        self.state.lock().is_ok_and(|state| state.engine.is_some())
    }

    #[cfg(test)]
    fn engine_pid(&self) -> Option<u32> {
        self.state.lock().ok()?.engine.as_ref().map(|engine| engine.pid)
    }
}

fn find(state: &State, id: &str) -> Option<Arc<Export>> {
    let exports = state.server.as_ref()?.exports.lock().ok()?;
    exports.iter().find(|e| e.spec.lock().is_ok_and(|spec| spec.id == id)).cloned()
}

fn list(state: &State) -> Vec<VirtualDeviceSpec> {
    let Some(server) = &state.server else { return Vec::new() };
    let Ok(exports) = server.exports.lock() else { return Vec::new() };
    exports.iter().filter_map(|e| e.spec.lock().ok().map(|spec| spec.clone())).collect()
}

fn remove(state: &mut State, id: &str) -> Result<(), String> {
    state.rings.retain(|(ring_id, _)| ring_id != id);
    let server = state.server.as_ref().ok_or("Virtual device is missing")?;
    let mut exports = server.exports.lock().map_err(|_| "devices unavailable")?;
    let index = exports
        .iter()
        .position(|e| e.spec.lock().is_ok_and(|spec| spec.id == id))
        .ok_or("Virtual device is missing")?;
    exports.remove(index).disconnect();
    Ok(())
}

fn rename(state: &State, id: &str, name: &str) -> Result<(), String> {
    let name = name.trim();
    validate_name(name)?;
    let export = find(state, id).ok_or("Virtual device is missing")?;
    export.spec.lock().map_err(|_| "device unavailable")?.name = name.to_owned();
    Ok(())
}

fn open_process(pid: u32) -> Result<std::os::windows::io::OwnedHandle, String> {
    use std::os::windows::io::FromRawHandle;
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE};
    let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }
        .map_err(|e| e.to_string())?;
    Ok(unsafe { std::os::windows::io::OwnedHandle::from_raw_handle(handle.0) })
}

fn exited(process: &std::os::windows::io::OwnedHandle) -> bool {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::{HANDLE, WAIT_OBJECT_0};
    use windows::Win32::System::Threading::WaitForSingleObject;
    (unsafe { WaitForSingleObject(HANDLE(process.as_raw_handle()), 0) }) == WAIT_OBJECT_0
}

/// the engine side. every call is one short pipe transaction
pub(crate) struct Client {
    send: Box<dyn Fn(&[u8]) -> Result<Vec<u8>, String> + Send>,
    // rings the engine mapped, by device id
    rings: Vec<(String, String)>,
}

impl Client {
    pub(crate) fn new(send: Box<dyn Fn(&[u8]) -> Result<Vec<u8>, String> + Send>) -> Self {
        Self { send, rings: Vec::new() }
    }

    fn call(&self, request: &Request) -> Result<Reply, String> {
        let bytes = (self.send)(&encode(request))?;
        // an older service answers anything it does not know with one byte
        let reply: Reply = decode(&bytes).ok_or("The device service does not host devices")?;
        match reply.error {
            Some(error) => Err(error),
            None => Ok(reply),
        }
    }

    pub(crate) fn hello(&self) -> Result<Vec<VirtualDeviceSpec>, String> {
        Ok(self.call(&Request::Hello { pid: std::process::id() })?.devices)
    }

    pub(crate) fn list(&self) -> Result<Vec<VirtualDeviceSpec>, String> {
        Ok(self.call(&Request::List)?.devices)
    }

    /// the device's ring, made and attached by the service if it was not there yet
    pub(crate) fn ensure(&mut self, spec: VirtualDeviceSpec) -> Result<Arc<Pcm>, String> {
        let id = spec.id.clone();
        let reply = self.call(&Request::Ensure { spec })?;
        let ring = reply.ring.ok_or("The device service sent no ring")?;
        let pcm = Pcm::open_section(&ring).map_err(|e| format!("Could not map the device ring: {e}"))?;
        self.rings.retain(|(ring_id, _)| *ring_id != id);
        self.rings.push((id, ring));
        Ok(Arc::new(pcm))
    }

    pub(crate) fn remove(&mut self, id: &str) -> Result<(), String> {
        self.call(&Request::Remove { id: id.into() })?;
        self.rings.retain(|(ring_id, _)| ring_id != id);
        Ok(())
    }

    pub(crate) fn rename(&self, id: &str, name: &str) -> Result<(), String> {
        self.call(&Request::Rename { id: id.into(), name: name.into() }).map(|_| ())
    }

    pub(crate) fn release(&mut self) -> Result<(), String> {
        self.rings.clear();
        self.call(&Request::Release).map(|_| ())
    }
}

/// sum of lateness over rings, for the health log
pub fn lateness<'a>(rings: impl IntoIterator<Item = &'a Pcm>) -> (u64, u64) {
    rings.into_iter().fold((0, 0), |(late, max), pcm| {
        let (count, worst) = pcm.lateness();
        (late + u64::from(count), max.max(u64::from(worst)))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vdev::VirtualDirection;
    use std::sync::atomic::{AtomicUsize, Ordering};

    pub(crate) fn spec(id: &str, channels: u16) -> VirtualDeviceSpec {
        VirtualDeviceSpec {
            id: id.into(),
            name: "Test".into(),
            direction: VirtualDirection::Input,
            sample_rate: 48_000,
            channels,
        }
    }

    #[test]
    fn a_ring_in_a_section_is_the_same_ring_for_both_sides() {
        let name = format!(r"Local\SetsuMixTest-{}-ring", std::process::id());
        let service = Pcm::create_section(&name, None).unwrap();
        let engine = Pcm::open_section(&name).unwrap();
        assert!(Pcm::create_section(&name, None).is_err(), "a taken name must not be adopted");
        let mut cursor = engine.cursor();
        service.push_frames([[1, -1], [2, -2]]);
        assert_eq!(engine.pop(&mut cursor), Some([1, -1]));
        assert_eq!(engine.pop(&mut cursor), Some([2, -2]));
        assert_eq!(engine.pop(&mut cursor), None);
        drop(service);
        // the engine keeps a mapped ring alive after the service let go of it
        engine.push([3, 3]);
        assert_eq!(engine.pop(&mut cursor), Some([3, 3]));
    }

    #[test]
    fn hello_must_come_from_the_pipe_client() {
        let host = Host::new("unused".into(), None, Box::new(|_| Ok(())), Box::new(|| Ok(())));
        let reply = host.handle(Request::Hello { pid: std::process::id() }, 4);
        assert!(reply.error.is_some());
        assert_eq!(host.engine_pid(), None);
    }

    #[test]
    fn a_dead_engine_is_relaunched_and_its_devices_drop_only_after_the_grace() {
        let launches = Arc::new(AtomicUsize::new(0));
        let counted = launches.clone();
        let host = Host::new(
            format!(r"Local\SetsuMixTest-{}-watch-", std::process::id()),
            None,
            Box::new(|_| Ok(())),
            Box::new(move || {
                counted.fetch_add(1, Ordering::Relaxed);
                Ok(())
            }),
        );
        let reply = host.handle(Request::Ensure { spec: spec("2a5e0147-f90f-4bb3-96f8-34f299603f4f", 2) }, 0);
        assert!(reply.created, "{:?}", reply.error);
        let mut engine = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "ping -n 30 127.0.0.1 >nul"])
            .spawn()
            .unwrap();
        let pid = engine.id();
        assert!(host.handle(Request::Hello { pid }, pid).error.is_none());
        let start = Instant::now();
        host.watch(start);
        assert_eq!(launches.load(Ordering::Relaxed), 0, "a live engine is left alone");
        engine.kill().unwrap();
        engine.wait().unwrap();
        host.watch(start);
        assert_eq!(host.engine_pid(), None);
        assert_eq!(launches.load(Ordering::Relaxed), 0, "waits a moment before relaunching");
        host.watch(start + LAUNCH_DELAY);
        host.watch(start + LAUNCH_DELAY + Duration::from_secs(1));
        assert_eq!(launches.load(Ordering::Relaxed), 1, "one launch per death");
        assert_eq!(host.handle(Request::List, 0).devices.len(), 1, "devices stay during the grace");
        host.watch(start + ORPHAN_GRACE);
        assert!(host.handle(Request::List, 0).devices.is_empty(), "no engine came back, devices go");
    }

    #[test]
    fn relaunches_are_capped_per_window() {
        let launches = Arc::new(AtomicUsize::new(0));
        let counted = launches.clone();
        let host = Host::new("unused".into(), None, Box::new(|_| Ok(())), Box::new(move || {
            counted.fetch_add(1, Ordering::Relaxed);
            Ok(())
        }));
        let start = Instant::now();
        for round in 0..5u64 {
            let mut engine = std::process::Command::new("cmd.exe").args(["/d", "/c", "exit 0"]).spawn().unwrap();
            let pid = engine.id();
            // the hello has to land while the process is still there
            let _ = host.handle(Request::Hello { pid }, pid);
            engine.wait().unwrap();
            let at = start + Duration::from_secs(10 * round);
            host.watch(at);
            host.watch(at + LAUNCH_DELAY);
        }
        assert_eq!(launches.load(Ordering::Relaxed), LAUNCHES);
    }
}
