// windows keeps a volume per app and per device (its own volume mixer). a new device starts every app
// at 100%, so somebody who had a game at 20% got it at full when their apps moved to ours. this copies
// what windows remembers for the old speaker, once, before the first app plays here
//
// the store is not documented. checked on windows 11 26100: audiosrv reads it when an app opens its
// stream, a key is the name hashed with h * 33 + c over utf-16, and all our devices share one entry

use std::collections::{HashMap, HashSet};

use wasapi::Device;
use windows::Win32::Foundation::FILETIME;
use windows::Win32::Media::Audio::IDeviceTopology;
use windows::Win32::System::Com::{CLSCTX_ALL, CoTaskMemFree};
use windows::Win32::System::Registry::{
    HKEY, HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_BINARY, REG_OPTION_NON_VOLATILE, REG_SZ,
    REG_VALUE_TYPE, RegCloseKey, RegCreateKeyExW, RegEnumKeyExW, RegOpenKeyExW, RegQueryInfoKeyW,
    RegQueryValueExW, RegSetValueExW,
};
use windows::core::{HSTRING, PWSTR};

const STORE: &str = r"Software\Microsoft\Internet Explorer\LowRegistry\Audio\PolicyConfig\PropertyStore";
const VOLUME: &str = "{219ED5A0-9CBF-4F3A-B927-37C9E5C5F14F}";
// volume, volume per channel, mute
const VALUES: [&str; 3] = ["3", "4", "5"];
const OURS: &str = r"{2}.\\?\usb#vid_1209&pid_0001&mi_00#{6994ad04-93ef-11d0-a3cc-00a0c9223196}\msft_topo/00010000";
// wave link's speakers. whoever comes from there had their apps on these and not on the headset
const WAVE_LINK: &str = r"{2}.\\?\tusbaudio_enum#vid_0fd9&pid_0096&ks#";

type Saved = Vec<(&'static str, Vec<u8>)>;

struct Entry {
    name: String,
    changed: u64,
    /// empty for an app that was never touched, that is 100%
    volume: Saved,
}

struct Key(HKEY);

impl Drop for Key {
    fn drop(&mut self) {
        let _ = unsafe { RegCloseKey(self.0) };
    }
}

impl Key {
    fn open(root: HKEY, path: &str) -> Option<Self> {
        let mut key = HKEY::default();
        unsafe { RegOpenKeyExW(root, &HSTRING::from(path), None, KEY_READ, &mut key) }.ok().ok()?;
        Some(Self(key))
    }

    fn create(root: HKEY, path: &str) -> Option<Self> {
        let mut key = HKEY::default();
        let access = KEY_READ | KEY_WRITE;
        let path = HSTRING::from(path);
        unsafe { RegCreateKeyExW(root, &path, None, None, REG_OPTION_NON_VOLATILE, access, None, &mut key, None) }
            .ok()
            .ok()?;
        Some(Self(key))
    }

    fn get(&self, value: &str) -> Option<Vec<u8>> {
        let value = HSTRING::from(value);
        let mut data = vec![0u8; 2048];
        let mut size = data.len() as u32;
        let mut kind = REG_VALUE_TYPE(0);
        unsafe { RegQueryValueExW(self.0, &value, None, Some(&mut kind), Some(data.as_mut_ptr()), Some(&mut size)) }
            .ok()
            .ok()?;
        data.truncate(size as usize);
        Some(data)
    }

    fn set(&self, value: &str, kind: REG_VALUE_TYPE, data: &[u8]) -> bool {
        unsafe { RegSetValueExW(self.0, &HSTRING::from(value), None, kind, Some(data)) }.is_ok()
    }

    fn changed(&self) -> u64 {
        let mut at = FILETIME::default();
        let done = unsafe {
            RegQueryInfoKeyW(self.0, None, None, None, None, None, None, None, None, None, None, Some(&mut at))
        };
        if done.is_err() { 0 } else { u64::from(at.dwHighDateTime) << 32 | u64::from(at.dwLowDateTime) }
    }
}

// the end of the speaker's path the store goes by. the ks path of the device is the other end
fn topology(device: &Device) -> Option<String> {
    let topology: IDeviceTopology = unsafe { device.as_immdevice().Activate(CLSCTX_ALL, None) }.ok()?;
    let id = unsafe { topology.GetConnector(0).ok()?.GetDeviceIdConnectedTo() }.ok()?;
    let text = unsafe { id.to_string() }.ok();
    unsafe { CoTaskMemFree(Some(id.0.cast())) };
    text
}

fn entries() -> Vec<Entry> {
    let Some(store) = Key::open(HKEY_CURRENT_USER, STORE) else { return Vec::new() };
    let mut found = Vec::new();
    for index in 0.. {
        let mut name = [0u16; 256];
        let mut len = name.len() as u32;
        let next = unsafe {
            RegEnumKeyExW(store.0, index, Some(PWSTR(name.as_mut_ptr())), &mut len, None, None, None, None)
        };
        if next.is_err() {
            break;
        }
        let Some(key) = Key::open(store.0, &String::from_utf16_lossy(&name[..len as usize])) else { continue };
        let Some(name) = key.get("") else { continue };
        let name: Vec<u16> = name.as_chunks::<2>().0.iter().map(|c| u16::from_le_bytes(*c)).collect();
        let name = String::from_utf16_lossy(&name).trim_end_matches('\0').to_owned();
        let saved = Key::open(key.0, VOLUME);
        let volume = saved.iter().flat_map(|k| VALUES.iter().filter_map(|v| Some((*v, k.get(v)?)))).collect();
        found.push(Entry { name, changed: saved.map_or(0, |k| k.changed()), volume });
    }
    found
}

fn hash(name: &str) -> u32 {
    name.encode_utf16().fold(0u32, |h, c| h.wrapping_mul(33).wrapping_add(u32::from(c)))
}

/// the store names a device by its path without the part that tells two of the same kind apart
fn family(path: &str) -> Option<String> {
    let mut parts: Vec<_> = path.split('#').collect();
    (parts.len() >= 4).then(|| {
        parts.remove(parts.len() - 2);
        // topo0 is not topo02
        parts.join("#").to_lowercase() + "/"
    })
}

/// what our devices get. the first of `from` that knows an app decides about it, 100% there stays
/// 100%. what somebody set on our devices already stays too
fn carry(entries: &[Entry], from: &[String]) -> Vec<(String, Saved)> {
    let app = |entry: &Entry| entry.name.split_once('|').map(|(_, app)| app.to_owned());
    let mut settled: HashSet<String> =
        entries.iter().filter(|e| e.name.starts_with(OURS) && !e.volume.is_empty()).filter_map(app).collect();
    let mut out = Vec::new();
    for device in from {
        let mut here: HashMap<String, Option<&Entry>> = HashMap::new();
        for entry in entries.iter().filter(|e| e.name.to_lowercase().starts_with(device.as_str())) {
            let Some(app) = app(entry) else { continue };
            let best = here.entry(app).or_default();
            if !entry.volume.is_empty() && best.is_none_or(|b| b.changed < entry.changed) {
                *best = Some(entry);
            }
        }
        for (app, entry) in here {
            if settled.insert(app.clone())
                && let Some(entry) = entry
            {
                out.push((format!("{OURS}|{app}"), entry.volume.clone()));
            }
        }
    }
    out
}

/// speaker: what windows played on before us
pub fn bring_over(speaker: Option<&Device>) -> usize {
    let mut from = vec![WAVE_LINK.to_owned()];
    from.extend(speaker.and_then(topology).as_deref().and_then(family));
    let mut done = 0;
    for (name, volume) in carry(&entries(), &from) {
        let path = format!(r"{STORE}\{:x}_0", hash(&name));
        let Some(key) = Key::create(HKEY_CURRENT_USER, &path) else { continue };
        let bytes: Vec<u8> = name.encode_utf16().chain([0]).flat_map(u16::to_le_bytes).collect();
        // two names with one hash, that one is taken
        if key.get("").is_some_and(|there| there != bytes) || !key.set("", REG_SZ, &bytes) {
            continue;
        }
        let Some(key) = Key::create(key.0, VOLUME) else { continue };
        done += usize::from(volume.iter().all(|(value, data)| key.set(value, REG_BINARY, data)));
    }
    done
}

#[cfg(test)]
mod tests {
    use super::*;

    const GAME: &str = r"\Device\HarddiskVolume8\rocketleague\RocketLeague.exe%b{0}";
    const HEADSET: &str = r"{2}.\\?\usb#vid_1038&pid_12e0&mi_00#{6994}\global/";

    fn entry(device: &str, app: &str, changed: u64, volume: Option<u8>) -> Entry {
        let volume = volume.map(|v| ("3", vec![v])).into_iter().collect();
        Entry { name: format!("{device}00010001|{app}"), changed, volume }
    }

    fn wave(pin: &str) -> String {
        format!(r"{WAVE_LINK}{{6994}}\{pin}/")
    }

    #[test]
    fn names_hash_like_windows_does() {
        let app = r"\Device\HarddiskVolume8\SteamLibrary\steamapps\common\rocketleague\Binaries\Win64\RocketLeague.exe";
        let name = format!("{OURS}|{app}%b{{00000000-0000-0000-0000-000000000000}}");
        assert_eq!(format!("{:x}_0", hash(&name)), "81cb3770_0");
    }

    #[test]
    fn a_device_is_found_without_its_instance() {
        let path = r"{2}.\\?\usb#vid_1038&pid_12e0&mi_00#8&194dda8b&0&0000#{6994}\Global";
        assert_eq!(family(path).as_deref(), Some(HEADSET));
        assert_eq!(family("nothing"), None);
    }

    #[test]
    fn the_newest_volume_on_the_old_speaker_comes_along() {
        let from = [WAVE_LINK.to_owned(), HEADSET.to_owned()];
        let entries = [
            entry(&wave("sd4"), GAME, 5, Some(35)),
            entry(&wave("sd2"), GAME, 2, Some(80)),
            entry(HEADSET, GAME, 9, Some(10)),
            // never touched in wave link, so it was at 100% there whatever the headset says
            entry(&wave("sd4"), "discord", 0, None),
            entry(HEADSET, "discord", 9, Some(10)),
            entry(HEADSET, "vlc", 1, Some(40)),
            entry(r"{2}.\\?\hdaudio#tv/", "tv", 1, Some(41)),
        ];
        let mut got = carry(&entries, &from);
        got.sort();
        let ours = |app: &str, v: u8| (format!("{OURS}|{app}"), vec![("3", vec![v])]);
        assert_eq!(got, [ours(GAME, 35), ours("vlc", 40)]);
    }

    // cargo test volumes_on_this_pc -- --ignored --nocapture, only reads
    #[test]
    #[ignore]
    fn volumes_on_this_pc() {
        let _ = wasapi::initialize_mta().ok();
        let entries = entries();
        for device in &wasapi::DeviceEnumerator::new().unwrap().get_device_collection(wasapi::Direction::Render).unwrap() {
            let device = device.unwrap();
            let path = topology(&device);
            let known = path.as_deref().and_then(family).map(|f| entries.iter().filter(|e| e.name.to_lowercase().starts_with(&f)).count());
            println!("{:?} {path:?} knows {known:?} apps", device.get_friendlyname());
        }
        for (name, volume) in carry(&entries, &[WAVE_LINK.to_owned()]) {
            let level = volume.iter().find(|(v, _)| *v == "3").map(|(_, d)| f32::from_le_bytes(d[8..12].try_into().unwrap()));
            println!("{level:?} {}", name.rsplit('\\').next().unwrap());
        }
    }

    #[test]
    fn what_was_set_on_ours_stays() {
        let ours = |volume| Entry { name: format!("{OURS}|{GAME}"), changed: 1, volume };
        let old = || entry(&wave("sd4"), GAME, 5, Some(35));
        let from = [WAVE_LINK.to_owned()];
        assert!(carry(&[old(), ours(vec![("3", vec![90])])], &from).is_empty());
        // played here at 100% without anybody choosing that
        assert_eq!(carry(&[old(), ours(Vec::new())], &from).len(), 1);
    }
}
