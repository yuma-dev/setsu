import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Camera, Code2, FileText, Hand, Maximize, MousePointer2, Plus, RefreshCw, RotateCcw, Moon, Sun, Trash2 } from "lucide-react";
import FrameView, { zoomFactorFor } from "./FrameView";
import type { Doc, Frame, Mode, View } from "./types";

// each live frame is a whole setsu renderer; past this the machine starts to feel it
const MAX_LIVE = 6;
// a frame goes live by itself once it fills this much of the canvas width
const FOCUS_SHARE = 0.42;
// after the app says it is ready, wait this long before an automatic capture
const CAPTURE_SETTLE_MS = 2500;
const ZOOM_MIN = 0.05;
const ZOOM_MAX = 3;
// guests re-raster when the zoom settles; mid-gesture they get css scaled
const ZOOM_SETTLE_MS = 180;
// a 1:1 re-layout needs a couple of frames before the capture shows it
const FULL_CAPTURE_WAIT_MS = 350;

interface Camera {
  x: number;
  y: number;
  z: number;
}

type LiveReason = "focus" | "woken" | "capture";

const store = {
  get<T>(key: string, fallback: T): T {
    try {
      const raw = localStorage.getItem(key);
      return raw ? (JSON.parse(raw) as T) : fallback;
    } catch {
      return fallback;
    }
  },
  set(key: string, value: unknown) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* per-viewer convenience only */
    }
  },
};

const ROUTES: View["route"][] = ["library", "feed", "playtime", "settings", "profile"];

export default function App() {
  const [doc, setDoc] = useState<Doc | null>(null);
  const [pageId, setPageId] = useState<string>(() => store.get("studio.page", "library"));
  const [mode, setMode] = useState<Mode>("use");
  const [selected, setSelected] = useState<string | null>(null);
  const [cameras, setCameras] = useState<Record<string, Camera>>(() => store.get("studio.cameras", {}));
  const [live, setLive] = useState<Map<string, LiveReason>>(new Map());
  const [ready, setReady] = useState<Set<string>>(new Set());
  const [partitions, setPartitions] = useState<Record<string, string>>({});
  const [full, setFull] = useState<Set<string>>(new Set());
  const [sourceAt, setSourceAt] = useState(0);
  const [viewport, setViewport] = useState({ w: 1200, h: 800 });
  const [spaceDown, setSpaceDown] = useState(false);
  const [drag, setDrag] = useState<{ id: string; dx: number; dy: number } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const liveRef = useRef(live);
  liveRef.current = live;
  const docRef = useRef(doc);
  docRef.current = doc;

  useEffect(() => {
    void window.studio.doc().then(setDoc);
    return window.studio.onDoc((d) => setDoc((prev) => ({ ...prev, ...d })));
  }, []);

  useEffect(() => store.set("studio.page", pageId), [pageId]);
  useEffect(() => store.set("studio.cameras", cameras), [cameras]);

  const page = doc?.pages.find((p) => p.id === pageId) ?? doc?.pages[0];
  const frames = useMemo(() => (doc ? doc.frames.filter((f) => f.page === page?.id) : []), [doc, page]);
  const cam = cameras[pageId] ?? { x: 80, y: 80, z: 0.3 };
  const [settledZoom, setSettledZoom] = useState(cam.z);
  useEffect(() => {
    const t = window.setTimeout(() => setSettledZoom(cam.z), ZOOM_SETTLE_MS);
    return () => window.clearTimeout(t);
  }, [cam.z]);
  const settledRef = useRef(settledZoom);
  settledRef.current = settledZoom;
  const setCam = useCallback((next: Camera | ((c: Camera) => Camera)) => {
    setCameras((all) => {
      const cur = all[pageId] ?? { x: 80, y: 80, z: 0.3 };
      return { ...all, [pageId]: typeof next === "function" ? next(cur) : next };
    });
  }, [pageId]);

  // a partition per frame and scenario: chromium shares zoom (and localStorage) per partition, and
  // every frame needs its own zoom factor. prepared by the host before the frame mounts
  const partKey = (f: Frame) => `${f.scenario}:${f.id}`;
  useEffect(() => {
    if (!doc) return;
    for (const id of live.keys()) {
      const f = doc.frames.find((x) => x.id === id);
      if (!f || partitions[partKey(f)]) continue;
      const k = partKey(f);
      void window.studio.partition(f.scenario, f.id).then((p) => setPartitions((all) => ({ ...all, [k]: p })));
    }
  }, [doc, live, partitions]);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setViewport({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const screenRect = useCallback((f: Frame) => ({ x: f.x * cam.z + cam.x, y: f.y * cam.z + cam.y, w: f.w * cam.z, h: f.h * cam.z }), [cam]);
  const isVisible = useCallback((f: Frame) => {
    const r = screenRect(f);
    return r.x < viewport.w && r.y < viewport.h && r.x + r.w > 0 && r.y + r.h > 0;
  }, [screenRect, viewport]);

  // full size: the guest goes to zoom 1 at frame size for a moment, css keeps it looking the same
  const captureFrame = useCallback(async (id: string) => {
    setFull((cur) => new Set(cur).add(id));
    try {
      await window.studio.setZoom(id, 1);
      await new Promise((r) => window.setTimeout(r, FULL_CAPTURE_WAIT_MS));
      return await window.studio.capture(id);
    } catch {
      return null;
    } finally {
      setFull((cur) => {
        const next = new Set(cur);
        next.delete(id);
        return next;
      });
      void window.studio.setZoom(id, zoomFactorFor(settledRef.current)).catch(() => {});
    }
  }, []);

  const sleep = useCallback(async (ids: string[]) => {
    await Promise.all(ids.filter((id) => ready.has(id)).map(captureFrame));
    setLive((cur) => {
      const next = new Map(cur);
      for (const id of ids) next.delete(id);
      return next;
    });
    setReady((cur) => {
      const next = new Set(cur);
      for (const id of ids) next.delete(id);
      return next;
    });
  }, [ready, captureFrame]);

  // live near focus: frames that fill a good part of the view wake by themselves, woken frames stay
  // while visible, the rest sleep to their last capture
  useEffect(() => {
    const t = window.setTimeout(() => {
      const focusMin = Math.min(viewport.w * FOCUS_SHARE, 1100);
      const cx = viewport.w / 2;
      const cy = viewport.h / 2;
      const focus = frames
        .filter((f) => isVisible(f) && screenRect(f).w >= focusMin)
        .sort((a, b) => {
          const ra = screenRect(a);
          const rb = screenRect(b);
          return Math.hypot(ra.x + ra.w / 2 - cx, ra.y + ra.h / 2 - cy) - Math.hypot(rb.x + rb.w / 2 - cx, rb.y + rb.h / 2 - cy);
        })
        .map((f) => f.id);
      const cur = liveRef.current;
      const onPage = new Set(frames.map((f) => f.id));
      const keep = new Map<string, LiveReason>();
      for (const [id, why] of cur) {
        const f = frames.find((x) => x.id === id);
        if (why === "woken" && f && isVisible(f)) keep.set(id, why);
        if (why === "capture" && onPage.has(id)) keep.set(id, why);
      }
      for (const id of focus) if (keep.size < MAX_LIVE && !keep.has(id)) keep.set(id, "focus");
      const leaving = [...cur.keys()].filter((id) => !keep.has(id));
      const changed = leaving.length > 0 || [...keep.keys()].some((id) => !cur.has(id));
      if (!changed) return;
      if (leaving.length) void sleep(leaving);
      setLive((now) => {
        const next = new Map(now);
        for (const [id, why] of keep) next.set(id, why);
        return next;
      });
    }, 250);
    return () => window.clearTimeout(t);
  }, [frames, cam, viewport, isVisible, screenRect, sleep]);

  // background captures: visible frames with no capture (or one older than the last source edit)
  // get woken one at a time, captured, and put back to sleep
  useEffect(() => {
    const t = window.setInterval(() => {
      const cur = liveRef.current;
      if (cur.size >= MAX_LIVE || [...cur.values()].includes("capture")) return;
      const next = frames.find((f) => isVisible(f) && !cur.has(f.id) && (!f.capturedAt || f.capturedAt < sourceAt));
      if (!next) return;
      setLive((now) => new Map(now).set(next.id, "capture"));
    }, 1200);
    return () => window.clearInterval(t);
  }, [frames, isVisible, sourceAt]);

  useEffect(
    () =>
      window.studio.onFrameReady(({ frameId }) => {
        if (!frameId) return;
        setReady((cur) => new Set(cur).add(frameId));
        if (liveRef.current.get(frameId) === "capture") {
          window.setTimeout(async () => {
            await captureFrame(frameId);
            if (liveRef.current.get(frameId) === "capture") {
              setLive((cur) => {
                const next = new Map(cur);
                next.delete(frameId);
                return next;
              });
              setReady((cur) => {
                const next = new Set(cur);
                next.delete(frameId);
                return next;
              });
            }
          }, CAPTURE_SETTLE_MS);
        }
      }),
    [captureFrame],
  );

  useEffect(() => window.studio.onSourceChanged(({ at }) => setSourceAt(at)), []);
  useEffect(
    () =>
      window.studio.onBackend(({ scenario, state, code }) => {
        if (state === "exited") setNote(`backend for "${scenario}" exited (${code}), it restarts with the next frame that needs it`);
      }),
    [],
  );

  const wake = useCallback((id: string) => {
    setLive((cur) => {
      const next = new Map(cur);
      next.set(id, "woken");
      // over the cap the oldest automatic frame makes room
      if (next.size > MAX_LIVE) {
        const drop = [...next.entries()].find(([k, why]) => k !== id && why !== "woken") ?? [...next.entries()].find(([k]) => k !== id);
        if (drop) void sleep([drop[0]]);
      }
      return next;
    });
  }, [sleep]);

  const camFor = useCallback((list: Frame[]): Camera => {
    if (!list.length) return { x: 80, y: 80, z: 0.3 };
    const minX = Math.min(...list.map((f) => f.x));
    const minY = Math.min(...list.map((f) => f.y));
    const maxX = Math.max(...list.map((f) => f.x + f.w));
    const maxY = Math.max(...list.map((f) => f.y + f.h));
    const pad = 64;
    const z = Math.min(ZOOM_MAX, (viewport.w - pad * 2) / (maxX - minX), (viewport.h - pad * 2 - 30) / (maxY - minY));
    return { z, x: (viewport.w - (maxX - minX) * z) / 2 - minX * z, y: (viewport.h - (maxY - minY) * z) / 2 - minY * z + 15 };
  }, [viewport]);

  const fit = useCallback((only?: Frame[]) => setCam(camFor(only ?? frames)), [frames, camFor, setCam]);

  // a page seen for the first time fits itself once the canvas has a size
  useEffect(() => {
    if (!cameras[pageId] && frames.length && viewport.w > 200) setCam(camFor(frames));
  }, [pageId, frames, viewport, cameras, camFor, setCam]);

  // commands from the host (mcp)
  useEffect(
    () =>
      window.studio.onCmd(({ id, cmd, args }) => {
        if (cmd === "wake") {
          // follow the agent: its frame comes into view, which is also what keeps it live
          const frameId = String(args.frameId);
          const f = docRef.current?.frames.find((x) => x.id === frameId);
          if (f) {
            if (f.page !== pageId) setPageId(f.page);
            setCameras((all) => ({ ...all, [f.page]: camFor([f]) }));
          }
          wake(frameId);
          void window.studio.reply(id, true, null);
        } else if (cmd === "capture") {
          void captureFrame(String(args.frameId)).then((r) => window.studio.reply(id, Boolean(r), r ?? "capture failed"));
        } else void window.studio.reply(id, false, `unknown command ${cmd}`);
      }),
    [wake, pageId, captureFrame, camFor],
  );

  const zoomAt = useCallback((factor: number, sx: number, sy: number) => {
    setCam((c) => {
      const z = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, c.z * factor));
      const k = z / c.z;
      return { z, x: sx - (sx - c.x) * k, y: sy - (sy - c.y) * k };
    });
  }, [setCam]);


  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA")) return;
      if (e.code === "Space") {
        setSpaceDown(true);
        e.preventDefault();
      } else if (e.key === "v" || e.key === "V") setMode("select");
      else if (e.key === "p" || e.key === "P") setMode("use");
      else if (e.key === "0" && e.shiftKey) fit();
      else if (e.key === "1" && e.shiftKey && selected) {
        const f = frames.find((x) => x.id === selected);
        if (f) fit([f]);
      } else if (e.key === "Escape") setSelected(null);
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === "Space") setSpaceDown(false);
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, [fit, frames, selected]);

  const onWheel = (e: React.WheelEvent) => {
    const rect = canvasRef.current!.getBoundingClientRect();
    if (e.ctrlKey || e.metaKey) zoomAt(Math.exp(-e.deltaY * 0.0022), e.clientX - rect.left, e.clientY - rect.top);
    else setCam((c) => ({ ...c, x: c.x - (e.shiftKey ? e.deltaY : e.deltaX), y: c.y - (e.shiftKey ? 0 : e.deltaY) }));
  };

  const onPanStart = (e: React.PointerEvent) => {
    const onBackground = e.target === e.currentTarget || (e.target as HTMLElement).classList.contains("world") || (e.target as HTMLElement).classList.contains("pan-shield");
    if (!(e.button === 1 || (e.button === 0 && onBackground))) return;
    if (e.button === 0 && onBackground && !spaceDown) setSelected(null);
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    let lx = e.clientX;
    let ly = e.clientY;
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - lx;
      const dy = ev.clientY - ly;
      lx = ev.clientX;
      ly = ev.clientY;
      setCam((c) => ({ ...c, x: c.x + dx, y: c.y + dy }));
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };

  const moveFrame = (id: string, dx: number, dy: number, done: boolean) => {
    if (!done) return setDrag({ id, dx, dy });
    setDrag(null);
    const f = frames.find((x) => x.id === id);
    if (f && (dx || dy)) void window.studio.updateFrame(id, { x: Math.round(f.x + dx), y: Math.round(f.y + dy) });
  };

  const sel = frames.find((f) => f.id === selected) ?? null;

  if (!doc) return <div className="boot">studio is starting</div>;

  return (
    <div className="studio">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" />
          setsu <span className="brand-sub">studio</span>
        </div>
        <div className="seg">
          <button className={mode === "use" ? "on" : ""} onClick={() => setMode("use")} title="Use the app (P)">
            <Hand size={13} /> Use
          </button>
          <button className={mode === "select" ? "on" : ""} onClick={() => setMode("select")} title="Select and move frames (V)">
            <MousePointer2 size={13} /> Select
          </button>
        </div>
        <div className="topbar-meta">
          <span>{page?.title}</span>
          <span className="sep" />
          <span>
            {live.size}/{MAX_LIVE} live
          </span>
          <span className="sep" />
          <span>{Math.round(cam.z * 100)}%</span>
        </div>
        <div className="topbar-actions">
          <button className="icon" onClick={() => fit()} title="Fit page (shift+0)">
            <Maximize size={14} />
          </button>
          <button
            className="icon"
            title="Add a frame to this page"
            onClick={() => void window.studio.addFrame({ page: pageId, title: "New frame", view: { route: "library" } }).then((f) => setSelected(f.id))}
          >
            <Plus size={14} />
          </button>
        </div>
      </header>

      <nav className="rail">
        <div className="rail-label">Pages</div>
        {doc.pages.map((p) => {
          const n = doc.frames.filter((f) => f.page === p.id).length;
          return (
            <button key={p.id} className={`rail-item${p.id === page?.id ? " on" : ""}`} onClick={() => setPageId(p.id)}>
              <span className="diamond" />
              <span className="rail-name">{p.title}</span>
              <span className="rail-count">{n || ""}</span>
            </button>
          );
        })}
        <div className="rail-label">Scenarios</div>
        {doc.scenarios.map((s) => (
          <div key={s} className="rail-scenario">
            <span className="rail-name">{s}</span>
            <button className="icon small" title="Backend log" onClick={() => void window.studio.openLog(s)}>
              <FileText size={12} />
            </button>
            <button
              className="icon small"
              title="Drop every fake change in this scenario"
              onClick={() => void window.studio.resetScenario(s).then(() => setNote(`"${s}" is back on the real library`))}
            >
              <RotateCcw size={12} />
            </button>
          </div>
        ))}
        <div className="rail-foot">
          Read only. Anything done in a frame stays in its scenario, the real library is never written.
        </div>
      </nav>

      <main
        ref={canvasRef}
        className={`canvas${spaceDown ? " is-panning" : ""}`}
        style={{ backgroundPosition: `${cam.x}px ${cam.y}px` }}
        onWheel={onWheel}
        onPointerDown={onPanStart}
      >
        <div className="world">
          {frames.map((f) => {
            const moved = drag && drag.id === f.id ? { ...f, x: f.x + drag.dx, y: f.y + drag.dy } : f;
            const r = screenRect(moved);
            if (!live.has(f.id) && (r.x > viewport.w || r.y > viewport.h || r.x + r.w < 0 || r.y + r.h < 0)) return null;
            return (
              <FrameView
                key={f.id}
                frame={moved}
                rect={r}
                zoom={cam.z}
                settledZoom={settledZoom}
                full={full.has(f.id)}
                live={live.has(f.id)}
                ready={ready.has(f.id)}
                stale={Boolean(f.capturedAt && f.capturedAt < sourceAt)}
                partition={partitions[partKey(f)] ?? null}
                rendererUrl={doc.rendererUrl ?? "http://127.0.0.1:5173"}
                selected={selected === f.id}
                mode={mode}
                onWake={() => wake(f.id)}
                onSelect={() => setSelected(f.id)}
                onMove={(dx, dy, done) => moveFrame(f.id, dx, dy, done)}
              />
            );
          })}
        </div>
        {page?.later && !frames.length && <div className="page-later">{page.later}</div>}
        {spaceDown && <div className="pan-shield" />}
        {note && (
          <div className="toast" onClick={() => setNote(null)}>
            {note}
          </div>
        )}
      </main>

      <aside className="inspector">
        {sel ? (
          <Inspector
            key={sel.id}
            frame={sel}
            scenarios={doc.scenarios}
            live={live.has(sel.id)}
            onWake={() => wake(sel.id)}
            onSleep={() => void sleep([sel.id])}
            onFit={() => fit([sel])}
            onRemove={() => {
              setSelected(null);
              void window.studio.removeFrame(sel.id);
            }}
          />
        ) : (
          <div className="inspector-empty">
            <p>Select a frame to see it here.</p>
            <dl className="keys">
              <dt>P / V</dt>
              <dd>use the app / select frames</dd>
              <dt>space drag</dt>
              <dd>pan</dd>
              <dt>ctrl wheel</dt>
              <dd>zoom the canvas. over a frame it is the app's own zoom, hold space for the canvas</dd>
              <dt>shift 0 / 1</dt>
              <dd>fit page / fit selection</dd>
              <dt>double click label</dt>
              <dd>wake a frame</dd>
            </dl>
          </div>
        )}
      </aside>
    </div>
  );
}

function Inspector({ frame, scenarios, live, onWake, onSleep, onFit, onRemove }: { frame: Frame; scenarios: string[]; live: boolean; onWake(): void; onSleep(): void; onFit(): void; onRemove(): void }) {
  const [title, setTitle] = useState(frame.title);
  const [newScenario, setNewScenario] = useState("");
  const patch = (p: Partial<Frame>) => void window.studio.updateFrame(frame.id, p);
  const setView = (v: Partial<View>) => {
    const view = { ...frame.view, ...v };
    void window.studio.updateFrame(frame.id, { view }).then(() => window.studio.navigate(frame.id));
  };

  return (
    <div className="insp">
      <input className="insp-title" value={title} onChange={(e) => setTitle(e.target.value)} onBlur={() => title !== frame.title && patch({ title })} />
      <div className="insp-id">{frame.id}</div>

      <section>
        <h4>View</h4>
        <label>
          Route
          <select value={frame.view.route} onChange={(e) => setView({ route: e.target.value as View["route"] })}>
            {ROUTES.map((r) => (
              <option key={r}>{r}</option>
            ))}
          </select>
        </label>
        {frame.view.route === "settings" && (
          <label>
            Section
            <input defaultValue={frame.view.section ?? ""} onBlur={(e) => setView({ section: e.target.value || undefined })} />
          </label>
        )}
        <label>
          Player clip
          <input
            placeholder="none"
            defaultValue={frame.view.clip === undefined ? "" : String(frame.view.clip)}
            onBlur={(e) => {
              const v = e.target.value.trim();
              setView({ clip: v === "" ? undefined : /^\d+$/.test(v) ? Number(v) : v });
            }}
          />
        </label>
        <label>
          Run
          <input
            placeholder="js after load"
            defaultValue={frame.view.run ?? ""}
            onBlur={(e) => setView({ run: e.target.value.trim() || undefined })}
          />
        </label>
      </section>

      <section>
        <h4>Size</h4>
        <div className="row2">
          <label>
            W
            <input type="number" defaultValue={frame.w} onBlur={(e) => patch({ w: Number(e.target.value) || frame.w })} />
          </label>
          <label>
            H
            <input type="number" defaultValue={frame.h} onBlur={(e) => patch({ h: Number(e.target.value) || frame.h })} />
          </label>
        </div>
      </section>

      <section>
        <h4>Scenario</h4>
        <select value={frame.scenario} onChange={(e) => patch({ scenario: e.target.value })}>
          {scenarios.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        <div className="row-add">
          <input placeholder="new scenario" value={newScenario} onChange={(e) => setNewScenario(e.target.value)} />
          <button
            onClick={() => {
              if (!newScenario.trim()) return;
              void window.studio.addScenario(newScenario).then((name) => {
                setNewScenario("");
                patch({ scenario: name });
              });
            }}
          >
            Add
          </button>
        </div>
        <p className="hint">Frames in one scenario share their fake changes. A new scenario starts from the real library.</p>
      </section>

      <section className="actions">
        {live ? (
          <button onClick={onSleep}>
            <Moon size={13} /> Sleep
          </button>
        ) : (
          <button onClick={onWake}>
            <Sun size={13} /> Wake
          </button>
        )}
        <button onClick={onFit}>
          <Maximize size={13} /> Fit
        </button>
        <button disabled={!live} onClick={() => void window.studio.capture(frame.id)}>
          <Camera size={13} /> Capture
        </button>
        <button disabled={!live} onClick={() => void window.studio.navigate(frame.id)}>
          <RefreshCw size={13} /> Re-apply view
        </button>
        <button disabled={!live} onClick={() => void window.studio.devtools(frame.id)}>
          <Code2 size={13} /> Devtools
        </button>
        <button className="danger" onClick={onRemove}>
          <Trash2 size={13} /> Remove
        </button>
      </section>
    </div>
  );
}
