# Setsu Mix

An audio mixer in place of Wave Link: sources for your apps, mixes for what you hear and what you stream, and every mix is a mic other apps can record. Opt in under Settings, Experimental. The engine is openwave/ (Rust, upstream heyngra/openwave, MIT).

## Pieces

- engine: `Setsu Audio.exe --headless` in `C:\Program Files\Setsu Audio`. Mixes the audio, talks JSON lines on a localhost control socket (`%APPDATA%\Setsu Mix\engine\control.json` has port, token, pid), serves the Stream Deck plugin.
- service: `SetsuAudio`, LocalSystem. Hosts the virtual USB audio devices (usbip-win2) and their rings, so an engine restart is ~3 s of silence and no device ever goes away. Relaunches an engine that died. Only answers the installed engine exe.
- helpers next to the engine: `Setsu Mix VST.exe` runs one plugin per process, `Setsu Mix Service.exe` is the service, `Setsu Mix Devices.exe` attaches devices when there is no service. cargo still builds them as openwave-*, scripts/vendor-mix.mjs renames.
- tray app: `Setsu.exe --mix` (main/mix/app.cjs). Tray icon, Ctrl+Alt+M, one window with the same page as the Mix tab. Starts the engine at logon. Closing the window hides it, "Keep window ready" in the tray menu keeps it warm.
- Setsu: the Mix tab (src/renderer/mix/), setup, autostart and engine updates (main/mix/setsu.js).

## Install and update

The engine ships inside Setsu: `npm run build` runs `build:mix` (cargo in openwave/) and `vendor:mix` (scripts/vendor-mix.mjs into vendor/mix, shipped as resources/mix).

- setup: the Set up button on the Mix tab runs the bundled `Setsu Audio.exe --setup`. One UAC prompt; it installs the usbip driver (pinned release, hash and publisher checked), copies the engine to Program Files and creates the service. Then Setsu adds the HKCU Run value `SetsuAudio` and starts the tray app.
- updates: a newer engine in a Setsu update is copied to `%LOCALAPPDATA%\Setsu Audio\update` and swapped in by the service (`--apply-update`, no UAC). The running engine keeps going until the user clicks Restart engine on the Mix tab.
- service changes need `--repair` (UAC). Setsu offers it only when the bundled service's ServiceRevision is higher than the installed one; bump `SERVICE_REVISION` in openwave/build.rs with any change to the service or the device helper.
- experiment off: the tray app and its Run value go, the engine and service stay installed.

## Recorder

The recorder records mixes and sources like any other device: a mix is a mic ("Microphone (Stream Mix (Setsu Mix))"), a source is a speaker ("Speakers (Music (Setsu Mix))"). Record in clips in a mix or source panel, or the Setsu Mix group in the recorder's audio settings, adds one track each. The player names those tracks after the mix and colours them with the colour picked in the mixer (main/mix/looks.js).

## Settings and logs

Everything the engine keeps is in `%APPDATA%\Setsu Mix\engine` (config.json is the mixer). Until eval.13 that was `%APPDATA%\OpenWave`, the engine moves the folder on its first start. Backups are `.setsumix`, old `.openwave` ones still open.

- `%APPDATA%\Setsu Mix\engine\health.jsonl`: engine starts, device readiness, a sample a minute (cpu of one core, glitches, usbip lateness)
- `%APPDATA%\Setsu Mix\engine\glitches.jsonl`: one line per heard glitch
- `%APPDATA%\Setsu Mix\engine\setup.log`: the last setup or repair error
- `%APPDATA%\Setsu Mix\app.jsonl`: tray app start and window open times
