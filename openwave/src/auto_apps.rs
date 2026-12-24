// apps that find their source on their own: games, voice chat, music, browsers and so on. each kind has
// one source it goes to and a switch. what the user moved by hand (auto_app_routes) always wins, and an
// app that got its output picked in windows' own volume mixer is left alone too
//
// an app is one kind only, the first of these that knows it says which: our own lists, windows' list of
// browsers, the game matcher, winget's app directory, what it opens
//
// games are matched by the recorder's own matcher (clipdip/crates/gamedb) against the list the recorder
// keeps in %LOCALAPPDATA%\clipdip, the engine itself never goes online

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use windows::Win32::Foundation::{HWND, LPARAM};
use windows::Win32::System::Registry::{
    HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ,
    RegCloseKey, RegEnumKeyExW, RegEnumValueW, RegGetValueW, RegOpenKeyExW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible,
};
use windows::core::{BOOL, HSTRING, PCWSTR, PWSTR};

use crate::app_routing::SavedRoute;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Group {
    Games,
    Voice,
    Meetings,
    Music,
    Videos,
    Browser,
    Launchers,
    Boards,
    Creative,
    Remote,
}

impl Group {
    pub const ALL: [Self; 10] = [
        Self::Games,
        Self::Voice,
        Self::Meetings,
        Self::Music,
        Self::Videos,
        Self::Browser,
        Self::Launchers,
        Self::Boards,
        Self::Creative,
        Self::Remote,
    ];

    pub fn key(self) -> &'static str {
        match self {
            Self::Games => "games",
            Self::Voice => "voice",
            Self::Meetings => "meetings",
            Self::Music => "music",
            Self::Videos => "videos",
            Self::Browser => "browser",
            Self::Launchers => "launchers",
            Self::Boards => "boards",
            Self::Creative => "creative",
            Self::Remote => "remote",
        }
    }

    pub fn from_key(key: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|group| group.key() == key)
    }

    /// where it goes while its own group has no source
    fn wider(self) -> Option<Self> {
        (self == Self::Meetings).then_some(Self::Voice)
    }

    /// the name a new setup gives the source
    pub fn source(self) -> &'static str {
        match self {
            Self::Games => "Games",
            Self::Voice => "Voice Chat",
            Self::Meetings => "Meetings",
            Self::Music => "Music",
            Self::Videos => "Videos",
            Self::Browser => "Browser",
            Self::Launchers => "Launchers",
            Self::Boards => "Soundboard",
            Self::Creative => "Creative",
            Self::Remote => "Remote",
        }
    }

    // a source called this takes the group over when nobody has it yet, so making "Games" by hand is enough
    fn named(name: &str) -> Option<Self> {
        match name.trim().to_lowercase().as_str() {
            "game" | "games" => Some(Self::Games),
            "voice chat" | "voice" | "chat" => Some(Self::Voice),
            "meeting" | "meetings" | "calls" => Some(Self::Meetings),
            "music" => Some(Self::Music),
            "video" | "videos" | "movies" => Some(Self::Videos),
            "browser" | "browsers" => Some(Self::Browser),
            "launcher" | "launchers" => Some(Self::Launchers),
            "soundboard" | "soundboards" => Some(Self::Boards),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub struct Auto {
    pub group: Group,
    pub on: bool,
    /// source id
    pub channel: String,
}

// what we looked up ourselves, exe names without .exe. case, spaces and a version at the end do not matter
const GAMES: &[&str] = &[
    "geforcenow", "moonlight", "chiaki", "chiaki-ng", "remoteplay", "hd-player", "bluestacks", "ldplayer",
    "dnplayer", "nox", "memu", "mumuplayer", "ryujinx", "yuzu", "citron", "eden", "rpcs3", "pcsx2", "pcsx2-qt",
    "xenia_canary", "dolphin", "cemu", "retroarch", "ppssppwindows64", "javaw",
];
const VOICE: &[&str] = &[
    "discord", "discordptb", "discordcanary", "discorddevelopment", "vesktop", "equibop", "legcord",
    "armcord", "webcord", "ripcord", "revolt-desktop", "stoat-desktop", "guilded", "teamspeak",
    "ts3client_win64", "ts3client_win32", "mumble", "ventrilo", "skype", "slack", "telegram", "ayugram",
    "64gram", "whatsapp", "whatsapp.root", "signal", "element", "viber", "wire", "wechat", "weixin", "qq",
    "line", "kakaotalk", "zalo", "messenger", "caprine", "beeper", "curseforge voice", "phoneexperiencehost",
    "microsip", "linphone",
];
const MEETINGS: &[&str] = &[
    "zoom", "teams", "ms-teams", "ciscocollabhost", "webex", "webexmta", "atmgr", "jitsi meet", "jitsi",
    "chime", "g2mcomm", "g2mlauncher", "goto", "bluejeans", "ringcentral", "lync", "wemeetapp", "voovmeeting",
    "feishu", "lark", "dingtalk", "gather",
];
const MUSIC: &[&str] = &[
    "spotify", "tidal", "tidalplayer", "deezer", "cider", "applemusic", "itunes", "amazon music", "qobuz",
    "soundcloud", "youtube music", "youtube music desktop app", "ytmdesktop", "pear-desktop", "foobar2000",
    "musicbee", "winamp", "wacup", "aimp", "mediamonkey", "wmplayer", "microsoft.media.player", "plexamp",
    "roon", "audirvana", "audirvana studio", "strawberry", "clementine", "dopamine", "nuclear", "feishin",
    "supersonic", "spotube", "tauon", "harmonoid", "monochrome", "cloudmusic", "qqmusic", "kugou",
    "yandex music", "pocket casts", "audible", "tunein",
];
const VIDEOS: &[&str] = &[
    "vlc", "mpv", "mpvnet", "mpc-hc", "mpc-be", "mpc-qt", "potplayer", "potplayermini", "kmplayer", "gom",
    "smplayer", "kodi", "plex", "plex htpc", "jellyfinmediaplayer", "jellyfin media player",
    "jellyfin desktop", "emby.theater", "stremio", "stremio-shell-ng", "stremio-runtime", "netflix",
    "disney+", "disneyplus", "prime video", "primevideo", "hulu", "crunchyroll", "video.ui", "freetube",
    "streamlink-twitch-gui", "5kplayer",
];
const BROWSERS: &[&str] = &[
    "chrome", "msedge", "firefox", "brave", "opera", "opera_gx", "vivaldi", "zen", "arc", "librewolf",
    "waterfox", "floorp", "thorium", "chromium", "iexplore", "helium", "browser", "palemoon",
];
const LAUNCHERS: &[&str] = &[
    "steam", "steamwebhelper", "epicgameslauncher", "epicwebhelper", "battle.net", "eadesktop", "ea desktop",
    "ealauncher", "origin", "galaxyclient", "galaxyclient helper", "ubisoftconnect", "upc", "uplaywebcore",
    "riotclientux", "riotclientuxrender", "riot client", "playnite.desktopapp", "playnite.fullscreenapp",
    "itch", "heroic", "xboxpcapp", "prismlauncher", "curseforge", "modrinth app", "overwolf",
    "overwolfbrowser", "socialclubhelper", "amazon games", "minecraftlauncher",
];
const BOARDS: &[&str] = &[
    "soundpad", "voicemod", "voicemoddesktop", "resanance", "soundux", "exp soundboard", "voice.ai",
    "morphvoxpro", "clownfishvoicechanger", "streamdeck", "stream deck",
];
const CREATIVE: &[&str] = &[
    "fl", "fl studio", "bitwig studio", "reaper", "cubase", "nuendo", "studio one", "pro tools", "protools",
    "cakewalk", "reason", "renoise", "lmms", "musescore", "guitarpro", "maschine", "traktor",
    "serato dj pro", "rekordbox", "virtualdj", "audacity", "adobe audition", "adobe audition cc",
    "ocenaudio", "adobe premiere pro", "afterfx", "resolve", "vegas", "capcut", "shotcut", "kdenlive",
    "filmora", "wondershare filmora", "camtasiastudio", "blender", "lightworks", "olive-editor",
];
const REMOTE: &[&str] = &[
    "parsecd", "parsec", "mstsc", "msrdc", "windowsapp", "vmconnect", "virtualboxvm", "vmware", "vmware-vmx",
    "vmplayer", "anydesk", "teamviewer", "rustdesk", "scrcpy", "vysor", "wfica32", "cdviewer",
];
// they record what others play. their sound is a copy, moving it would be an echo
const RECORDERS: &[&str] = &[
    "obs", "streamlabs obs", "streamlabs desktop", "xsplit.core", "sunshine", "medal", "medalencoder",
    "nvcontainer", "nvidia overlay", "nvidia share", "elgato.wavelink", "wavelink", "voicemeeter",
    "voicemeeterpro", "steelseriessonar", "steelseriesgg", "bandicam", "fraps", "sharex", "ledfx",
];
// ours, and what sits in so many apps that its name says nothing
const NEVER: &[&str] = &["setsu", "setsu recorder", "setsu audio", "msedgewebview2", "explorer", "svchost"];

/// the names out of winget's app directory, tools/app-list.py makes it
const DIRECTORY: &str = include_str!("app_list.txt");

fn stem(path: &str) -> String {
    let file = path.rsplit(['\\', '/']).next().unwrap_or(path).to_lowercase();
    file.strip_suffix(".exe").unwrap_or(&file).to_owned()
}

/// letters and digits, no version at the end. "PotPlayerMini64", "Deezer 7.1.70". same as in app-list.py
fn plain(name: &str) -> String {
    let mut name = name.to_lowercase();
    while let Some(open) = name.find('(') {
        let Some(len) = name[open..].find(')') else { break };
        name.replace_range(open..=open + len, " ");
    }
    let drop = ["x64", "x86", "64-bit", "32-bit", "version", "portable", "beta", "nightly", "preview", "setup"];
    let words: Vec<_> = name.split_whitespace().filter(|word| !drop.contains(word)).collect();
    let name = words.join(" ");
    let mut short = name.trim_end_matches(|c: char| c.is_ascii_digit() || ".-_ ".contains(c));
    if short.len() < name.len() {
        short = short.strip_suffix(" v").unwrap_or(short);
    }
    // a game called 1942
    let short = if short.is_empty() { &name } else { short };
    short.chars().filter(|c| c.is_alphanumeric()).collect()
}

type Names = HashMap<String, Option<Group>>;
static OWN: LazyLock<Names> = LazyLock::new(|| {
    let lists = [
        (NEVER, None),
        (RECORDERS, None),
        (GAMES, Some(Group::Games)),
        (VOICE, Some(Group::Voice)),
        (MEETINGS, Some(Group::Meetings)),
        (MUSIC, Some(Group::Music)),
        (VIDEOS, Some(Group::Videos)),
        (BROWSERS, Some(Group::Browser)),
        (LAUNCHERS, Some(Group::Launchers)),
        (BOARDS, Some(Group::Boards)),
        (CREATIVE, Some(Group::Creative)),
        (REMOTE, Some(Group::Remote)),
    ];
    lists.into_iter().flat_map(|(names, group)| names.iter().map(move |name| (plain(name), group))).collect()
});
static WINGET: LazyLock<Names> = LazyLock::new(|| {
    let line = |line: &'static str| {
        let (key, names) = line.split_once(' ').unwrap_or_default();
        names.split(' ').map(move |name| (name.to_owned(), Group::from_key(key)))
    };
    DIRECTORY.lines().flat_map(line).collect()
});

// None = we never looked at it
fn listed(path: &str) -> Option<Option<Group>> {
    let name = plain(&stem(path));
    // "Ableton Live 12 Suite.exe"
    if name.starts_with("abletonlive") {
        return Some(Some(Group::Creative));
    }
    OWN.get(&name).copied()
}

/// setsu's own, its tracks are in the clips and not in the way here
pub fn recorder(path: &str) -> bool {
    stem(path) == "setsu recorder"
}

/// whether an app is one that makes sound, Some(false) for the ones that record it
pub fn plays(path: &str) -> Option<bool> {
    let name = plain(&stem(path));
    if RECORDERS.iter().any(|recorder| plain(recorder) == name) {
        return Some(false);
    }
    listed(path).flatten().or_else(|| groups(&[(0, path.to_owned())]).into_values().next()).map(|_| true)
}

/// for what the lists and the game matcher do not know: its name in winget's directory, then what it opens
fn guessed(path: &str, programs: &[Program]) -> Option<Group> {
    let inside = |dir: &str| {
        // some write "C:\Program Files" as their folder, that is not all theirs
        dir.matches('\\').count() >= 2
            && path.get(..dir.len()).is_some_and(|start| start.eq_ignore_ascii_case(dir))
            && path[dir.len()..].starts_with('\\')
    };
    let owner = programs.iter().filter(|p| inside(&p.dir)).max_by_key(|p| p.dir.len());
    let names = [Some(stem(path)), owner.map(|p| p.name.clone())];
    let known = names.iter().flatten().find_map(|name| WINGET.get(&plain(name)).copied().flatten());
    known.or_else(|| opens(path))
}

// players register what they open. an editor does not take over .mkv and .flac
fn opens(path: &str) -> Option<Group> {
    const APPS: &str = r"Software\RegisteredApplications";
    for root in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        for name in values(root, APPS) {
            let Some(at) = text(root, APPS, &name) else { continue };
            let opener = |ext| {
                let id = text(root, &format!(r"{at}\FileAssociations"), ext).filter(|id| !id.is_empty())?;
                let class = format!(r"Software\Classes\{id}\shell\open\command");
                let command = text(HKEY_CURRENT_USER, &class, "").or_else(|| text(HKEY_LOCAL_MACHINE, &class, ""))?;
                exe_in(&command).filter(|exe| exe.eq_ignore_ascii_case(path))
            };
            if opener(".mkv").is_some() {
                return Some(Group::Videos);
            }
            if opener(".flac").is_some() {
                return Some(Group::Music);
            }
        }
    }
    None
}

struct Known {
    group: Option<Group>,
    // a game's title can come after its first sound, so a "no" is asked again, less and less often
    ask: Option<Instant>,
    tries: u32,
}
static KNOWN: Mutex<Option<HashMap<String, Known>>> = Mutex::new(None);

/// what kind of app each of these is. the game list is 3 MB of json, so it is only read when there is
/// an app nobody asked about yet, and dropped again
pub fn groups(apps: &[(u32, String)]) -> HashMap<String, Group> {
    let mut known = KNOWN.lock().unwrap_or_else(|e| e.into_inner());
    let known = known.get_or_insert_default();
    let now = Instant::now();
    let mut games = None;
    let mut browsers = None;
    let mut programs = None;
    for (pid, path) in apps {
        let key = path.to_lowercase();
        if known.get(&key).is_some_and(|k| k.ask.is_none_or(|at| at > now)) {
            continue;
        }
        let tries = known.get(&key).map_or(0, |k| k.tries);
        let group = listed(path).unwrap_or_else(|| {
            let browsers = browsers.get_or_insert_with(installed_browsers);
            if browsers.iter().any(|(_, exe)| exe.eq_ignore_ascii_case(path)) {
                return Some(Group::Browser);
            }
            let game = games
                .get_or_insert_with(clipdip_gamedb::GameDb::open)
                .resolve(Some(Path::new(path)), None, &mut || window_title(*pid));
            if game.is_some() {
                return Some(Group::Games);
            }
            guessed(path, programs.get_or_insert_with(programs_in_windows))
        });
        let again = Duration::from_secs((5 << tries.min(7)).min(600));
        let ask = (group.is_none() && listed(path).is_none()).then(|| now + again);
        known.insert(key, Known { group, ask, tries: tries + 1 });
    }
    apps.iter()
        .filter_map(|(_, path)| {
            let key = path.to_lowercase();
            known.get(&key).and_then(|k| k.group).map(|group| (key, group))
        })
        .collect()
}

fn window_title(pid: u32) -> Option<String> {
    struct Find(u32, Option<String>);
    unsafe extern "system" fn each(window: HWND, find: LPARAM) -> BOOL {
        let find = unsafe { &mut *(find.0 as *mut Find) };
        let mut owner = 0;
        unsafe { GetWindowThreadProcessId(window, Some(&mut owner)) };
        if owner != find.0 || !unsafe { IsWindowVisible(window) }.as_bool() {
            return true.into();
        }
        let mut text = [0u16; 256];
        // another process' title comes from windows, a hung window does not hold this up
        let len = unsafe { GetWindowTextW(window, &mut text) };
        if len <= 0 {
            return true.into();
        }
        find.1 = Some(String::from_utf16_lossy(&text[..len as usize]));
        false.into()
    }
    let mut find = Find(pid, None);
    // stops early on a hit, which windows reports as an error
    let _ = unsafe { EnumWindows(Some(each), LPARAM(&raw mut find as isize)) };
    find.1
}

/// a group nobody has yet goes to the source with its name, one whose source is gone is free again
pub fn adopt<'a>(autos: &mut Vec<Auto>, sources: impl Iterator<Item = (&'a str, &'a str)> + Clone) -> bool {
    let before = autos.clone();
    autos.retain(|auto| sources.clone().any(|(id, _)| id == auto.channel));
    for (id, name) in sources {
        if let Some(group) = Group::named(name)
            && !autos.iter().any(|auto| auto.group == group)
        {
            autos.push(Auto { group, on: true, channel: id.to_owned() });
        }
    }
    *autos != before
}

#[derive(Debug, PartialEq)]
pub enum Move {
    Leave,
    /// already there, or just sent there
    Ours(String),
    Send(String),
    /// back to the windows default
    Release,
}

/// what to do with one app. `ours` is where this put it before, `at` the source it plays into by its
/// windows setting: None for the default, Some(None) for a device that is not a source of ours
pub fn decide(
    group: Option<Group>,
    by_hand: bool,
    ours: Option<&str>,
    at: Option<Option<&str>>,
    autos: &[Auto],
) -> Move {
    if by_hand {
        return Move::Leave;
    }
    let source = |group: Group| autos.iter().find(|auto| auto.on && auto.group == group);
    let target = group
        .and_then(|group| source(group).or_else(|| source(group.wider()?)))
        .map(|auto| auto.channel.as_str());
    match (target, ours, at) {
        (Some(to), _, Some(Some(at))) if to == at => Move::Ours(to.into()),
        (Some(to), _, None) => Move::Send(to.into()),
        // the group fills another source now
        (Some(to), Some(ours), Some(Some(at))) if at == ours => Move::Send(to.into()),
        (None, Some(ours), Some(Some(at))) if at == ours => Move::Release,
        (None, Some(_), None) => Move::Release,
        _ => Move::Leave,
    }
}

/// auto_apps {group, on, channel}: the switch, and which source it fills
pub fn edit(autos: &mut Vec<Auto>, body: &Value, is_source: impl Fn(&str) -> bool) -> Result<(), String> {
    let group = body["group"].as_str().and_then(Group::from_key).ok_or("group")?;
    let at = autos.iter().position(|auto| auto.group == group);
    let channel = match body["channel"].as_str() {
        Some(id) if is_source(id) => id.to_owned(),
        Some(_) => return Err("That source is gone".into()),
        None => at.map(|at| autos[at].channel.clone()).ok_or("channel")?,
    };
    let on = body["on"].as_bool().unwrap_or_else(|| at.is_none_or(|at| autos[at].on));
    let auto = Auto { group, on, channel };
    match at {
        Some(at) => autos[at] = auto,
        None => autos.push(auto),
    }
    Ok(())
}

/// what is on this pc for each group, for the onboarding: installed browsers, voice and music apps, and
/// from `heard` whatever played sound in the last hour
pub fn found(heard: Vec<(u32, String)>) -> Value {
    let mut lists: HashMap<Group, Vec<(String, String)>> = HashMap::new();
    let mut add = |group: Group, name: String, path: String| {
        let list = lists.entry(group).or_default();
        if !list.iter().any(|(n, p)| p.eq_ignore_ascii_case(&path) || n.eq_ignore_ascii_case(&name)) {
            list.push((name, path));
        }
    };
    for (name, path) in installed_browsers() {
        add(Group::Browser, name, path);
    }
    for program in programs_in_windows() {
        if let Some((group, exe)) = program.kind() {
            // "Deezer 7.1.70", "Stremio version 5.0"
            let short = program.name.split(" version ").next().unwrap_or_default();
            let short = short.trim_end_matches(|c: char| c.is_ascii_digit() || matches!(c, '.' | ' '));
            add(group, if short.is_empty() { &program.name } else { short }.to_owned(), exe);
        }
    }
    let kinds = groups(&heard);
    for (_, path) in heard {
        if let Some(group) = kinds.get(&path.to_lowercase()) {
            let name = Path::new(&path).file_stem().and_then(|n| n.to_str()).unwrap_or_default();
            add(*group, name.to_owned(), path.clone());
        }
    }
    let mut out = serde_json::Map::new();
    for group in Group::ALL {
        let mut list = lists.remove(&group).unwrap_or_default();
        list.sort_by_cached_key(|(name, _)| name.to_lowercase());
        let list: Vec<Value> =
            list.into_iter().map(|(name, path)| json!({ "name": name, "path": path })).collect();
        out.insert(group.key().into(), json!(list));
    }
    Value::Object(out)
}

// every browser registers itself here to be picked as the default one
fn installed_browsers() -> Vec<(String, String)> {
    const CLIENTS: &str = r"Software\Clients\StartMenuInternet";
    let mut out: Vec<(String, String)> = Vec::new();
    for root in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        for key in subkeys(root, CLIENTS) {
            let base = format!(r"{CLIENTS}\{key}");
            let Some(path) = text(root, &format!(r"{base}\shell\open\command"), "").and_then(|c| exe_in(&c))
            else {
                continue;
            };
            if stem(&path) == "iexplore" || out.iter().any(|(_, p)| p.eq_ignore_ascii_case(&path)) {
                continue;
            }
            let name = text(root, &base, "").filter(|n| !n.is_empty()).unwrap_or(key);
            out.push((name, path));
        }
    }
    out
}

/// one line of windows' list of installed apps
struct Program {
    name: String,
    icon: Option<String>,
    dir: String,
}

impl Program {
    fn kind(&self) -> Option<(Group, String)> {
        let by_name = || WINGET.get(&plain(&self.name)).copied().flatten();
        if let Some(icon) = &self.icon
            && let Some(group) = listed(icon).unwrap_or_else(by_name)
        {
            return Some((group, icon.clone()));
        }
        let file = format!("{}.exe", self.name.replace(' ', ""));
        let group = listed(&file).unwrap_or_else(by_name)?;
        Some((group, newest(Path::new(&self.dir), &file)?))
    }
}

fn programs_in_windows() -> Vec<Program> {
    const LISTS: [(HKEY, &str); 3] = [
        (HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Uninstall"),
        (HKEY_LOCAL_MACHINE, r"Software\Microsoft\Windows\CurrentVersion\Uninstall"),
        (HKEY_LOCAL_MACHINE, r"Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"),
    ];
    let mut out = Vec::new();
    for (root, list) in LISTS {
        for key in subkeys(root, list) {
            let base = format!(r"{list}\{key}");
            let Some(name) = text(root, &base, "DisplayName").filter(|n| !n.is_empty()) else { continue };
            // the icon of an uninstaller says nothing about the app
            let app = |exe: &String| !stem(exe).contains("unins") && !stem(exe).contains("setup");
            let icon = text(root, &base, "DisplayIcon").and_then(|c| exe_in(&c));
            let dir = text(root, &base, "InstallLocation").unwrap_or_default();
            let mut dir = dir.trim_matches('"').trim_end_matches('\\').to_owned();
            if dir.is_empty()
                && let Some(at) = icon.as_deref().and_then(|icon| Path::new(icon).parent())
            {
                dir = at.to_string_lossy().into_owned();
            }
            out.push(Program { name, icon: icon.filter(app), dir });
        }
    }
    out
}

// discord and other squirrel apps: <dir>\app-1.0.9275\Discord.exe, the icon points at an .ico
fn newest(dir: &Path, file: &str) -> Option<String> {
    if dir.as_os_str().is_empty() {
        return None;
    }
    let mut found: Vec<PathBuf> = std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().starts_with("app-"))
        .map(|entry| entry.path().join(file))
        .chain([dir.join(file)])
        .filter(|path| path.is_file())
        .collect();
    found.sort_by_key(|path| std::fs::metadata(path).and_then(|m| m.modified()).ok());
    found.pop().map(|path| path.to_string_lossy().into_owned())
}

/// where these exes are on this pc. a rule out of wave link is only a name, and an app with a folder per
/// version is gone from its old one after an update
pub fn locate(files: &[String], heard: &[(u32, String)]) -> HashMap<String, String> {
    let same = |path: &str, file: &str| path.rsplit('\\').next().is_some_and(|name| name.eq_ignore_ascii_case(file));
    let browsers = installed_browsers();
    let programs = programs_in_windows();
    let roots: Vec<PathBuf> = [("LOCALAPPDATA", ""), ("LOCALAPPDATA", "Programs"), ("APPDATA", "")]
        .iter()
        .filter_map(|(var, sub)| Some(PathBuf::from(std::env::var_os(var)?).join(sub)))
        .collect();
    let app_path = |file: &str| {
        let key = format!(r"Software\Microsoft\Windows\CurrentVersion\App Paths\{file}");
        [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE].iter().find_map(|&root| exe_in(&text(root, &key, "")?))
    };
    // not everybody says where they are. tidal: %LOCALAPPDATA%\TIDAL\app-2.39.4\TIDAL.exe, and what plays
    // is a TIDALPlayer.exe somewhere under it
    let by_folder = |file: &str| {
        let name = plain(&stem(file));
        let dirs = roots.iter().filter_map(|root| std::fs::read_dir(root).ok()).flatten().flatten();
        dirs.filter(|dir| {
            let dir = plain(&dir.file_name().to_string_lossy());
            dir.len() >= 3 && name.starts_with(&dir)
        })
        .find_map(|dir| {
            let app = format!("{}.exe", dir.file_name().to_string_lossy());
            newest(&dir.path(), file).or_else(|| newest(&dir.path(), &app))
        })
    };
    let mut out = HashMap::new();
    for file in files {
        let known = heard.iter().map(|(_, path)| path).chain(browsers.iter().map(|(_, path)| path));
        let mut known = known.chain(programs.iter().filter_map(|p| p.icon.as_ref()));
        let found = known
            .find(|path| same(path, file) && Path::new(path).is_file())
            .cloned()
            .or_else(|| programs.iter().find_map(|p| newest(Path::new(&p.dir), file)))
            .or_else(|| app_path(file))
            .or_else(|| by_folder(file));
        if let Some(path) = found {
            out.insert(file.clone(), path);
        }
    }
    out
}

// "C:\x\app.exe",0 or "C:\x\app.exe" --flag or a bare path
fn exe_in(command: &str) -> Option<String> {
    let command = command.trim();
    let path = match command.strip_prefix('"') {
        Some(rest) => rest.split('"').next()?,
        None => &command[..command.to_ascii_lowercase().find(".exe")? + 4],
    };
    (path.to_ascii_lowercase().ends_with(".exe") && Path::new(path).is_file()).then(|| path.to_owned())
}

fn subkeys(root: HKEY, path: &str) -> Vec<String> {
    let mut key = HKEY::default();
    if unsafe { RegOpenKeyExW(root, &HSTRING::from(path), None, KEY_READ, &mut key) }.is_err() {
        return Vec::new();
    }
    let mut out = Vec::new();
    loop {
        let mut name = [0u16; 256];
        let mut len = name.len() as u32;
        let next = unsafe {
            RegEnumKeyExW(key, out.len() as u32, Some(PWSTR(name.as_mut_ptr())), &mut len, None, None, None, None)
        };
        if next.is_err() {
            break;
        }
        out.push(String::from_utf16_lossy(&name[..len as usize]));
    }
    let _ = unsafe { RegCloseKey(key) };
    out
}

fn values(root: HKEY, path: &str) -> Vec<String> {
    let mut key = HKEY::default();
    if unsafe { RegOpenKeyExW(root, &HSTRING::from(path), None, KEY_READ, &mut key) }.is_err() {
        return Vec::new();
    }
    let mut out = Vec::new();
    loop {
        let mut name = [0u16; 256];
        let mut len = name.len() as u32;
        let to = Some(PWSTR(name.as_mut_ptr()));
        if unsafe { RegEnumValueW(key, out.len() as u32, to, &mut len, None, None, None, None) }.is_err() {
            break;
        }
        out.push(String::from_utf16_lossy(&name[..len as usize]));
    }
    let _ = unsafe { RegCloseKey(key) };
    out
}

fn text(root: HKEY, path: &str, value: &str) -> Option<String> {
    let (path, value) = (HSTRING::from(path), HSTRING::from(value));
    let mut wide = [0u16; 1024];
    let mut size = size_of_val(&wide) as u32;
    let flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ;
    let to = Some(wide.as_mut_ptr().cast());
    unsafe { RegGetValueW(root, &path, PCWSTR(value.as_ptr()), flags, None, to, Some(&mut size)) }.ok().ok()?;
    let len = wide.iter().position(|&w| w == 0).unwrap_or(wide.len());
    Some(String::from_utf16_lossy(&wide[..len]))
}

/// drops what the user moved by hand since
pub fn forget(moved: &mut Vec<SavedRoute>, path: &str) {
    moved.retain(|route| !route.executable.eq_ignore_ascii_case(path));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn auto(group: Group, on: bool, channel: &str) -> Auto {
        Auto { group, on, channel: channel.into() }
    }

    #[test]
    fn lists_know_the_usual_apps() {
        assert_eq!(listed(r"C:\Users\x\AppData\Local\Discord\app-1.0.9275\Discord.exe"), Some(Some(Group::Voice)));
        assert_eq!(listed(r"C:\Users\x\AppData\Roaming\Spotify\Spotify.exe"), Some(Some(Group::Music)));
        assert_eq!(listed(r"C:\Program Files\Mozilla Firefox\firefox.exe"), Some(Some(Group::Browser)));
        assert_eq!(listed(r"C:\Program Files (x86)\Steam\steamwebhelper.exe"), Some(Some(Group::Launchers)));
        assert_eq!(listed(r"C:\Program Files\obs-studio\bin\64bit\obs64.exe"), Some(None));
        assert_eq!(listed(r"C:\Program Files\Ableton\Ableton Live 12 Suite.exe"), Some(Some(Group::Creative)));
        assert_eq!(listed(r"C:\Program Files\DAUM\PotPlayer\PotPlayerMini64.exe"), Some(Some(Group::Videos)));
        assert_eq!(listed(r"X:\SteamLibrary\steamapps\common\rocketleague\Binaries\Win64\RocketLeague.exe"), None);
    }

    #[test]
    fn names_lose_their_version() {
        for (name, short) in [
            ("Deezer 7.1.70", "deezer"),
            ("mpv", "mpv"),
            ("Zoom Workplace (64-bit)", "zoomworkplace"),
            ("Kodi v21.1", "kodi"),
            ("1942", "1942"),
        ] {
            assert_eq!(plain(name), short);
        }
    }

    #[test]
    fn the_directory_fills_in_what_the_lists_miss() {
        assert!(WINGET.len() > 700 && WINGET.values().all(Option::is_some));
        let programs = [Program { name: "Kazumi 1.9".into(), icon: None, dir: r"D:\Apps\Kz".into() }];
        assert_eq!(guessed(r"d:\apps\kz\bin\main.exe", &programs), Some(Group::Videos));
        assert_eq!(guessed(r"D:\Apps\Kzz\main.exe", &programs), None);
        assert_eq!(guessed(r"D:\x\muffon.exe", &[]), Some(Group::Music));
    }

    #[test]
    fn a_source_takes_its_group_by_name_until_it_is_gone() {
        let mut autos = Vec::new();
        let sources = [("1", "System"), ("2", "Games"), ("3", "Music")];
        assert!(adopt(&mut autos, sources.into_iter()));
        assert_eq!(autos, [auto(Group::Games, true, "2"), auto(Group::Music, true, "3")]);
        // a switch the user turned off stays off, also when the source gets another name
        autos[0].on = false;
        assert!(!adopt(&mut autos, [("2", "Shooters"), ("3", "Music"), ("4", "Game")].into_iter()));
        assert!(adopt(&mut autos, [("4", "Game")].into_iter()));
        assert_eq!(autos, [auto(Group::Games, true, "4")]);
    }

    #[test]
    fn only_apps_nobody_placed_are_moved() {
        let autos = [auto(Group::Games, true, "g"), auto(Group::Music, false, "m")];
        let game = Some(Group::Games);
        assert_eq!(decide(game, false, None, None, &autos), Move::Send("g".into()));
        assert_eq!(decide(game, true, None, None, &autos), Move::Leave);
        // picked in windows' volume mixer: another source, or the headset itself
        assert_eq!(decide(game, false, None, Some(Some("m")), &autos), Move::Leave);
        assert_eq!(decide(game, false, None, Some(None), &autos), Move::Leave);
        assert_eq!(decide(game, false, None, Some(Some("g")), &autos), Move::Ours("g".into()));
        // we put it on m, the group moved to g since
        assert_eq!(decide(game, false, Some("m"), Some(Some("m")), &autos), Move::Send("g".into()));
        // meetings are voice chat until they have a source of their own
        let calls = [auto(Group::Voice, true, "v"), auto(Group::Meetings, true, "z")];
        assert_eq!(decide(Some(Group::Meetings), false, None, None, &calls[..1]), Move::Send("v".into()));
        assert_eq!(decide(Some(Group::Meetings), false, None, None, &calls), Move::Send("z".into()));
        // turned off: only what we moved goes back
        assert_eq!(decide(Some(Group::Music), false, Some("m"), Some(Some("m")), &autos), Move::Release);
        assert_eq!(decide(Some(Group::Music), false, None, Some(Some("m")), &autos), Move::Leave);
        assert_eq!(decide(Some(Group::Music), false, None, None, &autos), Move::Leave);
        // we moved it, then the user gave it the headset in windows
        assert_eq!(decide(game, false, Some("g"), Some(None), &autos), Move::Leave);
        // its source was deleted
        assert_eq!(decide(None, false, Some("x"), None, &autos), Move::Release);
        assert_eq!(decide(None, false, None, None, &autos), Move::Leave);
    }

    #[test]
    fn the_switch_keeps_its_source() {
        let mut autos = vec![auto(Group::Games, true, "g")];
        let known = |id: &str| id == "g" || id == "h";
        edit(&mut autos, &json!({ "group": "games", "on": false }), known).unwrap();
        assert_eq!(autos, [auto(Group::Games, false, "g")]);
        edit(&mut autos, &json!({ "group": "games", "channel": "h" }), known).unwrap();
        assert_eq!(autos, [auto(Group::Games, false, "h")]);
        assert!(edit(&mut autos, &json!({ "group": "games", "channel": "x" }), known).is_err());
        assert!(edit(&mut autos, &json!({ "group": "music", "on": true }), known).is_err());
        assert!(edit(&mut autos, &json!({ "group": "cats", "on": true }), known).is_err());
    }

    #[test]
    fn exe_paths_come_out_of_registry_commands() {
        let exe = std::env::current_exe().unwrap().to_string_lossy().into_owned();
        for command in [format!("\"{exe}\",0"), format!("\"{exe}\" --flag"), format!("{exe},0"), exe.clone()] {
            assert_eq!(exe_in(&command), Some(exe.clone()));
        }
        assert_eq!(exe_in(r"C:\nowhere\app.ico"), None);
    }

    // needs the recorder's game list, so only on a pc with setsu:
    // cargo test --profile fast this_pc -- --ignored --nocapture
    #[test]
    #[ignore]
    fn this_pc() {
        let heard = vec![(0, r"X:\SteamLibrary\steamapps\common\rocketleague\Binaries\Win64\RocketLeague.exe".to_owned())];
        println!("{:#}", found(heard));
        let names = ["brave.exe", "Spotify.exe", "TIDALPlayer.exe", "Deezer.exe", "Cider.exe", "msedgewebview2.exe", "Discord.exe"];
        println!("{:#?}", locate(&names.map(str::to_owned), &[]));
    }
}
