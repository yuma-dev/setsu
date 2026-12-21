use std::cell::RefCell;
use std::rc::Rc;

use openwave::vdev::VirtualDirection;
use slint::{ComponentHandle, Model, ModelRc, VecModel};

use super::{
    MainWindow, Mixer, MixerState, Page, SettingsState, Ui, VirtualDeviceRow, VirtualRouteRow,
};
use crate::driver_mix::{Bus, CHANNELS};
use crate::level::Level;
use crate::vdev_controller::{Controller, Request, Response, add_preset, new_endpoint};
use crate::vdev_mixer::{Config, Route};

#[path = "service_setup.rs"]
mod service_setup;

fn busy(state: &SettingsState<'_>) -> bool {
    state.get_virtual_busy() || state.get_elgato_install_busy() || state.get_virtual_service_busy()
}

pub(super) fn service_installed() -> bool {
    service_setup::product().is_some_and(|product| product.installed)
}

pub(super) fn wire(window: &MainWindow, mixer: &Rc<RefCell<Mixer>>, first_run: bool) {
    let settings = window.global::<SettingsState>();
    wire_service(window);
    {
        let (window, mixer) = (window.as_weak(), mixer.clone());
        settings.on_skip_virtual_setup(move || {
            let Some(window) = window.upgrade() else {
                return;
            };
            let settings = window.global::<SettingsState>();
            if settings.get_virtual_busy() || settings.get_elgato_install_busy() {
                return;
            }
            mixer.borrow_mut().persist_config();
            window.global::<Ui>().set_page(Page::Mixer);
        });
    }
    if first_run && !mixer.borrow().config.virtual_mixer.setup_finished {
        window.global::<Ui>().set_page(Page::Welcome);
    }
    let weak = window.as_weak();
    let controller = match Controller::start(move || {
        let _ = weak.upgrade_in_event_loop(|window| {
            window.global::<SettingsState>().invoke_sync_virtual_devices();
        });
    }) {
        Ok(controller) => Rc::new(controller),
        Err(error) => {
            settings.set_virtual_status(error.to_string().into());
            return;
        }
    };
    sync(window, &mixer.borrow());
    let requested = Rc::new(RefCell::new(None::<(Config, bool)>));
    let baseline = Rc::new(RefCell::new(None::<Config>));
    let apply = Rc::new({
        let window = window.as_weak();
        let mixer = mixer.clone();
        let controller = controller.clone();
        let requested = requested.clone();
        let baseline = baseline.clone();
        move |config: Config| {
            let Some(window) = window.upgrade() else {
                return;
            };
            let state = window.global::<SettingsState>();
            if busy(&state) {
                return;
            }
            let current = mixer.borrow();
            let restore_default = current.config.restore_virtual_default;
            let lock = [current.config.lock_playback.clone(), current.config.lock_capture.clone()];
            match controller.send(Request { config: config.clone(), restore_default, lock }) {
                Ok(()) => {
                    *baseline.borrow_mut() = Some(current.config.virtual_mixer.clone());
                    *requested.borrow_mut() = Some((config, restore_default));
                    state.set_virtual_busy(true);
                    state.set_virtual_status("Preparing virtual devices…".into());
                }
                Err(error) => state.set_virtual_status(error.into()),
            }
        }
    });
    {
        let (window, mixer, apply) = (window.as_weak(), mixer.clone(), apply.clone());
        settings.on_virtual_preset(move |preset| {
            let mut config = mixer.borrow().config.virtual_mixer.clone();
            if config.setup_finished {
                return;
            }
            match add_preset(&mut config, preset) {
                Ok(()) => apply(config),
                Err(error) => show_error(&window, error),
            }
        });
    }
    {
        let (window, mixer, apply) = (window.as_weak(), mixer.clone(), apply.clone());
        settings.on_virtual_add(move |target, name| {
            let (direction, bus) = match target {
                0 => (VirtualDirection::Input, None),
                1 => (VirtualDirection::Output, Some(Bus::Monitor)),
                2 => (VirtualDirection::Output, Some(Bus::Stream)),
                3 if mixer.borrow().config.virtual_mixer.custom_outputs().count() < 3 => {
                    (VirtualDirection::Output, None)
                }
                _ => return,
            };
            let mut config = mixer.borrow().config.virtual_mixer.clone();
            match new_endpoint(name.as_str(), direction, bus) {
                Ok(endpoint) => {
                    config.devices.push(endpoint);
                    config.setup_finished = true;
                    apply(config);
                }
                Err(error) => show_error(&window, error),
            }
        });
    }
    {
        let (mixer, apply) = (mixer.clone(), apply.clone());
        settings.on_virtual_edit(move |id, action, name| {
            let mut config = mixer.borrow().config.virtual_mixer.clone();
            let Some(index) =
                config.devices.iter().position(|device| device.spec.id == id.as_str())
            else {
                return;
            };
            match action {
                0 => config.devices[index].spec.name = name.trim().into(),
                1 if index > 0 => config.devices.swap(index, index - 1),
                2 if index + 1 < config.devices.len() => config.devices.swap(index, index + 1),
                3 => {
                    config.devices.remove(index);
                    config
                        .routes
                        .retain(|route| route.input != id.as_str() && route.output != id.as_str());
                }
                _ => return,
            }
            apply(config);
        });
    }
    {
        let (window, mixer) = (window.as_weak(), mixer.clone());
        settings.on_virtual_select_output(move |index| {
            let Some(window) = window.upgrade() else {
                return;
            };
            select_output(&window.global::<SettingsState>(), &mixer.borrow(), index);
        });
    }
    {
        let (window, mixer, apply) = (window.as_weak(), mixer.clone(), apply.clone());
        let requested = requested.clone();
        settings.on_virtual_set_route(move |input, gain| {
            let Some(window) = window.upgrade() else {
                return;
            };
            let state = window.global::<SettingsState>();
            if busy(&state) {
                return;
            }
            let Some(percent) = gain.trim().parse::<u8>().ok().filter(|v| *v <= 100) else {
                state.set_virtual_status("Enter a volume from 0 to 100%.".into());
                return;
            };
            let index = state.get_virtual_output_index() as usize;
            let mut current = mixer.borrow_mut();
            let m = &mut *current;
            let config = &m.config.virtual_mixer;
            let Some(output) = outputs(config).nth(index).map(|row| row.spec.id.clone()) else {
                return;
            };
            let route = Route {
                input: input.to_string(),
                output,
                level: Level::new(f32::from(percent) / 100.0),
            };
            if let Some((last, restore)) = requested.borrow_mut().as_mut()
                && last == config
                && *restore == m.config.restore_virtual_default
                && let Some(graph) = &mut m.virtual_graph
                && graph.config == *config
                && graph.pcm.iter().any(|(id, _)| *id == route.output)
                && m.controls.send(crate::audio::Control::VirtualRoute(route.clone())).is_ok()
            {
                last.set_route(route.clone());
                graph.config.set_route(route.clone());
                m.config.virtual_mixer.set_route(route);
                m.persist_config();
                drop(current);
                let rows = state.get_virtual_routes();
                if let Some((i, mut row)) = rows.iter().enumerate().find(|(_, row)| row.id == input)
                {
                    row.gain = percent.into();
                    rows.set_row_data(i, row);
                }
                state.set_virtual_status("".into());
                return;
            }
            let mut next = config.clone();
            next.set_route(route);
            drop(current);
            apply(next);
        });
    }
    {
        let (window, mixer) = (window.as_weak(), mixer.clone());
        settings.on_virtual_set_restore(move |restore| {
            let Some(window) = window.upgrade() else {
                return;
            };
            let mut mixer = mixer.borrow_mut();
            mixer.config.restore_virtual_default = restore;
            mixer.persist_config();
            drop(mixer);
            let settings = window.global::<SettingsState>();
            settings.set_virtual_restore_default(restore);
            settings.invoke_sync_virtual_devices();
        });
    }
    let window = window.as_weak();
    let mixer = mixer.clone();
    settings.on_sync_virtual_devices(move || {
        let Some(window) = window.upgrade() else {
            return;
        };
        let settings = window.global::<SettingsState>();
        let mut m = mixer.borrow_mut();
        if let Ok(result) = controller.read.try_recv() {
            settings.set_virtual_busy(false);
            let current_request =
                baseline.borrow_mut().take().as_ref() == Some(&m.config.virtual_mixer);
            match result {
                Ok(Response::Active(mut graph)) => {
                    if current_request {
                        m.config.virtual_channel_mix.retain(|id, _| {
                            graph.config.devices.iter().any(|device| &device.spec.id == id)
                        });
                        m.config.virtual_racks.retain(|id, _| {
                            graph.config.devices.iter().any(|d| &d.spec.id == id)
                        });
                        m.virtual_hosts.retain(|id, _| graph.pcm.iter().any(|(key, _)| key == id));
                    } else {
                        graph.restore(&m.config.settings);
                    }
                    graph.effects = m.virtual_hosts.iter()
                        .filter(|(id, _)| graph.pcm.iter().any(|(key, _)| key == *id))
                        .map(|(id, host)| (id.clone(), host.shared.clone()))
                        .collect();
                    graph.channel_mix = m.config.virtual_channel_mix.clone();
                    let _ = m
                        .controls
                        .send(crate::audio::Control::VirtualGraph(graph.clone()));
                    if current_request {
                        m.config.virtual_mixer = graph.config.clone();
                        m.persist_config();
                        let ui = window.global::<Ui>();
                        if graph.config.setup_finished && ui.get_page() == Page::Welcome {
                            ui.set_page(Page::Mixer);
                        }
                    }
                    m.virtual_graph = Some(graph);
                    settings.set_virtual_status("".into());
                    sync(&window, &m);
                }
                Ok(Response::RestartRequired(config, attach_error)) => {
                    if current_request {
                        m.config.virtual_mixer = config;
                        m.persist_config();
                    }
                    let message = "Restart Windows to finish virtual audio setup. Setsu Mix will create your devices after restart.";
                    settings.set_virtual_status(match attach_error {
                        Some(error) => format!("{error}. {message}").into(),
                        None => message.into(),
                    });
                    sync(&window, &m);
                }
                Err(error) => {
                    settings.set_virtual_status(error.into());
                    if current_request {
                        *requested.borrow_mut() = Some((
                            m.config.virtual_mixer.clone(),
                            m.config.restore_virtual_default,
                        ));
                    }
                }
            }
        }
        let desired = (&m.config.virtual_mixer, m.config.restore_virtual_default);
        if !settings.get_virtual_busy()
            && m.virtual_graph.as_ref().is_some_and(|graph| graph.config == *desired.0)
            && let Some((last, restore)) = requested.borrow_mut().as_mut()
            && *restore == desired.1 && *last != *desired.0 && last.same_devices(desired.0) {
            *last = desired.0.clone();
            sync(&window, &m);
        }
        let needs_update = !requested
            .borrow()
            .as_ref()
            .is_some_and(|(config, restore)| (*config == *desired.0) && *restore == desired.1);
        if !settings.get_virtual_busy() && !settings.get_virtual_service_busy() && needs_update {
            let desired = desired.0.clone();
            if requested.borrow().is_none() && desired.devices.is_empty() {
                *requested.borrow_mut() = Some((desired, m.config.restore_virtual_default));
            } else {
                drop(m);
                apply(desired);
            }
        }
    });
    settings.invoke_sync_virtual_devices();
}

fn wire_service(window: &MainWindow) {
    use service_setup::{Change, product};

    let settings = window.global::<SettingsState>();
    let window = window.as_weak();
    settings.on_change_virtual_service(move |install| {
        let Some(win) = window.upgrade() else { return };
        let settings = win.global::<SettingsState>();
        if busy(&settings) {
            return;
        }
        let change = match (install, product()) {
            (true, Some(product)) if !product.installed => Change::AddFeature(product),
            (false, Some(product)) if product.installed => Change::RemoveFeature(product),
            (true, None) => Change::Install,
            (_, product) => {
                settings.set_virtual_service_installed(
                    product.is_some_and(|product| product.installed),
                );
                return;
            }
        };
        let window = window.clone();
        settings.set_virtual_service_busy(true);
        settings.set_virtual_service_status("Preparing service setup…".into());
        let started =
            std::thread::Builder::new().name("openwave-service-setup".into()).spawn(move || {
                let result = change.run();
                let installed = service_installed();
                let _ = window.upgrade_in_event_loop(move |window| {
                    let settings = window.global::<SettingsState>();
                    settings.set_virtual_service_installed(installed);
                    settings.set_virtual_service_busy(false);
                    let status = match result {
                        Ok(()) if install && installed => {
                            "Service installed. Relaunch Setsu Mix from Start.".into()
                        }
                        Ok(()) if !install && !installed => "Service uninstalled.".into(),
                        Ok(()) => "Windows Installer left the service state unchanged.".into(),
                        Err(error) => error,
                    };
                    settings.set_virtual_service_status(status.into());
                    settings.invoke_sync_virtual_devices();
                });
            });
        if let Err(error) = started {
            settings.set_virtual_service_busy(false);
            settings.set_virtual_service_status(error.to_string().into());
        }
    });
}

fn show_error(window: &slint::Weak<MainWindow>, error: String) {
    if let Some(window) = window.upgrade() {
        window.global::<SettingsState>().set_virtual_status(error.into());
    }
}

fn outputs(config: &Config) -> impl Iterator<Item = &crate::vdev_mixer::Endpoint> {
    config.devices.iter().filter(|row| row.spec.direction == VirtualDirection::Output)
}

fn sync(window: &MainWindow, mixer: &Mixer) {
    let settings = window.global::<SettingsState>();
    let config = &mixer.config.virtual_mixer;
    settings.set_virtual_setup(!config.setup_finished);
    settings.set_virtual_restore_default(mixer.config.restore_virtual_default);
    let mut devices = Vec::with_capacity(config.devices.len());
    let mut names = Vec::new();
    let mut monitor = Vec::new();
    let mut stream = Vec::new();
    for device in &config.devices {
        let row = VirtualDeviceRow {
            id: device.spec.id.as_str().into(),
            name: device.spec.name.as_str().into(),
            output: device.spec.direction == VirtualDirection::Output,
        };
        if row.output {
            names.push(row.name.clone());
            match device.bus {
                Some(Bus::Monitor) => monitor.push(row.clone()),
                None if device.master.is_some() => {}
                Some(Bus::Stream) | None => stream.push(row.clone()),
                Some(Bus::MicrophoneFx) => {}
            }
        }
        devices.push(row);
    }
    let mix = window.global::<MixerState>();
    mix.set_monitor_virtual_outputs(ModelRc::new(VecModel::from(monitor)));
    mix.set_stream_virtual_outputs(ModelRc::new(VecModel::from(stream)));
    settings.set_virtual_devices(ModelRc::new(VecModel::from(devices)));
    let index = settings.get_virtual_output_index();
    settings.set_virtual_outputs(ModelRc::new(VecModel::from(names)));
    select_output(&settings, mixer, index);
}

fn select_output(settings: &SettingsState<'_>, mixer: &Mixer, index: i32) {
    let count = settings.get_virtual_outputs().row_count();
    let index = (index as usize).min(count.saturating_sub(1));
    settings.set_virtual_output_index(index as i32);
    let sources = match &mixer.snapshot {
        Some(Ok(snapshot)) => snapshot.sources.as_slice(),
        _ => &[],
    };
    let routes = route_rows(&mixer.config, index, sources);
    settings.set_virtual_routes(ModelRc::new(VecModel::from(routes)));
}

fn route_rows(
    mixer: &crate::config::MixerConfig,
    index: usize,
    sources: &[crate::audio::Reading],
) -> Vec<VirtualRouteRow> {
    let config = &mixer.virtual_mixer;
    let Some(output) = outputs(config).nth(index) else { return Vec::new() };
    let mut routes = Vec::with_capacity(config.devices.len() + sources.len());
    let bus = output.bus.unwrap_or(Bus::Stream);
    let mut push = |id: &str, title: &str, fallback: f32| {
        let level = config
            .routes
            .iter()
            .find(|route| route.input == id && route.output == output.spec.id)
            .map_or(if output.master.is_some() { 0.0 } else { fallback }, |route| {
                route.level.sanitize().effective()
            });
        routes.push(VirtualRouteRow {
            id: id.into(),
            name: title.into(),
            gain: (level * 100.0).round() as i32,
        });
    };
    for (i, (name, strip)) in CHANNELS.iter().zip(&mixer.strips).enumerate() {
        if i == 0 || sources.iter().any(|source| source.name == *name) {
            let level = match bus {
                Bus::Monitor => strip.monitor.effective(),
                Bus::MicrophoneFx if i != 0 => 0.0,
                _ => strip.stream.effective(),
            };
            push(name, strip.alias.as_deref().unwrap_or(name), level);
        }
    }
    for input in config.devices.iter().filter(|row| row.spec.direction == VirtualDirection::Input) {
        let level = mixer.virtual_channel_mix.get(&input.spec.id).map_or_else(
            || crate::vdev_mixer::ChannelMix::default().gain(bus),
            |mix| mix.gain(bus),
        );
        push(&input.spec.id, &input.spec.name, level);
    }
    routes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn switching_outputs_resolves_overrides_and_bus_defaults() {
        let mut mixer = crate::config::MixerConfig::default();
        assert!(route_rows(&mixer, 0, &[]).is_empty());
        mixer.strips[0].monitor = Level::new(0.42);
        let config = &mut mixer.virtual_mixer;
        add_preset(config, 0).unwrap();
        let id = config.devices[0].spec.id.clone();
        let output = outputs(config).next().unwrap().spec.id.clone();
        config.set_route(Route { input: id.clone(), output, level: Level::new(0.25) });
        let mix = mixer.virtual_channel_mix.entry(id).or_default();
        mix.levels[Bus::Monitor as usize] = Level::new(0.68);
        let monitor = route_rows(&mixer, 1, &[]);
        assert_eq!(monitor.len(), 6);
        assert_eq!(monitor[0].gain, 42);
        assert_eq!(monitor[1].gain, 68);
        assert_eq!(route_rows(&mixer, 2, &[])[1].gain, 0);
        assert_eq!(route_rows(&mixer, 0, &[])[1].gain, 25);
    }
}
