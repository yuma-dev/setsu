import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Database, EyeOff, FileText, History, MessageSquarePlus, MousePointer2, Palette, Plus, Pointer, RotateCcw, ScanSearch, SlidersHorizontal, MessageSquare } from "lucide-react";
import FrameView, { zoomFactorFor } from "./FrameView";
import FramePanel from "./panels/FramePanel";
import ElementPanel from "./panels/ElementPanel";
import TokensPanel from "./panels/TokensPanel";
import CommentsPanel from "./panels/CommentsPanel";
import JournalPanel from "./panels/JournalPanel";
import DataPanel from "./panels/DataPanel";
import { Composer, ElementBar, FrameMenu, Pin, ZoomBar, type MenuState } from "./Overlays";
import { defaultTarget, repoRel, sameTarget } from "./css";
import type { Comment, CssTarget, Doc, Frame, Journal, Mask, Mode, PickInfo, PickMsg, Token } from "./types";
import { SIZES } from "./panels/FramePanel";

// each live frame is a whole setsu renderer; past this the machine starts to feel it
const MAX_LIVE = 6;
// a frame goes live by itself once it fills this much of the canvas width
const FOCUS_SHARE = 0.42;
// after the app says it is ready, wait this long before an automatic capture
const CAPTURE_SETTLE_MS = 2500;
// guests loading at the same time; more only split vite and the cpu between them
const BOOT_PARALLEL = 2;
// no background capture until the camera and the source have been still this long
const IDLE_BEFORE_CAPTURE_MS = 8000;
// live frames get a fresh capture this long after a source edit, once hmr has landed
const RECAPTURE_LIVE_MS = 3000;
const ZOOM_MIN = 0.05;
const ZOOM_MAX = 3;
// guests re-raster when the zoom settles; mid-gesture they get css scaled
const ZOOM_SETTLE_MS = 180;
// a 1:1 re-layout needs a couple of frames before the capture shows it
const FULL_CAPTURE_WAIT_MS = 350;
// screen pixels within which an edge snaps to another frame's edge
const SNAP_PX = 7;
const MIN_W = 320;
const MIN_H = 240;
// hmr needs a moment to swap the css before the picked element's numbers are worth re-reading
const REFRESH_AFTER_WRITE_MS = 600;

interface Camera {
  x: number;
  y: number;
  z: number;
}

type LiveReason = "focus" | "woken" | "capture";
type Rect = { x: number; y: number; w: number; h: number };
type Tab = "design" | "comments" | "tokens" | "journal" | "data";
type Undo = { label: string; run(): Promise<unknown> };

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

const errText = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");

const TOOLS: { id: Mode; label: string; key: string; icon: typeof Pointer; hint: string }[] = [
  { id: "use", label: "Use", key: "P", icon: Pointer, hint: "Use the app inside frames" },
  { id: "select", label: "Select", key: "V", icon: MousePointer2, hint: "Move, resize and arrange frames" },
  { id: "inspect", label: "Inspect", key: "I", icon: ScanSearch, hint: "Pick elements inside a frame to style them" },
  { id: "comment", label: "Comment", key: "C", icon: MessageSquarePlus, hint: "Click anything in a frame to pin a comment or ask an agent" },
];

// the nearest edge pair within the threshold
function snapAxis(edges: number[], targets: number[], thr: number): { delta: number; at: number } | null {
  let best: { delta: number; at: number } | null = null;
  for (const e of edges) {
    for (const t of targets) {
      const d = t - e;
      if (Math.abs(d) <= thr && (!best || Math.abs(d) < Math.abs(best.delta))) best = { delta: d, at: t };
    }
  }
  return best;
}

export default function App() {
  const [doc, setDoc] = useState<Doc | null>(null);
  const [pageId, setPageId] = useState<string>(() => store.get("studio.page", "library"));
  const [tool, setTool] = useState<Mode>("use");
  const [selIds, setSelIds] = useState<string[]>([]);
  const [cameras, setCameras] = useState<Record<string, Camera>>(() => store.get("studio.cameras", {}));
  const [live, setLive] = useState<Map<string, LiveReason>>(new Map());
  const [ready, setReady] = useState<Set<string>>(new Set());
  const [partitions, setPartitions] = useState<Record<string, string>>({});
  const [full, setFull] = useState<Set<string>>(new Set());
  const [sourceAt, setSourceAt] = useState(0);
  const [viewport, setViewport] = useState({ w: 1200, h: 800 });
  const [spaceDown, setSpaceDown] = useState(false);
  const [draft, setDraft] = useState<Record<string, Rect> | null>(null);
  const [guides, setGuides] = useState<{ x: number | null; y: number | null }>({ x: null, y: null });
  const [marquee, setMarquee] = useState<Rect | null>(null);
  const [dropPage, setDropPage] = useState<string | null>(null);
  const [note, setNote] = useState<{ text: string; at: number } | null>(null);
  const [picked, setPicked] = useState<{ frameId: string; info: PickInfo } | null>(null);
  const [target, setTarget] = useState<CssTarget | null>(null);
  const [composer, setComposer] = useState<{ kind: Comment["kind"] } | null>(null);
  const [tab, setTab] = useState<Tab>("design");
  const [comments, setComments] = useState<Comment[]>([]);
  const [journal, setJournal] = useState<Journal>({ entries: [], checkpoints: [] });
  const [tokens, setTokens] = useState<Token[]>([]);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [focusComment, setFocusComment] = useState<string | null>(null);
  const [mask, setMask] = useState<Mask>({ on: false, selectors: [] });
  const [dataScenario, setDataScenario] = useState<string | null>(null);
  const [dataRev, setDataRev] = useState(0);
  const [fileDrag, setFileDrag] = useState(false);
  const updateMask = useCallback((next: Mask) => void window.studio.mask(next).then(setMask), []);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const undoStack = useRef<Undo[]>([]);
  const liveRef = useRef(live);
  liveRef.current = live;
  const readyRef = useRef(ready);
  readyRef.current = ready;
  const docRef = useRef(doc);
  docRef.current = doc;
  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  const targetRef = useRef(target);
  targetRef.current = target;

  const say = useCallback((text: string) => setNote({ text, at: Date.now() }), []);
  useEffect(() => {
    if (!note) return;
    const t = window.setTimeout(() => setNote((n) => (n && n.at === note.at ? null : n)), 6000);
    return () => window.clearTimeout(t);
  }, [note]);

  useEffect(() => {
    void window.studio.doc().then(setDoc);
    void window.studio.comments().then(setComments);
    void window.studio.journal().then(setJournal);
    void window.studio.mask().then(setMask);
    const offs = [
      window.studio.onDoc((d) => setDoc((prev) => ({ ...prev, ...d }))),
      window.studio.onComments(setComments),
      window.studio.onJournal(setJournal),
      window.studio.onNote(({ text }) => say(text)),
    ];
    return () => offs.forEach((off) => off());
  }, [say]);

  // tokens follow the css: reload after any write and after hand edits
  useEffect(() => {
    void window.studio.tokens().then(setTokens).catch(() => {});
  }, [journal, sourceAt]);

  useEffect(() => store.set("studio.page", pageId), [pageId]);
  useEffect(() => store.set("studio.cameras", cameras), [cameras]);
  useEffect(() => {
    void window.studio.setTool(tool);
  }, [tool]);

  const page = doc?.pages.find((p) => p.id === pageId) ?? doc?.pages[0];
  const frames = useMemo(() => (doc ? doc.frames.filter((f) => f.page === page?.id) : []), [doc, page]);
  const framesRef = useRef(frames);
  framesRef.current = frames;
  const cam = cameras[pageId] ?? { x: 80, y: 80, z: 0.3 };
  const camRef = useRef(cam);
  camRef.current = cam;
  const [settledZoom, setSettledZoom] = useState(cam.z);
  useEffect(() => {
    const t = window.setTimeout(() => setSettledZoom(cam.z), ZOOM_SETTLE_MS);
    return () => window.clearTimeout(t);
  }, [cam.z]);
  const settledRef = useRef(settledZoom);
  settledRef.current = settledZoom;
  const setCam = useCallback(
    (next: Camera | ((c: Camera) => Camera)) => {
      setCameras((all) => {
        const cur = all[pageId] ?? { x: 80, y: 80, z: 0.3 };
        return { ...all, [pageId]: typeof next === "function" ? next(cur) : next };
      });
    },
    [pageId],
  );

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

  const worldOf = useCallback((f: Frame): Rect => (draft && draft[f.id]) || { x: f.x, y: f.y, w: f.w, h: f.h }, [draft]);
  const toScreen = useCallback((r: Rect): Rect => ({ x: r.x * cam.z + cam.x, y: r.y * cam.z + cam.y, w: r.w * cam.z, h: r.h * cam.z }), [cam]);
  const screenRect = useCallback((f: Frame) => toScreen(worldOf(f)), [toScreen, worldOf]);
  const isVisible = useCallback(
    (f: Frame) => {
      const r = screenRect(f);
      return r.x < viewport.w && r.y < viewport.h && r.x + r.w > 0 && r.y + r.h > 0;
    },
    [screenRect, viewport],
  );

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

  const sleep = useCallback(
    async (ids: string[]) => {
      // a frame from the page just left has no guest anymore, its last capture stays
      const here = new Set(frames.map((f) => f.id));
      await Promise.all(ids.filter((id) => ready.has(id) && here.has(id)).map(captureFrame));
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
      if (pickedRef.current && ids.includes(pickedRef.current.frameId)) setPicked(null);
    },
    [ready, captureFrame, frames],
  );

  // live frames: ones that fill a good part of the view wake by themselves and then stay, also
  // when zoomed or panned away, so coming back costs nothing. past MAX_LIVE the one seen longest
  // ago sleeps to its capture, off screen ones first
  const seenAt = useRef(new Map<string, number>());
  useEffect(() => {
    if (draft) return;
    const t = window.setTimeout(() => {
      const now = Date.now();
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
      for (const f of frames) if (isVisible(f) && liveRef.current.has(f.id)) seenAt.current.set(f.id, now);
      for (const id of focus) seenAt.current.set(id, now);

      const cur = liveRef.current;
      const onPage = new Set(frames.map((f) => f.id));
      const keep = new Map<string, LiveReason>();
      // focus first, nearest to the center first: boot order follows this map's order
      for (const id of focus) keep.set(id, cur.get(id) === "woken" ? "woken" : "focus");
      for (const [id, why] of cur) if (onPage.has(id) && !keep.has(id)) keep.set(id, why);
      if (keep.size > MAX_LIVE) {
        const byId = new Map(frames.map((f) => [f.id, f]));
        const inFocus = new Set(focus);
        const victims = [...keep.keys()]
          .filter((id) => !inFocus.has(id) && keep.get(id) !== "capture")
          .sort((a, b) => {
            const va = Number(isVisible(byId.get(a)!));
            const vb = Number(isVisible(byId.get(b)!));
            return va - vb || (seenAt.current.get(a) ?? 0) - (seenAt.current.get(b) ?? 0);
          });
        for (const id of victims) {
          if (keep.size <= MAX_LIVE) break;
          keep.delete(id);
        }
      }
      const leaving = [...cur.keys()].filter((id) => !keep.has(id));
      const changed = leaving.length > 0 || [...keep.keys()].some((id) => !cur.has(id));
      if (!changed) return;
      if (leaving.length) void sleep(leaving);
      setLive((now) => {
        const next = new Map<string, LiveReason>();
        for (const [id, why] of keep) next.set(id, now.get(id) === "woken" ? "woken" : why);
        for (const id of leaving) if (now.has(id)) next.set(id, now.get(id)!);
        return next;
      });
    }, 250);
    return () => window.clearTimeout(t);
  }, [frames, cam, viewport, isVisible, screenRect, sleep, draft]);

  // at most BOOT_PARALLEL guests load at once, in the live map's order, so the frame in focus is
  // up first instead of six of them sharing vite and the cpu. a slot is kept until that guest is
  // ready, a pan that reorders focus would otherwise unmount it halfway
  const bootingRef = useRef(new Set<string>());
  const booting = useMemo(() => {
    const next = new Set([...bootingRef.current].filter((id) => live.has(id) && !ready.has(id)));
    for (const id of live.keys()) {
      if (next.size >= BOOT_PARALLEL) break;
      if (!ready.has(id)) next.add(id);
    }
    bootingRef.current = next;
    return next;
  }, [live, ready]);

  // the studio is busy while the camera moves or the source was just saved; background
  // captures wait for a quiet moment
  const busyAt = useRef(0);
  useEffect(() => {
    busyAt.current = Date.now();
  }, [cam, sourceAt]);

  // after a source edit, frames that are live already have it over hmr: capture them in place
  // rather than booting sleeping ones to refresh their snapshot
  useEffect(() => {
    if (!sourceAt) return;
    const t = window.setTimeout(async () => {
      for (const id of [...liveRef.current.keys()]) {
        if (readyRef.current.has(id) && liveRef.current.get(id) !== "capture") await captureFrame(id);
      }
    }, RECAPTURE_LIVE_MS);
    return () => window.clearTimeout(t);
  }, [sourceAt, captureFrame]);

  // background captures: visible frames with no capture, or one older than the last source edit,
  // get woken one at a time, captured, and put back to sleep. only when nothing else is going on
  useEffect(() => {
    const t = window.setInterval(() => {
      if (Date.now() - busyAt.current < IDLE_BEFORE_CAPTURE_MS) return;
      const cur = liveRef.current;
      if (cur.size >= MAX_LIVE || [...cur.values()].includes("capture")) return;
      if ([...cur.keys()].some((id) => !readyRef.current.has(id))) return;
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
        if (state === "exited") say(`backend for "${scenario}" exited (${code}), it restarts with the next frame that needs it`);
      }),
    [say],
  );

  const wake = useCallback(
    (id: string) => {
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
    },
    [sleep],
  );

  const camFor = useCallback(
    (list: Rect[]): Camera => {
      if (!list.length) return { x: 80, y: 80, z: 0.3 };
      const minX = Math.min(...list.map((f) => f.x));
      const minY = Math.min(...list.map((f) => f.y));
      const maxX = Math.max(...list.map((f) => f.x + f.w));
      const maxY = Math.max(...list.map((f) => f.y + f.h));
      const pad = 64;
      const z = Math.min(ZOOM_MAX, (viewport.w - pad * 2) / (maxX - minX), (viewport.h - pad * 2 - 30) / (maxY - minY));
      return { z, x: (viewport.w - (maxX - minX) * z) / 2 - minX * z, y: (viewport.h - (maxY - minY) * z) / 2 - minY * z + 15 };
    },
    [viewport],
  );

  const fit = useCallback((only?: Rect[]) => setCam(camFor(only ?? frames)), [frames, camFor, setCam]);

  // a page seen for the first time fits itself once the canvas has a size
  useEffect(() => {
    if (!cameras[pageId] && frames.length && viewport.w > 200) setCam(camFor(frames));
  }, [pageId, frames, viewport, cameras, camFor, setCam]);

  const goToFrame = useCallback(
    (f: Frame, andWake = true) => {
      if (f.page !== pageId) setPageId(f.page);
      setCameras((all) => ({ ...all, [f.page]: camFor([f]) }));
      if (andWake) wake(f.id);
    },
    [pageId, camFor, wake],
  );

  // commands from the host (mcp)
  useEffect(
    () =>
      window.studio.onCmd(({ id, cmd, args }) => {
        if (cmd === "wake") {
          // follow the agent: its frame comes into view, which is also what keeps it live
          const f = docRef.current?.frames.find((x) => x.id === String(args.frameId));
          if (f) goToFrame(f);
          else wake(String(args.frameId));
          void window.studio.reply(id, true, null);
        } else if (cmd === "capture") {
          void captureFrame(String(args.frameId)).then((r) => window.studio.reply(id, Boolean(r), r ?? "capture failed"));
        } else void window.studio.reply(id, false, `unknown command ${cmd}`);
      }),
    [wake, captureFrame, goToFrame],
  );

  // picks from inside frames
  const refreshPick = useCallback((delay = REFRESH_AFTER_WRITE_MS) => {
    const p = pickedRef.current;
    if (p) window.setTimeout(() => void window.studio.pick(p.frameId, "refresh").catch(() => {}), delay);
  }, []);

  const writeCss = useCallback(
    async (t: CssTarget | null, props: Record<string, string>) => {
      if (!t) return say("no css rule to write to, pick one in the panel or add a rule");
      try {
        for (const [prop, value] of Object.entries(props)) await window.studio.cssSet({ ...t, prop, value });
        undoStack.current.push({ label: "style edit", run: () => window.studio.undoLast() });
        refreshPick();
      } catch (error) {
        say(errText(error));
      }
    },
    [say, refreshPick],
  );

  useEffect(
    () =>
      window.studio.onPick((m: PickMsg) => {
        if (m.t === "select") {
          if (!m.info) {
            setPicked((p) => (p && p.frameId === m.frameId ? null : p));
            setComposer(null);
            return;
          }
          const prev = pickedRef.current;
          const same = prev && prev.frameId === m.frameId && prev.info.path === m.info.path;
          setPicked({ frameId: m.frameId, info: m.info });
          if (!same || !targetRef.current) setTarget(defaultTarget(m.info));
          if (m.why !== "refresh") {
            setTab("design");
            setComposer(m.why === "comment" ? { kind: "comment" } : null);
          }
        } else if (m.t === "rect") {
          setPicked((p) => (p && p.frameId === m.frameId && p.info.path === m.path ? { ...p, info: { ...p.info, rect: m.rect } } : p));
        } else if (m.t === "text") {
          void window.studio
            .textSet({ before: m.before, after: m.after, file: m.info.source?.file })
            .then(() => {
              undoStack.current.push({ label: "text edit", run: () => window.studio.undoLast() });
              say(`text written: "${m.after}"`);
            })
            .catch((error) => say(`kept in this frame only: ${errText(error)}`));
        } else if (m.t === "resize") {
          const p = pickedRef.current;
          const t = p && p.frameId === m.frameId && p.info.path === m.path ? targetRef.current : defaultTarget(m.info);
          void writeCss(t, m.props);
        }
      }),
    [say, writeCss],
  );

  // a new tool clears what the old one had picked
  useEffect(() => {
    if (tool === "inspect" || tool === "comment") return;
    const p = pickedRef.current;
    if (p) void window.studio.pick(p.frameId, "clear").catch(() => {});
    setPicked(null);
    setComposer(null);
  }, [tool]);

  const zoomAt = useCallback(
    (factor: number, sx: number, sy: number) => {
      setCam((c) => {
        const z = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, c.z * factor));
        const k = z / c.z;
        return { z, x: sx - (sx - c.x) * k, y: sy - (sy - c.y) * k };
      });
    },
    [setCam],
  );

  const sel = useMemo(() => frames.filter((f) => selIds.includes(f.id)), [frames, selIds]);
  const primary = sel[sel.length - 1] ?? null;

  // frame operations, each with its undo

  const pushUndo = (u: Undo) => {
    undoStack.current.push(u);
    if (undoStack.current.length > 100) undoStack.current.shift();
  };

  const moveFrames = useCallback(async (moves: { id: string; from: Partial<Frame>; to: Partial<Frame> }[], label: string) => {
    if (!moves.length) return;
    await Promise.all(moves.map((m) => window.studio.updateFrame(m.id, m.to)));
    pushUndo({ label, run: () => Promise.all(moves.map((m) => window.studio.updateFrame(m.id, m.from))) });
  }, []);

  const duplicate = useCallback(
    async (list: Frame[], offset?: { dx: number; dy: number }) => {
      const made: Frame[] = [];
      for (const f of list) {
        const { id: _id, capturedAt: _c, ...def } = f;
        made.push(await window.studio.addFrame({ ...def, title: offset ? f.title : `${f.title} copy`, x: f.x + (offset?.dx ?? 40), y: f.y + (offset?.dy ?? 40) }));
      }
      setSelIds(made.map((f) => f.id));
      pushUndo({ label: "duplicate", run: () => Promise.all(made.map((f) => window.studio.removeFrame(f.id))) });
    },
    [],
  );

  const remove = useCallback(
    async (list: Frame[]) => {
      if (!list.length) return;
      for (const f of list) await window.studio.removeFrame(f.id);
      setSelIds([]);
      say(`removed ${list.length === 1 ? `"${list[0].title}"` : `${list.length} frames`}, ctrl Z brings ${list.length === 1 ? "it" : "them"} back`);
      pushUndo({
        label: "remove",
        run: async () => {
          for (const f of list) {
            const { capturedAt: _c, ...def } = f;
            await window.studio.addFrame(def);
          }
        },
      });
    },
    [say],
  );

  const undo = useCallback(async () => {
    const u = undoStack.current.pop();
    try {
      if (u) {
        await u.run();
        say(`undid ${u.label}`);
        refreshPick();
      } else {
        const e = await window.studio.undoLast();
        say(e ? `undid ${e.summary}` : "nothing to undo");
      }
    } catch (error) {
      say(errText(error));
    }
  }, [say, refreshPick]);

  const placeOnPage = useCallback(
    (ids: string[], pageTo: string) => {
      const all = docRef.current?.frames ?? [];
      const there = all.filter((f) => f.page === pageTo);
      let y = there.length ? Math.max(...there.map((f) => f.y + f.h)) + 160 : 0;
      const moves = ids
        .map((id) => all.find((f) => f.id === id))
        .filter((f): f is Frame => Boolean(f))
        .map((f) => {
          const to = { page: pageTo, x: 0, y };
          y += f.h + 160;
          return { id: f.id, from: { page: f.page, x: f.x, y: f.y }, to };
        });
      void moveFrames(moves, "move to page");
      const title = docRef.current?.pages.find((p) => p.id === pageTo)?.title ?? pageTo;
      say(`moved ${moves.length === 1 ? "1 frame" : `${moves.length} frames`} to ${title}`);
      setSelIds([]);
    },
    [moveFrames, say],
  );

  // dragging frames: label in any tool, the body in Select. snaps to other frames' edges and centres
  const startMove = (e: React.PointerEvent, f: Frame) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    setMenu(null);
    let ids = selIds;
    if (e.shiftKey) {
      ids = selIds.includes(f.id) ? selIds.filter((x) => x !== f.id) : [...selIds, f.id];
      setSelIds(ids);
      if (!ids.includes(f.id)) return;
    } else if (!selIds.includes(f.id)) {
      ids = [f.id];
      setSelIds(ids);
    }
    const moving = framesRef.current.filter((x) => ids.includes(x.id));
    const others = framesRef.current.filter((x) => !ids.includes(x.id));
    const z = camRef.current.z;
    const thr = SNAP_PX / z;
    const box = {
      x: Math.min(...moving.map((m) => m.x)),
      y: Math.min(...moving.map((m) => m.y)),
      r: Math.max(...moving.map((m) => m.x + m.w)),
      b: Math.max(...moving.map((m) => m.y + m.h)),
    };
    const tx = others.flatMap((o) => [o.x, o.x + o.w, o.x + o.w / 2]);
    const ty = others.flatMap((o) => [o.y, o.y + o.h, o.y + o.h / 2]);
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const sx = e.clientX;
    const sy = e.clientY;
    let moved = false;
    let last = { dx: 0, dy: 0 };
    let overPage: string | null = null;
    const move = (ev: PointerEvent) => {
      let dx = (ev.clientX - sx) / z;
      let dy = (ev.clientY - sy) / z;
      if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 3) return;
      moved = true;
      let gx: number | null = null;
      let gy: number | null = null;
      if (!ev.ctrlKey) {
        const w = box.r - box.x;
        const h = box.b - box.y;
        const snX = snapAxis([box.x + dx, box.x + dx + w, box.x + dx + w / 2], tx, thr);
        const snY = snapAxis([box.y + dy, box.y + dy + h, box.y + dy + h / 2], ty, thr);
        if (snX) {
          dx += snX.delta;
          gx = snX.at;
        }
        if (snY) {
          dy += snY.delta;
          gy = snY.at;
        }
      }
      if (ev.shiftKey) {
        if (Math.abs(dx) > Math.abs(dy)) dy = 0;
        else dx = 0;
      }
      dx = Math.round(dx);
      dy = Math.round(dy);
      last = { dx, dy };
      setGuides({ x: gx, y: gy });
      const d: Record<string, Rect> = {};
      for (const m of moving) d[m.id] = { x: m.x + dx, y: m.y + dy, w: m.w, h: m.h };
      setDraft(d);
      const hit = document.elementsFromPoint(ev.clientX, ev.clientY).find((n) => (n as HTMLElement).dataset?.pageDrop) as HTMLElement | undefined;
      overPage = hit && hit.dataset.pageDrop !== pageId ? hit.dataset.pageDrop! : null;
      setDropPage(overPage);
    };
    const up = (ev: PointerEvent) => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      setGuides({ x: null, y: null });
      setDropPage(null);
      setDraft(null);
      if (!moved) return;
      if (overPage) return placeOnPage(ids, overPage);
      if (ev.altKey) return void duplicate(moving, last);
      void moveFrames(
        moving.map((m) => ({ id: m.id, from: { x: m.x, y: m.y }, to: { x: m.x + last.dx, y: m.y + last.dy } })),
        moving.length > 1 ? "move frames" : "move",
      );
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };

  const startResize = (e: React.PointerEvent, f: Frame, dir: string) => {
    e.stopPropagation();
    e.preventDefault();
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const z = camRef.current.z;
    const thr = SNAP_PX / z;
    const others = framesRef.current.filter((x) => x.id !== f.id);
    const tx = others.flatMap((o) => [o.x, o.x + o.w]);
    const ty = others.flatMap((o) => [o.y, o.y + o.h]);
    const sx = e.clientX;
    const sy = e.clientY;
    const start = { x: f.x, y: f.y, w: f.w, h: f.h };
    const ratio = f.w / f.h;
    let last = start;
    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - sx) / z;
      const dy = (ev.clientY - sy) / z;
      let { x, y, w, h } = start;
      let gx: number | null = null;
      let gy: number | null = null;
      if (dir.includes("e")) w = start.w + dx;
      if (dir.includes("s")) h = start.h + dy;
      if (dir.includes("w")) {
        w = start.w - dx;
        x = start.x + dx;
      }
      if (dir.includes("n")) {
        h = start.h - dy;
        y = start.y + dy;
      }
      if (!ev.ctrlKey) {
        const edgeX = dir.includes("e") ? x + w : dir.includes("w") ? x : null;
        const edgeY = dir.includes("s") ? y + h : dir.includes("n") ? y : null;
        const snX = edgeX != null ? snapAxis([edgeX], tx, thr) : null;
        const snY = edgeY != null ? snapAxis([edgeY], ty, thr) : null;
        if (snX) {
          gx = snX.at;
          if (dir.includes("e")) w += snX.delta;
          else {
            x += snX.delta;
            w -= snX.delta;
          }
        }
        if (snY) {
          gy = snY.at;
          if (dir.includes("s")) h += snY.delta;
          else {
            y += snY.delta;
            h -= snY.delta;
          }
        }
      }
      if (ev.shiftKey && dir.length === 2) {
        h = w / ratio;
        if (dir.includes("n")) y = start.y + start.h - h;
      }
      w = Math.max(MIN_W, Math.round(w));
      h = Math.max(MIN_H, Math.round(h));
      if (dir.includes("w")) x = start.x + start.w - w;
      if (dir.includes("n")) y = start.y + start.h - h;
      last = { x: Math.round(x), y: Math.round(y), w, h };
      setGuides({ x: gx, y: gy });
      setDraft({ [f.id]: last });
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      setGuides({ x: null, y: null });
      setDraft(null);
      if (last !== start) void moveFrames([{ id: f.id, from: start, to: last }], "resize");
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };

  const onShieldDown = (e: React.PointerEvent, f: Frame) => {
    if (e.button !== 0) return;
    if (tool === "select") return startMove(e, f);
    e.stopPropagation();
    setSelIds([f.id]);
    wake(f.id);
  };

  // a video dropped on a frame becomes a fake clip in that frame's scenario. while files are
  // dragged every frame gets its shield, or the webview would take the drop itself
  useEffect(() => {
    const enter = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes("Files")) setFileDrag(true);
    };
    const leave = (e: DragEvent) => {
      if (!e.relatedTarget) setFileDrag(false);
    };
    const end = () => setFileDrag(false);
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", end);
    window.addEventListener("dragend", end);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", end);
      window.removeEventListener("dragend", end);
    };
  }, []);

  const onCanvasDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setFileDrag(false);
    const files = [...e.dataTransfer.files];
    if (!files.length) return;
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const hit = [...frames].reverse().find((f) => {
      const r = screenRect(f);
      return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
    });
    const scenario = hit?.scenario ?? primary?.scenario ?? "live";
    void (async () => {
      for (const file of files) {
        try {
          const made = (await window.studio.data(scenario, "add", { source: window.studio.pathOf(file), date: new Date().toISOString() })) as { name: string };
          say(`added "${made.name}" to ${scenario}${hit ? `, frames of ${scenario} reload` : ""}`);
        } catch (err) {
          say(String((err as Error).message).replace(/^Error invoking remote method '[^']+': (Error: )?/, ""));
        }
      }
      setDataScenario(scenario);
      setDataRev((n) => n + 1);
      setTab("data");
    })();
  };

  // background: pan, or a marquee in Select
  const onCanvasDown = (e: React.PointerEvent) => {
    const t = e.target as HTMLElement;
    const onBackground = t === e.currentTarget || t.classList.contains("world") || t.classList.contains("pan-shield");
    setMenu(null);
    if (!(e.button === 1 || (e.button === 0 && onBackground))) return;
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    if (tool === "select" && e.button === 0 && !spaceDown) {
      const rect = el.getBoundingClientRect();
      const x0 = e.clientX - rect.left;
      const y0 = e.clientY - rect.top;
      const base = e.shiftKey ? selIds : [];
      if (!e.shiftKey) setSelIds([]);
      const move = (ev: PointerEvent) => {
        const x1 = ev.clientX - rect.left;
        const y1 = ev.clientY - rect.top;
        const m = { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) };
        setMarquee(m);
        const hit = framesRef.current.filter((f) => {
          const r = toScreen(f);
          return r.x < m.x + m.w && r.x + r.w > m.x && r.y < m.y + m.h && r.y + r.h > m.y;
        });
        setSelIds([...new Set([...base, ...hit.map((f) => f.id)])]);
      };
      const up = () => {
        el.removeEventListener("pointermove", move);
        el.removeEventListener("pointerup", up);
        setMarquee(null);
      };
      el.addEventListener("pointermove", move);
      el.addEventListener("pointerup", up);
      return;
    }
    if (e.button === 0 && onBackground && !spaceDown) setSelIds([]);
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

  const onWheel = (e: React.WheelEvent) => {
    const rect = canvasRef.current!.getBoundingClientRect();
    if (e.ctrlKey || e.metaKey) zoomAt(Math.exp(-e.deltaY * 0.0022), e.clientX - rect.left, e.clientY - rect.top);
    else setCam((c) => ({ ...c, x: c.x - (e.shiftKey ? e.deltaY : e.deltaX), y: c.y - (e.shiftKey ? 0 : e.deltaY) }));
  };

  const actualSize = useCallback(() => {
    const f = primary ?? frames[0];
    if (!f) return;
    setCam({ z: 1, x: viewport.w / 2 - (f.x + f.w / 2), y: viewport.h / 2 - (f.y + f.h / 2) });
  }, [primary, frames, viewport, setCam]);

  // the picked element as file:line pointers, for pasting into any agent (idea from stacki)
  const copyTrail = useCallback(async () => {
    const p = pickedRef.current;
    if (!p) return;
    const i = p.info;
    const lines: string[] = [];
    if (i.source) lines.push(`jsx ${repoRel(i.source.file)}:${i.source.line}${i.components[0] ? ` in ${i.components[0]}` : ""}`);
    if (i.ownerSource && i.ownerSource.file !== i.source?.file) lines.push(`used from ${repoRel(i.ownerSource.file)}:${i.ownerSource.line}`);
    const t = targetRef.current;
    if (t) {
      const r = await window.studio.cssRead(t).catch(() => null);
      lines.push(`css ${t.selector}${t.media ? ` @media ${t.media}` : ""} in ${repoRel(t.file)}${r ? `:${r.line}` : ""}`);
    }
    lines.push(`element ${i.path}`);
    if (i.text) lines.push(`text "${i.text}"`);
    await navigator.clipboard.writeText(lines.join("\n"));
    say("copied the element as file:line pointers");
  }, [say]);

  const clearPick = useCallback(() => {
    const p = pickedRef.current;
    if (p) void window.studio.pick(p.frameId, "clear").catch(() => {});
    setPicked(null);
    setComposer(null);
  }, []);

  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      const k = e.key.toLowerCase();
      const ctrl = e.ctrlKey || e.metaKey;
      if (e.code === "Space") {
        setSpaceDown(true);
        e.preventDefault();
      } else if (ctrl && k === "z") {
        e.preventDefault();
        void undo();
      } else if (ctrl && k === "d") {
        e.preventDefault();
        if (sel.length) void duplicate(sel);
      } else if (ctrl && e.shiftKey && k === "c") {
        e.preventDefault();
        void copyTrail();
      } else if (ctrl && k === "a") {
        e.preventDefault();
        setTool("select");
        setSelIds(frames.map((f) => f.id));
      } else if (ctrl) {
        return;
      } else if (k === "v") setTool("select");
      else if (k === "p") setTool("use");
      else if (k === "i") setTool("inspect");
      else if (k === "c") setTool("comment");
      else if (k === "0" && e.shiftKey) fit();
      else if ((k === "1" || k === "!") && e.shiftKey && sel.length) fit(sel);
      else if ((k === "2" || k === "@") && e.shiftKey) actualSize();
      else if (k === "=" || k === "+") zoomAt(1.25, viewport.w / 2, viewport.h / 2);
      else if (k === "-") zoomAt(1 / 1.25, viewport.w / 2, viewport.h / 2);
      else if (k === "enter" && primary) wake(primary.id);
      else if ((k === "delete" || k === "backspace") && sel.length && !picked) void remove(sel);
      else if (k.startsWith("arrow") && sel.length && tool === "select") {
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        const dx = k === "arrowleft" ? -step : k === "arrowright" ? step : 0;
        const dy = k === "arrowup" ? -step : k === "arrowdown" ? step : 0;
        void moveFrames(sel.map((f) => ({ id: f.id, from: { x: f.x, y: f.y }, to: { x: f.x + dx, y: f.y + dy } })), "nudge");
      } else if (k === "escape") {
        if (menu) setMenu(null);
        else if (composer) setComposer(null);
        else if (picked) clearPick();
        else setSelIds([]);
      }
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
  }, [fit, frames, sel, primary, picked, composer, menu, tool, viewport, undo, duplicate, remove, moveFrames, wake, zoomAt, actualSize, clearPick, copyTrail]);

  const frameAct = (f: Frame, a: string, arg?: unknown) => {
    if (a === "wake") wake(f.id);
    else if (a === "sleep") void sleep([f.id]);
    else if (a === "fit") fit([f]);
    else if (a === "duplicate") void duplicate([f]);
    else if (a === "capture") void captureFrame(f.id);
    else if (a === "navigate") void window.studio.navigate(f.id);
    else if (a === "devtools") void window.studio.devtools(f.id);
    else if (a === "remove") void remove(sel.some((s) => s.id === f.id) ? sel : [f]);
    else if (a === "page") placeOnPage(sel.some((s) => s.id === f.id) ? sel.map((s) => s.id) : [f.id], String(arg));
    else if (a === "variants") {
      // one frame per common window size this view does not have yet, in a free row under the page
      const key = JSON.stringify(f.view) + f.scenario;
      const have = frames.filter((o) => JSON.stringify(o.view) + o.scenario === key);
      const sizes = SIZES.filter((s) => s.w < s.h === f.w < f.h && !have.some((o) => o.w === s.w && o.h === s.h)).slice(0, 5);
      if (!sizes.length) return say(`"${f.title}" already has every common size`);
      void (async () => {
        let x = f.x;
        const y = Math.max(...frames.map((o) => o.y + o.h)) + 160;
        const made: Frame[] = [];
        for (const s of sizes) {
          const { id: _id, capturedAt: _c, ...def } = f;
          made.push(await window.studio.addFrame({ ...def, title: `${f.title}, ${s.label.toLowerCase()}`, w: s.w, h: s.h, x, y }));
          x += s.w + 160;
        }
        setSelIds(made.map((m) => m.id));
        pushUndo({ label: "size variants", run: () => Promise.all(made.map((m) => window.studio.removeFrame(m.id))) });
        say(`${made.length} size variants of "${f.title}"`);
      })();
    } else if (a === "size") {
      const s = arg as { w: number; h: number };
      void moveFrames([{ id: f.id, from: { w: f.w, h: f.h }, to: { w: s.w, h: s.h } }], "resize");
    }
  };

  const sendComment = async (kind: Comment["kind"], text: string) => {
    const p = pickedRef.current;
    if (!p) return;
    const t = targetRef.current;
    const element = {
      path: p.info.path,
      tag: p.info.tag,
      classes: p.info.classes,
      text: p.info.text,
      components: p.info.components,
      source: p.info.source,
      rect: p.info.rect,
      rule: t ? { selector: t.selector, file: t.file } : undefined,
    };
    try {
      const c = await window.studio.addComment({ frameId: p.frameId, kind, text, element });
      setComposer(null);
      setFocusComment(c.id);
      say(kind === "prompt" ? "prompt copied, paste it into a T3 thread or let an agent pick it up with list_requests" : "comment pinned");
    } catch (error) {
      say(errText(error));
    }
  };

  const goToComment = (c: Comment) => {
    setFocusComment(c.id);
    setTab("comments");
    const f = doc?.frames.find((x) => x.id === c.frameId);
    if (!f) return;
    goToFrame(f);
    if (c.element?.path) {
      setTool("inspect");
      const path = c.element.path;
      // the frame may still be booting; the picker answers once it is in
      let tries = 0;
      const tryPick = () => {
        void window.studio
          .pick(f.id, "selectPath", path)
          .then((ok) => {
            if (!ok && ++tries < 20) window.setTimeout(tryPick, 1000);
          })
          .catch(() => {
            if (++tries < 20) window.setTimeout(tryPick, 1000);
          });
      };
      tryPick();
    }
  };

  if (!doc) return <div className="boot">studio is starting</div>;

  const pickedFrame = picked ? frames.find((f) => f.id === picked.frameId) ?? null : null;
  const pickedBox = (() => {
    if (!picked || !pickedFrame) return null;
    const fr = screenRect(pickedFrame);
    const s = fr.w / pickedFrame.w;
    // the label strip sits above the frame body
    return { x: fr.x + picked.info.rect.x * s, y: fr.y + picked.info.rect.y * s, w: picked.info.rect.w * s, h: picked.info.rect.h * s };
  })();
  const openComments = comments.filter((c) => c.status === "open");
  const pins = comments
    .filter((c) => c.element?.rect && frames.some((f) => f.id === c.frameId) && (c.status === "open" || c.id === focusComment))
    .map((c, i) => {
      const f = frames.find((x) => x.id === c.frameId)!;
      const fr = screenRect(f);
      const s = fr.w / f.w;
      const r = c.element!.rect!;
      return { c, n: i + 1, x: fr.x + (r.x + r.w) * s, y: fr.y + r.y * s };
    })
    .filter((p) => p.x > -20 && p.y > -20 && p.x < viewport.w + 20 && p.y < viewport.h + 20);
  const menuFrame = menu ? doc.frames.find((f) => f.id === menu.frameId) ?? null : null;
  const handles = tool === "select" && sel.length === 1 && !draft?.[sel[0].id] ? sel[0] : tool === "select" && sel.length === 1 ? sel[0] : null;
  const selBox = (() => {
    if (sel.length < 2) return null;
    const rs = sel.map(screenRect);
    const x = Math.min(...rs.map((r) => r.x));
    const y = Math.min(...rs.map((r) => r.y));
    return { x, y, w: Math.max(...rs.map((r) => r.x + r.w)) - x, h: Math.max(...rs.map((r) => r.y + r.h)) - y };
  })();
  const drafted = draft ? Object.entries(draft)[0] : null;

  return (
    <div className={`studio tool-${tool}`}>
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" />
          setsu <span className="brand-sub">studio</span>
        </div>
        <div className="tools">
          {TOOLS.map((t) => (
            <button key={t.id} className={tool === t.id ? "on" : ""} onClick={() => setTool(t.id)} title={`${t.hint} (${t.key})`}>
              <t.icon size={14} />
              <span>{t.label}</span>
              <kbd>{t.key}</kbd>
            </button>
          ))}
        </div>
        <div className="topbar-meta">
          <span>{page?.title}</span>
          <span className="sep" />
          <span title="frames running the app right now">
            {live.size}/{MAX_LIVE} live
          </span>
          <span className="sep" />
          <button className={`mask-toggle${mask.on ? " on" : ""}`} title="Privacy mask: blur avatars and anything you marked, in frames and captures" onClick={() => updateMask({ ...mask, on: !mask.on })}>
            <EyeOff size={12} /> {mask.on ? "Masked" : "Mask"}
          </button>
          {openComments.length > 0 && (
            <>
              <span className="sep" />
              <button className="link" onClick={() => setTab("comments")}>
                {openComments.length} open
              </button>
            </>
          )}
        </div>
        <div className="topbar-actions">
          <button
            className="icon"
            title="Add a frame to this page"
            onClick={() =>
              void window.studio.addFrame({ page: pageId, title: "New frame", view: { route: "library" } }).then((f) => {
                setSelIds([f.id]);
                pushUndo({ label: "add frame", run: () => window.studio.removeFrame(f.id) });
              })
            }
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
            <button key={p.id} data-page-drop={p.id} className={`rail-item${p.id === page?.id ? " on" : ""}${dropPage === p.id ? " is-drop" : ""}`} onClick={() => setPageId(p.id)}>
              <span className="diamond" />
              <span className="rail-name">{p.title}</span>
              <span className="rail-count">{n || ""}</span>
            </button>
          );
        })}
        <div className="rail-label">On this page</div>
        <div className="layers">
          {frames.map((f) => (
            <button
              key={f.id}
              className={`layer${selIds.includes(f.id) ? " on" : ""}`}
              onClick={(e) => setSelIds(e.shiftKey ? [...new Set([...selIds, f.id])] : [f.id])}
              onDoubleClick={() => goToFrame(f)}
              title="click to select, double click to go there"
            >
              <span className={`frame-dot is-${live.has(f.id) ? (ready.has(f.id) ? "live" : "booting") : f.capturedAt ? "snapshot" : "asleep"}`} />
              <span className="rail-name">{f.title}</span>
              <span className="rail-count">{comments.filter((c) => c.frameId === f.id && c.status === "open").length || ""}</span>
            </button>
          ))}
          {!frames.length && <div className="rail-empty">{page?.later ?? "no frames yet"}</div>}
        </div>
        <div className="rail-label">Scenarios</div>
        {doc.scenarios.map((s) => (
          <div key={s} className="rail-scenario">
            <span className="rail-name">{s}</span>
            <button className="icon small" title="Backend log" onClick={() => void window.studio.openLog(s)}>
              <FileText size={12} />
            </button>
            <button className="icon small" title="Drop every fake change in this scenario" onClick={() => void window.studio.resetScenario(s).then(() => say(`"${s}" is back on the real library`))}>
              <RotateCcw size={12} />
            </button>
          </div>
        ))}
        <div className="rail-foot">Read only. Anything done in a frame stays in its scenario, the real library is never written. Style and text edits go to the source.</div>
      </nav>

      <main ref={canvasRef} className={`canvas${spaceDown ? " is-panning" : ""}`} style={{ backgroundPosition: `${cam.x}px ${cam.y}px`, backgroundSize: `${24 * Math.max(0.5, Math.min(2, cam.z * 2))}px ${24 * Math.max(0.5, Math.min(2, cam.z * 2))}px` }} onWheel={onWheel} onPointerDown={onCanvasDown} onDragOver={(e) => e.preventDefault()} onDrop={onCanvasDrop}>
        <div className="world">
          {frames.map((f) => {
            const r = screenRect(f);
            if (!live.has(f.id) && (r.x > viewport.w || r.y > viewport.h || r.x + r.w < 0 || r.y + r.h < 0)) return null;
            const w = worldOf(f);
            const shown = w.w !== f.w || w.h !== f.h ? { ...f, w: w.w, h: w.h } : f;
            return (
              <FrameView
                key={f.id}
                frame={shown}
                rect={r}
                zoom={cam.z}
                settledZoom={settledZoom}
                full={full.has(f.id)}
                live={live.has(f.id) && (ready.has(f.id) || booting.has(f.id))}
                queued={live.has(f.id) && !ready.has(f.id) && !booting.has(f.id)}
                ready={ready.has(f.id)}
                stale={Boolean(f.capturedAt && f.capturedAt < sourceAt)}
                partition={partitions[partKey(f)] ?? null}
                rendererUrl={doc.rendererUrl ?? "http://127.0.0.1:5173"}
                selected={selIds.includes(f.id)}
                shield={tool === "select" || spaceDown || Boolean(draft) || fileDrag}
                busy={Boolean(draft?.[f.id])}
                onLabelDown={(e) => startMove(e, f)}
                onShieldDown={(e) => onShieldDown(e, f)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  if (!selIds.includes(f.id)) setSelIds([f.id]);
                  setMenu({ x: e.clientX, y: e.clientY, frameId: f.id });
                }}
                onWake={() => wake(f.id)}
              />
            );
          })}
        </div>

        {handles &&
          (() => {
            const r = screenRect(handles);
            return (
              <div className="handles" style={{ left: r.x, top: r.y, width: r.w, height: r.h }}>
                {["n", "s", "e", "w", "ne", "nw", "se", "sw"].map((d) => (
                  <span key={d} className={`hd hd-${d}`} onPointerDown={(e) => startResize(e, handles, d)} />
                ))}
              </div>
            );
          })()}
        {selBox && <div className="sel-box" style={{ left: selBox.x, top: selBox.y, width: selBox.w, height: selBox.h }} />}
        {guides.x != null && <div className="guide v" style={{ left: guides.x * cam.z + cam.x }} />}
        {guides.y != null && <div className="guide h" style={{ top: guides.y * cam.z + cam.y }} />}
        {drafted &&
          (() => {
            const r = toScreen(drafted[1]);
            return (
              <div className="draft-tag" style={{ left: r.x + r.w / 2, top: r.y + r.h + 8 }}>
                {drafted[1].w} x {drafted[1].h}
                {sel.length > 1 ? `, ${sel.length} frames` : ""}
              </div>
            );
          })()}
        {marquee && <div className="marquee" style={{ left: marquee.x, top: marquee.y, width: marquee.w, height: marquee.h }} />}

        {pins.map((p) => (
          <Pin key={p.c.id} x={p.x} y={p.y} n={p.n} comment={p.c} focused={p.c.id === focusComment} onClick={() => goToComment(p.c)} />
        ))}

        {picked && pickedBox && !composer && (tool === "inspect" || tool === "comment") && (
          <ElementBar
            box={pickedBox}
            info={picked.info}
            onParent={() => void window.studio.pick(picked.frameId, "parent")}
            onComment={() => setComposer({ kind: "comment" })}
            onAsk={() => setComposer({ kind: "prompt" })}
            onEditText={() => void window.studio.pick(picked.frameId, "editText")}
            onCopy={() => void copyTrail()}
            onMask={() => {
              const i = picked.info;
              const cls = i.classes.find((c) => /^[a-z][\w-]*$/i.test(c));
              const sel = cls ? `.${cls}` : i.path;
              updateMask({ on: true, selectors: [...mask.selectors, sel] });
              say(`masked ${sel} in every frame`);
            }}
            onClose={clearPick}
          />
        )}
        {picked && pickedBox && composer && <Composer box={pickedBox} kind={composer.kind} info={picked.info} onKind={(k) => setComposer({ kind: k })} onSend={(t) => void sendComment(composer.kind, t)} onCancel={() => setComposer(null)} />}

        {(tool === "inspect" || tool === "comment") && !picked && live.size > 0 && (
          <div className="tool-hint">{tool === "inspect" ? "Click an element in a live frame. Double click text to edit it." : "Click anything in a live frame to pin a comment."}</div>
        )}
        {page?.later && !frames.length && <div className="page-later">{page.later}</div>}
        {spaceDown && <div className="pan-shield" />}
        {fileDrag && <div className="drop-banner">Drop a video on a frame to add it as a fake clip to its scenario</div>}
        {menu && menuFrame && <FrameMenu menu={menu} frame={menuFrame} pages={doc.pages} live={live.has(menuFrame.id)} onClose={() => setMenu(null)} act={(a, arg) => frameAct(menuFrame, a, arg)} />}
        <ZoomBar zoom={cam.z} onZoom={(f) => zoomAt(f, viewport.w / 2, viewport.h / 2)} onFit={() => fit()} onReset={actualSize} />
        {note && (
          <div className="toast" onClick={() => setNote(null)}>
            {note.text}
          </div>
        )}
      </main>

      <aside className="inspector">
        <div className="tabs">
          <button className={tab === "design" ? "on" : ""} onClick={() => setTab("design")} title="Frame or element">
            <SlidersHorizontal size={13} /> Design
          </button>
          <button className={tab === "comments" ? "on" : ""} onClick={() => setTab("comments")}>
            <MessageSquare size={13} /> {openComments.length || ""}
          </button>
          <button className={tab === "tokens" ? "on" : ""} onClick={() => setTab("tokens")} title="Tokens">
            <Palette size={13} />
          </button>
          <button className={tab === "data" ? "on" : ""} onClick={() => setTab("data")} title="Fake data for a scenario">
            <Database size={13} />
          </button>
          <button className={tab === "journal" ? "on" : ""} onClick={() => setTab("journal")} title="Edit journal and checkpoints">
            <History size={13} /> {journal.entries.filter((e) => !e.undone).length || ""}
          </button>
        </div>
        <div className="tab-body">
          {tab === "design" &&
            (picked && pickedFrame ? (
              <ElementPanel
                key={`${picked.frameId}:${picked.info.path}`}
                frameId={picked.frameId}
                frameTitle={pickedFrame.title}
                info={picked.info}
                target={target}
                tokens={tokens}
                onTarget={(t) => setTarget(sameTarget(t, target) ? target : t)}
                onCommitted={() => {
                  undoStack.current.push({ label: "edit", run: () => window.studio.undoLast() });
                  refreshPick();
                }}
                onNote={say}
                onComment={(k) => setComposer({ kind: k })}
                onClose={clearPick}
              />
            ) : primary ? (
              <FramePanel
                key={primary.id}
                frame={primary}
                pages={doc.pages}
                scenarios={doc.scenarios}
                live={live.has(primary.id)}
                count={sel.length}
                onWake={() => wake(primary.id)}
                onSleep={() => void sleep([primary.id])}
                onFit={() => fit([primary])}
                onDuplicate={() => void duplicate(sel)}
                onCapture={() => void captureFrame(primary.id)}
                onRemove={() => void remove(sel)}
              />
            ) : (
              <div className="inspector-empty">
                <p>Select a frame, or pick an element with Inspect.</p>
                <dl className="keys">
                  <dt>P V I C</dt>
                  <dd>use, select frames, inspect elements, comment</dd>
                  <dt>space drag</dt>
                  <dd>pan, or the middle button</dd>
                  <dt>ctrl wheel</dt>
                  <dd>zoom. over a live frame in Use it is the app's own zoom, hold space</dd>
                  <dt>drag label</dt>
                  <dd>move a frame in any tool. drop it on a page to move it there</dd>
                  <dt>alt drag</dt>
                  <dd>duplicate. shift keeps the axis, ctrl skips snapping</dd>
                  <dt>edges</dt>
                  <dd>resize in Select, shift on a corner keeps the ratio</dd>
                  <dt>ctrl D / del</dt>
                  <dd>duplicate / remove</dd>
                  <dt>ctrl Z</dt>
                  <dd>undo frame moves and source edits</dd>
                  <dt>shift 0 1 2</dt>
                  <dd>fit page, fit selection, actual size</dd>
                  <dt>right click</dt>
                  <dd>frame menu: sizes, size variants, pages, capture</dd>
                </dl>
                <section className="mask-list">
                  <h4>
                    Privacy mask <span className={`pill${mask.on ? " on" : ""}`}>{mask.on ? "on" : "off"}</span>
                  </h4>
                  {mask.selectors.map((m) => (
                    <div key={m} className="mask-row">
                      <span className="mono">{m}</span>
                      <button className="icon tiny" title="Unmask" onClick={() => updateMask({ ...mask, selectors: mask.selectors.filter((x) => x !== m) })}>
                        x
                      </button>
                    </div>
                  ))}
                  <p className="hint">Pick an element with Inspect and press the eye in its bar to blur it everywhere.</p>
                </section>
              </div>
            ))}
          {tab === "comments" && <CommentsPanel comments={comments} frames={doc.frames} focusId={focusComment} onGo={goToComment} />}
          {tab === "tokens" && <TokensPanel tokens={tokens} onCommitted={() => refreshPick()} onNote={say} />}
          {tab === "journal" && <JournalPanel journal={journal} onNote={say} />}
          {tab === "data" && <DataPanel scenario={dataScenario ?? primary?.scenario ?? "live"} scenarios={doc.scenarios} onScenario={setDataScenario} onNote={say} rev={dataRev} />}
        </div>
      </aside>
    </div>
  );
}
