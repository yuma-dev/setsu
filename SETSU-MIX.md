# Setsu Mix

An audio mixer in place of Wave Link: sources for your apps, mixes for what you hear and what you stream, and every mix is a mic other apps can record. Opt in under Settings, Experimental. The engine is openwave/ (Rust, upstream heyngra/openwave, MIT).

## Pieces

- engine: `Setsu Audio.exe --headless` in `C:\Program Files\Setsu Audio`. Mixes the audio, talks JSON lines on a localhost control socket (`%APPDATA%\OpenWave\control.json` has port, token, pid), serves the Stream Deck plugin.
- service: `SetsuAudio`, LocalSystem. Hosts the virtual USB audio devices (usbip-win2) and their rings, so an engine restart is ~3 s of silence and no device ever goes away. Relaunches an engine that died. Only answers the installed engine exe.
- tray app: `Setsu.exe --mix` (main/mix/app.cjs). Tray icon, Ctrl+Alt+M, one window with the same page as the Mix tab. Starts the engine at logon. Closing the window hides it, "Keep window ready" in the tray menu keeps it warm.
- Setsu: the Mix tab (src/renderer/mix/), setup, autostart and engine updates (main/mix/setsu.js).

## Install and update

The engine ships inside Setsu: `npm run build` runs `build:mix` (cargo in openwave/) and `vendor:mix` (scripts/vendor-mix.mjs into vendor/mix, shipped as resources/mix).

- setup: the Set up button on the Mix tab runs the bundled `Setsu Audio.exe --setup`. One UAC prompt; it installs the usbip driver (pinned release, hash and publisher checked), copies the engine to Program Files and creates the service. Then Setsu adds the HKCU Run value `SetsuAudio` and starts the tray app.
- updates: a newer engine in a Setsu update is copied to `%LOCALAPPDATA%\Setsu Audio\update` and swapped in by the service (`--apply-update`, no UAC). The running engine keeps going until the user clicks Restart engine on the Mix tab.
- service changes need `--repair` (UAC). Setsu offers it only when the bundled service's ServiceRevision is higher than the installed one; bump `SERVICE_REVISION` in openwave/build.rs with any change to the service or openwave-vdev.
- experiment off: the tray app and its Run value go, the engine and service stay installed.

## Recorder

The recorder records mixes and sources like any other device: a mix is a mic ("Microphone (Stream Mix (Setsu Mix))"), a source is a speaker ("Speakers (Music (Setsu Mix))"). Record in clips in a mix or source panel, or the Setsu Mix group in the recorder's audio settings, adds one track each. The player names those tracks after the mix and colours them with the colour picked in the mixer (main/mix/looks.js).

## Logs

- `%APPDATA%\OpenWave\health.jsonl`: engine starts, device readiness, a sample a minute (cpu of one core, glitches, usbip lateness)
- `%APPDATA%\OpenWave\glitches.jsonl`: one line per heard glitch
- `%APPDATA%\OpenWave\setup.log`: the last setup or repair error
- `%APPDATA%\Setsu Mix\app.jsonl`: tray app start and window open times
