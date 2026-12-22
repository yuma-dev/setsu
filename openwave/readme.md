# Setsu Mix engine

The audio engine behind Setsu Mix. It has no window, Setsu's Mix tab and the tray app drive it over a localhost socket (src/headless.rs). What the pieces are and how they get installed is in [SETSU-MIX.md](../SETSU-MIX.md).

It started as [OpenWave](https://github.com/heyngra/openwave) by heyngra, an open source alternative to Wave Link, and still builds on its mixer, Wave hardware support, virtual devices and VST host. Upstream's own window, updater and installer are gone from this copy.

## Building

- `cargo build --profile fast` and `npm run test:engine` from the repo root for everyday work, only what changed is compiled
- `npm run build:mix` is the optimized one the installer ships

## Credits

Wave hardware protocol references incorporate documentation from [rikkichy/openwave](https://github.com/rikkichy/openwave) and [OpenXLR](https://github.com/emaspa/openxlr). Speech enhancement uses [DeepFilterNet3](https://github.com/Rikorose/DeepFilterNet) via [dfn3_rs](https://github.com/TanixLu/dfn3_rs).

[MIT](LICENSE), like OpenWave.
