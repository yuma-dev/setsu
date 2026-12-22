# Setsu Mix Stream Deck plugin

Keys for the Setsu Mix engine. It talks to the engine's control socket (openwave/src/headless.rs), so it needs no Wave Link and no Elgato plugin. Plain ESM, no packages: Stream Deck 6.5+ runs it on its bundled Node 24, which has WebSocket built in.

## Actions

- Channel Level: one channel in one mix or in all of them. Press mutes, steps or sets the level. Pressing set again goes back to the level from before. All mixes remembers which sends were open and only reopens those.
- Mix Level: the same for a mix master.
- Mic Mute: the Wave's own mute (its ring goes red), or a mic channel muted in every mix. The key turns red while muted.
- Wave Control: mute, gain, headphone volume, mic/pc balance and clipguard of the Wave mic.
- Channel Audio Effect: one effect of a virtual channel's rack, or the whole chain. Mic effects are not switchable yet, the mic chain loads its plugins once at engine start.
- Output Device: where a mix plays, custom mixes included. With a second device the key switches between the two.
- Add to Channel: moves the app in front into a channel.

Level keys have three looks: static, vertical slider, horizontal slider. A slider key is the top of a slider (turns up), the bottom (turns down) or the whole slider on one key. A top key right above a bottom key draws one slider with left and right peak meters. Each key has its own step size. Icon and glow sit at the top by default, since a tilted deck shows the top rows best.

## How it stays cheap

- one connection parks a `wait {rev}` and the engine answers when the deck model hash changes, checked every 50 ms and only while a wait is parked. Keys follow changes from the app or the mic without polling
- waits are parked only while a key is on screen, meters are read at 20 Hz only while a slider key is on screen
- `meters {reader: "deck"}` keeps peaks per reader, so the panel and the deck never take peaks from each other
- meters are quantized and fall at about 24 dB a second, and a key is only sent to Stream Deck when its image changed
- presses change the key at once. A model the engine built before the press is dropped so it cannot undo that

## Engine commands it uses

`deck` (wl3 getChannels, getMixes, setChannel, setMix, getInputDevices, setInputDevice, getOutputDevices, setOutputDevice), `wait`, `meters`, `mic_mute`, `wave`, `effect`, `route`. Master peaks come in the engine's bus order, stream first.

## Work on it

- test: `"%APPDATA%\Elgato\StreamDeck\NodeJS\24.22.1\node.exe" openwave/streamdeck/test.mjs` runs the real plugin process between a fake Stream Deck and a fake engine
- key faces are in bin/keys.js. Each channel and mix draws the icon and colour picked in Setsu (`look` in the engine's deck model, config.json `looks`), the name tables in keys.js are only defaults. bin/color.js lifts any colour so it reads on the black keys. Icons are lucide (ISC, LICENSE-lucide), bin/icons.js is written by `node scripts/mix-icons.mjs` in the setsu repo and the mix page imports the same file
- to look at faces without a deck, write the svgs from logic.js into an html page and screenshot it with headless chrome
- ship: bump `Version` in manifest.json, then `pwsh openwave/streamdeck/pack.ps1 -Install` from PowerShell (Git Bash's tar cannot read G: paths). Stream Deck keeps the old plugin without a word when the version did not go up
- log: `%APPDATA%\Elgato\StreamDeck\logs\com.setsu.mix0.log`
