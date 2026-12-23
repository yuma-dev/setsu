// wave link 3 (store app, LocalState\Settings.json) -> openwave universal mode config. eval only.
// every wl3 software input becomes a virtual playback device, every mix a virtual capture device,
// and each per-mix volume maps to a shared bus fader or an independent custom send.
use std::collections::HashMap;
use std::path::Path;

use openwave::vdev::{VirtualDeviceSpec, VirtualDirection};
use serde_json::Value;

use crate::config::MixerConfig;
use crate::driver_mix::{self, Bus};
use crate::level::Level;
use crate::plugins::SavedEffect;
use crate::vdev_mixer::{Endpoint, Route};

pub struct Report {
    pub config: MixerConfig,
    pub lines: Vec<String>,
    // capture endpoint ids in strip order: Mic In, Aux 1
    pub captures: Vec<String>,
    // (wl3 executable or aumid, virtual input name)
    pub app_routes: Vec<(String, String)>,
}

fn uuid(n: u64) -> String {
    format!("0e7a0000-0000-4000-8000-{n:012x}")
}

fn spec(id: String, name: &str, direction: VirtualDirection) -> VirtualDeviceSpec {
    VirtualDeviceSpec {
        id,
        name: name.into(),
        direction,
        sample_rate: 48_000,
        channels: 2,
    }
}

fn f(value: &Value) -> f32 {
    value.as_f64().unwrap_or(0.0) as f32
}

// WL3 maps virtual endpoint masters to Windows volume scalars. The Elgato
// endpoints on this PC span -96..0 dB. Per-send levels are separate controls.
fn endpoint_gain(scalar: f32) -> f32 {
    if scalar <= 0.0 {
        return 0.0;
    }
    let floor = 10.0_f32.powf(-96.0 / 35.0);
    (floor + (1.0 - floor) * scalar.min(1.0)).powf(1.75)
}

fn app_target(app: &Value) -> Option<String> {
    let Some(process) = app["ProcessName"].as_str().filter(|s| !s.is_empty()) else {
        return app["Aumid"].as_str().map(str::to_owned);
    };
    // WL3 can record Zen's updater as the audio owner.
    if process.eq_ignore_ascii_case("updater")
        && app["DisplayName"] == "Zen"
        && app["FallbackIcon"]
            .as_str()
            .and_then(|v| Path::new(v).file_name())
            .is_some_and(|v| v.eq_ignore_ascii_case("zen.exe"))
    {
        return Some("zen.exe".into());
    }
    Some(if process.to_ascii_lowercase().ends_with(".exe") {
        process.to_owned()
    } else {
        format!("{process}.exe")
    })
}

pub(crate) fn rack(input: &Value, lines: &mut Vec<String>, label: &str) -> Vec<SavedEffect> {
    let mut rack = Vec::new();
    for plugin in input["AudioPluginConfigurations"].as_array().into_iter().flatten() {
        let name = plugin["Name"].as_str().unwrap_or("?");
        let path = plugin["FilePath"].as_str().unwrap_or("");
        let bypass = plugin["BypassState"].as_bool().unwrap_or(false);
        if path.is_empty() {
            lines.push(format!("{label}: skipped built in {name} (bypass {bypass})"));
            continue;
        }
        let state = plugin["ParameterState"].as_str().filter(|s| !s.is_empty());
        let decoded = match state.map(crate::legacy_effects::decode_state) {
            Some(Ok(bytes)) => Some(bytes),
            Some(Err(error)) => {
                lines.push(format!(
                    "{label}: {name} state not decoded ({error}), loads with defaults"
                ));
                None
            }
            None => None,
        };
        let mut effect = SavedEffect::from_legacy(
            path.into(),
            decoded.as_deref(),
            plugin["Id"].as_str().unwrap_or(name).into(),
            [true; Bus::ALL.len()],
        );
        effect.enabled = !bypass;
        effect.assign_id();
        lines.push(format!(
            "{label}: {name} {} state {}",
            if bypass { "(bypassed)" } else { "" },
            decoded.as_ref().map_or("none".into(), |b| format!("{} bytes", b.len()))
        ));
        rack.push(effect);
    }
    rack
}

pub fn convert(path: &Path) -> Result<Report, String> {
    let text = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    let root: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let mixer = &root["MixerConfiguration"];
    let mixes = mixer["MixSettings"].as_object().ok_or("no MixSettings")?;
    let inputs = mixer["InputSettings"].as_object().ok_or("no InputSettings")?;
    let order: Vec<&str> = root["General"]["SortedMixList"]
        .as_array()
        .map(|list| list.iter().filter_map(Value::as_str).collect())
        .unwrap_or_else(|| mixes.keys().map(String::as_str).collect());

    let mut config = MixerConfig::default();
    let mut lines = Vec::new();
    let mut next = 0;
    let mut alloc = || {
        next += 1;
        uuid(next)
    };

    // A microphone mix can contain arbitrary inputs. Use independent sends,
    // even if Windows currently has this mix selected as the default.
    let mut outputs: HashMap<String, (String, Option<Bus>)> = HashMap::new();
    let mut custom = 0;
    for key in &order {
        let mix = &mixes[*key];
        let name = mix["Name"].as_str().unwrap_or(key);
        let volume = endpoint_gain(f(&mix["Volume"]))
            * if mix["IsMuted"].as_bool() == Some(true) { 0.0 } else { 1.0 };
        let hardware =
            mix["OutputDevices"].as_array().and_then(|o| o.first()).and_then(|o| o["Id"].as_str());
        let bus = if name == "Stream Mix" {
            Some(Bus::Stream)
        } else if name == "Personal Mix" {
            Some(Bus::Monitor)
        } else {
            None
        };
        let id = alloc();
        let ours = match (bus, name) {
            (Some(Bus::Monitor), _) => crate::starter::MY_MIX,
            (None, "Microphone FX") => crate::starter::MIC_MIX,
            _ => name,
        };
        let mut endpoint = Endpoint {
            spec: spec(id.clone(), ours, VirtualDirection::Output),
            bus,
            master: None,
            playback: None,
        };
        match bus {
            Some(Bus::Monitor) => {
                config.monitor_output = hardware.map(str::to_owned);
                config.listen = hardware.is_some();
                config.masters[Bus::Monitor as usize] = Level::new(volume);
            }
            Some(Bus::Stream) => config.masters[Bus::Stream as usize] = Level::new(volume),
            Some(Bus::MicrophoneFx) => {}
            None => {
                custom += 1;
                if custom > 3 {
                    lines.push(format!("mix {name}: dropped, openwave allows 3 extra mixes"));
                    continue;
                }
                endpoint.master = Some(Level::new(volume));
                endpoint.playback = hardware.map(str::to_owned);
            }
        }
        lines.push(format!(
            "mix {name} -> {} {}",
            bus.map_or("custom".into(), |b| format!("{b:?} bus")),
            hardware.map_or("".into(), |h| format!("plays on {h}"))
        ));
        outputs.insert(key.to_string(), (id, bus));
        config.virtual_mixer.devices.push(endpoint);
    }

    // inputs. software inputs become virtual playback devices, hardware ones fill strips Mic In then Aux 1
    let mut captures = Vec::new();
    let mut app_routes = Vec::new();
    let input_order: Vec<String> = root["General"]["SortedInputList"]
        .as_array()
        .map(|l| l.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect())
        .unwrap_or_default();
    let mut keys: Vec<&String> = inputs.keys().collect();
    keys.sort_by_key(|k| input_order.iter().position(|o| o == *k).unwrap_or(usize::MAX));
    let hardware_slots =
        [driver_mix::channel("Mic In").unwrap(), driver_mix::channel("Aux 1").unwrap()];
    for key in keys {
        let input = &inputs[key];
        let name = input["InputName"].as_str().unwrap_or(key);
        if input["IsHiddenFromMixes"].as_bool() == Some(true) {
            lines.push(format!("input {name}: hidden in wave link, skipped"));
            continue;
        }
        let master = endpoint_gain(f(&input["MasterVolume"]));
        let master_mute = input["MasterMute"].as_bool() == Some(true);
        let software =
            input["DeviceSettings"]["DeviceType"].as_str() == Some("WaveSoftwareInputDevice");
        let route_id: String;
        if software {
            route_id = alloc();
            config.virtual_mixer.devices.push(Endpoint {
                spec: spec(route_id.clone(), name, VirtualDirection::Input),
                bus: None,
                master: None,
                playback: None,
            });
            // a mute there did not reach obs, here it does. it was still meant for the whole source
            let own = Level { gain: master.clamp(0.0, 1.0), muted: master_mute };
            config.source_volumes.insert(route_id.clone(), own);
            let effects = rack(input, &mut lines, name);
            if !effects.is_empty() {
                config.virtual_racks.insert(route_id.clone(), effects);
            }
            for app in input["AudioAppConfigurations"].as_array().into_iter().flatten() {
                let exe = app_target(app);
                if let Some(exe) = exe {
                    app_routes.push((exe, name.to_owned()));
                }
            }
        } else {
            let slot = captures.len();
            let Some(&strip) = hardware_slots.get(slot) else {
                lines.push(format!("input {name}: no free hardware strip, skipped"));
                continue;
            };
            let device = input["DeviceSettings"]["DeviceId"].as_str().unwrap_or("").to_owned();
            captures.push(device.clone());
            let strip_cfg = &mut config.strips[strip];
            strip_cfg.external_input = Some(device);
            strip_cfg.alias = Some(name.to_owned());
            strip_cfg.rack = rack(input, &mut lines, name);
            route_id = driver_mix::CHANNELS[strip].to_owned();
        }
        // explicit route for every output: listed mixes get their volume, the rest are muted
        let volumes = &input["VolumeForMix"];
        let mutes = &input["MuteForMix"];
        let listed: Vec<&str> =
            input["MixerIds"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
        let mut sends = Vec::new();
        let (share, share_mute) = if software { (1.0, false) } else { (master, master_mute) };
        for (mix, (output, bus)) in &outputs {
            let on = listed.contains(&mix.as_str());
            let gain = (f(&volumes[mix]) * share).clamp(0.0, 1.0);
            let muted = !on || share_mute || mutes[mix].as_bool() == Some(true);
            let level = Level { gain: if on { gain } else { 1.0 }, muted };
            // The headphone renderer reads the channel faders directly. A route
            // override here would bypass future fader changes on the virtual bus.
            if let Some(target @ (Bus::Stream | Bus::Monitor)) = *bus {
                if software {
                    config.virtual_channel_mix.entry(route_id.clone()).or_default().levels
                        [target as usize] = level;
                } else {
                    let strip = &mut config.strips[hardware_slots[captures.len() - 1]];
                    if target == Bus::Stream {
                        strip.stream = level;
                    } else {
                        strip.monitor = level;
                    }
                }
            } else {
                config.virtual_mixer.routes.push(Route {
                    input: route_id.clone(),
                    output: output.clone(),
                    level,
                });
            }
            if !muted {
                sends.push(format!(
                    "{} {gain:.3}",
                    mixes[mix.as_str()]["Name"].as_str().unwrap_or(mix)
                ));
            }
        }
        sends.sort();
        lines.push(format!(
            "input {name} ({}) -> {}",
            if software { "virtual" } else { "hardware" },
            if sends.is_empty() { "nothing".into() } else { sends.join(", ") }
        ));
    }
    for (exe, input) in &app_routes {
        // store app ids (aumid) have no exe to match on
        if !exe.to_ascii_lowercase().ends_with(".exe") {
            lines.push(format!("app {exe}: store app, route it again by hand"));
            continue;
        }
        let device = config
            .virtual_mixer
            .devices
            .iter()
            .find(|d| d.spec.direction == VirtualDirection::Input && d.spec.name == *input);
        if let Some(channel) = device.map(|d| d.spec.id.clone()) {
            config
                .auto_app_routes
                .push(crate::app_routing::SavedRoute { executable: exe.clone(), channel });
        }
    }
    config.virtual_mixer.setup_finished = true;
    config.virtual_outputs =
        Some(Bus::ALL.map(|bus| config.virtual_mixer.devices.iter().any(|d| d.bus == Some(bus))));
    config.virtual_mixer.validate()?;
    Ok(Report { config, lines, captures, app_routes })
}

// Replay a short local fixture through the imported chain without opening any devices.
pub fn dump_rack_parameters(settings: &Path, label: &str) -> Result<(), String> {
    let cfg = convert(settings)?.config;
    let effects = cfg
        .strips
        .iter()
        .find(|s| s.alias.as_deref() == Some(label))
        .map(|s| &s.rack)
        .or_else(|| {
            cfg.virtual_mixer
                .devices
                .iter()
                .find(|d| d.spec.name == label)
                .and_then(|d| cfg.virtual_racks.get(&d.spec.id))
        })
        .ok_or("No matching rack")?;
    for effect in effects.iter().filter(|e| e.enabled) {
        println!("## {}", effect.file_label());
        for (id, name, unit, value) in crate::plugins::dump_parameters(effect)? {
            println!("{id}\t{name}\t{unit}\t{value:.6}");
        }
    }
    Ok(())
}

pub fn render_rack(settings: &Path, label: &str, input: &Path, out: &Path) -> Result<(), String> {
    let cfg = convert(settings)?.config;
    let effects = cfg
        .strips
        .iter()
        .find(|s| s.alias.as_deref() == Some(label))
        .map(|s| &s.rack)
        .or_else(|| {
            cfg.virtual_mixer
                .devices
                .iter()
                .find(|d| d.spec.name == label)
                .and_then(|d| cfg.virtual_racks.get(&d.spec.id))
        })
        .ok_or("No matching rack")?;
    let size = input.metadata().map_err(|e| e.to_string())?.len();
    if size == 0 || size % 8 != 0 || size > 60 * 48000 * 8 {
        return Err("Expected up to 60 seconds of stereo f32le".into());
    }
    let raw = std::fs::read(input).map_err(|e| e.to_string())?;
    let mut frames =
        bytemuck::try_cast_slice::<u8, [f32; 2]>(&raw).map_err(|e| e.to_string())?.to_vec();
    std::fs::create_dir_all(out).map_err(|e| e.to_string())?;
    if std::env::var_os("OW_REALTIME_REPLAY").is_some() {
        let host = crate::mic_chain::start(effects)?;
        let latency = host.status.latency_frames();
        let mut rack = crate::mic_chain::CaptureRack::new(host.shared.clone());
        let packet_size = std::env::var("OW_REPLAY_PACKET")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(480)
            .clamp(48, 1920);
        frames.resize(frames.len() + latency + 4800, [0.; 2]);
        let start = std::time::Instant::now();
        for (i, packet) in frames.chunks_mut(packet_size).enumerate() {
            let at = start + std::time::Duration::from_secs_f64((i * packet_size) as f64 / 48000.);
            std::thread::sleep(at.saturating_duration_since(std::time::Instant::now()));
            rack.process(packet);
        }
        println!("latency={latency} misses={} overruns={}", rack.misses, rack.overruns);
        std::fs::write(out.join("realtime.f32"), bytemuck::cast_slice(&frames))
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    for (i, effect) in effects.iter().filter(|e| e.enabled).enumerate() {
        let path = out.join(format!("stage-{}.f32", i + 1));
        println!("{} -> {}", effect.file_label(), path.display());
        crate::plugins::render_preview(effect, &mut frames, 48000, || true)?;
        if frames.iter().flatten().any(|v| !v.is_finite()) {
            return Err("Non-finite plugin output".into());
        }
        std::fs::write(path, bytemuck::cast_slice(&frames)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn physical_and_virtual_monitor_use_the_same_fader() {
        let data = json!({"MixerConfiguration":{
            "MixSettings":{"a":{"Name":"Personal Mix","Volume":1,"OutputDevices":[{"Id":"headset"}]},
                "b":{"Name":"Stream Mix","Volume":1}},
            "InputSettings":{"source":{"InputName":"Music","MasterVolume":0.3,
                "DeviceSettings":{"DeviceType":"WaveSoftwareInputDevice"},
                "MixerIds":["a"],"VolumeForMix":{"a":1}}}
        }});
        let file = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(file.path(), data.to_string()).unwrap();
        let cfg = convert(file.path()).unwrap().config;
        assert!(cfg.listen);
        assert_eq!(cfg.monitor_output.as_deref(), Some("headset"));
        let channel = cfg.virtual_channel_mix.values().next().unwrap();
        assert_eq!(channel.gain(Bus::Monitor), 1.0);
        let own = cfg.source_volumes.values().next().unwrap();
        assert!((own.gain - 0.122507).abs() < 0.00001);
        assert_eq!(channel.gain(Bus::Stream), 0.0);
        assert!(cfg.virtual_mixer.routes.is_empty());
    }

    #[test]
    fn mic_fx_has_independent_sends_and_tv_has_its_own_master() {
        let data = json!({"General":{"SortedInputList":["x","h","fx","tv"]},"MixerConfiguration":{
            "DefaultDeviceSettings":{"DefaultInputDeviceId":"mic-device"},
            "MixSettings":{"m":{"Name":"Microphone FX","Volume":0.8,"DeviceId":"mic-device"},
                "t":{"Name":"TV ONLY","Volume":1,"OutputDevices":[{"Id":"display"}]}},
            "InputSettings":{
                "x":{"InputName":"XLR","MasterVolume":1,"DeviceSettings":{"DeviceId":"x-id"},
                    "MixerIds":["m"],"VolumeForMix":{"m":0.69}},
                "h":{"InputName":"Headset","MasterVolume":1,"DeviceSettings":{"DeviceId":"h-id"},
                    "MixerIds":["m"],"VolumeForMix":{"m":1}},
                "fx":{"InputName":"Effects","MasterVolume":1,"DeviceSettings":{"DeviceType":"WaveSoftwareInputDevice"},
                    "MixerIds":["m"],"VolumeForMix":{"m":0.5}},
                "tv":{"InputName":"Speaker","MasterVolume":1,"DeviceSettings":{"DeviceType":"WaveSoftwareInputDevice"},
                    "MixerIds":["t"],"VolumeForMix":{"t":1}}
            }
        }});
        let file = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(file.path(), data.to_string()).unwrap();
        let report = convert(file.path()).unwrap();
        assert_eq!(report.captures, ["x-id", "h-id"]);
        let mut cfg = report.config.virtual_mixer.clone();
        let id =
            |name: &str| cfg.devices.iter().find(|d| d.spec.name == name).unwrap().spec.id.clone();
        let (mic, tv, fx, speaker) =
            (id("Mic FX"), id("TV ONLY"), id("Effects"), id("Speaker"));
        assert_eq!(cfg.custom_level(&mic, "Mic In").unwrap().effective(), 0.69);
        assert_eq!(cfg.custom_level(&mic, "Aux 1").unwrap().effective(), 1.);
        assert_eq!(cfg.custom_level(&mic, &fx).unwrap().effective(), 0.5);
        assert_eq!(cfg.custom_level(&mic, &speaker).unwrap().effective(), 0.);
        assert_eq!(cfg.custom_level(&tv, &speaker).unwrap().effective(), 1.);
        assert_eq!(cfg.custom_level(&tv, "Mic In").unwrap().effective(), 0.);
        cfg.set_master(&tv, Level::new(0.));
        assert_eq!(cfg.custom_level(&mic, "").unwrap().effective(), endpoint_gain(0.8));
        assert_eq!(cfg.custom_level(&tv, "").unwrap().effective(), 0.);
    }

    #[test]
    fn gains_match_elgato_endpoint_readback() {
        for (slider, db) in [(0.3, -18.2368), (0.85, -2.4655), (0.7211, -4.9595)] {
            assert!((20.0 * endpoint_gain(slider).log10() - db).abs() < 0.001);
        }
        assert_eq!(endpoint_gain(0.0), 0.0);
        assert_eq!(endpoint_gain(1.0), 1.0);
    }

    #[test]
    fn resolve_only_identified_zen_updater() {
        let mut app =
            json!({"ProcessName":"updater","DisplayName":"Zen","FallbackIcon":"C:/Zen/zen.exe"});
        assert_eq!(app_target(&app).as_deref(), Some("zen.exe"));
        app["DisplayName"] = json!("Another app");
        assert_eq!(app_target(&app).as_deref(), Some("updater.exe"));
        assert_eq!(app_target(&json!({"Aumid":"package!App"})).as_deref(), Some("package!App"));
    }
}
