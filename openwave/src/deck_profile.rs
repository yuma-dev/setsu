use crate::config::MixerConfig;
use crate::driver_mix::{Bus, CHANNELS};
use crate::stream_deck::{DECK_LOCAL, DECK_STREAM, deck_id};
use serde_json::{Map, Value, json};
use std::io::{Seek, Write};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::Path;
use windows::Win32::UI::Shell::{
    ASSOCF_NONE, ASSOCSTR_EXECUTABLE, AssocQueryStringW, SEE_MASK_FLAG_NO_UI, SHELLEXECUTEINFOW,
    ShellExecuteExW,
};
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, SW_SHOWNORMAL};
use windows::core::{PCWSTR, PWSTR, w};
use zip::{ZipWriter, write::SimpleFileOptions};

const INPUT: (&str, &str) = ("com.elgato.wavelink.inputaction", "Input");
const OUTPUT: (&str, &str) = ("com.elgato.wavelink.outputaction", "Output");
const EFFECT: (&str, &str) = ("com.elgato.wavelink.effectaction", "Effect");
const PREVIOUS: (&str, &str) = ("com.elgato.streamdeck.page.previous", "Previous Page");
const NEXT: (&str, &str) = ("com.elgato.streamdeck.page.next", "Next Page");
const MUTE: u8 = 0;
const ADJUST_VOLUME: u8 = 2;
const TOGGLE_RACK: u8 = 4;

#[derive(Clone, Copy)]
pub struct Model {
    pub name: &'static str,
    code: &'static str,
    columns: usize,
    rows: usize,
    encoders: usize,
}

pub const MODELS: [Model; 8] = [
    Model {
        name: "Stream Deck (original)",
        code: "20GAA9901",
        columns: 5,
        rows: 3,
        encoders: 0,
    },
    Model {
        name: "Stream Deck (15-key rev. 2)",
        code: "20GAA9902",
        columns: 5,
        rows: 3,
        encoders: 0,
    },
    Model {
        name: "Stream Deck MK.2",
        code: "20GBA9901",
        columns: 5,
        rows: 3,
        encoders: 0,
    },
    Model {
        name: "Stream Deck Mini",
        code: "20GAI9901",
        columns: 3,
        rows: 2,
        encoders: 0,
    },
    Model {
        name: "Stream Deck XL",
        code: "20GAT9902",
        columns: 8,
        rows: 4,
        encoders: 0,
    },
    Model {
        name: "Stream Deck Neo",
        code: "20GBJ9901",
        columns: 4,
        rows: 2,
        encoders: 0,
    },
    Model {
        name: "Stream Deck +",
        code: "20GBD9901",
        columns: 4,
        rows: 2,
        encoders: 4,
    },
    Model {
        name: "Stream Deck + XL",
        code: "20GBX9901",
        columns: 9,
        rows: 4,
        encoders: 6,
    },
];

#[derive(Default)]
struct Page {
    name: String,
    keys: Vec<Value>,
    dials: Vec<Value>,
}

fn id() -> Result<String, String> {
    let guid = windows::core::GUID::new().map_err(|error| error.to_string())?;
    Ok(format!("{guid:?}").trim_matches(['{', '}']).to_ascii_lowercase())
}

fn action((uuid, name): (&str, &str), title: &str, settings: Value) -> Result<Value, String> {
    Ok(json!({
        "ActionID": id()?,
        "UUID": uuid,
        "Name": name,
        "LinkedTitle": true,
        "State": 0,
        "Settings": settings,
        "States": [{
            "Title": title,
            "ShowTitle": true,
            "FontSize": 10,
            "TitleColor": "#FFFFFF"
        }]
    }))
}

fn mixer_action(
    bus: Bus,
    input: Option<(&str, &str)>,
    kind: u8,
    dial: bool,
    step: i8,
) -> Result<Value, String> {
    let name = input.map_or(bus.name(), |(_, label)| label);
    let title = match kind {
        MUTE => format!("{name}\nMute"),
        TOGGLE_RACK => format!("{name}\nEffects"),
        _ if dial => name.to_owned(),
        _ => format!("{name}\n{step:+}%"),
    };
    let mut settings = json!({
        "actionType": kind,
        "mixerID": if bus == Bus::Stream { DECK_STREAM } else { DECK_LOCAL },
        "actionStyle": if dial { 0 } else if kind == ADJUST_VOLUME { 3 } else { 1 },
        "isColored": true,
        "volValue": step
    });
    if let Some((channel, label)) = input {
        settings["identifier"] = json!(deck_id(channel));
        settings["name"] = json!(label);
    }
    let action_id = if kind == TOGGLE_RACK {
        EFFECT
    } else if input.is_some() {
        INPUT
    } else {
        OUTPUT
    };
    action(action_id, &title, settings)
}

fn mixer_keys(bus: Bus, input: Option<(&str, &str)>, keys: &mut Vec<Value>) -> Result<(), String> {
    keys.push(mixer_action(bus, input, MUTE, false, 0)?);
    keys.push(mixer_action(bus, input, ADJUST_VOLUME, false, -5)?);
    keys.push(mixer_action(bus, input, ADJUST_VOLUME, false, 5)?);
    if input.is_some() {
        keys.push(mixer_action(bus, input, TOGGLE_RACK, false, 0)?);
    }
    Ok(())
}

fn pages(model: Model, channels: &[(&str, &str)]) -> Result<Vec<Page>, String> {
    let mut pages = Vec::new();
    let capacity = model.columns * model.rows - 2;
    if model.encoders == 0 {
        for bus in [Bus::Monitor, Bus::Stream] {
            let mut page = Page { name: format!("{} master", bus.name()), ..Page::default() };
            mixer_keys(bus, None, &mut page.keys)?;
            pages.push(page);
        }
    } else {
        let mut page = Page { name: "Masters".into(), ..Page::default() };
        for bus in [Bus::Monitor, Bus::Stream] {
            page.keys.push(mixer_action(bus, None, MUTE, false, 0)?);
            page.dials.push(mixer_action(bus, None, ADJUST_VOLUME, true, 2)?);
        }
        pages.push(page);
    }
    let inputs_per_page = if model.encoders == 0 { capacity / 4 } else { model.encoders };
    for bus in [Bus::Monitor, Bus::Stream] {
        for (index, group) in channels.chunks(inputs_per_page).enumerate() {
            let mut page = Page {
                name: format!("{} {}", bus.name(), index + 1),
                ..Page::default()
            };
            for &input in group {
                if model.encoders == 0 {
                    mixer_keys(bus, Some(input), &mut page.keys)?;
                } else {
                    page.keys.push(mixer_action(bus, Some(input), MUTE, false, 0)?);
                    page.dials.push(mixer_action(bus, Some(input), ADJUST_VOLUME, true, 2)?);
                }
            }
            if model.encoders > 0 {
                for &input in group.iter().take(capacity - page.keys.len()) {
                    page.keys.push(mixer_action(bus, Some(input), TOGGLE_RACK, false, 0)?);
                }
            }
            pages.push(page);
        }
    }
    Ok(pages)
}

fn manifest(
    archive: &mut ZipWriter<impl Write + Seek>,
    path: &str,
    data: &Value,
) -> Result<(), String> {
    archive.start_file(path, SimpleFileOptions::default()).map_err(|error| error.to_string())?;
    serde_json::to_writer(archive, data).map_err(|error| error.to_string())
}

fn archive(file: impl Write + Seek, model: Model, channels: &[(&str, &str)]) -> Result<(), String> {
    let mut archive = ZipWriter::new(file);
    manifest(
        &mut archive,
        "package.json",
        &json!({
            "AppVersion": "7.3.0.22513",
            "DeviceModel": model.code,
            "DeviceSettings": null,
            "FormatVersion": 1,
            "OSType": "Windows",
            "OSVersion": "10.0.22000",
            "RequiredPlugins": ["com.elgato.wavelink", "com.elgato.streamdeck.page"]
        }),
    )?;
    let root = format!("Profiles/{}.sdProfile", id()?.to_ascii_uppercase());
    manifest(&mut archive, "Resources/manifest.json", &json!({"resources": {}}))?;
    let pages = pages(model, channels)?;
    let page_ids = (0..pages.len()).map(|_| id()).collect::<Result<Vec<_>, _>>()?;
    manifest(
        &mut archive,
        &format!("{root}/manifest.json"),
        &json!({
            "Name": "Setsu Mix",
            "Device": {"Model": model.code, "UUID": ""},
            "Pages": {"Current": page_ids[0], "Default": page_ids[0], "Pages": page_ids},
            "Version": "3.0"
        }),
    )?;

    let key_count = model.columns * model.rows;
    let last = pages.len() - 1;
    for (index, (page, id)) in pages.into_iter().zip(page_ids).enumerate() {
        let mut keys = page
            .keys
            .into_iter()
            .enumerate()
            .map(|(slot, action)| {
                (format!("{},{}", slot % model.columns, slot / model.columns), action)
            })
            .collect::<Map<_, _>>();
        for (visible, (uuid, name), col) in
            [(index > 0, PREVIOUS, model.columns - 2), (index < last, NEXT, model.columns - 1)]
        {
            if visible {
                keys.insert(
                    format!("{col},{}", (key_count - 1) / model.columns),
                    action((uuid, name), name, json!({}))?,
                );
            }
        }
        let mut controllers = vec![json!({"Type": "Keypad", "Actions": keys})];
        if model.encoders > 0 {
            let dials = page
                .dials
                .into_iter()
                .enumerate()
                .map(|(column, action)| (format!("{column},0"), action))
                .collect::<Map<_, _>>();
            controllers.push(json!({"Type": "Encoder", "Actions": dials}));
        }
        manifest(
            &mut archive,
            &format!("{root}/Profiles/{}/manifest.json", id.to_ascii_uppercase()),
            &json!({"Name": page.name, "Icon": "", "Controllers": controllers}),
        )?;
    }
    archive.finish().map_err(|error| error.to_string())?;
    Ok(())
}

pub fn export(
    path: &Path,
    model: Model,
    config: &MixerConfig,
    visible: [bool; CHANNELS.len()],
) -> Result<(), String> {
    if !path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("streamDeckProfile")) {
        return Err("Use the .streamDeckProfile extension".into());
    }
    let channels: Vec<_> = CHANNELS
        .into_iter()
        .zip(&config.strips)
        .zip(visible)
        .filter_map(|((name, strip), visible)| {
            visible.then_some((name, strip.alias.as_deref().unwrap_or(name)))
        })
        .collect();
    let parent = path.parent().filter(|dir| !dir.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let mut staged = tempfile::NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
    archive(staged.as_file_mut(), model, &channels)?;
    staged.as_file().sync_all().map_err(|error| error.to_string())?;
    staged.persist_noclobber(path).map_err(|error| error.error.to_string())?;
    Ok(())
}

pub fn open_in_stream_deck(path: &Path) -> bool {
    let mut handler = vec![0u16; 32_768];
    let mut length = handler.len() as u32;
    let association = unsafe {
        AssocQueryStringW(
            ASSOCF_NONE,
            ASSOCSTR_EXECUTABLE,
            w!(".streamDeckProfile"),
            w!("open"),
            Some(PWSTR(handler.as_mut_ptr())),
            &mut length,
        )
    };
    if association.is_err() {
        return false;
    }
    let end = handler.iter().position(|&word| word == 0).unwrap_or(handler.len());
    let handler = std::ffi::OsString::from_wide(&handler[..end]);
    if !Path::new(&handler)
        .file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case("StreamDeck.exe"))
    {
        return false;
    }
    let path: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut launch = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_FLAG_NO_UI,
        hwnd: unsafe { GetForegroundWindow() },
        lpVerb: w!("open"),
        lpFile: PCWSTR(path.as_ptr()),
        nShow: SW_SHOWNORMAL.0,
        ..Default::default()
    };
    unsafe { ShellExecuteExW(&mut launch) }.is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{collections::HashSet, io::Cursor};

    #[test]
    fn exports_linked_pages_and_legacy_actions_for_each_layout() -> Result<(), String> {
        let channels = [("Mic In", "Voice"), ("Game", "Game audio")];
        for model in MODELS {
            let mut bytes = Cursor::new(Vec::new());
            archive(&mut bytes, model, &channels)?;
            let mut zip = zip::ZipArchive::new(bytes).map_err(|error| error.to_string())?;
            let root = zip
                .file_names()
                .filter_map(Result::ok)
                .find(|name| name.ends_with(".sdProfile/manifest.json"))
                .unwrap()
                .trim_end_matches("/manifest.json")
                .to_owned();
            let mut read = |name: &str| -> Value {
                serde_json::from_reader(zip.by_name(name).unwrap()).unwrap()
            };
            let package = read("package.json");
            assert_eq!(package["DeviceModel"], model.code);
            assert_eq!(package["FormatVersion"], 1);
            assert_eq!(package["RequiredPlugins"][0], "com.elgato.wavelink");
            let manifest = read(&format!("{root}/manifest.json"));
            assert_eq!(manifest["Device"]["Model"], model.code);
            assert_eq!(manifest["Version"], "3.0");
            let pages = manifest["Pages"]["Pages"].as_array().unwrap();
            assert_eq!(pages[0], manifest["Pages"]["Current"]);
            let mut ids = HashSet::new();
            let mut inputs = HashSet::new();
            for id in pages {
                let id = id.as_str().unwrap().to_ascii_uppercase();
                let page = read(&format!("{root}/Profiles/{id}/manifest.json"));
                let controllers = page["Controllers"].as_array().unwrap();
                assert_eq!(controllers.len(), if model.encoders == 0 { 1 } else { 2 });
                for controller in controllers {
                    for (coordinate, action) in controller["Actions"].as_object().unwrap() {
                        let (x, y) = coordinate.split_once(',').unwrap();
                        let (x, y) = (x.parse::<usize>().unwrap(), y.parse::<usize>().unwrap());
                        if controller["Type"] == "Encoder" {
                            assert!(x < model.encoders && y == 0);
                            assert_eq!(action["Settings"]["volValue"], 2);
                        } else {
                            assert!(x < model.columns && y < model.rows);
                        }
                        assert!(ids.insert(action["ActionID"].as_str().unwrap().to_owned()));
                        if let Some(input) = action["Settings"]["identifier"].as_str() {
                            assert!(matches!(input, "Wave Link Mic In 1" | "Wave Link Game"));
                            let name = action["Settings"]["name"].as_str().unwrap();
                            assert_eq!(
                                name,
                                if input.ends_with("Game") { "Game audio" } else { "Voice" }
                            );
                            let mixer = action["Settings"]["mixerID"].as_str().unwrap();
                            inputs.insert((input.to_owned(), mixer.to_owned()));
                        }
                    }
                }
            }
            assert_eq!(inputs.len(), 4);
        }
        Ok(())
    }
}
