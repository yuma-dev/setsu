# studio

A canvas of live Setsu frames for design work. Every frame runs the real renderer against your real library, read only. Style, token and text edits made in the studio are written to `src/renderer` and show up in every frame over hmr.

```
npm run design
```

Starts Setsu's vite on 5173 (or reuses the one `npm run dev` runs), the studio's own vite on 5174, and the studio window. A port held by another project's vite is skipped, the next free one is used. Off 5173 frames miss the app's localStorage prefs, which are per origin.

## How it stays read only

Each scenario runs Setsu's unchanged `main.js` in a hidden Electron process (`backend/`). Before main.js loads:

- `cow-fs.cjs` wraps `fs`. Reads fall through to the real files, writes go to `local/scenarios/<name>/overlay`. Deletes and renames are recorded there too
- `guards.cjs` lets ffmpeg, ffprobe and a few read-only tools run with their paths sent through the overlay. Anything else (the recorder, `reg add`, taskkill) gets a fake child. Network: GET and HEAD go out, everything else fails. Named pipes never connect, so the running recorder and Discord are never touched
- `electron-shim.cjs` gives main.js fake windows. The renderers are webviews in the studio, their IPC goes to the backend of their scenario
- frames load clips, thumbnails and audio as `file://`. The host answers those per scenario through the same overlay (redirect, overlay copy, deleted, real), ranges included, so a thumbnail made inside a scenario shows and seeking works

`node design/check-untouched.mjs snap` before and `diff` after shows whether anything under the real profile or library changed.

The library stays read only. The source does not: the Inspect tool writes css and jsx text, on purpose, and every write is in the journal.

## Tools

- P, Use: the app as is
- V, Select: drag frames, drag edges and corners to resize (snaps to other frames, shift keeps the ratio on corners, ctrl skips snapping), drag on empty canvas for a marquee, alt drag duplicates, drop a frame on a page in the rail to move it there. Arrows nudge, ctrl D duplicates, del removes, ctrl Z undoes
- I, Inspect: click an element in a live frame, shift click to pick more. The panel shows its component, jsx file:line and matched rules. With more than one picked, an edit goes to each element's rule, once when they share it, and a comment or prompt names all of them. Edits go to the rule picked under Rule, in place. Labels with a dotted underline scrub. Drag the handles on the element to set width and height. Double click text to edit it, the jsx literal is rewritten when it is in exactly one place
- C, Comment: click anything to pin a comment, or switch the box to Ask agent. A prompt is copied with the element's file:line, rule and a crop, and stays open for agents over mcp
- ctrl shift C copies the picked element as file:line pointers
- right click a frame for sizes, size variants (one frame per common window size it does not have yet, in a row under the page), pages, capture and devtools. The label drags in every tool
- + Frame (A) in the top bar opens a search of every screen the studio knows (library, player, feed, playtime, overlays, each settings section) and adds one at the size picked under the list
- Mask in the top bar blurs avatars and anything marked with the eye on a picked element, in frames and captures. The list is under Design with nothing picked, it lives in `local/mask.json`
- Demo cast swaps real people for made up names and generated avatars in frames and captures: friends, share targets, the discord account, in text, alt text and avatars. The names are under Design with nothing picked, renameable, with a switch for your own account. It lives in `local/cast.json`. Names inside clip thumbnails and videos are pixels and stay
- Sound and its slider are the one sound setting for everything: app frames (boot sound, hover previews, the player) go on and off with it, pages, videos, the motion editor and sound previews also take its volume. It lives in `local/sound.json` and is kept between launches. Nothing in the studio changes it by itself, the motion editor's switch and slider are the same setting
- F9 records frame timings while you move around, F9 again prints a summary in the studio devtools (`window.__perf.summary()`, rows in localStorage `studio.perf`)

A selected frame's panel says what it shows: the screen (Shows opens the same search), states on top of it, window size and scenario. Route, section, clip and run are under Advanced. States are things the app is doing on that screen: hovering a clip, one or three selected, the context menu, renaming, a player card, searching, no results, and app events like an update, an analysis or an export at 42%. They run after the view is up with real mouse and keyboard input (`STATES` in `host/catalog.cjs`), so a capture shows a real open menu. A zoom or capture doesn't close them, the guest hushes the resize and scroll a zoom causes. Make variants builds the sizes x states x scenarios grid of a frame under the page, skipping ones already there. The filter bar over the canvas narrows a page by screen, size, state or scenario once the page has more than one of those, the rest dims.

A scenario starts from a few switches in the data tab, Starts from: the real library, the six newest clips or none (real clips are hidden in the overlay, fakes stay), signed in or out (the auth file is hidden), online or offline (outside requests fail in main.js and in the frames), and experiments as in the app or forced on (`SETSU_EXPERIMENTS`). A change restarts that scenario's main.js. New scenario has presets for each.

The data tab (database icon) also adds fake clips to a scenario: pick a real clip as source and give it a name, date and favorite, generate a batch (fresh session, busy month, name overflow), or drop a video on a frame. A fake clip is an alias to the real video with its own sidecars, it keeps the source's game and tags, and goes away with a reset. Edit a clip changes any clip in the scenario, real ones too: name, date, favorite, tags, game and who was in the call, picked from people seen on other clips or made up by name. It writes the same sidecars the app reads, into the overlay, and a new tag goes into the tag list and the tag filter like typing it in the app does, or the library would hide the clip.

Space pans in every tool, also while a frame has focus (outside Use the app doesn't get the key). A wheel gesture that starts on the canvas stays with the canvas until it pauses, frames passing under the pointer don't take it.

Frames don't each run the app. A frame is a still until you click it, then it is live (hover, scroll, typing) until you click the canvas, another frame or press Esc, and leaving takes a picture so the still is its last state. Live webviews on screen cost 25 to 30 ms a paint whenever the canvas moves, stills cost nothing, so pan and zoom stay near 6 ms. A pool of at most 6 running copies (`ui/pool.ts`) is moved between the frames of their scenario: the live frame and the 3 biggest frames in view get one, parked off screen, so a click is ready in a few ms. While the canvas moves the live copy hides behind a picture of itself. Switching a running copy to another view takes a few ms (`cliplib-navigate`), where a boot takes a second or more. A frame without one shows its capture. After a source edit, free copies walk the stale frames and recapture them, the page in view first and then the other pages, a page of 20 settings frames in about 15 s, so every page stays current while only the frames you look at are live. A copy changes its zoom factor behind a picture of itself, so a zoom doesn't show the app laying out at the wrong width. Copies boot straight on their view (`?nav=`) and keep their cache between launches. The journal tab lists every write with undo, and checkpoints keep whole sets of files. Nothing is committed or stashed.

A copy leaving a frame presses outside once, so popovers close, and keeps that frame's scroll positions. The next copy on the frame scrolls back there, any other frame starts at the top. Views that open a clip or run a script reload the next time their copy moves.

## Mockups, promos and release notes

These pages show things that are not the app: html mockups, rendered videos and images, from folders listed in `local/sources.json`. The folders are your own (agents/, other projects), so the list is local:

```json
[
 { "id": "rediscover", "page": "mockups", "dir": "G:/path/to/mockups", "label": "v1", "include": ["*.html"], "exclude": ["*.tpl.html"], "size": [1600, 1092] },
 { "id": "hook-b", "page": "promos", "dir": "G:/path/to/hook-b", "include": ["renders/*.mp4", "index.html"], "size": [1080, 1920] },
 { "id": "messages", "page": "release-notes", "dir": "G:/path/to/setsu-messages", "include": ["media/*.mp4"], "notes": true }
]
```

Every matching file is a frame. They are served read only as `studio-file://<id>/<path>`, so relative css, fonts and scripts load. Like app frames they are stills until clicked: a clicked html frame runs and loops (a paused gsap composition plays too, see the motion editor), from `data-preview-start` on its root when it has one, a video plays (with sound only when the top bar says Sound), images are shown as they are. Stills come from hidden windows, 3 at a time, about 2.3 s each, and are retaken when the file changes. A page shows its `data-poster` second, else 40% in. Windows clamps a window to the screen, so one taller than that is made smaller with the page zoomed out, it still lays out at frame size. `capture_frame` with `at` takes any second of a page the same way. A change to `sources.json` rebuilds the pages right away.

### Boxes and groups

The canvas has to answer three things at a glance: what a piece is for, which frames are alternatives to pick from, and what each one is. Every source is a titled box on its page, boxes in `sources.json` order (newest work first), side by side up to about 8000 px and then a new row.

- `label` is the box's title, `note` one or two lines under it: what the piece is for and what is open ("Open: a sound for white c, and a layout")
- `groups` split a source into boxes inside it, in their order, each taking the files its patterns match. A group is one question: its `title` says what is being decided ("white c ending, pick a sound"), its `note` what the frames share and what differs
- `items` (on a group or the source) name each file and give it a caption, `{ "title": "tear", "note": "tears into the white like the recap pack" }` or just a title. The name is the frame's label, the caption sits under the frame. Named items come first, in the order written. Without a name a frame shows its file name minus the box title
- `"dropped": true` on a group (or a family member) fades it and says so: concepts nobody picked stay visible but out of the way. Put them last
- sources with the same `family` are one box, each of them a group in it titled by its `label`, the family's note is `familyNote` on any of them. Use it for one piece in several versions or several sources (hook c on three songs, rediscover v1 to v3). Family members sit next to each other in `sources.json`

```json
{ "id": "tiktok-export", "page": "promos", "label": "tiktok export", "dir": "G:/path/to/tiktok-export",
  "note": "The clip as a 9:16 TikTok that ends on Setsu. Open: a sound for white c, and a layout.",
  "include": ["white-c-*.html", "fill.html", "blur.html", "white-a.html"],
  "groups": [
   { "title": "white c ending, pick a sound", "note": "Same picture, only the sound differs.", "include": ["white-c-*.html"],
     "items": { "white-c-tear.html": { "title": "tear", "note": "tears into the white like the recap pack" } } },
   { "title": "layouts, pick one", "include": ["fill.html", "blur.html"], "items": { "fill.html": { "title": "fill", "note": "crop to the action" } } },
   { "title": "other white endings", "dropped": true, "include": ["white-a.html"] }
  ] }
```

When a page gains, loses or regroups a file it is laid out again by itself (`catalog.arrange`), Tidy in the top bar or `tidy_page` over mcp does it by hand. The room the layout leaves round boxes, their heads and the captions is `BOX` in `host/catalog.cjs`, `ui/Boxes.tsx` and `ui/FrameView.tsx` draw with the same numbers. Bump `LAYOUT` in `host/main.cjs` when `arrange` changes so every boxed page gets laid out again once.

Keeping it organized is part of making a piece, in the same turn as the files: a new piece gets a source with a label and a note, every alternative gets a name and a caption, a group says what is being picked, a round the user turned down becomes a dropped group, and the note says what is open now. Variants that look the same in a still (sound designs, timing) need captions most.

Each piece keeps its own doc, `DESIGN.md` in its folder, or the file in `"doc"` for a folder several sources share (`"doc": "cliplib-hero/DESIGN.md"`, relative to `dir`). It holds the user's feedback, how the look was found and what it has to keep, see `piece-docs.md`. The frame panel opens it, `list_frames` gives its path, and a message from the agent tab about the frame tells the agent to read it first, or to start it once there is something worth keeping.

With `notes: true` the folder is the setsu-messages clone and every note in its feed.json gets two frames on that page: a library frame with the note in the corner, and the same with the first details block open. They use the app's own designer hooks (`setFeedOverride`, `setMediaOverride`, `showInCorner`), so what shows is the draft as the designer saved it, unpublished media included, and an edit to feed.json shows in a live note frame right away.

Not in yet: the export scenes (`src/renderer/export`) need a spec per scene, and the recap demo is build scripts, neither is a file to point at.

## Where things are

```
run.mjs               picks ports, starts both vites and the host
host/main.cjs         window, guests, scenarios, file:// per scenario, captures, ipc for the ui
host/backend.cjs      one hidden process per scenario running main.js
host/catalog.cjs      pages, their frames, auto layout, the screens, states and scenario traits
host/source.cjs       css and jsx text writeback, journal, checkpoints
host/comments.cjs     comments and agent requests
host/watch.cjs        app source watcher
host/files.cjs        mockup, render and image frames from local/sources.json
host/mcp.cjs          mcp server
host/t3.cjs           the studio as an mcp client of T3 Code (sign in, tool calls, uploads)
host/agent.cjs        the agent tab: this repo's T3 threads, messages with frame or comment context
host/motion.cjs       motion editor writeback: finds the gsap call behind a tween, edits its arguments
host/soundsearch.cjs  online sounds for the motion editor: freesound, openverse, kenney packs, one ranked list
guest/motion.js       injected into html frames, plays them like the renderer and traces tweens for the editor
motion-authoring.md   how agents should write compositions so they stay editable by hand
piece-docs.md         what goes in the DESIGN.md each mockup and promo keeps in its folder
backend/              cow-fs, guards, electron shim, fake clips, all loaded before main.js
guest/picker.js       injected into every frame: hover and select boxes, inspector info, resize handles
ui/                   the studio itself (App.tsx), pool.ts and GuestView.tsx for the running copies, panels/,
                      ViewPicker, Variants and AxisBar for picking screens, making variants and filtering
check-untouched.mjs   hashes of the real profile and library
```

The app has a few hooks the studio needs, keep them when refactoring: `cliplib-navigate` and `START_ROUTES` in `src/renderer/App.tsx`, the `renderer-ready` ipc, `window.__showOnboarding` and friends for the onboarding frames, `window.legacyPlayer.openClip` for the player frames.

## Keeping up with the app

Most of it is automatic (`host/watch.cjs`):

- renderer changes reach live frames over vite hmr, captures are marked stale and retaken
- `src/renderer/settings/nav.ts`: settings frames are rebuilt, one per section
- `main.js`, `main/`, `utils/`: every scenario backend restarts and its frames reload
- `preload.js`, `player-legacy/`: frames reload
- new ipc channels are routed as main.js registers them, new fs writes land in the overlay

What needs a hand when the app changes:

- a new route or view: add it to the `cliplib-navigate` handler and `START_ROUTES` in `src/renderer/App.tsx`, then an entry in `views()` in `host/catalog.cjs` so the screen search has it, and a frame there if a page should start with one. An overlay or modal can use `view.run` instead, a line of js run after load, like the onboarding frames
- a state worth seeing (a new menu, toast, dialog): a line in `STATES` in `host/catalog.cjs`, steps of hover, click, rightClick, key, type, send (an ipc message as if from main), eval and wait
- a new experiment in `main/experiments.js` shows up in the scenario switches by itself
- main.js spawning a new tool: if it only reads, add it to the allowlist in `backend/guards.cjs`, otherwise it gets a fake child that exits 0
- a new electron api in main.js: add it to `backend/electron-shim.cjs` when the lenient default (a no-op) is wrong
- a new localStorage key the first paint depends on: nothing, partitions copy the real Local Storage on every launch
- css that tailwind generates (utility classes) shows as "generated" and is not written. Edit those in the jsx

If a frame looks wrong and the app does not, check `local/logs/<scenario>.log` (rail, scenarios) and the frame's devtools (right click).

## Agents

The studio runs an MCP server on `http://127.0.0.1:47830/mcp`:

```
claude mcp add --transport http setsu-studio http://127.0.0.1:47830/mcp
```

- frames: list_pages, list_frames (with each frame's box and group), tidy_page, capture_frame (with `at` for a second of a page), capture_studio, evaluate_in_frame, navigate_frame (with states), create_frame, update_frame, remove_frame, reload_frame
- list_views: every screen and state by id. interact: real hover, clicks, keys and typing in a live frame, not saved with it
- what the user points at: get_selection (the picked element with source, rules and a crop), list_requests, get_request, reply_request, resolve_request
- writes: set_css, list_tokens, journal, undo_edit. They land in the same journal as edits made by hand
- fake_clips also has info, edit, games, people and friend for the clip editor. people and the voice channel come back as made up names and "set", never the real ones
- demo_cast: on, self, rename. Returns ids and made up names only
- scenarios: scenario_state, scenario_traits (what it starts from), reset_scenario, fake_clips (list, clips, add, generate, remove). evaluate_in_studio runs js in the studio window itself
- studio_metrics: memory and cpu per running copy (with its frame), per backend and for the studio window

### Motion editor

Edit motion on an html frame opens our own timeline for it, over the whole window. It works on anything built from gsap, hyperframes compositions included. On the canvas the same page plays in a loop (it runs under the same runtime in player mode), with a scrub bar on hover.

- the page loads with guest/motion.js first, which catches gsap as it loads, so every tween remembers the line of the call that made it, then holds the page still and plays it from the editor
- playback follows the hyperframes renderer: an element with data-start is hidden outside its window, children included, and one that runs to the end stays on at the last frame. video and audio seek to data-media-start, play at data-playback-rate on their own clock and get pulled back when they drift. data-composition-src slots get their file mounted (everything in its `<template>` like the runtime does it, the style and script next to the root too, classic scripts each in their own function so two files can both have a `const tl`, run again with `?inline=n` urls so their tweens trace back too) and their timeline seeked from the slot's start
- a folder with one page and some videos is a single frame: the videos are its renders, and Render in the editor's bar shows one next to the page, in step with the playhead
- the timeline is read from the live gsap timeline (window.__timelines, else the global one). tweens are grouped by the comment that opens their paragraph (`// intro: words on the beat` is the section intro), then by element. elements are named by data-name, the words they show, their id or their file. bars say what they do (fade in, pop out, move up, wiggle), read off the values at both ends, and short ones carry the name after the bar
- click anything on the stage, or a row name, to select it: the side panel shows its values at the playhead, its animations and ready made moves (fade, pop, slide, pulse, wiggle, show, hide) that go in at the playhead from where it is. a value typed there, or a drag on the stage (shift keeps one axis), becomes a keyframe at the playhead: a tween ending there gets its end value changed, else a fromTo from the last keyframe before it (at most 0.6 s) is added
- dragging a bar, its edges or a keyframe rewrites that call: a literal is replaced, an expression keeps its shape and gets an offset (`b(3.5)` becomes `b(3.5) + 0.12`), a shared vars object becomes `{ ...pop, duration: 0.4 }`. a line that makes several tweens (a loop) moves them all, the panel says so. eases are picked from their curves
- sounds: the waveform shows in each clip. alt drag slips the sound inside its clip, shift on the right edge stretches it (data-playback-rate), trims stop at the end of the file. Replace sound and Add sound open two tabs. On disk lists the page's own sounds and the audio, sfx, sounds or music folders next to its folder (or `sounds: [dirs]` in its source). Online searches Freesound, Openverse (Jamendo and Wikimedia for music) and seven Kenney packs at once and ranks them as one list: title and tag matches, how often both search orders put it up top, downloads, ratings, a length that fits sfx or music, and what you picked before. only CC0 and CC BY. up and down audition, enter uses, the sparkle finds similar ones on Freesound. a pick from outside is copied into `assets/sfx` or `assets/music` first, downloads write their credit to `assets/credits.json` and the clip panel shows it with a copy button
- hits line up: a replaced one-shot (15 s or less) puts its hit where the old one hit, an added one puts its hit on the playhead. the hit is the biggest jump in level, or the loudest point when there is none (a whoosh)
- online setup: the Freesound key is `local/freesound.json` (clientId, clientSecret, callback) or FREESOUND_CLIENT_ID and FREESOUND_CLIENT_SECRET. without signing in a pick is the 128k mp3 preview, sign in at the bottom of the list for the original file (token in `local/freesound-token.json`). Openverse needs no key, 100 calls a minute and 1000 a day per ip. Kenney packs come from opengameart into `local/sounds/sfx/kenney` on the first search, downloads into `local/sounds/<sfx|music>/<source>`
- css animations from @keyframes move and trim too, written to the `animation` shorthand or the longhands
- the Agent tab is the T3 agent with the selection attached. messages about a page tell the agent to follow `motion-authoring.md`, which says how to write compositions that stay easy to edit here. an edit from outside (the agent, your editor) reloads the page at the same playhead
- ctrl z undoes the last edit across files, space plays, arrows step a frame, L loops. the wheel over the ruler or shift wheel scrolls time, ctrl wheel zooms around the pointer, dragging empty space pans, and the strip at the bottom shows the whole length: drag its box to scroll, its edges to zoom

The agent tab's hyperframes skills switch tells the thread to read the skills in `~/.claude/skills/hyperframes*` (or STUDIO_SKILLS_DIR) for that message. It is on by default for mockups, promos and brand frames and for motion context, off elsewhere so code work doesn't carry them.

### Talking to T3 Code

The agent tab (the bot icon) sends messages to T3 Code threads in the project whose folder is this repo, and shows the replies. The first connect needs two things from T3:

- pairing, once: T3, Settings, Sharing and access, Create link, paste the link in the tab. That signs the studio in as a device
- approval: Connect opens T3's approval page in a studio window with a sign-in code already filled in. Pick what the studio's agent may do and approve. The token lands in `local/t3.json` and lasts about a month

A message can be about the selected frame: the agent gets its id (so it can capture or drive it over this mcp) and its last still as an image. "Ask agent" on a picked element goes to the thread picked in the tab, or starts one, with the comment's prompt and crop. New threads take the model of the newest thread in the project, since T3 needs one when the project has no default. The open button shows the thread in T3's own web app.

`local/` holds overlays, captures, comments, the journal and logs, with real clip names in them, and is gitignored.

## Setsu Mix

Open Setsu Mix in the rail or search for it under + Frame. Use P to interact. Original mixer shows the original picker and two hardware sources beside four app sources. Product, Blender, Clay, Facet and Outline stage the same six example microphones in the original mixer layout under guest/study. The Preview selector changes the whole lineup. Click any mic to compare individual styles at picker size and apply one to its strip. The Routing and Microphone picker states are also available in the frame panel.

The guest preload installs window.mixStudy before the shared preload runs, so the live client and rail stay off. This study keeps the earlier mixer layout with its own routing simulation, the app itself uses src/renderer/mix. Faders and routing operate on fixture data, peaks are illustrative, and icon choices last only in the guest. The Studio frames never require the installed audio engine. The device names describe visual references. These are original interpretations, without manufacturer measurements or imported meshes. Product uses generated illustrations. Clay and Facet use offline Blender 5 renders from design/guest/mics/models.py. Render to export-out/mix-study, then encode the PNGs as transparent WebP at quality 91. Outline uses SVG paths in design/guest/mix.cjs.

When adding a renderer route, include a Studio catalog entry, starter frame, route types and pooled-guest navigation. Give optional services a local fixture. Add new Mix studies to mixViews in host/catalog.cjs and the guest's style sets together.

### Blender product lighting

Run `node design/guest/mics/render.cjs` with Blender 5 and FFmpeg. Set BLENDER to override the executable. The batch stages 512px transparent PNGs under export-out/mix-product and copies the six encoded 320px WebPs into design/guest/mics after successful conversion. Restart Studio after changing the catalog or reload guests after replacing icons.

Product remains the generated reference. Blender uses the same device order, with handmade silhouettes and shared materials in product.py. Match parts by role (housing, grille, diffuser, windscreen, hardware, stand). Grilles use opposing helical strands over a dark or emissive core. The rectangular face uses diagonal strands. Keep the opaque shell clear of the core. Evaluate at both 39px and picker size. No photo material extraction or manufacturer CAD is involved. Review a new shape against its reference before adding aliases.

### Product vs sourced models

The Sourced frame pairs each Product reference on the left with its corresponding CC BY render on the right. The Sourced picker tab contains only those three imported designs. The QuadCast uses the S variant. Device names are illustrative.

Run `node design/guest/mics/render.cjs --sourced` for all twelve imports. Requires curl, Blender 5 and FFmpeg. The first run downloads the GLBs listed in [the credits](guest/mics/CREDITS.md) from Objaverse. The script checks pinned SHA-256 digests before import. Raw files and intermediate PNGs stay under export-out/sourced. Both Blender studies use rig.py. The per-model choices in sourced.py depend on the exact GLBs and Blender 5 import names. Verify the silhouettes and materials before substituting a new file. One search result labeled Blue Yeti actually depicted a spherical microphone.

### Microphone library

Open Setsu Mix and choose Gaming and streaming mics, Studio and handheld mics, or Generic microphones. Click a strip icon and choose Library. Each frame stages six of the 18 illustrations. Search covers twelve sourced models and 23 additional device names mapped to six generic shapes. These are visual suggestions only. There is no live device detection in this study.

[StreamingEquip](https://streamingequip.com/statistics/product-categories/microphone/) and [TwitchStorm](https://twitchstorm.com/streamers/what-mic-do-streamers-use.html) informed the shortlist. Streamer setups are a biased sample. Free availability and distinct silhouettes also informed selection. Coverage of the Setsu install base is unknown.

Use `node design/guest/mics/render.cjs --generic` for the six original shapes and `node --test design/guest/mics/library.test.cjs` to check the picker data. When adding a design, keep the source, license, checksum, library entry and Studio frame together. Never call a generic suggestion an exact match.

### Pictures in the app

The Mix page has its own set, all lit the same way: a neutral AVIF and a small grey `-light` WebP the app fills with the source's colour. The lamps are in `guest/mics/lamps.py`, the studio's Library frames above still show the older look.

- brands: `python design/guest/mics/relight.py design/local/mics <out>` relights the product photos listed in `design/local/mics/set.json` (needs onnxruntime and opencv, the two models sit next to the list). The results go in `export-out/mic-master/brands`, the names in `src/renderer/mix/micModels.json`. Ids stay at 24 characters, the engine takes 32 with `mic-lib-` in front. The photos are the makers' own, names and pictures belong to them. One that has to go: delete its line in `micModels.json` and its two files
- shapes: run `shapes.py` in Blender 5, then `relight.py --renders <pngs> export-out/mic-master/shapes`
- builder: `node design/guest/mics/render.cjs --builder --optix`, lands in `export-out/mic-hd`
- into the app: `python design/guest/mics/sizes.py use 440-60 640-60` (Pillow 11.3 or newer for AVIF), 8.6 MB in all. The second size is for the builder, it zooms in. `sizes.py table` and `page` compare other sizes

### Microphone builder

On Setsu Mix open Build a microphone, switch to Use (P), and click a strip icon. Builder is also a tab in every Studio mic picker. Combine five bodies, six grilles and seven mounts. Choose one of 16 body colors or use Custom. Zoom and drag the large preview to inspect the foam and hardware. The strip-size sample and the large image use the same render. Use icon applies to the selected channel in this guest. Cancel or Escape discards the draft, Reset returns to the choice at opening. Reloading the guest drops Studio-only customizations.

The sourced MV7 defaults to Hanging. Search MV7 in Library to select its upright alternative. Both show the same community mesh. Builder uses original shapes with a curved, two-sided yoke sized to the body, a pivot on each side and a centered socket. Upright shows the lower socket without a complete desk stand.

Run `node design/guest/mics/render.cjs --builder` with Blender 5 to render 210 transparent 640px WebPs at 12 Cycles samples and matching grayscale body masks and light layers. Add `--optix` for compatible GPUs. Use `--check` to only validate the batch in `export-out/mic-hd`. `sizes.py use` puts it into `src/renderer/public/mics/shells`, the Mix page ships the same files.

The first three digits select body, head and mount in `src/renderer/mix/micBuilder.json` order. Append one hexadecimal palette digit or #RRGGBB. The Studio guest uses an SVG filter and the mask to recolor the neutral body while retaining the rendered lighting. All colors share one physical finish. Foam and Windscreen use the shared layered open-cell shader in rig.py. Keep Blender choices aligned and run `node --test design/guest/mics/library.test.cjs`. Re-render --generic and the default set after editing the shared hanger in product.py. Use --sourced for the MV7 orientations.
