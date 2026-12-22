use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;

use openwave::vdev::{UsbipVirtualBackend, VirtualBackend, VirtualDeviceSpec, VirtualDirection};

use crate::driver_mix::Bus;
use crate::usbip_installer::{self, SetupOutcome};
use crate::vdev_failsafe::EndpointSelection;
use crate::vdev_mixer::{Config, Endpoint, Graph};

pub(crate) struct Request {
    pub config: Config,
    pub restore_default: bool,
    // playback and capture device names to hold as the windows defaults
    pub lock: [Option<String>; 2],
}

pub(crate) enum Response {
    Active(Graph),
    RestartRequired(Config, Option<String>),
}

enum ApplyError {
    Attach(String),
    Other(String),
}

impl From<String> for ApplyError {
    fn from(error: String) -> Self {
        Self::Other(error)
    }
}

pub(crate) struct Controller {
    send: Option<Sender<Request>>,
    pub read: Receiver<Result<Response, String>>,
    thread: Option<thread::JoinHandle<()>>,
    stopping: Arc<AtomicBool>,
}

impl Controller {
    pub fn start(wake: impl Fn() + Send + 'static) -> std::io::Result<Self> {
        let (send, requests) = mpsc::channel::<Request>();
        let (replies, read) = mpsc::channel();
        let stopping = Arc::new(AtomicBool::new(false));
        let worker_stopping = stopping.clone();
        let thread =
            thread::Builder::new().name("openwave-virtual-devices".into()).spawn(move || {
                if let Err(error) = wasapi::initialize_mta().ok() {
                    let _ = replies.send(Err(error.to_string()));
                    wake();
                    return;
                }
                {
                    let mut backend = None;
                    let mut defaults = None;
                    let mut lock = None;
                    let mut pcm = Vec::new();
                    for request in requests {
                        if let Some(defaults) = &mut defaults {
                            crate::vdev_failsafe::SessionDefaults::set_restore(
                                defaults,
                                request.restore_default,
                            );
                        }
                        let result = (|| {
                            let config = request.config;
                            config.validate()?;
                            if config.devices.is_empty() && backend.is_none() {
                                return Ok(Response::Active(Graph {
                                    config,
                                    pcm: Vec::new(),
                                    effects: Default::default(),
                                    channel_mix: Default::default(),
                                }));
                            }
                            let mut restart_requested = false;
                            if backend.is_none() {
                                match usbip_installer::ensure_installed(&worker_stopping)? {
                                    SetupOutcome::Ready { restart_requested: requested } => {
                                        restart_requested = requested
                                    }
                                    SetupOutcome::RestartRequired => {
                                        return Ok(Response::RestartRequired(config, None));
                                    }
                                }
                                let started = UsbipVirtualBackend::start(
                                    crate::wave_endpoints::rename_virtual_endpoint,
                                )?;
                                let sentinel = crate::config::config_path()
                                    .ok_or("App data folder unavailable")?
                                    .with_file_name("active_session.json");
                                // devices the service kept through a restart are meant to be the
                                // defaults, only a crash without hosting leaves a stale default
                                defaults = Some(
                                    crate::vdev_failsafe::SessionDefaults::begin(
                                        sentinel,
                                        request.restore_default,
                                        !started.hosted(),
                                    )
                                    .map_err(|error| error.to_string())?,
                                );
                                backend = Some(started);
                            }
                            let started = backend
                                .as_mut()
                                .ok_or("Virtual audio device backend unavailable")?;
                            drop(lock.take());
                            match apply(started, &mut pcm, &config) {
                                Ok(()) => {}
                                Err(ApplyError::Attach(error)) if restart_requested => {
                                    drop(defaults.take());
                                    drop(backend.take());
                                    return Ok(Response::RestartRequired(config, Some(error)));
                                }
                                Err(ApplyError::Attach(error) | ApplyError::Other(error)) => {
                                    return Err(error);
                                }
                            }
                            if request.restore_default {
                                lock = crate::vdev_failsafe::DefaultLock::start(
                                    &config,
                                    request.lock.clone(),
                                );
                            }
                            Ok(Response::Active(Graph {
                                config,
                                pcm: pcm.clone(),
                                effects: Default::default(),
                                channel_mix: Default::default(),
                            }))
                        })();
                        if replies.send(result).is_err() {
                            break;
                        }
                        wake();
                    }
                    drop(lock);
                    drop(defaults);
                    drop(backend);
                }
                unsafe { wasapi::deinitialize() };
            })?;
        Ok(Self { send: Some(send), read, thread: Some(thread), stopping })
    }

    pub fn send(&self, request: Request) -> Result<(), String> {
        self.send
            .as_ref()
            .ok_or("Virtual device worker stopped")?
            .send(request)
            .map_err(|_| "Virtual device worker stopped".into())
    }
}

impl Drop for Controller {
    fn drop(&mut self) {
        self.stopping.store(true, Ordering::Release);
        self.send.take();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

#[test]
fn each_virtual_device_reply_is_ready_when_the_ui_is_notified() {
    let (wake, notifications) = mpsc::channel();
    let controller = Controller::start(move || {
        let _ = wake.send(());
    })
    .unwrap();
    for setup_finished in [false, true, false] {
        controller
            .send(Request {
                config: Config { setup_finished, ..Default::default() },
                restore_default: false,
                lock: [None, None],
            })
            .unwrap();
        notifications.recv_timeout(std::time::Duration::from_secs(2)).unwrap();
        let Response::Active(graph) = controller.read.try_recv().unwrap().unwrap() else {
            panic!("empty configuration requested a restart");
        };
        assert_eq!(graph.config.setup_finished, setup_finished);
        assert!(notifications.try_recv().is_err());
    }
}

fn apply(
    backend: &mut UsbipVirtualBackend,
    pcm: &mut Vec<(String, std::sync::Arc<openwave::vdev::Pcm>)>,
    config: &Config,
) -> Result<(), ApplyError> {
    let previous = backend.list_devices();
    let mut created = Vec::<(String, std::sync::Arc<openwave::vdev::Pcm>)>::new();
    let mut reopened = Vec::<(String, std::sync::Arc<openwave::vdev::Pcm>)>::new();
    let mut renamed = Vec::<&VirtualDeviceSpec>::new();
    let change = (|| {
        // attach everything first and wait for the endpoints after. windows takes ~1.2 s to
        // bring up each endpoint, one after the other that was 15 s for eleven devices
        let mut selections: [Option<EndpointSelection>; 2] = [None, None];
        let mut waiting = Vec::new();
        for endpoint in &config.devices {
            let spec = &endpoint.spec;
            if let Some(old) = previous.iter().find(|old| old.id == spec.id) {
                if old.direction != spec.direction
                    || old.sample_rate != spec.sample_rate
                    || old.channels != spec.channels
                {
                    return Err(ApplyError::Other(
                        "An existing virtual device has a different audio format or direction"
                            .into(),
                    ));
                }
                if !pcm.iter().any(|(id, _)| *id == spec.id) {
                    // the service kept this device through an engine restart, only map its ring
                    let ring = backend.create_device(spec.clone()).map_err(ApplyError::Attach)?;
                    reopened.push((spec.id.clone(), ring));
                }
                if old.name != spec.name {
                    backend.rename_device(&spec.id, &spec.name)?;
                    renamed.push(old);
                }
            } else {
                let (direction, slot) = match spec.direction {
                    VirtualDirection::Input => (wasapi::Direction::Render, 0),
                    VirtualDirection::Output => (wasapi::Direction::Capture, 1),
                };
                // before the first attach of that direction, windows may switch to a new device
                if selections[slot].is_none() {
                    selections[slot] = Some(EndpointSelection::snapshot(direction)?);
                }
                let pcm = backend.create_device(spec.clone()).map_err(ApplyError::Attach)?;
                created.push((spec.id.clone(), pcm));
                waiting.push((spec, direction, slot));
            }
        }
        for (spec, direction, slot) in waiting {
            let attached =
                crate::wave_endpoints::wait_virtual_endpoint(spec).map_err(ApplyError::Attach)?;
            if let Some(selection) = &selections[slot] {
                selection.restore_if_replaced_by(&attached)?;
            }
            if direction == wasapi::Direction::Capture
                && let Err(error) = crate::wave_endpoints::disable_effects(&attached)
            {
                eprintln!("{}: effects stay on ({error})", spec.name);
            }
        }
        Ok(())
    })();
    if let Err(error) = change {
        for (id, _) in &created {
            let _ = backend.remove_device(id);
        }
        for original in renamed {
            let _ = backend.rename_device(&original.id, &original.name);
        }
        return Err(error);
    }
    for spec in previous {
        if !config.devices.iter().any(|endpoint| endpoint.spec.id == spec.id) {
            backend.remove_device(&spec.id)?;
            pcm.retain(|(id, _)| id != &spec.id);
        }
    }
    pcm.extend(reopened);
    pcm.extend(created);
    brand_labels(config.devices.iter().map(|endpoint| endpoint.spec.clone()).collect());
    Ok(())
}

// every device, also the ones the service kept: after a service restart those come back under
// windows' old "(OpenWave)" name and no attach above sees them. off the apply path, an endpoint can
// still be coming up
fn brand_labels(specs: Vec<VirtualDeviceSpec>) {
    std::thread::spawn(move || {
        if wasapi::initialize_mta().is_err() {
            return;
        }
        for spec in specs {
            let result = crate::wave_endpoints::wait_virtual_endpoint(&spec)
                .and_then(|device| crate::wave_endpoints::brand_label(&device, &spec.name));
            if let Err(error) = result {
                eprintln!("{}: label stays ({error})", spec.name);
            }
        }
    });
}

pub(crate) fn new_endpoint(
    name: &str,
    direction: VirtualDirection,
    bus: Option<Bus>,
) -> Result<Endpoint, String> {
    let id = unsafe { windows::Win32::System::Com::CoCreateGuid() }
        .map_err(|error| error.to_string())?;
    Ok(Endpoint {
        spec: VirtualDeviceSpec {
            id: format!("{id:?}").trim_matches(['{', '}']).to_ascii_lowercase(),
            name: name.trim().into(),
            direction,
            sample_rate: crate::audio::SAMPLE_RATE as u32,
            channels: 2,
        },
        bus,
        master: (direction == VirtualDirection::Output && bus.is_none())
            .then(|| crate::level::Level::new(1.0)),
        playback: None,
    })
}

pub(crate) fn add_preset(config: &mut Config, preset: i32) -> Result<(), String> {
    let (inputs, outputs): (&[&str], &[Bus]) = match preset {
        0 => (&["System", "Game", "Voice Chat", "Music", "Browser"], &Bus::ALL),
        1 => (&["System", "Game"], &[Bus::Stream]),
        2 => (&[], &[]),
        _ => return Err("Unknown virtual device preset".into()),
    };
    for name in inputs {
        config.devices.push(new_endpoint(name, VirtualDirection::Input, None)?);
    }
    for &bus in outputs {
        config.devices.push(new_endpoint(bus.name(), VirtualDirection::Output, Some(bus))?);
    }
    config.setup_finished = true;
    Ok(())
}
