// the setup a new user starts with, from what they picked in the onboarding (src/renderer/mix/onboarding)
//
//   Headphones Mix   system, voice chat, music, games
//   Stream Mix       the same plus effects and the mic, not for someone who does not stream
//   Microphone FX    the mic plus effects, the windows default mic
//
// everything goes to the system source until something moves it. what is there already under the same
// name is kept as it is, so a second run adds what is missing and changes no level

use openwave::vdev::VirtualDirection;
use serde_json::Value;

use crate::auto_apps::{Auto, Group};
use crate::config::Settings;
use crate::driver_mix::{Bus, CHANNELS};
use crate::level::Level;
use crate::vdev_controller::new_endpoint;
use crate::vdev_mixer::Route;

const SYSTEM: &str = "System";
const EFFECTS: &str = "Effects";
const MIC_MIX: &str = "Microphone FX";

const ON: Level = Level { gain: 1.0, muted: false };
const OFF: Level = Level { gain: 1.0, muted: true };

fn find(config: &Settings, name: &str, direction: VirtualDirection) -> Option<String> {
    let mut devices = config.virtual_mixer.devices.iter();
    devices
        .find(|d| d.spec.direction == direction && d.spec.name.eq_ignore_ascii_case(name))
        .map(|d| d.spec.id.clone())
}

fn source(config: &mut Settings, name: &str, headphones: Level) -> Result<String, String> {
    if let Some(id) = find(config, name, VirtualDirection::Input) {
        return Ok(id);
    }
    let endpoint = new_endpoint(name, VirtualDirection::Input, None)?;
    let id = endpoint.spec.id.clone();
    config.virtual_mixer.devices.push(endpoint);
    let mix = config.virtual_channel_mix.entry(id.clone()).or_default();
    mix.levels[Bus::Stream as usize] = ON;
    mix.levels[Bus::Monitor as usize] = headphones;
    Ok(id)
}

/// starter {mic: {id, name} | null, sources: {games, voice, music, browser, effects}, auto: {games, ...}, stream, defaults}
pub fn apply(config: &mut Settings, body: &Value) -> Result<(), String> {
    let defaults = body["defaults"] != false;
    source(config, SYSTEM, ON)?;
    for group in [Group::Voice, Group::Music, Group::Games, Group::Browser] {
        if body["sources"][group.key()] != true {
            continue;
        }
        let taken = config.auto_apps.iter().find(|auto| auto.group == group).map(|a| a.channel.clone());
        let channel = match taken {
            Some(id) => id,
            None => source(config, group.source(), ON)?,
        };
        config.auto_apps.retain(|auto| auto.group != group);
        config.auto_apps.push(Auto { group, on: body["auto"][group.key()] != false, channel });
    }
    let effects = match body["sources"]["effects"] == true {
        // sounds for the others, the user would hear their soundboard twice
        true => Some(source(config, EFFECTS, OFF)?),
        false => None,
    };
    for (bus, name) in [(Bus::Monitor, "Headphones Mix"), (Bus::Stream, "Stream Mix")] {
        // the sends into it are set either way, for when it gets added later
        let wanted = bus != Bus::Stream || body["stream"] != false;
        if wanted && !config.virtual_mixer.devices.iter().any(|d| d.bus == Some(bus)) {
            let endpoint = new_endpoint(name, VirtualDirection::Output, Some(bus))?;
            config.virtual_mixer.devices.push(endpoint);
        }
    }

    let mut talks = Vec::from_iter(effects);
    if body["mic"].is_object() {
        let device = body["mic"]["id"].as_str().unwrap_or_default();
        let there = config.strips.iter().position(|s| s.external_input.as_deref() == Some(device));
        let strip = match there {
            Some(strip) => strip,
            None => {
                let add = serde_json::json!({ "op": "add", "device": device, "name": body["mic"]["name"] });
                let strip = crate::mic_effects::edit_inputs(config, &add)?;
                config.strips[strip].stream = ON;
                strip
            }
        };
        talks.push(CHANNELS[strip].to_owned());
    }
    // without a mic windows keeps its own default, a mix nobody talks into would only confuse
    if body["mic"].is_object() {
        let mix = match find(config, MIC_MIX, VirtualDirection::Output) {
            Some(id) => id,
            None => {
                let endpoint = new_endpoint(MIC_MIX, VirtualDirection::Output, None)?;
                let id = endpoint.spec.id.clone();
                config.virtual_mixer.devices.push(endpoint);
                id
            }
        };
        let routes = &mut config.virtual_mixer.routes;
        for input in talks {
            if !routes.iter().any(|route| route.input == input && route.output == mix) {
                routes.push(Route { input, output: mix.clone(), level: ON });
            }
        }
        if defaults {
            config.lock_capture.get_or_insert_with(|| MIC_MIX.into());
        }
    }
    if defaults {
        config.lock_playback.get_or_insert_with(|| SYSTEM.into());
    }
    config.virtual_mixer.setup_finished = true;
    config.virtual_mixer.validate()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn plan() -> Value {
        json!({
            "mic": { "id": "{0.0.1.00000000}.{mic}", "name": "Microphone (Yeti)" },
            "sources": { "games": true, "voice": true, "music": true, "browser": false, "effects": true },
            "auto": { "games": true, "voice": true, "music": false, "browser": true },
        })
    }

    fn sends(config: &Settings, name: &str) -> (bool, bool) {
        let id = find(config, name, VirtualDirection::Input).unwrap();
        let levels = config.virtual_channel_mix[&id].levels;
        (!levels[Bus::Monitor as usize].muted, !levels[Bus::Stream as usize].muted)
    }

    #[test]
    fn a_new_pc_gets_headphones_stream_and_microphone_fx() {
        let mut config = Settings::default();
        apply(&mut config, &plan()).unwrap();
        let names: Vec<_> = config.virtual_mixer.devices.iter().map(|d| d.spec.name.as_str()).collect();
        assert_eq!(names, ["System", "Voice Chat", "Music", "Games", "Effects", "Headphones Mix", "Stream Mix", "Microphone FX"]);
        for name in ["System", "Voice Chat", "Music", "Games"] {
            assert_eq!(sends(&config, name), (true, true), "{name}");
        }
        // the others hear the soundboard, the headphones do not
        assert_eq!(sends(&config, "Effects"), (false, true));
        let mic = &config.strips[0];
        assert_eq!((mic.monitor.muted, mic.stream.muted), (true, false));
        let mix = find(&config, "Microphone FX", VirtualDirection::Output).unwrap();
        let into: Vec<_> = config.virtual_mixer.routes.iter().map(|r| (r.input.clone(), r.output == mix, r.level.muted)).collect();
        let effects = find(&config, "Effects", VirtualDirection::Input).unwrap();
        assert_eq!(into, [(effects, true, false), ("Mic In".into(), true, false)]);
        assert_eq!(config.lock_playback.as_deref(), Some("System"));
        assert_eq!(config.lock_capture.as_deref(), Some("Microphone FX"));
        let autos: Vec<_> = config.auto_apps.iter().map(|a| (a.group, a.on)).collect();
        assert_eq!(autos, [(Group::Voice, true), (Group::Music, false), (Group::Games, true)]);
    }

    #[test]
    fn a_second_run_changes_nothing() {
        let mut config = Settings::default();
        apply(&mut config, &plan()).unwrap();
        config.strips[0].stream = OFF;
        let before = config.clone();
        apply(&mut config, &plan()).unwrap();
        assert!(config == before);
    }

    #[test]
    fn someone_who_does_not_stream_gets_no_stream_mix() {
        let mut config = Settings::default();
        let mut plan = plan();
        plan["stream"] = json!(false);
        apply(&mut config, &plan).unwrap();
        assert!(!config.virtual_mixer.devices.iter().any(|d| d.bus == Some(Bus::Stream)));
        assert_eq!(sends(&config, "Games"), (true, true));
        assert!(config.virtual_mixer.without_stream());
    }

    #[test]
    fn windows_keeps_its_defaults_when_asked_to() {
        let mut config = Settings::default();
        let mut plan = plan();
        plan["defaults"] = json!(false);
        apply(&mut config, &plan).unwrap();
        assert_eq!((config.lock_playback, config.lock_capture), (None, None));
    }

    #[test]
    fn no_mic_leaves_the_windows_mic_alone() {
        let mut config = Settings::default();
        let mut plan = plan();
        plan["mic"] = Value::Null;
        apply(&mut config, &plan).unwrap();
        assert!(find(&config, "Microphone FX", VirtualDirection::Output).is_none());
        assert_eq!(config.lock_capture, None);
    }
}
