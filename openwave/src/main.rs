#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app_icons;
mod app_routing;
mod asio;
mod audio;
#[path = "vdev/authenticode.rs"]
mod authenticode;
mod config;
mod deck_profile;
mod driver_mix;
mod effect_rack;
#[path = "vdev/elgato_installer.rs"]
mod elgato_installer;
mod headless;
mod latest;
mod legacy_effects;
mod level;
mod low_cut;
mod mic_chain;
mod mic_effects;
mod plugin_library;
mod plugins;
mod preset;
mod profiles;
mod setup;
mod sl_ui;
mod sound_check;
mod speech;
mod stream_deck;
mod tray;
mod updater;
#[path = "vdev/usbip_installer.rs"]
mod usbip_installer;
#[path = "vdev/controller.rs"]
mod vdev_controller;
#[path = "vdev/failsafe.rs"]
mod vdev_failsafe;
#[path = "vdev/mixer.rs"]
mod vdev_mixer;
#[path = "vdev/effects.rs"]
mod virtual_effects;
mod wave3;
mod wave3_firmware;
mod wave_endpoints;
mod wave_hid;
mod wl3_import;

use std::path::{Path, PathBuf};
use std::sync::mpsc::Receiver;
use std::time::{Duration, Instant};

use driver_mix::Bus;
use level::Level;
use openwave::builtin_dsp::BuiltinEffectConfig;
use plugins::RackCommand;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args_os().skip(1);
    let mode = args.next();
    let mode = mode.as_deref().and_then(std::ffi::OsStr::to_str);
    let mut initial_import = None;
    let mut screenshot_dir: Option<PathBuf> = None;
    match mode {
        Some("--apply-routing") => {
            let Some(_instance) = tray::MixerInstance::open()? else {
                return Ok(());
            };
            let config = config::load_persisted();
            driver_mix::apply_persisted_kernel_mix(&config)?;
            return Ok(());
        }
        Some("--setup") if openwave::vdev::service::installed_engine().is_some() => return Ok(()),
        Some("--setup" | "--repair") => std::process::exit(setup::elevate(true)),
        None | Some("--headless") => {
            if let Some(installed) = openwave::vdev::service::installed_engine() {
                if std::env::current_exe()?.canonicalize()? != installed {
                    std::process::Command::new(installed).arg("--headless").args(args).spawn()?;
                    return Ok(());
                }
            } else if mode.is_some() {
                return Err("Setsu Mix needs its device service. Run --setup once.".into());
            }
        }
        Some("--remove") => std::process::exit(setup::elevate(false)),
        Some("--install-service") => {
            let sid = args.next().and_then(|a| a.into_string().ok()).unwrap_or_default();
            std::process::exit(setup::report(setup::install(&sid)));
        }
        Some("--apply-update") => std::process::exit(setup::report(
            openwave::vdev::service::apply_update().map(|()| false),
        )),
        Some("--uninstall-service") => std::process::exit(setup::report(setup::uninstall())),
        Some("--screenshot") => {
            let dir = args
                .next()
                .map(PathBuf::from)
                .ok_or("Usage: openwave --screenshot <output directory>")?;
            std::fs::create_dir_all(&dir)?;
            screenshot_dir = Some(dir);
        }
        Some("--export-stream-deck-profile") => {
            let model = args
                .next()
                .and_then(|name| deck_profile::MODELS.into_iter().find(|model| name == model.name))
                .ok_or("Usage: openwave --export-stream-deck-profile <model name> <profile path> [Wave Link backup]")?;
            let path = args
                .next()
                .map(PathBuf::from)
                .ok_or("A .streamDeckProfile output path is required")?;
            let config = match args.next() {
                Some(backup) => config::load_wave_link(&PathBuf::from(backup))?.0,
                None => config::MixerConfig::default(),
            };
            deck_profile::export(&path, model, &config, [true; driver_mix::CHANNELS.len()])?;
            println!("Saved {}", path.display());
            return Ok(());
        }
        Some(
            "--probe-vst" | "--probe-vst-live" | "--probe-vst-channel" | "--probe-vst-audition",
        ) => {
            let channel = if matches!(mode, Some("--probe-vst-channel" | "--probe-vst-audition")) {
                args.next()
                    .and_then(|value| value.to_str().and_then(driver_mix::channel))
                    .ok_or("Usage: openwave --probe-vst-channel <channel> <plugin path>")?
            } else {
                0
            };
            let path = args
                .next()
                .map(PathBuf::from)
                .ok_or("Usage: openwave --probe-vst <plugin path>")?;
            if mode != Some("--probe-vst") {
                let paths = std::iter::once(path).chain(args.map(PathBuf::from)).collect();
                let buses = [(Bus::Stream, driver_mix::CHANNELS[channel])];
                if mode == Some("--probe-vst-audition") {
                    let (_receiver, controls) = audio::start();
                    controls.send(audio::Control::Audition(Bus::Stream))?;
                    controls.send(audio::Control::DriverMixActive(Bus::Stream, true))?;
                    controls.send(audio::Control::Monitor(true))?;
                    return probe_buses(&buses, 1.0, MicProbe::Vst(channel, paths));
                }
                return probe_buses(&buses, 1.0, MicProbe::Vst(channel, paths));
            }
            plugins::probe(&path)?;
            return Ok(());
        }
        Some("--route-app" | "--probe-app-route") => {
            let pid = args
                .next()
                .and_then(|value| value.to_str().and_then(|value| value.parse::<u32>().ok()))
                .ok_or("Usage: openwave --route-app <pid> <Wave Link channel | default>")?;
            let state = app_routing::update(None).result.recv_timeout(Duration::from_secs(8))??;
            let app = state
                .applications
                .into_iter()
                .find(|app| app.contains_process(pid))
                .ok_or("The process has no active or recent Windows playback session")?;
            if mode == Some("--probe-app-route") {
                println!(
                    "Application playback route: {}",
                    app.route.as_deref().unwrap_or("System default")
                );
                return Ok(());
            }
            let channel = args
                .next()
                .and_then(|value| value.into_string().ok())
                .ok_or("Specify a Wave Link channel or default")?;
            let destination = (channel != "default").then_some(channel);
            let updated = app_routing::update(Some((app, destination.clone())))
                .result
                .recv_timeout(Duration::from_secs(8))??;
            let actual = updated
                .applications
                .into_iter()
                .find(|app| app.contains_process(pid))
                .ok_or("The selected process exited during routing")?;
            if actual.route != destination {
                return Err("The Windows audio route did not read back as requested".into());
            }
            println!(
                "Application playback route: {}",
                actual.route.as_deref().unwrap_or("System default")
            );
            return Ok(());
        }
        Some("--import-wave-link" | "--check-wave-link-import") => {
            let path = match args.next() {
                Some(path) => PathBuf::from(path),
                None => config::installed_file()?,
            };
            let (loaded, count) = config::load_wave_link(&path)?;
            if mode == Some("--check-wave-link-import") {
                println!("Wave Link 2 channels available to import: {count}");
                println!("Desktop app routes in backup: {}", loaded.pending_app_routes.len());
                let effects: usize = loaded.strips.iter().map(|strip| strip.rack.len()).sum();
                println!("Installed VST effects with settings found: {effects}");
                for issue in &loaded.import_effect_issues {
                    println!("{issue}");
                }
                println!("Mic low cut: {}", if loaded.low_cut { "on" } else { "off" });
                println!(
                    "Speech enhancement after import: {} ({:.0}%)",
                    if loaded.speech_enabled { "on" } else { "off" },
                    loaded.speech_strength * 100.0
                );
                println!("Wave:3 hardware controls in backup: {}", loaded.imported_device.len());
                println!("SFX in MicrophoneFX: {:.0}%", loaded.sfx_send.effective() * 100.0);
                println!(
                    "Monitor and Stream playback destinations: {}, {}",
                    if loaded.monitor_output.is_some() { "assigned" } else { "automatic" },
                    if loaded.stream_output.is_some() { "assigned" } else { "virtual output only" }
                );
                return Ok(());
            }
            initial_import = Some((loaded, count));
        }
        Some("--probe") => return probe(None, None),
        Some("--probe-endpoints") => return Ok(audio::probe_endpoints()?),
        Some("--probe-asio") => {
            println!("Wave Link ASIO: {} output callbacks", asio::probe()?);
            return Ok(());
        }
        Some("--probe-asio-layout") => return Ok(asio::probe_layout()?),
        Some("--probe-monitor") => return probe(Some(Bus::Monitor), None),
        Some("--probe-audition") => {
            let output = args.next().and_then(|value| value.into_string().ok());
            return probe(Some(Bus::Stream), output.as_deref());
        }
        Some("--probe-stream-playback") => {
            let output = args
                .next()
                .and_then(|value| value.into_string().ok())
                .ok_or("Usage: openwave --probe-stream-playback <playback device name>")?;
            return probe_stream_playback(&output);
        }
        Some("--probe-aux-input" | "--probe-capture-input") => {
            let input = args
                .next()
                .and_then(|value| value.into_string().ok())
                .ok_or("Usage: openwave --probe-capture-input <capture device name> [channel]")?;
            let name = args.next().and_then(|value| value.into_string().ok());
            let channel = driver_mix::channel(name.as_deref().unwrap_or("Aux 1"))
                .filter(|&channel| channel != 0)
                .ok_or("Select a desktop mixer channel")?;
            return probe_capture_input(&input, channel);
        }
        Some("--probe-stream") => return probe_buses(&[(Bus::Stream, "Game")], 1.0, MicProbe::Dry),
        Some("--probe-master") => return probe_buses(&[(Bus::Stream, "Game")], 0.5, MicProbe::Dry),
        Some("--probe-low-cut") => {
            return probe_buses(&[(Bus::Stream, "Mic In")], 1.0, MicProbe::LowCut);
        }
        Some("--probe-speech") => {
            return probe_buses(&[(Bus::Stream, "Mic In")], 1.0, MicProbe::Speech);
        }
        Some("--probe-buses") => {
            return probe_buses(
                &[(Bus::Stream, "Game"), (Bus::Monitor, "Music"), (Bus::MicrophoneFx, "SFX")],
                1.0,
                MicProbe::Dry,
            );
        }
        Some("--replay-wl3") => {
            let settings = args.next().map(PathBuf::from).ok_or("Expected WL3 settings path")?;
            let dir = args.next().map(PathBuf::from).ok_or("Expected replay directory")?;
            let profile = wl3_import::convert(&settings)?.config;
            vdev_mixer::replay(&profile, &dir)?;
            return Ok(());
        }
        Some("--render-speech") => {
            let input =
                args.next().map(PathBuf::from).ok_or("Expected stereo 48 kHz f32le input")?;
            let output = args.next().map(PathBuf::from).ok_or("Expected output path")?;
            let strength = args
                .next()
                .and_then(|v| v.to_str().and_then(|v| v.parse::<f32>().ok()))
                .unwrap_or(1.0);
            if std::env::var_os("OW_SPEECH_PLAIN").is_some() {
                speech::set_global_tuning(speech::SpeechTuning {
                    dereverb: 0.0,
                    noise_suppression: 0.0,
                    auto_makeup: false,
                });
            }
            let raw = std::fs::read(&input).map_err(|e| e.to_string())?;
            let frames =
                bytemuck::try_cast_slice::<u8, [f32; 2]>(&raw).map_err(|e| e.to_string())?;
            let mut enhancer = speech::SpeechEnhancer::new(48_000, strength);
            let mono: Vec<f32> = frames.iter().map(|f| 0.5 * (f[0] + f[1])).collect();
            let mut out = vec![0.0; mono.len()];
            let start = std::time::Instant::now();
            for (src, dst) in mono.chunks(480).zip(out.chunks_mut(480)) {
                enhancer.process_block(src, dst);
            }
            let took = start.elapsed().as_secs_f64();
            let audio = mono.len() as f64 / 48_000.0;
            println!(
                "latency {} samples, {:.2} s audio in {:.3} s, {:.1}% of one core",
                enhancer.latency_samples(),
                audio,
                took,
                100.0 * took / audio
            );
            let stereo: Vec<[f32; 2]> = out.iter().map(|&v| [v, v]).collect();
            std::fs::write(&output, bytemuck::cast_slice(&stereo)).map_err(|e| e.to_string())?;
            return Ok(());
        }
        Some("--dump-wl3-params") => {
            let settings = args.next().map(PathBuf::from).ok_or("Expected WL3 settings path")?;
            let label =
                args.next().and_then(|v| v.into_string().ok()).ok_or("Expected input name")?;
            wl3_import::dump_rack_parameters(&settings, &label)?;
            return Ok(());
        }
        Some("--render-wl3") => {
            let settings = args.next().map(PathBuf::from).ok_or("Expected WL3 settings path")?;
            let label =
                args.next().and_then(|v| v.into_string().ok()).ok_or("Expected input name")?;
            let input =
                args.next().map(PathBuf::from).ok_or("Expected stereo 48 kHz f32le input")?;
            let output = args.next().map(PathBuf::from).ok_or("Expected output directory")?;
            wl3_import::render_rack(&settings, &label, &input, &output)?;
            return Ok(());
        }
        Some("--import-wave-link-3") => {
            let source = args
                .next()
                .map(PathBuf::from)
                .ok_or("Usage: openwave --import-wave-link-3 <Settings.json> <config.json>")?;
            let target =
                args.next().map(PathBuf::from).ok_or("A config.json output path is required")?;
            let mut report = wl3_import::convert(&source)?;
            for line in &report.lines {
                println!("{line}");
            }
            println!("OW_CAPTURES={}", report.captures.join(","));
            for (exe, channel) in &report.app_routes {
                println!("app {exe} -> {channel}");
            }
            report.config.save_if_changed(&target)?;
            println!("Saved {}", target.display());
            return Ok(());
        }
        Some("--bench-vdev") => {
            let mut num = |d: u64| -> u64 {
                args.next().and_then(|v| v.to_str().and_then(|v| v.parse().ok())).unwrap_or(d)
            };
            let (renders, captures, secs) = (num(1), num(1), num(60));
            return audio::bench_vdev(renders as usize, captures as usize, secs);
        }
        Some("--probe-vdev") => {
            let _instance = tray::MixerInstance::open()?
                .ok_or("Quit the Setsu Mix mixer before testing virtual devices")?;
            return audio::probe_vdev();
        }
        Some("--probe-device") => {
            let settings = wave3::probe()?;
            println!(
                "Wave:3 MK.1: mute={}, Clipguard={}, gain={:.2} dB, headphones={:.2} dB",
                settings.muted, settings.clipguard, settings.gain_db, settings.headphone_db
            );
            if let Some([major, minor, patch]) = settings.firmware {
                println!("Firmware {major}.{minor}.{patch}");
            }
            if let Some(rate) = settings.sample_rate {
                println!("Sample rate {rate} Hz");
            }
            if !settings.supported_sample_rates.is_empty() {
                let rates: Vec<_> =
                    settings.supported_sample_rates.iter().map(u32::to_string).collect();
                println!("Supported sample rates: {} Hz", rates.join(", "));
            }
            match wave3_firmware::installed_version(settings.model()) {
                Ok(version) => println!("Wave Link firmware image {version}"),
                Err(error) => println!("Wave Link firmware image unavailable: {error}"),
            }
            println!(
                "Headphone balance: {}% PC, dial: {}",
                settings.pc_mix,
                settings.dial.map_or("Unknown", wave3::Dial::label)
            );
            if let Some(flipped) = settings.led_flipped {
                println!(
                    "LED direction: {}",
                    if flipped { "Right to left" } else { "Left to right" }
                );
            }
            if let Ok(raw) = wave3::probe_raw_config() {
                let hex: Vec<String> =
                    raw.iter().enumerate().map(|(i, b)| format!("[{i:02}]={b:02x}")).collect();
                println!("Raw config: {}", hex.join(" "));
            }
            return Ok(());
        }
        Some("--check-firmware") => {
            println!("{}", wave3::probe_firmware()?);
            return Ok(());
        }
        Some("--update-firmware") => {
            let target = args
                .next()
                .filter(|_| args.next().is_none())
                .ok_or("Usage: openwave --update-firmware <installed image version>")?;
            let target = target.to_str().ok_or("Firmware version must be text")?;
            let _instance = tray::MixerInstance::open()?
                .ok_or("Quit the Setsu Mix mixer before updating device firmware")?;
            return Ok(wave3::update_firmware(target, None, |message| println!("{message}"))?);
        }
        _ => {}
    }

    let _instance = if screenshot_dir.is_some() {
        None
    } else {
        match tray::MixerInstance::open()? {
            Some(instance) => Some(instance),
            None => {
                if initial_import.is_some() {
                    return Err(
                        "Setsu Mix is already running. Import Wave Link settings from Settings > Backups."
                            .into(),
                    );
                }
                return Ok(());
            }
        }
    };

    let extra_args: Vec<String> = args.filter_map(|arg| arg.into_string().ok()).collect();
    let start_hidden =
        mode == Some("--start-hidden") || extra_args.iter().any(|arg| arg == "--start-hidden");
    let headless = mode == Some("--headless")
        || (mode.is_none() && openwave::vdev::service::installed_engine().is_some())
        || extra_args.iter().any(|arg| arg == "--headless");
    // headless is what setsu runs, the deck bridge is the reason to run it without wave link
    let experimental_stream_deck = headless
        || mode == Some("--experimental-stream-deck")
        || extra_args.iter().any(|arg| arg == "--experimental-stream-deck");
    let use_deck = experimental_stream_deck
        && (mode == Some("--stream-deck") || extra_args.iter().any(|arg| arg == "--stream-deck"));
    let mut deck = if use_deck { Some(stream_deck::Bridge::open()?) } else { None };

    openwave::realtime::configure_process_for_audio(false);

    // the instance mutex is ours, so no engine has the folder open
    if headless {
        config::move_old_folder();
    }
    let (mut config, import_status) = match initial_import {
        Some((cfg, count)) => (cfg, Some(Ok(count))),
        None => (config::load_persisted(), None),
    };
    config.upgrade();

    let mut deck_error = None;
    if experimental_stream_deck && screenshot_dir.is_none() {
        if deck.is_none() && config.stream_deck_enabled {
            match stream_deck::Bridge::open() {
                Ok(bridge) => deck = Some(bridge),
                Err(error) => deck_error = Some(error.to_string()),
            }
        } else if deck.is_some() {
            config.stream_deck_enabled = true;
        }
        let no_deck = extra_args.iter().any(|arg| arg == "--no-stream-deck");
        if headless && !no_deck && deck.is_none() && deck_error.is_none() {
            match stream_deck::Bridge::open() {
                Ok(bridge) => deck = Some(bridge),
                Err(error) => deck_error = Some(error.to_string()),
            }
        }
    }

    if headless {
        // setsu drives any hardware, so headless is always universal mode. env is read all over,
        // set it before any thread starts that could read it
        let captures: Vec<&str> =
            config.strips.iter().filter_map(|s| s.external_input.as_deref()).collect();
        unsafe {
            std::env::set_var("OW_UNIVERSAL", "1");
            if std::env::var_os("OW_CAPTURES").is_none() {
                std::env::set_var("OW_CAPTURES", captures.join(","));
            }
        }
    }
    let devices = if headless { Some(headless::VirtualDevices::start(&config)?) } else { None };
    plugins::set_sandbox_enabled(config.vst_sandbox);
    let capture_hosts =
        if screenshot_dir.is_none() && std::env::var_os("OW_UNIVERSAL").is_some() {
            mic_effects::start_hosts(&mut config.strips)?
        } else {
            Default::default()
        };
    let (readings, controls, audio_worker, hardware) = if screenshot_dir.is_some() {
        let (_, snap_rx) = latest::Latest::channel();
        (snap_rx, audio::Controls::disconnected(), None, wave3::Controller::noop())
    } else {
        let (r, c, w) = audio::start_with_hosts(
            audio::StreamFormat::new(config.buffers, audio::SAMPLE_RATE),
            config.selected_device_id.clone(),
            &capture_processors(&capture_hosts),
        );
        // OW_UNIVERSAL: never touch the elgato driver api, the wl3 driver is not the layout this code knows
        let hardware = if std::env::var_os("OW_UNIVERSAL").is_some() {
            wave3::Controller::noop()
        } else {
            wave3::start_with_device(config.selected_device_id.clone())
        };
        (r, c, Some(w), hardware)
    };
    let virtual_requested = config.virtual_outputs.unwrap_or([true; Bus::ALL.len()]);
    let mixer = Mixer {
        readings,
        controls,
        audio_worker,
        capture_hosts,
        virtual_hosts: Default::default(),
        virtual_graph: None,
        sample_rate: audio::SAMPLE_RATE,
        hardware,
        device: None,
        monitor_takeover_ready: std::env::var_os("OW_UNIVERSAL").is_some(),
        snapshot: None,
        active_stream_output: None,
        autosave: None,
        config,
        import_status,
        profiles: Default::default(),
        backup_status: None,
        hardware_restore: None,
        sound_check_low_cut: false,
        sound_check_builtin_dsp: true,
        sound_check_vst: true,
        sound_check_speech: false,
        removing_effects: Vec::new(),
        rack_actions: Default::default(),
        rack_target: 0,
        rack_virtual_target: None,
        routing: None,
        routing_update: None,
        routing_restore: None,
        next_route_restore: Instant::now(),
        deck,
        experimental_stream_deck,
        deck_error,
        deck_profile_status: None,
        plugin_install_status: None,
        tray: None,
        updater: updater::Updater::new(),
        startup: tray::StartupMode::Off,
        startup_error: None,
        firmware_images: Vec::new(),
        device_dialog: None,
        deck_levels: None,
        deck_audition: Bus::Monitor,
        deck_mic: None,
        deck_outputs: None,
        deck_virtual: None,
        deck_mixes: None,
        deck_inputs: None,
        deck_meters: stream_deck::MeterState::new(),
        reconnect_after: None,
        resume_after: None,
        hardware_retry_after: None,
        virtual_requested,
        direct_headphones_requested: None,
        pending_effects_restore: false,
        hidden_in_tray: start_hidden,
    };
    if let Some(devices) = devices {
        return headless::run(mixer, devices);
    }
    sl_ui::run(mixer, start_hidden, screenshot_dir)
}

#[derive(Clone)]
pub(crate) enum DeviceChange {
    Firmware(std::sync::Arc<wave3_firmware::Image>),
    SampleRate(u32),
}

impl DeviceChange {
    pub(crate) fn heading(&self) -> &'static str {
        match self {
            Self::Firmware(_) => "Device firmware",
            Self::SampleRate(_) => "Wave:3 sample rate",
        }
    }
}

pub(crate) enum DeviceDialog {
    Confirm { change: DeviceChange, instance_id: String },
    Updating { change: DeviceChange, events: Receiver<DeviceEvent>, message: String },
    Finished(DeviceChange, Result<String, String>),
}

pub(crate) enum DeviceEvent {
    Routes(Vec<app_routing::SavedRoute>),
    Progress(String),
    Finished(Result<(), String>),
}

pub(crate) enum HardwareRestore {
    Waiting(wave3::HardwareSettings),
    Pausing(wave3::HardwareSettings, Receiver<()>),
    Applying(wave3::HardwareSettings, Receiver<Result<(), String>>),
}

fn capture_processors(
    hosts: &std::collections::HashMap<String, mic_chain::Host>,
) -> audio::CaptureProcessors {
    hosts.iter().map(|(id, host)| (id.clone(), host.shared.clone())).collect()
}

pub(crate) struct Mixer {
    pub(crate) readings: latest::Latest<audio::Snapshot>,
    pub(crate) controls: audio::Controls,
    pub(crate) audio_worker: Option<std::thread::JoinHandle<()>>,
    capture_hosts: std::collections::HashMap<String, mic_chain::Host>,
    virtual_hosts: std::collections::HashMap<String, virtual_effects::Host>,
    pub(crate) virtual_graph: Option<vdev_mixer::Graph>,
    pub(crate) sample_rate: usize,
    pub(crate) hardware: wave3::Controller,
    pub(crate) device: Option<wave3::Report>,
    monitor_takeover_ready: bool,
    pub(crate) snapshot: Option<audio::Snapshot>,
    pub(crate) active_stream_output: Option<String>,
    pub(crate) config: config::MixerConfig,
    autosave: Option<config::Autosave>,
    pub(crate) import_status: Option<Result<usize, String>>,
    profiles: profiles::Profiles,
    pub(crate) backup_status: Option<Result<&'static str, String>>,
    pub(crate) hardware_restore: Option<HardwareRestore>,
    pub(crate) sound_check_low_cut: bool,
    pub(crate) sound_check_builtin_dsp: bool,
    pub(crate) sound_check_vst: bool,
    pub(crate) sound_check_speech: bool,
    pub(crate) removing_effects: Vec<(usize, u64)>,
    rack_actions: sl_ui::effects::RackActions,
    pub(crate) rack_target: usize,
    pub(crate) rack_virtual_target: Option<String>,
    pub(crate) routing: Option<Result<std::rc::Rc<app_routing::State>, String>>,
    pub(crate) routing_update: Option<app_routing::Update>,
    pub(crate) routing_restore: Option<app_routing::Restore>,
    pub(crate) next_route_restore: Instant,
    pub(crate) deck: Option<stream_deck::Bridge>,
    pub(crate) experimental_stream_deck: bool,
    pub(crate) deck_error: Option<String>,
    pub(crate) deck_profile_status: Option<Result<&'static str, String>>,
    pub(crate) plugin_install_status: Option<Result<String, String>>,
    pub(crate) tray: Option<tray::Tray>,
    pub(crate) updater: updater::Updater,
    pub(crate) startup: tray::StartupMode,
    pub(crate) startup_error: Option<String>,
    pub(crate) firmware_images: Vec<std::sync::Arc<wave3_firmware::Image>>,
    pub(crate) device_dialog: Option<DeviceDialog>,
    pub(crate) deck_levels: Option<stream_deck::DeckLevels>,
    pub(crate) deck_audition: Bus,
    pub(crate) deck_mic: Option<stream_deck::MicState>,
    pub(crate) deck_outputs: Option<[String; 2]>,
    deck_virtual: Option<Vec<stream_deck::VirtualState>>,
    deck_mixes: Option<Vec<(String, String)>>,
    pub(crate) deck_inputs: Option<[stream_deck::InputState; driver_mix::CHANNELS.len()]>,
    pub(crate) deck_meters: stream_deck::MeterState,
    pub(crate) reconnect_after: Option<Instant>,
    pub(crate) resume_after: Option<Instant>,
    pub(crate) hardware_retry_after: Option<Instant>,
    pub(crate) virtual_requested: [bool; Bus::ALL.len()],
    pub(crate) direct_headphones_requested: Option<Bus>,
    pub(crate) pending_effects_restore: bool,
    pub(crate) hidden_in_tray: bool,
}

fn edit_virtual_channel(
    m: &mut Mixer,
    id: &str,
    edit: impl FnOnce(&mut crate::vdev_mixer::ChannelMix),
) {
    if !m.config.virtual_mixer.devices.iter().any(|device| {
        device.spec.id == id && device.spec.direction == openwave::vdev::VirtualDirection::Input
    }) {
        return;
    }
    let mix = m.config.virtual_channel_mix.entry(id.to_owned()).or_default();
    edit(mix);
    if let Some(graph) = &mut m.virtual_graph {
        graph.channel_mix.insert(id.to_owned(), mix.clone());
    }
    let _ = m.controls.send(audio::Control::VirtualChannelMix(id.to_owned(), mix.clone()));
}

impl Mixer {
    fn set_custom_level(&mut self, output: &str, input: &str, level: Level) {
        let level = level.sanitize();
        self.notify_custom_level(output, input, level);
        let config = &mut self.config.virtual_mixer;
        if input.is_empty() {
            config.set_master(output, level);
            if let Some(graph) = &mut self.virtual_graph {
                graph.config.set_master(output, level);
            }
            let _ = self.controls.send(audio::Control::VirtualMaster(output.to_owned(), level));
        } else {
            let route =
                vdev_mixer::Route { input: input.to_owned(), output: output.to_owned(), level };
            config.set_route(route.clone());
            if let Some(graph) = &mut self.virtual_graph {
                graph.config.set_route(route.clone());
            }
            let _ = self.controls.send(audio::Control::VirtualRoute(route));
        }
    }

    pub(crate) fn set_custom_playback(&mut self, output: &str, device: Option<String>) {
        self.config.virtual_mixer.set_playback(output, device.clone());
        if let Some(graph) = &mut self.virtual_graph {
            graph.config.set_playback(output, device.clone());
        }
        self.persist_config();
        let _ = self.controls.send(audio::Control::VirtualPlayback(output.to_owned(), device));
    }

    fn audio_levels(&self) -> Option<&audio::Levels> {
        self.snapshot.as_ref()?.as_ref().ok()
    }

    pub(crate) fn persist_config(&mut self) {
        self.remember_effect();
        self.config.virtual_outputs = Some(self.virtual_requested);
        if self.autosave.is_none()
            && let Some(path) = config::config_path()
        {
            self.autosave = config::Autosave::start(&mut self.config, path).ok();
        }
        if let Some(writer) = &mut self.autosave {
            if !writer.queue(&self.config) {
                self.finish_autosave();
            }
        } else if let Some(path) = config::config_path() {
            let _ = self.config.save_if_changed(&path);
        }
    }

    fn finish_autosave(&mut self) {
        if let Some(writer) = self.autosave.take() {
            let _ = writer.finish(&mut self.config);
        }
    }

    pub(crate) fn mic_muted(&self) -> bool {
        self.device
            .as_ref()
            .and_then(|r| r.settings.as_ref().ok())
            .map_or_else(|| self.config.strips[0].stream.muted, |s| s.muted)
    }

    pub(crate) fn toggle_mic_mute(&mut self) {
        if let Some(report) = self.device.as_ref().filter(|r| r.settings.is_ok()) {
            self.hardware.toggle_mute(report);
        } else {
            // stream only. touching the monitor send unmuted the mic into the user's own
            // headphones when it had been muted there on purpose
            let strip = &mut self.config.strips[0];
            strip.stream.muted = !strip.stream.muted;
            apply_channel_level(&self.controls, &self.hardware, Bus::Stream, 0, strip.stream);
        }
    }

    pub(crate) fn push_sound_check_effects(&self) {
        let vst = if self.sound_check_vst {
            self.device
                .as_ref()
                .map(|r| r.racks[0].iter().map(|e| e.saved()).collect())
                .unwrap_or_else(|| self.config.strips[0].rack.clone())
        } else {
            Vec::new()
        };
        let effects = sound_check::Effects {
            low_cut: self.sound_check_low_cut,
            low_cut_80: self.config.low_cut_80,
            builtin_dsp: self
                .sound_check_builtin_dsp
                .then(|| self.config.strips[0].builtin_dsp.clone()),
            speech: if self.sound_check_speech { self.config.speech_strength } else { 0.0 },
            vst,
        };
        let _ = self.controls.send(audio::Control::SoundCheckPreview(effects));
    }

    pub(crate) fn take_toast_message(&mut self) -> Option<String> {
        if let Some(message) = self.rack_actions.poll() {
            return Some(message);
        }
        if let Some(res) = self.import_status.take() {
            return Some(match res {
                Ok(n) => format!("Imported {n} Wave Link channels"),
                Err(e) => e,
            });
        }
        if let Some(res) = self.backup_status.take() {
            return Some(match res {
                Ok(msg) => msg.to_owned(),
                Err(e) => e,
            });
        }
        if let Some(res) = self.deck_profile_status.take() {
            return Some(match res {
                Ok(msg) => msg.to_owned(),
                Err(e) => e,
            });
        }
        if let Some(res) = self.plugin_install_status.take() {
            return Some(match res {
                Ok(msg) => msg,
                Err(e) => e,
            });
        }
        None
    }

    pub(crate) fn tick_backend(&mut self) -> bool {
        self.updater.poll();
        if self.poll_device_change() {
            return false;
        }
        if self.tray.as_ref().is_some_and(tray::Tray::take_resume) {
            self.resume_after.get_or_insert_with(|| Instant::now() + Duration::from_millis(350));
        }
        if self.resume_after.is_some_and(|deadline| Instant::now() >= deadline)
            && !self.hardware_restore_in_progress()
        {
            self.resume_after = None;
            self.recover_hardware();
            self.refresh_devices();
        }
        self.poll_backups();
        self.serve_stream_deck();
        if let Some(restore) = &self.routing_restore {
            match restore.result.try_recv() {
                Ok(Ok(pending)) => {
                    let auto_set: std::collections::HashSet<String> = self
                        .config
                        .auto_app_routes
                        .iter()
                        .map(|r| r.executable.to_ascii_lowercase())
                        .collect();
                    self.config.pending_app_routes = pending
                        .into_iter()
                        .filter(|r| !auto_set.contains(&r.executable.to_ascii_lowercase()))
                        .collect();
                    self.routing_restore = None;
                }
                Ok(Err(_)) | Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                    self.routing_restore = None;
                }
                Err(std::sync::mpsc::TryRecvError::Empty) => {}
            }
        }
        if self.routing_restore.is_none()
            && (!self.config.pending_app_routes.is_empty()
                || !self.config.auto_app_routes.is_empty())
            && Instant::now() >= self.next_route_restore
        {
            let mut rules = self.config.pending_app_routes.clone();
            rules.extend(self.config.auto_app_routes.iter().cloned());
            self.routing_restore = Some(app_routing::restore_saved(rules));
            self.next_route_restore = Instant::now()
                + Duration::from_secs(if self.config.pending_app_routes.is_empty() {
                    5
                } else {
                    2
                });
        }
        if let Some(result) = self.routing_update.as_ref().and_then(app_routing::Update::poll) {
            self.routing = Some(result.map(std::rc::Rc::new));
            self.routing_update = None;
        }
        let report = self.hardware.reports.take();
        let received_report = report.is_some();
        if let Some(report) = report {
            let sample_rate = report
                .settings
                .as_ref()
                .ok()
                .and_then(|settings| settings.sample_rate)
                .filter(|rate| matches!(rate, 48_000 | 96_000))
                .map(|rate| rate as usize);
            if let Ok(settings) = &report.settings {
                let imported = std::mem::take(&mut self.config.imported_device);
                if settings.supports_wave3_uac_controls() {
                    for control in imported {
                        let _ = self.hardware.send(control);
                    }
                }
            }
            if report.settings.is_err() || report.processing_restart {
                self.hardware_retry_after
                    .get_or_insert_with(|| Instant::now() + Duration::from_secs(2));
            } else {
                self.hardware_retry_after = None;
            }
            self.removing_effects.retain(|(channel, id)| {
                report.racks[*channel].iter().any(|effect| effect.id == *id)
            });
            if self.device.as_ref().is_some_and(|old| old.low_cut) != report.low_cut {
                let _ = self
                    .controls
                    .send(audio::Control::LowCut(report.low_cut, self.config.low_cut_80));
            }
            for bus in [Bus::Stream, Bus::Monitor] {
                let active = report.settings.is_ok() && report.bus(bus).enabled;
                if self
                    .device
                    .as_ref()
                    .is_some_and(|old| old.settings.is_ok() && old.bus(bus).enabled)
                    != active
                {
                    let _ = self.controls.send(audio::Control::DriverMixActive(bus, active));
                }
            }
            let direct_hp_active = report.settings.is_ok() && report.direct_headphones.is_some();
            if self
                .device
                .as_ref()
                .is_some_and(|old| old.settings.is_ok() && old.direct_headphones.is_some())
                != direct_hp_active
            {
                let _ =
                    self.controls.send(audio::Control::DirectHeadphonesActive(direct_hp_active));
            }
            let connected_changed = self.device.as_ref().is_some_and(|old| old.settings.is_ok())
                != report.settings.is_ok();
            self.sync_stream_playback(
                report.settings.is_ok() && report.bus(Bus::Stream).enabled,
                false,
            );
            let monitor_ready = report.retained_monitor_cleared;
            self.device = Some(report);
            self.set_monitor_takeover_ready(monitor_ready);
            if connected_changed && self.routing_update.is_none() {
                self.routing_update = Some(app_routing::update(None));
            }
            if let Some(rate) = sample_rate.filter(|&rate| rate != self.sample_rate) {
                self.sample_rate = rate;
                self.refresh_devices();
            }
        }
        if self.resume_after.is_none()
            && self.hardware_retry_after.is_some_and(|deadline| Instant::now() >= deadline)
        {
            self.recover_hardware();
        }
        self.poll_hardware_restore();

        if let Some(latest) = self.readings.take() {
            self.snapshot = Some(latest);
        }
        let reconnect_delay = match self.snapshot.as_ref() {
            Some(Ok(levels)) if levels.topology_changed && self.resume_after.is_none() => {
                Some(Duration::from_millis(350))
            }
            Some(Err(_)) => Some(Duration::from_secs(2)),
            _ => None,
        };
        if let Some(delay) = reconnect_delay {
            let deadline = self.reconnect_after.get_or_insert_with(|| Instant::now() + delay);
            if Instant::now() >= *deadline {
                self.refresh_devices();
            }
        }
        self.sync_virtual_effects();
        self.sync_mic_effects();
        self.sync_direct_headphones();
        if self.pending_effects_restore
            && self.snapshot.is_some()
            && self.device.as_ref().is_some_and(|r| r.settings.is_ok())
        {
            self.pending_effects_restore = false;
            self.hardware.restore_effects(&mut self.config);
        }
        self.notify_stream_deck();
        received_report
    }

    pub(crate) fn sync_direct_headphones(&mut self) {
        let wanted = if self.config.listen
            && self.audio_levels().is_some_and(|l| l.monitor_is_wave_headphones)
            && self.device.as_ref().is_some_and(|r| r.settings.is_ok())
        {
            Some(self.config.audition())
        } else {
            None
        };
        if wanted != self.direct_headphones_requested {
            self.direct_headphones_requested = wanted;
            let _ = self.hardware.send(wave3::Control::DirectHeadphones(wanted));
        }
    }

    pub(crate) fn begin_device_change(&mut self, change: DeviceChange, instance_id: String) {
        if matches!(change, DeviceChange::SampleRate(_)) {
            self.routing_restore = None;
        }
        self.remember_effect();
        self.set_monitor_takeover_ready(false);
        self.device = None;
        self.snapshot = None;
        self.controls = audio::Controls::disconnected();
        (_, self.readings) = latest::Latest::channel();
        let audio = self.audio_worker.take();
        let hardware = self.hardware.detach_worker();
        let (sender, events) = std::sync::mpsc::channel();
        let operation = change.clone();
        std::thread::spawn(move || {
            let audio_stopped = audio.is_none_or(|worker| worker.join().is_ok());
            let hardware_stopped = hardware.map_or(Ok(()), |worker| {
                worker.join().unwrap_or_else(|_| Err("Wave:3 controls failed to stop".into()))
            });
            let result = if !audio_stopped {
                Err("Windows audio failed to stop".into())
            } else {
                hardware_stopped.and_then(|()| match operation {
                    DeviceChange::Firmware(image) => wave3::install_image(
                        &image,
                        &instance_id,
                        |message| {
                            let _ = sender.send(DeviceEvent::Progress(message));
                        },
                    ),
                    DeviceChange::SampleRate(rate) => {
                        let routes = app_routing::snapshot_wave_routes().map_err(|error| {
                            format!("Could not save Windows app routes before changing the sample rate: {error}")
                        })?;
                        let _ = sender.send(DeviceEvent::Routes(routes));
                        let _ = sender.send(DeviceEvent::Progress("Changing the sample rate".into()));
                        wave3::change_sample_rate(rate, Some(&instance_id))?;
                        let _ = sender.send(DeviceEvent::Progress(format!(
                            "Wave:3 is running at {} kHz.",
                            rate / 1000
                        )));
                        Ok(())
                    }
                })
            };
            let _ = sender.send(DeviceEvent::Finished(result));
        });
        self.device_dialog =
            Some(DeviceDialog::Updating { change, events, message: "Stopping mixer audio".into() });
    }

    fn poll_device_change(&mut self) -> bool {
        let Some(DeviceDialog::Updating { change, events, message }) = &mut self.device_dialog
        else {
            return false;
        };
        let result = loop {
            match events.try_recv() {
                Ok(DeviceEvent::Progress(progress)) => *message = progress,
                Ok(DeviceEvent::Routes(routes)) => {
                    let pending = &mut self.config.pending_app_routes;
                    for route in routes {
                        if !pending.iter().any(|existing| {
                            existing.executable.eq_ignore_ascii_case(&route.executable)
                        }) {
                            pending.push(route);
                        }
                    }
                    self.next_route_restore = Instant::now();
                }
                Ok(DeviceEvent::Finished(result)) => break result.map(|()| message.clone()),
                Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                    break Err("The Wave:3 settings worker stopped unexpectedly".into());
                }
                Err(std::sync::mpsc::TryRecvError::Empty) => return true,
            }
        };
        let change = change.clone();
        if result.is_ok()
            && let DeviceChange::SampleRate(rate) = change
        {
            self.sample_rate = rate as usize;
        }
        if matches!(change, DeviceChange::Firmware(_)) {
            self.firmware_images = wave3_firmware::inventory();
        }
        self.device_dialog = Some(DeviceDialog::Finished(change, result));
        self.refresh_devices();
        self.recover_hardware();
        true
    }

    pub(crate) fn refresh_devices(&mut self) {
        let format = audio::StreamFormat::new(self.config.buffers, self.sample_rate);
        if self
            .controls
            .send(audio::Control::Refresh(format, self.config.selected_device_id.clone()))
            .is_err()
        {
            let (readings, controls, worker) = audio::start_with_hosts(
                format,
                self.config.selected_device_id.clone(),
                &capture_processors(&self.capture_hosts),
            );
            self.readings = readings;
            self.controls = controls;
            self.audio_worker = Some(worker);
            if let Some(graph) = &self.virtual_graph {
                let _ = self.controls.send(audio::Control::VirtualGraph(graph.clone()));
            }
        }
        self.snapshot = None;
        self.active_stream_output = None;
        self.reconnect_after = None;
        self.apply_audio_config();
        if let Some(report) = &self.device {
            let _ =
                self.controls.send(audio::Control::LowCut(report.low_cut, self.config.low_cut_80));
            for bus in [Bus::Stream, Bus::Monitor] {
                let _ = self.controls.send(audio::Control::DriverMixActive(
                    bus,
                    report.bus(bus).enabled && report.settings.is_ok(),
                ));
            }
            let _ = self.controls.send(audio::Control::DirectHeadphonesActive(
                report.settings.is_ok() && report.direct_headphones.is_some(),
            ));
            self.sync_stream_playback(
                report.settings.is_ok() && report.bus(Bus::Stream).enabled,
                false,
            );
        }
        if self.routing_update.is_none() {
            self.routing_update = Some(app_routing::update(None));
        }
    }

    pub(crate) fn recover_hardware(&mut self) {
        self.remember_effect();
        if self.device.as_ref().is_some_and(|report| report.direct_headphones.is_some()) {
            self.set_monitor_takeover_ready(false);
        }
        self.hardware.restart_with_device(self.config.selected_device_id.clone());
        self.device = None;
        self.direct_headphones_requested = None;
        self.hardware_retry_after = None;
        let _ = self.controls.send(audio::Control::DirectHeadphonesActive(false));
        self.apply_hardware_config();
        self.pending_effects_restore = true;
    }

    pub(crate) fn remember_effect(&mut self) {
        for (id, host) in &self.virtual_hosts {
            if !host.info.is_empty() {
                self.config.virtual_racks.insert(id.clone(), host.saved());
            }
        }
        let Some(report) = &self.device else { return };
        for (index, effects) in report.racks.iter().enumerate() {
            let rack = &mut self.config.strips[index].rack;
            let removing = |id| self.removing_effects.contains(&(index, id));
            if effects.is_empty()
                || (effects.len() == rack.len()
                    && effects
                        .iter()
                        .zip(rack.iter())
                        .all(|(effect, saved)| !removing(effect.id) && effect.matches_saved(saved)))
            {
                continue;
            }
            let mut current: Vec<_> = effects
                .iter()
                .filter(|effect| !removing(effect.id))
                .map(|effect| effect.saved())
                .collect();
            current.extend(std::mem::take(rack).into_iter().filter(|saved| {
                saved.id != 0 && !removing(saved.id) && !effects.iter().any(|e| e.id == saved.id)
            }));
            *rack = current;
        }
    }

    pub(crate) fn apply_config(&self) {
        self.apply_audio_config();
        self.apply_hardware_config();
        self.sync_builtin_dsp();
    }

    pub(crate) fn sync_builtin_dsp(&self) {
        let configs: [BuiltinEffectConfig; driver_mix::CHANNELS.len()] =
            std::array::from_fn(|i| self.capture_dsp(i));
        asio::sync_all_builtin_dsp(&configs);
        for (index, cfg) in configs.into_iter().enumerate() {
            let _ = self.hardware.send(wave3::Control::BuiltinDsp(index, cfg.is_active()));
            let _ = self.controls.send(audio::Control::ChannelBuiltinDsp(index, cfg));
        }
        let _ = self
            .controls
            .send(audio::Control::SoundCheckBuiltinDsp(self.config.strips[0].builtin_dsp.clone()));
    }

    pub(crate) fn set_stream_deck_enabled(&mut self, enabled: bool) {
        self.config.stream_deck_enabled = enabled;
        self.deck_error = None;
        if enabled {
            if self.deck.is_none() {
                match stream_deck::Bridge::open() {
                    Ok(bridge) => self.deck = Some(bridge),
                    Err(error) => {
                        self.config.stream_deck_enabled = false;
                        self.deck_error = Some(error.to_string());
                    }
                }
            }
        } else {
            self.deck = None;
        }
        if self.startup == tray::StartupMode::Tray
            && let Err(error) = tray::set_startup_mode(
                tray::StartupMode::Tray,
                self.experimental_stream_deck && self.config.stream_deck_enabled,
            )
        {
            self.startup_error = Some(error);
        }
    }

    pub(crate) fn install_stream_deck_plugin(&mut self) {
        let Some(path) = find_stream_deck_plugin() else {
            self.plugin_install_status = Some(Err(
                "OpenWave.streamDeckPlugin not found next to OpenWave or in streamdeck-plugin/."
                    .into(),
            ));
            return;
        };
        match open_path_in_shell(&path) {
            Ok(()) => {
                self.plugin_install_status = Some(Ok(format!(
                    "Launched {}",
                    path.file_name().unwrap_or_default().to_string_lossy()
                )));
            }
            Err(error) => self.plugin_install_status = Some(Err(error)),
        }
    }

    pub(crate) fn send_deck_profile(&mut self, model: deck_profile::Model) {
        let result = (|| {
            let Some(path) = preset::dialog(true, preset::FileKind::StreamDeckProfile)? else {
                return Ok(None);
            };
            let levels = self.audio_levels();
            let visible = std::array::from_fn(|index| {
                levels
                    .and_then(|state| state.wave_endpoints.get(index))
                    .and_then(Option::as_ref)
                    .is_none_or(|endpoint| endpoint.visible)
            });
            deck_profile::export(&path, model, &self.config, visible)?;
            if self.deck.is_none() {
                self.deck = Some(stream_deck::Bridge::open().map_err(|error| {
                    format!("Profile saved. Could not start the Stream Deck bridge. {error}")
                })?);
                self.config.stream_deck_enabled = true;
            }
            if !deck_profile::open_in_stream_deck(&path) {
                return Ok(Some("Profile saved. Open it in Stream Deck to import."));
            }
            Ok(Some("Profile sent to Stream Deck"))
        })();
        match result {
            Ok(None) => {}
            Ok(Some(message)) => self.deck_profile_status = Some(Ok(message)),
            Err(error) => self.deck_profile_status = Some(Err(error)),
        }
    }

    fn apply_hardware_config(&self) {
        plugins::set_sandbox_enabled(self.config.vst_sandbox);
        apply_speech(&self.hardware, &self.config);
        let _ =
            self.hardware.send(wave3::Control::LowCut(self.config.low_cut, self.config.low_cut_80));
        if let Some(channel) = driver_mix::channel("SFX") {
            let _ = self.hardware.send(wave3::Control::MixLevel(
                Bus::MicrophoneFx,
                channel,
                self.config.sfx_send,
            ));
        }
        for bus in [Bus::Stream, Bus::Monitor] {
            let _ =
                self.hardware.send(wave3::Control::Master(bus, self.config.masters[bus as usize]));
        }
        for (index, strip) in self.config.strips.iter().enumerate() {
            let _ =
                self.hardware.send(wave3::Control::MixLevel(Bus::Monitor, index, strip.monitor));
            let _ = self.hardware.send(wave3::Control::MixLevel(Bus::Stream, index, strip.stream));
            for bus in Bus::ALL {
                let _ = self.hardware.send(wave3::Control::EffectsEnabled(
                    bus,
                    index,
                    strip.effects_enabled[bus as usize],
                ));
            }
            let _ = self
                .hardware
                .send(wave3::Control::BuiltinDsp(index, strip.builtin_dsp.is_active()));
        }
        for bus in Bus::ALL {
            if self.virtual_requested[bus as usize] {
                let _ = self.hardware.send(wave3::Control::Mix(bus, true));
            }
        }
        let _ =
            self.hardware.send(wave3::Control::KeepMixOnQuit(self.config.keep_kernel_mix_on_quit));
    }

    fn apply_audio_config(&self) {
        let _ = self.controls.send(audio::Control::Output(
            self.config.monitor_output.as_deref().unwrap_or(audio::AUTOMATIC_OUTPUT).to_owned(),
        ));
        let _ = self.controls.send(audio::Control::FallbackOutput(self.config.monitor_fallback));
        let _ = self.controls.send(audio::Control::ExclusiveMonitor(self.config.monitor_exclusive));
        crate::asio::set_ultra_low_latency(self.config.ultra_low_latency);
        openwave::realtime::configure_process_for_audio(self.config.ultra_low_latency);
        let _ = self.controls.send(audio::Control::UltraLowLatency(self.config.ultra_low_latency));
        let _ = self.controls.send(audio::Control::GainLock(
            self.config.gain_lock && self.hardware_restore.is_none(),
        ));
        let _ = self
            .controls
            .send(audio::Control::MonitorMaster(self.config.masters[Bus::Monitor as usize]));
        let _ = self
            .controls
            .send(audio::Control::StreamMaster(self.config.masters[Bus::Stream as usize]));
        let _ =
            self.controls.send(audio::Control::LowCut(self.config.low_cut, self.config.low_cut_80));
        for (index, (name, strip)) in
            driver_mix::CHANNELS.iter().zip(&self.config.strips).enumerate()
        {
            if index != 0 {
                let _ = self
                    .controls
                    .send(audio::Control::ExternalInput(index, strip.external_input.clone()));
            }
            let _ = self
                .controls
                .send(audio::Control::ChannelBuiltinDsp(index, self.capture_dsp(index)));
            let _ = self.controls.send(audio::Control::MonitorLevel((*name).into(), strip.monitor));
            let _ = self.controls.send(audio::Control::StreamLevel((*name).into(), strip.stream));
        }
        let _ = self.controls.send(audio::Control::Audition(self.config.audition()));
        self.apply_monitor_request();
    }

    pub(crate) fn apply_monitor_request(&self) {
        let _ = self
            .controls
            .send(audio::Control::Monitor(self.config.listen && self.monitor_takeover_ready));
    }

    fn set_monitor_takeover_ready(&mut self, ready: bool) {
        if self.monitor_takeover_ready != ready {
            self.monitor_takeover_ready = ready;
            self.apply_monitor_request();
        }
    }

    pub(crate) fn select_stream_output(&mut self, output: Option<String>) {
        self.config.stream_output = output;
        let active =
            self.device.as_ref().is_some_and(|r| r.settings.is_ok() && r.bus(Bus::Stream).enabled);
        self.sync_stream_playback(active, true);
    }

    fn sync_stream_playback(&mut self, stream_active: bool, reselected: bool) {
        let destination = self.config.stream_output.as_ref().filter(|_| stream_active);
        if self.active_stream_output.as_ref() != destination
            || (reselected && destination.is_some())
        {
            self.active_stream_output = destination.cloned();
            let _ = self
                .controls
                .send(audio::Control::StreamPlayback(self.active_stream_output.clone()));
        }
    }

    pub(crate) fn apply_master(&self, bus: Bus) {
        let level = self.config.masters[bus as usize];
        let _ = self.hardware.send(wave3::Control::Master(bus, level));
        if bus == Bus::Monitor {
            let _ = self.controls.send(audio::Control::MonitorMaster(level));
        } else {
            let _ = self.controls.send(audio::Control::StreamMaster(level));
        }
    }

    pub(crate) fn import(&mut self, path: Result<PathBuf, String>) {
        if self.hardware_restore_in_progress() {
            return;
        }
        self.import_status = Some(match path.and_then(|path| config::load_wave_link(&path)) {
            Ok((mut loaded, count)) => {
                self.hardware_restore = None;
                self.routing_restore = None;
                self.next_route_restore = Instant::now();
                self.remember_effect();
                loaded.monitor_fallback = self.config.monitor_fallback;
                loaded.listen = self.config.listen;
                loaded.audition_stream = self.config.audition_stream;
                for (index, (imported, existing)) in
                    loaded.strips.iter_mut().zip(&mut self.config.strips).enumerate()
                {
                    imported.link_faders = existing.link_faders;
                    imported.external_input = existing.external_input.take();
                    if imported.rack.is_empty() {
                        imported.rack = std::mem::take(&mut existing.rack);
                        imported.effects_enabled = existing.effects_enabled;
                    } else {
                        let _ = self.hardware.send(wave3::Control::Rack(index, RackCommand::Clear));
                        for effect in &imported.rack {
                            let _ = self.hardware.send(wave3::Control::Rack(
                                index,
                                RackCommand::Add(effect.clone()),
                            ));
                        }
                    }
                }
                if loaded.stream_output.is_some() {
                    self.virtual_requested[Bus::Stream as usize] = true;
                }
                loaded.mix_names = self.config.mix_names.clone();
                loaded.virtual_mixer = self.config.virtual_mixer.clone();
                loaded.virtual_channel_mix = self.config.virtual_channel_mix.clone();
                loaded.virtual_racks = self.config.virtual_racks.clone();
                loaded.daily_backups = self.config.daily_backups;
                self.config = loaded;
                self.apply_config();
                Ok(count)
            }
            Err(error) => Err(error),
        });
    }

    fn hardware_restore_in_progress(&self) -> bool {
        matches!(
            self.hardware_restore,
            Some(HardwareRestore::Pausing(..) | HardwareRestore::Applying(..))
        )
    }

    pub(crate) fn backup_dialog(&mut self, save: bool) {
        let path = match preset::dialog(save, preset::FileKind::OpenWaveBackup) {
            Ok(Some(path)) => path,
            Ok(None) => return,
            Err(error) => {
                self.backup_status = Some(Err(error));
                return;
            }
        };
        self.backup_status = Some(self.backup_path(&path, save));
    }

    fn prepare_backup(&mut self) -> Option<wave3::HardwareSettings> {
        self.remember_effect();
        self.config.virtual_outputs = Some(self.virtual_requested);
        self.device
            .as_ref()
            .and_then(|report| report.settings.as_ref().ok())
            .filter(|s| s.supports_wave3_uac_controls())
            .map(wave3::HardwareSettings::from)
    }

    fn backup_path(&mut self, path: &Path, save: bool) -> Result<&'static str, String> {
        if save {
            let hardware = self.prepare_backup();
            config::save_backup(path, &self.config, hardware).map(|()| {
                if hardware.is_some() {
                    "Setsu Mix backup saved with Wave:3 settings"
                } else {
                    "Setsu Mix backup saved"
                }
            })
        } else {
            config::open_backup(path).map(|(mut loaded, hardware)| {
                self.routing_restore = None;
                self.next_route_restore = Instant::now();
                for effect in loaded
                    .settings
                    .strips
                    .iter_mut()
                    .flat_map(|strip| &mut strip.rack)
                    .chain(loaded.settings.virtual_racks.values_mut().flatten())
                {
                    effect.assign_id();
                }
                if let Some(report) = &self.device {
                    for (channel, rack) in report.racks.iter().enumerate() {
                        self.removing_effects
                            .extend(rack.iter().map(|effect| (channel, effect.id)));
                    }
                }
                for channel in 0..driver_mix::CHANNELS.len() {
                    let _ = self.hardware.send(wave3::Control::Rack(channel, RackCommand::Clear));
                }
                self.virtual_requested = loaded.virtual_outputs.unwrap_or([
                    loaded.stream_output.is_some(),
                    false,
                    false,
                ]);
                for bus in Bus::ALL {
                    let enabled = self.virtual_requested[bus as usize];
                    if !enabled {
                        let _ = self.hardware.send(wave3::Control::Mix(bus, false));
                    }
                }
                self.virtual_hosts.clear();
                if let Some(graph) = &mut self.virtual_graph {
                    graph.restore(&loaded.settings);
                    let _ = self.controls.send(audio::Control::VirtualGraph(graph.clone()));
                }
                self.config = loaded;
                self.notify_restored_mixes();
                self.hardware_restore = hardware.map(HardwareRestore::Waiting);
                self.apply_config();
                self.hardware.restore_effects(&mut self.config);
                "Setsu Mix backup restored"
            })
        }
    }

    fn poll_hardware_restore(&mut self) {
        use std::sync::mpsc::{self, TryRecvError};
        let Some(pending) = self.hardware_restore.take() else {
            return;
        };
        self.hardware_restore = match pending {
            HardwareRestore::Waiting(settings) => {
                if self.device.as_ref().is_some_and(|report| report.settings.is_ok()) {
                    let (reply, result) = mpsc::channel();
                    let _ = self.controls.send(audio::Control::PauseGainLock(reply));
                    Some(HardwareRestore::Pausing(settings, result))
                } else {
                    Some(HardwareRestore::Waiting(settings))
                }
            }
            HardwareRestore::Pausing(settings, result) => match result.try_recv() {
                Err(TryRecvError::Empty) => Some(HardwareRestore::Pausing(settings, result)),
                Ok(()) | Err(TryRecvError::Disconnected) => {
                    let (reply, result) = mpsc::channel();
                    if self.hardware.send(wave3::Control::RestoreHardware(settings, reply)).is_ok()
                    {
                        Some(HardwareRestore::Applying(settings, result))
                    } else {
                        Some(HardwareRestore::Waiting(settings))
                    }
                }
            },
            HardwareRestore::Applying(settings, result) => match result.try_recv() {
                Err(TryRecvError::Empty) => Some(HardwareRestore::Applying(settings, result)),
                Err(TryRecvError::Disconnected) => Some(HardwareRestore::Waiting(settings)),
                Ok(result) => {
                    self.backup_status =
                        Some(result.map(|()| "Setsu Mix backup restored with Wave:3 settings"));
                    let _ = self.controls.send(audio::Control::GainLock(self.config.gain_lock));
                    None
                }
            },
        };
    }
}

pub(crate) fn apply_channel_level(
    controls: &audio::Controls,
    hardware: &wave3::Controller,
    bus: Bus,
    channel: usize,
    level: Level,
) {
    let name = driver_mix::CHANNELS[channel].into();
    let change = if bus == Bus::Monitor {
        audio::Control::MonitorLevel(name, level)
    } else {
        audio::Control::StreamLevel(name, level)
    };
    let _ = controls.send(change);
    let _ = hardware.send(wave3::Control::MixLevel(bus, channel, level));
}

pub(crate) fn apply_speech(hardware: &wave3::Controller, config: &config::MixerConfig) {
    let strength = if config.speech_enabled { config.speech_strength } else { 0.0 };
    speech::set_global_tuning(speech::SpeechTuning {
        dereverb: config.speech_dereverb,
        noise_suppression: config.speech_noise_suppression,
        auto_makeup: config.speech_auto_makeup,
    });
    let _ = hardware.send(wave3::Control::Speech(strength));
}

fn find_stream_deck_plugin() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        candidates.push(dir.join("OpenWave.streamDeckPlugin"));
        candidates.push(dir.join("streamdeck-plugin").join("OpenWave.streamDeckPlugin"));
    }
    candidates.into_iter().find(|p| p.is_file())
}

fn open_path_in_shell(path: &Path) -> Result<(), String> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows::Win32::UI::Shell::{
        ASSOCF_NONE, ASSOCSTR_EXECUTABLE, AssocQueryStringW, ShellExecuteW,
    };
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    use windows::core::{PCWSTR, PWSTR, w};

    let mut handler_buf = [0u16; 1024];
    let mut handler_len = handler_buf.len() as u32;
    let assoc = unsafe {
        AssocQueryStringW(
            ASSOCF_NONE,
            ASSOCSTR_EXECUTABLE,
            w!(".streamDeckPlugin"),
            w!("open"),
            Some(PWSTR(handler_buf.as_mut_ptr())),
            &mut handler_len,
        )
    };
    let is_stream_deck = assoc.is_ok()
        && handler_len > 1
        && Path::new(&std::ffi::OsString::from_wide(
            &handler_buf[..(handler_len as usize).saturating_sub(1)],
        ))
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.eq_ignore_ascii_case("StreamDeck.exe"));
    if !is_stream_deck {
        return Err(
            "Elgato Stream Deck is not installed or not associated with .streamDeckPlugin files"
                .into(),
        );
    }

    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let result = unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            PCWSTR(wide.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    if (result.0 as isize) <= 32 {
        Err(format!("Windows could not open {} (code {})", path.display(), result.0 as isize))
    } else {
        Ok(())
    }
}

pub(crate) fn write_rgba_png(
    path: &Path,
    width: u32,
    height: u32,
    rgba: &[u8],
) -> std::io::Result<()> {
    let row_bytes = 1 + (width as usize) * 4;
    let mut raw = Vec::with_capacity(row_bytes * height as usize);
    for y in 0..height as usize {
        raw.push(0u8);
        let row_start = y * (width as usize) * 4;
        raw.extend_from_slice(&rgba[row_start..row_start + (width as usize) * 4]);
    }

    let mut zlib = Vec::with_capacity(raw.len() + (raw.len() / 65535 + 1) * 5 + 6);
    zlib.push(0x78);
    zlib.push(0x01);
    let mut offset = 0usize;
    while offset < raw.len() {
        let remaining = raw.len() - offset;
        let chunk_len = remaining.min(65_535);
        let is_final = offset + chunk_len == raw.len();
        zlib.push(u8::from(is_final));
        let len_u16 = chunk_len as u16;
        zlib.extend_from_slice(&len_u16.to_le_bytes());
        zlib.extend_from_slice(&(!len_u16).to_le_bytes());
        zlib.extend_from_slice(&raw[offset..offset + chunk_len]);
        offset += chunk_len;
    }
    let adler = adler32(&raw);
    zlib.extend_from_slice(&adler.to_be_bytes());

    let mut png = Vec::with_capacity(zlib.len() + 64);
    png.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);

    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&width.to_be_bytes());
    ihdr[4..8].copy_from_slice(&height.to_be_bytes());
    ihdr[8] = 8;
    ihdr[9] = 6;
    write_png_chunk(&mut png, b"IHDR", &ihdr);
    write_png_chunk(&mut png, b"IDAT", &zlib);
    write_png_chunk(&mut png, b"IEND", &[]);

    std::fs::write(path, png)
}

fn write_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    let mut hasher = crc32fast::Hasher::new();
    hasher.update(chunk_type);
    hasher.update(data);
    out.extend_from_slice(&hasher.finalize().to_be_bytes());
}

fn adler32(data: &[u8]) -> u32 {
    const MOD: u32 = 65_521;
    let mut a: u32 = 1;
    let mut b: u32 = 0;
    for &byte in data {
        a = (a + u32::from(byte)) % MOD;
        b = (b + a) % MOD;
    }
    (b << 16) | a
}

fn probe_stream_playback(output: &str) -> Result<(), Box<dyn std::error::Error>> {
    let (receiver, controls) = audio::start();
    let levels = receiver.recv_timeout(Duration::from_secs(5))??;
    let output = levels
        .outputs
        .iter()
        .find(|candidate| candidate.label == output)
        .ok_or("The requested Stream playback endpoint is unavailable")?;
    for source in levels.sources {
        let level = Level::new(if source.name == "Music" { 0.5 } else { 0.0 });
        controls.send(audio::Control::MonitorLevel(source.name, level))?;
    }
    controls.send(audio::Control::Monitor(true))?;
    controls.send(audio::Control::StreamPlayback(Some(output.id.clone())))?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let levels =
            receiver.recv_timeout(deadline.saturating_duration_since(Instant::now()))??;
        if let audio::MonitorStatus::Unavailable(error) = levels.monitor {
            return Err(error.into());
        }
        match levels.stream_playback {
            audio::MonitorStatus::Active
                if matches!(levels.monitor, audio::MonitorStatus::Active) =>
            {
                break;
            }
            audio::MonitorStatus::Unavailable(error) => return Err(error.into()),
            _ => {}
        }
    }
    println!("Stream playback: {} (Monitor retains Music at 50%)", output.label);
    probe_buses(&[(Bus::Stream, "Game")], 1.0, MicProbe::Dry)
}

fn probe_capture_input(input: &str, channel: usize) -> Result<(), Box<dyn std::error::Error>> {
    let (receiver, controls) = audio::start();
    let levels = receiver.recv_timeout(Duration::from_secs(5))??;
    let input = levels
        .external_inputs
        .iter()
        .find(|candidate| candidate.label == input)
        .ok_or("The requested capture endpoint is unavailable")?;
    controls.send(audio::Control::ExternalInput(channel, Some(input.id.clone())))?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let levels =
            receiver.recv_timeout(deadline.saturating_duration_since(Instant::now()))??;
        match &levels.external_status[channel] {
            audio::MonitorStatus::Active => break,
            audio::MonitorStatus::Unavailable(error) => return Err(error.clone().into()),
            audio::MonitorStatus::Off => {}
        }
    }
    let name = driver_mix::CHANNELS[channel];
    println!("{name} capture: {}", input.label);
    probe_buses(&[(Bus::Stream, name)], 1.0, MicProbe::Dry)
}

enum MicProbe {
    Dry,
    LowCut,
    Speech,
    Vst(usize, Vec<PathBuf>),
}

fn probe_buses(
    buses: &[(Bus, &str)],
    master: f32,
    mic: MicProbe,
) -> Result<(), Box<dyn std::error::Error>> {
    let device = wave3::start();
    device.reports.recv_timeout(Duration::from_secs(5))?.settings?;
    let active_effects = if matches!(mic, MicProbe::Dry) {
        Vec::new()
    } else {
        match &mic {
            MicProbe::LowCut => device.send(wave3::Control::LowCut(true, false))?,
            MicProbe::Speech => device.send(wave3::Control::Speech(0.5))?,
            MicProbe::Vst(channel, paths) => {
                if paths.len() > plugins::MAX_EFFECTS {
                    return Err("The microphone rack is full".into());
                }
                for path in paths {
                    device.send(wave3::Control::Rack(
                        *channel,
                        RackCommand::Add(plugins::SavedEffect::from_path(path.clone())),
                    ))?;
                }
            }
            MicProbe::Dry => unreachable!(),
        }
        let deadline = Instant::now() + Duration::from_secs(12);
        loop {
            let report = probe_report(&device, deadline)?;
            match &mic {
                MicProbe::Vst(channel, paths) if report.racks[*channel].len() == paths.len() => {
                    for effect in &report.racks[*channel] {
                        println!("Live microphone effect: {}", effect.name);
                    }
                    break report.racks[*channel].clone();
                }
                MicProbe::LowCut if report.low_cut => break Vec::new(),
                MicProbe::Speech if report.speech == 0.5 => {
                    println!("DeepFilterNet3 speech enhancement: 50%");
                    break Vec::new();
                }
                _ => {}
            }
        }
    };
    for &(bus, source) in buses {
        device.send(wave3::Control::Master(bus, Level::new(master)))?;
        for (index, channel) in driver_mix::CHANNELS.iter().enumerate() {
            device.send(wave3::Control::MixLevel(
                bus,
                index,
                Level::new(if *channel == source { 0.5 } else { 0.0 }),
            ))?;
        }
        device.send(wave3::Control::Mix(bus, true))?;
    }
    wait_for_buses(&device, buses, true)?;
    for &(bus, source) in buses {
        println!("{}: active ({source} at 50%, master at {:.0}%)", bus.name(), master * 100.0);
    }
    std::thread::sleep(Duration::from_secs(1));
    for effect in active_effects {
        let processed = effect.processed();
        if processed == 0 {
            return Err("The VST worker processed no live audio blocks".into());
        }
        println!("VST processed {processed} live audio blocks");
    }
    for &(bus, _) in buses {
        device.send(wave3::Control::Mix(bus, false))?;
    }
    wait_for_buses(&device, buses, false)?;
    if !matches!(mic, MicProbe::Dry) {
        let deactivate = match mic {
            MicProbe::LowCut => wave3::Control::LowCut(false, false),
            MicProbe::Speech => wave3::Control::Speech(0.0),
            MicProbe::Vst(channel, _) => wave3::Control::Rack(channel, RackCommand::Clear),
            MicProbe::Dry => unreachable!(),
        };
        device.send(deactivate)?;
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let report = probe_report(&device, deadline)?;
            if !report.low_cut && report.speech == 0.0 && report.racks.iter().all(Vec::is_empty) {
                break;
            }
        }
    }
    println!("Previous driver levels restored");
    Ok(())
}

fn probe_report(
    device: &wave3::Controller,
    deadline: Instant,
) -> Result<wave3::Report, Box<dyn std::error::Error>> {
    let report = device.reports.recv_timeout(deadline.saturating_duration_since(Instant::now()))?;
    if let Some(error) = report.processing_error {
        return Err(error.into());
    }
    Ok(report)
}

fn wait_for_buses(
    device: &wave3::Controller,
    buses: &[(Bus, &str)],
    enabled: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let report = probe_report(device, deadline)?;
        for &(bus, _) in buses {
            if let Some(error) = &report.bus(bus).error {
                return Err(error.clone().into());
            }
        }
        if buses.iter().all(|&(bus, _)| report.bus(bus).enabled == enabled) {
            return Ok(());
        }
    }
}

fn probe(audition: Option<Bus>, output: Option<&str>) -> Result<(), Box<dyn std::error::Error>> {
    let (receiver, controls) = audio::start();
    let mut levels = receiver.recv_timeout(Duration::from_secs(5))??;
    if levels.sources.is_empty() {
        return Err("No Wave:3 endpoints found".into());
    }
    if let Some(audition) = audition {
        if let Some(output) = output {
            let target = if output == audio::WINDOWS_DEFAULT {
                output.to_owned()
            } else {
                levels
                    .outputs
                    .iter()
                    .find(|candidate| candidate.label == output)
                    .ok_or("The requested playback endpoint is unavailable")?
                    .id
                    .clone()
            };
            controls.send(audio::Control::Output(target))?;
        }
        for reading in &levels.sources {
            let gain = if reading.name == "Game" { 0.5 } else { 0.0 };
            let level = if audition == Bus::Monitor {
                audio::Control::MonitorLevel(reading.name.clone(), Level::new(gain))
            } else {
                audio::Control::StreamLevel(reading.name.clone(), Level::new(gain))
            };
            controls.send(level)?;
        }
        controls.send(audio::Control::Audition(audition))?;
        controls.send(audio::Control::Monitor(true))?;
    }
    let end = Instant::now() + Duration::from_secs(1);
    while let Ok(next) = receiver.recv_timeout(end.saturating_duration_since(Instant::now())) {
        let next = next?;
        levels.monitor = next.monitor;
        for (reading, next) in levels.sources.iter_mut().zip(next.sources) {
            reading.peak = reading.peak.max(next.peak);
            reading.error = next.error;
        }
    }
    for reading in &levels.sources {
        if let Some(error) = &reading.error {
            println!("{}: {error}", reading.name);
        } else {
            println!("{}: open, peak {:.4}", reading.name, reading.peak);
        }
    }
    if levels.sources.iter().any(|reading| reading.error.is_some()) {
        return Err("One or more Wave:3 inputs failed".into());
    }
    if let Some(audition) = audition {
        match levels.monitor {
            audio::MonitorStatus::Active => {
                println!("Listening to {} (Game at 50%)", audition.name())
            }
            audio::MonitorStatus::Unavailable(error) => return Err(error.into()),
            audio::MonitorStatus::Off => return Err("Monitor did not start".into()),
        }
    }
    Ok(())
}
