use std::path::PathBuf;

use wasapi::{Device, DeviceEnumerator, DeviceState, Direction, Role};

const ROLES: [Role; 3] = [Role::Console, Role::Multimedia, Role::Communications];
type Defaults = [Option<String>; 3];

pub(crate) struct EndpointSelection {
    enumerator: DeviceEnumerator,
    saved: Defaults,
    direction: Direction,
}

impl EndpointSelection {
    pub(crate) fn snapshot(direction: Direction) -> Result<Self, String> {
        let enumerator = DeviceEnumerator::new().map_err(|error| error.to_string())?;
        let saved = std::array::from_fn(|index| {
            enumerator
                .get_default_device_for_role(direction, ROLES[index])
                .ok()
                .and_then(|device| device.get_id().ok())
        });
        Ok(Self { enumerator, saved, direction })
    }

    pub(crate) fn restore_if_replaced_by(&self, attached: &Device) -> Result<(), String> {
        let attached_id = attached.get_id().map_err(|error| error.to_string())?;
        if restore_defaults(&self.enumerator, self.direction, &self.saved, |device| {
            device.get_id().is_ok_and(|id| id == attached_id)
        }) {
            Ok(())
        } else {
            Err("Could not restore the previous Windows audio device".into())
        }
    }
}

pub(crate) fn make_default(device: &Device, direction: Direction) {
    let (Ok(id), Ok(enumerator)) = (device.get_id(), DeviceEnumerator::new()) else { return };
    for role in ROLES {
        let current = enumerator.get_default_device_for_role(direction, role);
        if current.and_then(|device| device.get_id()).is_ok_and(|current| current == id) {
            continue;
        }
        if let Err(error) = crate::wave_endpoints::set_default_endpoint(&id, role) {
            eprintln!("{error}");
        }
    }
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
struct SavedRoles {
    render: Defaults,
    capture: Defaults,
}

fn decode_roles(bytes: &[u8]) -> Option<SavedRoles> {
    serde_json::from_slice(bytes).ok().or_else(|| {
        // Earlier sessions recorded playback roles only.
        serde_json::from_slice(bytes).ok().map(|render| SavedRoles { render, ..Default::default() })
    })
}

pub(crate) struct SessionDefaults {
    physical: SavedRoles,
    sentinel: PathBuf,
    restore: bool,
}

impl SessionDefaults {
    pub(crate) fn set_restore(&mut self, restore: bool) {
        self.restore = restore;
    }

    pub(crate) fn restore_now(&self) -> bool {
        !self.restore
            || DeviceEnumerator::new()
                .is_ok_and(|enumerator| restore_non_openwave_defaults(&enumerator, &self.physical))
    }

    pub(crate) fn begin(
        sentinel: PathBuf,
        restore: bool,
        recover: bool,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let enumerator = DeviceEnumerator::new()?;
        let previous: SavedRoles = std::fs::read(&sentinel)
            .ok()
            .and_then(|bytes| decode_roles(&bytes))
            .unwrap_or_default();
        if restore && recover {
            restore_non_openwave_defaults(&enumerator, &previous);
        }
        let snapshot = |direction, previous: &Defaults| {
            std::array::from_fn(|index| {
                enumerator
                    .get_default_device_for_role(direction, ROLES[index])
                    .ok()
                    .filter(|device| crate::wave_endpoints::virtual_serial(device).is_none())
                    .and_then(|device| device.get_id().ok())
                    .or_else(|| previous[index].clone())
            })
        };
        let physical = SavedRoles {
            render: snapshot(Direction::Render, &previous.render),
            capture: snapshot(Direction::Capture, &previous.capture),
        };
        if let Some(parent) = sentinel.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut temporary = tempfile::NamedTempFile::new_in(
            sentinel.parent().ok_or("Session directory unavailable")?,
        )?;
        serde_json::to_writer(&mut temporary, &physical)?;
        temporary.persist(&sentinel)?;
        Ok(Self { physical, sentinel, restore })
    }
}

impl Drop for SessionDefaults {
    fn drop(&mut self) {
        if self.restore_now() {
            let _ = std::fs::remove_file(&self.sentinel);
        }
    }
}

/// defaults: what windows uses right now, id is the device's own id when it is one of ours
pub(crate) fn now() -> serde_json::Value {
    let _ = wasapi::initialize_mta().ok();
    let read = |direction| {
        let device = DeviceEnumerator::new().ok()?.get_default_device(direction).ok()?;
        let id = crate::wave_endpoints::virtual_serial(&device);
        Some(serde_json::json!({ "name": device.get_friendlyname().ok()?, "id": id }))
    };
    serde_json::json!({ "ok": true, "speaker": read(Direction::Render), "mic": read(Direction::Capture) })
}

/// what windows plays on when it is not us, now or before this session
pub(crate) fn old_speaker() -> Option<Device> {
    let _ = wasapi::initialize_mta().ok();
    let enumerator = DeviceEnumerator::new().ok()?;
    let now = enumerator.get_default_device(Direction::Render).ok();
    now.filter(|device| crate::wave_endpoints::virtual_serial(device).is_none()).or_else(|| {
        let saved = std::fs::read(crate::config::config_path()?.with_file_name("active_session.json"));
        enumerator.get_device(decode_roles(&saved.ok()?)?.render[1].as_deref()?).ok()
    })
}

fn restore_non_openwave_defaults(enumerator: &DeviceEnumerator, saved: &SavedRoles) -> bool {
    let owned = |device: &Device| crate::wave_endpoints::virtual_serial(device).is_some();
    let render = restore_defaults(enumerator, Direction::Render, &saved.render, owned);
    let capture = restore_defaults(enumerator, Direction::Capture, &saved.capture, owned);
    render && capture
}

fn restore_defaults(
    enumerator: &DeviceEnumerator,
    direction: Direction,
    saved: &Defaults,
    replaced_by: impl Fn(&Device) -> bool,
) -> bool {
    let mut restored = true;
    for (role, saved) in ROLES.into_iter().zip(saved) {
        let Some(id) = saved else { continue };
        if enumerator.get_default_device_for_role(direction, role).is_ok_and(|device| {
            replaced_by(&device) && device.get_id().is_ok_and(|current| current != *id)
        }) && enumerator
            .get_device(id)
            .is_ok_and(|device| matches!(device.get_state(), Ok(DeviceState::Active)))
        {
            restored &= crate::wave_endpoints::set_default_endpoint(id, role).is_ok();
        }
    }
    restored
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn migrate_playback_only_session_and_preserve_distinct_roles() {
        let mut state = decode_roles(br#"["a",null,"b"]"#).unwrap();
        assert_eq!(state.capture, [None, None, None]);
        state.capture[1] = Some("mic".into());
        let reload = decode_roles(&serde_json::to_vec(&state).unwrap()).unwrap();
        assert_eq!(reload.render, state.render);
        assert_eq!(reload.capture, state.capture);
    }
}

// The device controller owns this observer. Stop it before restoring session defaults.
pub(crate) struct DefaultLock {
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    wake: std::sync::mpsc::SyncSender<()>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Drop for DefaultLock {
    fn drop(&mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::Release);
        let _ = self.wake.try_send(());
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

#[derive(Default)]
struct ConflictGuard {
    first: Option<std::time::Instant>,
    attempts: usize,
}

impl ConflictGuard {
    fn allow(&mut self, now: std::time::Instant) -> bool {
        if self.first.is_none_or(|t| now.duration_since(t).as_secs() >= 10) {
            self.first = Some(now);
            self.attempts = 0;
        }
        self.attempts += 1;
        self.attempts <= 3
    }
}

impl DefaultLock {
    /// keep: take them back whenever something changes them, else set them once now
    pub fn start(
        config: &crate::vdev_mixer::Config,
        names: [Option<String>; 2],
        keep: bool,
    ) -> Option<Self> {
        use openwave::vdev::VirtualDirection;
        use std::sync::atomic::{AtomicBool, Ordering};
        let mut targets = Vec::new();
        for ((key, kind, flow), saved) in [
            ("OW_LOCK_PLAYBACK", VirtualDirection::Input, Direction::Render),
            ("OW_LOCK_CAPTURE", VirtualDirection::Output, Direction::Capture),
        ]
        .into_iter()
        .zip(names)
        {
            let Some(name) = std::env::var(key).ok().or(saved) else { continue };
            let mut matching =
                config.devices.iter().filter(|d| d.spec.direction == kind && d.spec.name == name);
            let Some(d) = matching.next() else { continue };
            if matching.next().is_none() && !name.is_empty() {
                targets.push((flow, d.spec.clone(), ConflictGuard::default()));
            }
        }
        if targets.is_empty() {
            return None;
        }
        let (wake, rx) = std::sync::mpsc::sync_channel(1);
        let stop = std::sync::Arc::new(AtomicBool::new(false));
        let stopping = stop.clone();
        let changed = wake.clone();
        let thread = std::thread::Builder::new()
            .name("audio-defaults".into())
            .spawn(move || {
                if wasapi::initialize_mta().is_err() {
                    return;
                }
                let run = || -> Result<(), String> {
                    let enumerator = DeviceEnumerator::new().map_err(|e| e.to_string())?;
                    let mut events = wasapi::DeviceEventCallbacks::new();
                    let devices = changed.clone();
                    events.set_device_state_callback(move |_, _| {
                        let _ = devices.try_send(());
                    });
                    events.set_default_device_callback(move |_, _, _| {
                        let _ = changed.try_send(());
                    });
                    let _registration = enumerator
                        .register_notification_callback(events)
                        .map_err(|e| e.to_string())?;
                    loop {
                        let mut fought = false;
                        for (flow, spec, guard) in &mut targets {
                            if stopping.load(Ordering::Acquire) {
                                return Ok(());
                            }
                            let Ok(device) =
                                crate::wave_endpoints::virtual_endpoint(&enumerator, spec)
                            else {
                                continue;
                            };
                            if !matches!(device.get_state(), Ok(DeviceState::Active)) {
                                continue;
                            }
                            let Ok(id) = device.get_id() else { continue };
                            let mut attempted = false;
                            for role in ROLES {
                                let current = enumerator
                                    .get_default_device_for_role(*flow, role)
                                    .ok()
                                    .and_then(|d| d.get_id().ok());
                                if current.as_ref() == Some(&id) {
                                    continue;
                                }
                                if !attempted && !guard.allow(std::time::Instant::now()) {
                                    eprintln!(
                                        "Default device conflict on {}, backing off",
                                        spec.name
                                    );
                                    fought = true;
                                    break;
                                }
                                attempted = true;
                                if let Err(e) =
                                    crate::wave_endpoints::set_default_endpoint(&id, role)
                                {
                                    eprintln!("{e}");
                                }
                            }
                        }
                        if !keep {
                            break;
                        }
                        // whoever fights over it often stops after a moment, and then no event
                        // comes anymore
                        if fought {
                            let _ = rx.recv_timeout(std::time::Duration::from_secs(12));
                        } else if rx.recv().is_err() {
                            break;
                        }
                    }
                    Ok(())
                };
                if let Err(e) = run() {
                    eprintln!("Default device observer: {e}");
                }
                unsafe { wasapi::deinitialize() };
            })
            .ok()?;
        Some(Self { stop, wake, thread: Some(thread) })
    }
}

#[test]
fn default_conflict_guard_bounds_competing_writers() {
    let mut guard = ConflictGuard::default();
    let t = std::time::Instant::now();
    for _ in 0..3 {
        assert!(guard.allow(t));
    }
    assert!(!guard.allow(t));
    assert!(guard.allow(t + std::time::Duration::from_secs(10)));
}
