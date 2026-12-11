# studio

A canvas of live Setsu frames for design work. Every frame runs the real renderer against your real library, read only.

```
npm run design
```

Starts Setsu's vite on 5173 (or reuses the one `npm run dev` runs), the studio's own vite on 5174, and the studio window.

## How it stays read only

Each scenario runs Setsu's unchanged `main.js` in a hidden Electron process (`backend/`). Before main.js loads:

- `cow-fs.cjs` wraps `fs`. Reads fall through to the real files, writes go to `local/scenarios/<name>/overlay`. Deletes and renames are recorded there too
- `guards.cjs` lets ffmpeg, ffprobe and a few read-only tools run with their paths sent through the overlay. Anything else (the recorder, `reg add`, taskkill) gets a fake child. Network: GET and HEAD go out, everything else fails. Named pipes never connect, so the running recorder and Discord are never touched
- `electron-shim.cjs` gives main.js fake windows. The renderers are webviews in the studio, their IPC goes to the backend of their scenario

`node design/check-untouched.mjs snap` before and `diff` after shows whether anything under the real profile or library changed.

## Using it

- P uses the app inside frames, V selects and moves frames
- space + drag pans, ctrl + wheel on the canvas zooms. Over a live frame ctrl + wheel is the app's own grid zoom
- frames close to focus go live by themselves, at most 6. The rest show their last capture, taken at full size
- a scenario's reset drops its fake changes

## Agents

The studio runs an MCP server on `http://127.0.0.1:47830/mcp`, with frame, capture, evaluate and scenario tools:

```
claude mcp add --transport http setsu-studio http://127.0.0.1:47830/mcp
```

`local/` holds overlays, captures and logs with real clip names in them and is gitignored.
