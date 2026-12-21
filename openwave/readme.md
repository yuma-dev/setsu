<p align="center">
  <img src="assets/icon.svg" alt="OpenWave logo" width="128" height="128">
</p>

<h1 align="center">OpenWave</h1>

<p align="center">
  <strong>Open source alternative to Elgato Wave Link.</strong><br>
  Free and open source.
</p>

<p align="center">
  <a href="#features">Features</a> ·
  <a href="#comparison">Comparison</a> ·
  <a href="#building-from-source">Build from source</a> ·
  <a href="#license">License</a>
</p>

OpenWave is an open-source Windows 10/11 audio mixer and hardware controller for **Wave:1**, **Wave:3**, **Wave XLR**, **Wave Neo**, **XLR Dock**, and **Wave FX** devices. It supports handling other devices too via **Universal Audio Mixer**.

OpenWave is not related to Elgato.

## Features

- **Elgato Hardware controls** - Gain, mute, Clipguard, headphone volume and PC/Mic mix, dial mode, LED direction, Gain Lock, 48/96 kHz sample rate switching, firmware updates, and experimental Wave FX controls.
- **Multi-mix routing** - Independent Monitor, Stream, MicrophoneFX, and custom virtual output mixes with per-channel faders, mutes, fader linking, stereo meters, and strip or matrix views.
- **Dynamic virtual audio devices** - Create, rename, and remove virtual playback channels and recording mixes, with an optional Windows service for UAC-free setup alongside Elgato's driver.
- **Built-in DSP & Voice Focus** - Per-channel Noise Gate, 3-Band EQ, Soft-Knee Compressor, 80/120 Hz low cut, and local DeepFilterNet3 speech enhancement.
- **Isolated VST2 & VST3 racks** - Up to 10 effects per channel running in an out-of-process worker with per-mix routing, `.vstpreset` support, and Wave Link rack preset compatibility.

## Comparison

|  | OpenWave (Windows) | Elgato Wave Link | [OpenWave (Linux) by rikkichy](https://github.com/rikkichy/openwave) |
|---|:-:|:-:|:-:|
| **Platform** | Windows 10/11 | Windows & macOS | Linux (PipeWire) |
| **UI** | Rust + Slint | Official desktop app | Rust + GTK4 / libadwaita |
| **Open source** | ✅ (MIT) | - | ✅ (MIT) |
| **Account required** | - | Optional (Marketplace) | - |
| **Works without Elgato hardware** | ✅ | - | - |
| **Dynamic virtual audio devices** | ✅ (USB/IP UAC 2.0 + Elgato) | Fixed Elgato channels | ✅ (PipeWire sinks/sources) |
| **Per-app audio routing** | ✅ | ✅ | ✅ |
| **Built-in DSP** | ✅ (Gate, EQ, Comp, Low Cut) | Via Marketplace plugins | ✅ (Low Cut, Gate, Comp, EQ, Delay) |
| **Local AI noise reduction** | ✅ (DeepFilterNet3) | ✅ (Voice Focus) | - |
| **VST2 / VST3 plugin racks** | ✅ (Isolated worker) | ✅ | - |
| **Sound Check A/B preview** | ✅ | - | - |
| **Stream Deck integration** | ✅ (WL2/WL3 bridge + SDK v2 plugin) | ✅ (Official plugin) | Session-bus actions |
| **Wave Link backup import** | ✅ (`.wavelink` & `.vstpreset`) | ✅ | - |
| **Elgato Wave hardware controls** | ✅ | ✅ | ✅ |
| **Firmware updates** | ✅ (Wave:3) | ✅ (All models) | - |

## Building from source

Requires the pinned Rust toolchain (`rust-toolchain.toml`) on Windows 11:

```powershell
cargo build --bins
cargo run
```

To build the Windows MSI installer, portable ZIP, and Stream Deck plugin:

```powershell
pwsh -File packaging/build-windows.ps1 -WixPath 'C:\path\to\wix.exe'
pwsh -File packaging/build-windows.ps1 -SkipMsi
```

## Credits

Wave hardware protocol references incorporate documentation from [rikkichy/openwave](https://github.com/rikkichy/openwave) and [OpenXLR](https://github.com/emaspa/openxlr). Speech enhancement uses [DeepFilterNet3](https://github.com/Rikorose/DeepFilterNet) via [dfn3_rs](https://github.com/TanixLu/dfn3_rs).

## License

OpenWave is licensed under the [MIT License](LICENSE).
