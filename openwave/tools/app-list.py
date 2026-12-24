# makes src/app_list.txt: which kind of app a program is, out of the index of winget's public app
# directory (github.com/microsoft/winget-pkgs, MIT). run it again now and then:
#   python tools/app-list.py
import io, pathlib, re, sqlite3, sys, tempfile, urllib.request, zipfile

URL = "https://cdn.winget.microsoft.com/cache/source2.msix"
OUT = pathlib.Path(__file__).parent.parent / "src" / "app_list.txt"

# first match wins. a program has to have one tag of the first list and none of the second
AUDIOLESS = {
    "cli", "command-line", "terminal", "tui", "sdk", "library", "driver", "drivers", "server", "plugin", "plug-in", "extension", "gamedev",
    "game-development", "game-engine", "developer-tools", "converter", "video-converter", "audio-converter", "downloader", "video-downloader",
    "audio-downloader", "media-downloader", "music-downloader", "youtube-downloader", "yt-dlp", "tag-editor", "metadata", "tagging", "subtitle", "subtitles",
    "transcription", "speech-to-text", "voice-typing", "voice-input", "voice-to-text", "dictation", "codec", "codecs", "bot", "automation",
    "llm", "large-language-model", "chatbot", "ai-agent", "agent", "agentic", "firmware", "wallpaper", "lyrics", "discord-rpc", "discord-rich-presence", "rich-presence",
    "rename", "backup", "benchmark", "mod-manager", "modding", "trainer", "save-editor", "duplicate", "obs", "obs-studio", "stream-deck", "streamdeck", "twitch-bot", "media-server", "ffmpeg", "programming",
}
KINDS = [
    ("boards", {"soundboard", "voice-changer", "voicechanger"}, set()),
    ("meetings", {"video-conferencing", "voice-conferencing", "web-conferencing", "conferencing", "video-conference", "webinar", "online-meeting"}, {"game", "remote-desktop"}),
    ("voice", {"voice-chat", "voip", "messenger", "instant-messaging", "instant-messenger", "im", "messaging", "discord-client", "matrix-client", "softphone", "chat"},
     {"email", "email-client", "ai", "ai-chat", "chatgpt", "twitch", "browser", "web-browser", "game", "notes", "irc", "translation"}),
    ("creative", {"daw", "digital-audio-workstation", "music-production", "audio-editor", "audio-editing", "audioediting", "video-editor", "video-editing", "synthesizer", "vst", "music-notation", "screen-recorder", "sequencer"},
     {"game"}),
    ("videos", {"video-player", "videoplayer", "media-player", "mediaplayer", "media-center", "iptv", "iptv-player", "video-streaming", "movie", "movies", "anime", "tv", "bilibili", "netflix", "jellyfin", "plex", "emby", "kodi"},
     {"music-player", "audio-player", "twitch", "editor", "video-editor", "chat", "email", "browser", "game-streaming", "remote-control"}),
    ("music", {"music-player", "musicplayer", "audio-player", "audioplayer", "music-streaming", "musicstreaming", "youtube-music", "apple-music", "spotify", "podcast", "podcasts", "radio", "internet-radio", "audiobook", "audiobooks", "netease-cloud-music", "qqmusic", "tidal", "subsonic", "navidrome", "hifi"},
     {"game", "sdr", "ham-radio", "amateur-radio", "ebook", "browser", "equalizer"}),
    ("browser", {"web-browser", "webbrowser", "internet-browser"}, {"webdriver", "testing", "email", "anti-detect", "antidetect"}),
    ("remote", {"remote-desktop", "remotedesktop", "game-streaming", "remote-control", "screen-mirroring", "scrcpy", "cloud-gaming", "virtual-machine"}, {"ssh", "keyboard", "mouse", "obs"}),
    ("launchers", {"game-launcher", "games-store", "epic-games", "minecraft-launcher"}, set()),
    ("games", {"emulator", "emulation"}, {"terminal-emulator", "terminal", "keyboard", "ssh", "android", "network"}),
    ("games", {"videogame", "video-game", "singleplayer", "multiplayer", "minecraft", "roguelike", "platformer", "puzzle-game", "card-game", "rhythm-game", "2dgame"}, {"launcher", "mod", "mods", "chess-engine", "overlay", "tool", "controller"}),
]
# firefox is in there once per language, esr and beta
SAME = re.compile(r"mozilla\.(firefox|thunderbird)\.")


def main():
    data = open(sys.argv[1], "rb").read() if len(sys.argv) > 1 else urllib.request.urlopen(URL).read()
    with tempfile.TemporaryDirectory() as tmp:
        zipfile.ZipFile(io.BytesIO(data)).extract("Public/index.db", tmp)
        db = sqlite3.connect(tmp + "/Public/index.db")
        tags, names = {}, {}
        for row, tag in db.execute("select m.package, lower(t.tag) from tags2_map m join tags2 t on t.rowid = m.tag"):
            tags.setdefault(row, set()).add(tag)
        for row, name in db.execute("select package, norm_name from norm_names2"):
            names.setdefault(row, set()).add(name)
        packages = db.execute("select rowid, id, name, latest_version from packages order by lower(id)").fetchall()
        db.close()
    out = {}
    for row, ident, name, _ in packages:
        have = tags.get(row, set())
        if SAME.match(ident.lower()) or have & AUDIOLESS:
            continue
        kind = next((k for k, yes, no in KINDS if have & yes and not have & no), None)
        if not kind:
            continue
        for n in {norm(name), *map(norm, names.get(row, ()))}:
            # "one" or "go" would catch half the pc
            if len(n) >= 4:
                out.setdefault(n, kind)
    lines = [f"{kind} {' '.join(sorted(n for n, k in out.items() if k == kind))}" for kind in dict.fromkeys(k for k, _, _ in KINDS)]
    OUT.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
    print({l.split(" ", 1)[0]: l.count(" ") for l in lines}, OUT.stat().st_size, "bytes")


# like plain() in auto_apps.rs: letters and digits only, no version at the end
def norm(name):
    name = re.sub(r"\(.*?\)|\b(x64|x86|64-bit|32-bit|version|portable|beta|nightly|preview|setup)\b", " ", name.lower())
    short = re.sub(r"[\s\d._-]+$", "", name)
    short = re.sub(r" v$", "", short) if short != name else short
    return re.sub(r"[\W_]+", "", short or name)


main()
