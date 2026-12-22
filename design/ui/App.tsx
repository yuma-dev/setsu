import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Bot, Database, EyeOff, FileText, History, MessageSquarePlus, MousePointer2, Palette, Plus, Pointer, RotateCcw, ScanSearch, SlidersHorizontal, MessageSquare, Users, Volume2, VolumeX } from "lucide-react";
import FrameView from "./FrameView";
import Boxes from "./Boxes";
import GuestView from "./GuestView";
import { MAX_GUESTS, usePool } from "./pool";
import FramePanel from "./panels/FramePanel";
import ElementPanel from "./panels/ElementPanel";
import TokensPanel from "./panels/TokensPanel";
import CommentsPanel from "./panels/CommentsPanel";
import JournalPanel from "./panels/JournalPanel";
import DataPanel from "./panels/DataPanel";
import AgentPanel from "./panels/AgentPanel";
import Motion, { type MotionContext } from "./Motion";
import { Composer, ElementBar, FrameMenu, Pin, ZoomBar, type MenuState } from "./Overlays";
import { defaultTarget, repoRel, sameTarget } from "./css";
import type { Cast, Comment, CssTarget, Doc, Frame, Journal, Mask, Mode, PickInfo, PickMsg, SoundSetting, Token } from "./types";
import { SIZES } from "./panels/FramePanel";
import ViewPicker from "./ViewPicker";
import Variants from "./Variants";
import AxisBar, { matches, type Filters } from "./AxisBar";
import { autoTitle, stateLabel, traitWords } from "./catalog";

// idle guests are switched to the frames nearest the middle of the view, parked, so a click on one
// of them only has to move its guest into place
const PREFETCH = 3;
const PREFETCH_MIN_PX = 160;
const PREFETCH_AFTER_MS = 400;
// the camera counts as moving until it has been still this long; the live frame shows a picture
// meanwhile, a moving webview costs a frame or more each paint
const MOVE_SETTLE_MS = 160;
// frames this far outside the view stay mounted, so their picture is decoded before it scrolls in
const CULL_MARGIN = 300;
// old captures are refreshed once the camera and the source have been still this long
const IDLE_MS = 1200;
const ZOOM_MIN = 0.05;
const ZOOM_MAX = 3;
// screen pixels within which an edge snaps to another frame's edge
const SNAP_PX = 7;
const MIN_W = 320;
const MIN_H = 240;
// hmr needs a moment to swap the css before the picked element's numbers are worth re-reading
const REFRESH_AFTER_WRITE_MS = 600;
// how long after the last wheel event the canvas keeps the wheel to itself
const WHEEL_HOLD_MS = 350;

interface Camera {
  x: number;
  y: number;
  z: number;
}

type Rect = { x: number; y: number; w: number; h: number };
type Tab = "design" | "comments" | "tokens" | "journal" | "data" | "agent";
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
  const [sourceAt, setSourceAt] = useState(0);
  const [viewport, setViewport] = useState({ w: 1200, h: 800 });
  const [spaceDown, setSpaceDown] = useState(false);
  // a wheel gesture on the canvas keeps the canvas: frames sliding under the pointer mid gesture
  // would otherwise take the next events as their own scroll or grid zoom
  const [wheeling, setWheeling] = useState(false);
  const wheelTimer = useRef(0);
  const [draft, setDraft] = useState<Record<string, Rect> | null>(null);
  const [guides, setGuides] = useState<{ x: number | null; y: number | null }>({ x: null, y: null });
  const [marquee, setMarquee] = useState<Rect | null>(null);
  const [dropPage, setDropPage] = useState<string | null>(null);
  const [note, setNote] = useState<{ text: string; at: number } | null>(null);
  // more: elements added with shift, edits and comments cover them too
  const [picked, setPicked] = useState<{ frameId: string; info: PickInfo; more: PickInfo[] } | null>(null);
  const [target, setTarget] = useState<CssTarget | null>(null);
  const [composer, setComposer] = useState<{ kind: Comment["kind"] } | null>(null);
  const [tab, setTab] = useState<Tab>("design");
  const [motionId, setMotionId] = useState<string | null>(null);
  const [agentContext, setAgentContext] = useState<MotionContext | null>(null);
  const [agentThread, setAgentThreadState] = useState<string | null>(() => localStorage.getItem("studio.agentThread"));
  const setAgentThread = (id: string | null) => {
    setAgentThreadState(id);
    if (id) localStorage.setItem("studio.agentThread", id);
    else localStorage.removeItem("studio.agentThread");
  };
  const [comments, setComments] = useState<Comment[]>([]);
  const [journal, setJournal] = useState<Journal>({ entries: [], checkpoints: [] });
  const [tokens, setTokens] = useState<Token[]>([]);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [focusComment, setFocusComment] = useState<string | null>(null);
  const [mask, setMask] = useState<Mask>({ on: false, selectors: [] });
  const [cast, setCast] = useState<Cast>({ on: false, self: true, selfId: null, people: [] });
  const [sound, setSound] = useState<SoundSetting>({ on: false, volume: 0.8 });
  const updateSound = useCallback((next: Partial<SoundSetting>) => void window.studio.sound(next).then(setSound), []);
  const updateCast = useCallback((next: Parameters<typeof window.studio.cast>[0]) => void window.studio.cast(next).then(setCast), []);
  const [dataScenario, setDataScenario] = useState<string | null>(null);
  const [dataRev, setDataRev] = useState(0);
  const [fileDrag, setFileDrag] = useState(false);
  // the add frame picker, and the size a new frame gets
  const [adding, setAdding] = useState(false);
  const [newSize, setNewSize] = useState(() => store.get("studio.newSize", { w: 1600, h: 900 }));
  const [variantsOf, setVariantsOf] = useState<Frame | null>(null);
  // the one frame running live where it is. every other frame is a picture of its last state
  const [active, setActive] = useState<string | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  // what a frame looked like when it stopped being live, newer than its capture until the sweep
  // takes a sharp one
  const [stills, setStills] = useState<Record<string, { src: string; at: number }>>({});
  const [filtersByPage, setFiltersByPage] = useState<Record<string, Filters>>(() => store.get("studio.filters", {}));
  const updateMask = useCallback((next: Mask) => void window.studio.mask(next).then(setMask), []);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const undoStack = useRef<Undo[]>([]);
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
    void window.studio.cast().then(setCast);
    void window.studio.sound().then(setSound);
    const offs = [
      window.studio.onDoc((d) => setDoc((prev) => ({ ...prev, ...d }))),
      window.studio.onComments(setComments),
      window.studio.onJournal(setJournal),
      window.studio.onNote(({ text }) => say(text)),
      window.studio.onCast(setCast),
    ];
    return () => offs.forEach((off) => off());
  }, [say]);

  // tokens follow the css: reload after any write and after hand edits
  useEffect(() => {
    void window.studio.tokens().then(setTokens).catch(() => {});
  }, [journal, sourceAt]);

  useEffect(() => store.set("studio.page", pageId), [pageId]);
  useEffect(() => {
    const t = window.setTimeout(() => store.set("studio.cameras", cameras), 400);
    return () => window.clearTimeout(t);
  }, [cameras]);
  useEffect(() => {
    void window.studio.setTool(tool);
  }, [tool]);

  const page = doc?.pages.find((p) => p.id === pageId) ?? doc?.pages[0];
  const frames = useMemo(() => (doc ? doc.frames.filter((f) => f.page === page?.id) : []), [doc, page]);
  const filters = filtersByPage[pageId] ?? {};
  // frames the filter bar leaves out: dimmed, never woken by focus
  const dimmed = useMemo(() => new Set(frames.filter((f) => !matches(f, filters)).map((f) => f.id)), [frames, filters]);
  useEffect(() => store.set("studio.filters", filtersByPage), [filtersByPage]);
  useEffect(() => store.set("studio.newSize", newSize), [newSize]);
  const framesRef = useRef(frames);
  framesRef.current = frames;
  const cam = cameras[pageId] ?? { x: 80, y: 80, z: 0.3 };
  const camRef = useRef(cam);
  camRef.current = cam;
  const [settledZoom, setSettledZoom] = useState(cam.z);
  const [moving, setMoving] = useState(false);
  useEffect(() => {
    setMoving(true);
    const t = window.setTimeout(() => {
      setSettledZoom(cam.z);
      setMoving(false);
    }, MOVE_SETTLE_MS);
    return () => window.clearTimeout(t);
  }, [cam.x, cam.y, cam.z]);
  // a fast mouse sends a few moves per paint, they are folded into one render
  const camQueue = useRef<{ page: string; next: Camera | ((c: Camera) => Camera) }[]>([]);
  const camRaf = useRef(0);
  const setCam = useCallback(
    (next: Camera | ((c: Camera) => Camera)) => {
      camQueue.current.push({ page: pageId, next });
      if (camRaf.current) return;
      camRaf.current = requestAnimationFrame(() => {
        camRaf.current = 0;
        const queue = camQueue.current;
        camQueue.current = [];
        setCameras((all) => {
          const out = { ...all };
          for (const { page, next: n } of queue) {
            const cur = out[page] ?? { x: 80, y: 80, z: 0.3 };
            out[page] = typeof n === "function" ? n(cur) : n;
          }
          return out;
        });
      });
    },
    [pageId],
  );

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setViewport({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
    // the canvas only mounts once the doc is in, with [] this ran on the boot screen and the
    // viewport stayed 1200x800, so frames past that were culled while still on screen
  }, [!doc]);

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

  // the canvas is idle once the camera, the frames and the source have been still for a moment;
  // the pool refreshes old captures only then
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    setIdle(false);
    const t = window.setTimeout(() => setIdle(true), IDLE_MS);
    return () => window.clearTimeout(t);
  }, [cam, sourceAt, draft, pageId]);

  // frames to refresh: the ones in view, then the rest of this page, then the other pages, so a page
  // opened later is already current
  const stale = useMemo(() => {
    const rank = (f: Frame) => (f.page !== pageId ? 2 : isVisible(f) ? 0 : 1);
    return (doc?.frames ?? [])
      .filter((f) => !f.file)
      .filter((f) => !f.capturedAt || f.capturedAt < sourceAt || f.capturedAt < (f.changedAt ?? 0) || (stills[f.id] && f.capturedAt < stills[f.id].at && f.id !== active))
      .sort((a, b) => rank(a) - rank(b))
      .map((f) => f.id);
  }, [doc, pageId, sourceAt, isVisible, stills, active]);

  const pool = usePool({ doc, stale, idle, warm: frames.find((f) => !f.file) ?? null });

  // mockups and renders aren't the app, the host takes their stills in a hidden window. one at a
  // time while idle, this page first
  const fileStale = useMemo(
    () =>
      (doc?.frames ?? [])
        .filter((f) => f.file && (!f.capturedAt || f.capturedAt < (f.changedAt ?? 0)))
        .sort((a, b) => Number(a.page !== pageId) - Number(b.page !== pageId))
        .map((f) => f.id),
    [doc, pageId],
  );
  const fileFailed = useRef(new Set<string>());
  // the doc changes a lot while these are taken, without the set the same frame was queued again
  // each time. 3 at once like the host's FILE_PARALLEL
  const fileBusy = useRef(new Set<string>());
  const [fileTick, setFileTick] = useState(0);
  useEffect(() => {
    if (!idle) return;
    for (const id of fileStale) {
      if (fileBusy.current.size >= 3) break;
      if (fileBusy.current.has(id) || fileFailed.current.has(id)) continue;
      fileBusy.current.add(id);
      window.studio
        .capture(id)
        .catch(() => fileFailed.current.add(id))
        .finally(() => {
          fileBusy.current.delete(id);
          setFileTick((t) => t + 1);
        });
    }
  }, [idle, fileStale, fileTick]);
  const { live, ready, full, wake, sleep, captureFrame } = pool;

  // the live frame first, then the frames nearest the middle, so the click that makes one live
  // finds its guest already on that view. the pool keeps guests where they are until another
  // frame needs one, so panning back costs nothing
  const poolWant = pool.want;
  useEffect(() => {
    if (draft) return;
    const t = window.setTimeout(() => {
      const cx = viewport.w / 2;
      const cy = viewport.h / 2;
      const near = frames
        .filter((f) => f.id !== active && !f.file && !dimmed.has(f.id) && isVisible(f) && screenRect(f).w >= PREFETCH_MIN_PX)
        .sort((a, b) => {
          const ra = screenRect(a);
          const rb = screenRect(b);
          return Math.hypot(ra.x + ra.w / 2 - cx, ra.y + ra.h / 2 - cy) - Math.hypot(rb.x + rb.w / 2 - cx, rb.y + rb.h / 2 - cy);
        })
        .slice(0, PREFETCH)
        .map((f) => f.id);
      const appActive = active && !frames.find((f) => f.id === active)?.file ? active : null;
      poolWant(appActive ? [appActive, ...near] : near, new Set(frames.filter((f) => !f.file && isVisible(f)).map((f) => f.id)));
    }, PREFETCH_AFTER_MS);
    return () => window.clearTimeout(t);
  }, [frames, cam, viewport, isVisible, screenRect, draft, poolWant, dimmed, active]);

  // leaving live keeps a picture of where the frame was left: scrolled, hovered, a menu open
  const deactivate = useCallback(async () => {
    const id = activeRef.current;
    if (!id) return;
    const src = ready.has(id) ? await window.studio.snap(id).catch(() => null) : null;
    if (src) setStills((all) => ({ ...all, [id]: { src, at: Date.now() } }));
    setActive((cur) => (cur === id ? null : cur));
  }, [ready]);
  const activate = useCallback(
    (id: string) => {
      if (activeRef.current && activeRef.current !== id) void deactivate();
      setActive(id);
      if (!doc?.frames.find((f) => f.id === id)?.file) wake(id);
    },
    [deactivate, wake, doc],
  );
  useEffect(() => {
    void deactivate();
  }, [pageId, deactivate]);

  useEffect(() => window.studio.onSourceChanged(({ at }) => setSourceAt(at)), []);
  // a guest with focus eats the key, the host forwards it
  useEffect(() => window.studio.onSpace(({ down }) => setSpaceDown(down)), []);
  // the window losing focus mid hold never sees the keyup
  useEffect(() => {
    const off = () => setSpaceDown(false);
    window.addEventListener("blur", off);
    return () => window.removeEventListener("blur", off);
  }, []);
  useEffect(
    () =>
      window.studio.onBackend(({ scenario, state, code }) => {
        if (state === "exited") say(`backend for "${scenario}" exited (${code}), it restarts with the next frame that needs it`);
      }),
    [say],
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
      if (andWake) activate(f.id);
    },
    [pageId, camFor, activate],
  );

  // commands from the host (mcp)
  useEffect(
    () =>
      window.studio.onCmd(({ id, cmd, args }) => {
        if (cmd === "wake") {
          // follow the agent: its frame comes into view, which is also what keeps it live
          const f = docRef.current?.frames.find((x) => x.id === String(args.frameId));
          if (f) goToFrame(f);
          else activate(String(args.frameId));
          void window.studio.reply(id, true, null);
        } else if (cmd === "capture") {
          void captureFrame(String(args.frameId)).then((r) => window.studio.reply(id, Boolean(r), r ?? "capture failed"));
        } else void window.studio.reply(id, false, `unknown command ${cmd}`);
      }),
    [activate, captureFrame, goToFrame],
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
          setPicked({ frameId: m.frameId, info: m.info, more: m.more ?? [] });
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
  const motionFrame = motionId ? doc?.frames.find((f) => f.id === motionId && f.file?.kind === "html") ?? null : null;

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
    activate(f.id);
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
    // no text or image selection from a drag over captures
    e.preventDefault();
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
    if (e.button === 0 && onBackground && !spaceDown) {
      setSelIds([]);
      void deactivate();
    }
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
    setWheeling(true);
    window.clearTimeout(wheelTimer.current);
    wheelTimer.current = window.setTimeout(() => setWheeling(false), WHEEL_HOLD_MS);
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
    for (const o of p.more) lines.push(`also ${o.path}${o.source ? ` at ${repoRel(o.source.file)}:${o.source.line}` : ""}`);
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
      // the motion editor has its own keys. delete here would remove the frame it is editing
      if (motionFrame) return;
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
      } else if (k === "a" && !e.shiftKey) setAdding(true);
      else if (k === "v") setTool("select");
      else if (k === "p") setTool("use");
      else if (k === "i") setTool("inspect");
      else if (k === "c") setTool("comment");
      else if (k === "0" && e.shiftKey) fit();
      else if ((k === "1" || k === "!") && e.shiftKey && sel.length) fit(sel);
      else if ((k === "2" || k === "@") && e.shiftKey) actualSize();
      else if (k === "=" || k === "+") zoomAt(1.25, viewport.w / 2, viewport.h / 2);
      else if (k === "-") zoomAt(1 / 1.25, viewport.w / 2, viewport.h / 2);
      else if (k === "enter" && primary) activate(primary.id);
      else if ((k === "delete" || k === "backspace") && sel.length && !picked) void remove(sel);
      else if (k.startsWith("arrow") && sel.length && tool === "select") {
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        const dx = k === "arrowleft" ? -step : k === "arrowright" ? step : 0;
        const dy = k === "arrowup" ? -step : k === "arrowdown" ? step : 0;
        void moveFrames(sel.map((f) => ({ id: f.id, from: { x: f.x, y: f.y }, to: { x: f.x + dx, y: f.y + dy } })), "nudge");
      } else if (k === "escape") {
        if (adding) setAdding(false);
        else if (variantsOf) setVariantsOf(null);
        else if (menu) setMenu(null);
        else if (composer) setComposer(null);
        else if (picked) clearPick();
        else if (active) void deactivate();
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
  }, [fit, frames, sel, primary, picked, composer, menu, tool, viewport, undo, duplicate, remove, moveFrames, wake, zoomAt, actualSize, clearPick, copyTrail, adding, variantsOf, motionFrame]);

  // mouse side buttons walk back and forward through pages and the motion editor, like a browser
  type Place = { page: string; motion: string | null };
  const place = useRef<Place>({ page: pageId, motion: motionId });
  const hist = useRef<{ back: Place[]; fwd: Place[]; walking: boolean }>({ back: [], fwd: [], walking: false });
  useEffect(() => {
    const prev = place.current;
    if (prev.page === pageId && prev.motion === motionId) return;
    const h = hist.current;
    if (!h.walking) {
      h.back = [...h.back, prev].slice(-50);
      h.fwd = [];
    }
    h.walking = false;
    place.current = { page: pageId, motion: motionId };
  }, [pageId, motionId]);
  useEffect(() => {
    const walk = (dir: "back" | "fwd") => {
      const h = hist.current;
      const from = dir === "back" ? h.back : h.fwd;
      let to = from.pop();
      // a removed frame or page is skipped
      while (to && (!doc?.pages.some((p) => p.id === to!.page) || (to.motion && !doc?.frames.some((f) => f.id === to!.motion)))) to = from.pop();
      if (!to) return;
      (dir === "back" ? h.fwd : h.back).push(place.current);
      h.walking = true;
      setPageId(to.page);
      setMotionId(to.motion);
    };
    return window.studio.onNav(walk);
  }, [doc]);

  const frameAct = (f: Frame, a: string, arg?: unknown) => {
    if (a === "wake") activate(f.id);
    else if (a === "sleep") void sleep([f.id]);
    else if (a === "fit") fit([f]);
    else if (a === "duplicate") void duplicate([f]);
    else if (a === "capture") void captureFrame(f.id);
    else if (a === "navigate") void window.studio.navigate(f.id);
    else if (a === "devtools") void window.studio.devtools(f.id);
    else if (a === "remove") void remove(sel.some((s) => s.id === f.id) ? sel : [f]);
    else if (a === "page") placeOnPage(sel.some((s) => s.id === f.id) ? sel.map((s) => s.id) : [f.id], String(arg));
    else if (a === "variants") setVariantsOf(f);
    else if (a === "size") {
      const s = arg as { w: number; h: number };
      void moveFrames([{ id: f.id, from: { w: f.w, h: f.h }, to: { w: s.w, h: s.h } }], "resize");
    }
  };

  // frames from the variants builder go in a block under what the page has
  const makeVariants = async (defs: Omit<Frame, "id">[]) => {
    const pageFrames = docRef.current?.frames.filter((f) => f.page === pageId) ?? [];
    const y0 = pageFrames.length ? Math.max(...pageFrames.map((f) => f.y + f.h)) + 240 : 0;
    const x0 = pageFrames.length ? Math.min(...pageFrames.map((f) => f.x)) : 0;
    const made: Frame[] = [];
    for (const d of defs) made.push(await window.studio.addFrame({ ...d, page: pageId, x: x0 + d.x, y: y0 + d.y }));
    setVariantsOf(null);
    setSelIds(made.map((m) => m.id));
    pushUndo({ label: "variants", run: () => Promise.all(made.map((m) => window.studio.removeFrame(m.id))) });
    setCam(camFor(made));
    say(`${made.length} variant${made.length === 1 ? "" : "s"}, captures fill in as free copies get to them`);
  };

  const addFromPicker = async (view: Frame["view"]) => {
    if (!doc) return;
    const def = { page: pageId, view, scenario: primary?.scenario ?? "live", w: newSize.w, h: newSize.h };
    const f = await window.studio.addFrame({ ...def, title: autoTitle(def, doc.catalog) });
    setAdding(false);
    setSelIds([f.id]);
    pushUndo({ label: "add frame", run: () => window.studio.removeFrame(f.id) });
    goToFrame(f);
  };

  const setFilters = (next: Filters) => {
    setFiltersByPage((all) => ({ ...all, [pageId]: next }));
    const hit = frames.filter((f) => matches(f, next));
    if (hit.length && hit.length < frames.length) setCam(camFor(hit));
    else if (!Object.keys(next).length) setCam(camFor(frames));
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
      also: p.more.map((o) => {
        const r = defaultTarget(o);
        return { path: o.path, source: o.source, rule: r ? { selector: r.selector, file: r.file } : undefined };
      }),
    };
    try {
      const c = await window.studio.addComment({ frameId: p.frameId, kind, text, element });
      setComposer(null);
      setFocusComment(c.id);
      if (kind !== "prompt") return say("comment pinned");
      // straight into the picked T3 thread (or a new one) when the studio is signed in
      if (!(await window.studio.t3("status")).connected) return say("prompt copied, connect T3 in the agent tab to send it from here");
      const r = await window.studio.agent("send", { threadId: agentThread, commentId: c.id, text });
      setAgentThread(r.threadId);
      setTab("agent");
      say("sent to T3");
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
    <div className={`studio tool-${tool}${motionFrame ? " is-motion" : ""}`}>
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
          {frames.some((f) => f.box) && (
            <button className="link" title="Lay this page out again: a box per piece, its groups inside" onClick={() => page && void window.studio.tidy(page.id)}>
              Tidy
            </button>
          )}
          <span className="sep" />
          <span title="frames running the app right now">
            {ready.size}/{MAX_GUESTS} live
          </span>
          <span className="sep" />
          <button className={`mask-toggle${mask.on ? " on" : ""}`} title="Privacy mask: blur avatars and anything you marked, in frames and captures" onClick={() => updateMask({ ...mask, on: !mask.on })}>
            <EyeOff size={12} /> {mask.on ? "Masked" : "Mask"}
          </button>
          <button className={`mask-toggle${cast.on ? " on" : ""}`} title="Demo cast: real names, gamertags and avatars show as made up people, in frames and captures" onClick={() => updateCast({ on: !cast.on })}>
            <Users size={12} /> {cast.on ? "Demo cast" : "Real names"}
          </button>
          <button className={`mask-toggle${sound.on ? " on" : ""}`} title="Sound for everything in the studio: app frames, pages, videos, the motion editor, sound previews. Kept between launches" onClick={() => updateSound({ on: !sound.on })}>
            {sound.on ? <Volume2 size={12} /> : <VolumeX size={12} />} {sound.on ? "Sound" : "Muted"}
          </button>
          <input type="range" className="topbar-vol" min={0} max={1} step={0.01} value={sound.volume} disabled={!sound.on} onChange={(e) => setSound((s) => ({ ...s, volume: Number(e.target.value) }))} onPointerUp={(e) => updateSound({ volume: Number((e.target as HTMLInputElement).value) })} onKeyUp={(e) => updateSound({ volume: Number((e.target as HTMLInputElement).value) })} title={`Volume ${Math.round(sound.volume * 100)}%, pages, videos and the motion editor`} />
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
          <button className={`add-frame${adding ? " on" : ""}`} title="Add a frame to this page (A)" onClick={() => setAdding(!adding)}>
            <Plus size={14} /> Frame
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
          {frames.map((f, i) => [
            // a heading where a box or a group starts, the frames under it go by their short names
            f.box && f.box.key !== frames[i - 1]?.box?.key && (
              <div key={`b:${f.box.key}`} className="layer-head">
                {f.box.title}
              </div>
            ),
            f.group && f.group.key !== frames[i - 1]?.group?.key && (
              <div key={`g:${f.group.key}`} className={`layer-head is-group${f.group.dropped ? " is-dropped" : ""}`}>
                {f.group.title}
              </div>
            ),
            <button
              key={f.id}
              className={`layer${selIds.includes(f.id) ? " on" : ""}${f.group ? " is-in" : ""}`}
              onClick={(e) => setSelIds(e.shiftKey ? [...new Set([...selIds, f.id])] : [f.id])}
              onDoubleClick={() => goToFrame(f)}
              title="click to select, double click to go there"
            >
              <span className={`frame-dot is-${f.id === active ? (ready.has(f.id) ? "live" : "booting") : f.capturedAt ? "snapshot" : "asleep"}`} />
              <span className="rail-name">{f.box ? (f.short ?? f.title) : f.title}</span>
              <span className="rail-count">{comments.filter((c) => c.frameId === f.id && c.status === "open").length || ""}</span>
            </button>,
          ])}
          {!frames.length && <div className="rail-empty">{page?.later ?? "no frames yet"}</div>}
        </div>
        <div className="rail-label">Scenarios</div>
        {doc.scenarios.map((s) => (
          <div key={s} className={`rail-scenario${tab === "data" && (dataScenario ?? primary?.scenario ?? "live") === s ? " on" : ""}`}>
            <button
              className="rail-scenario-name"
              title="Edit what this scenario starts from and its fake clips"
              onClick={() => {
                setDataScenario(s);
                setTab("data");
              }}
            >
              <span className="rail-name">{s}</span>
              <small>{traitWords(doc.traits[s], doc.catalog).join(", ") || "real"}</small>
            </button>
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
          <Boxes frames={frames} rect={screenRect} zoom={cam.z} viewport={viewport} />
          {frames.map((f) => {
            const r = screenRect(f);
            if (r.x > viewport.w + CULL_MARGIN || r.y > viewport.h + CULL_MARGIN || r.x + r.w < -CULL_MARGIN || r.y + r.h < -CULL_MARGIN) return null;
            const w = worldOf(f);
            const shown = w.w !== f.w || w.h !== f.h ? { ...f, w: w.w, h: w.h } : f;
            return (
              <FrameView
                key={f.id}
                frame={shown}
                rect={r}
                full={full.has(f.id)}
                live={f.id === active && (Boolean(f.file) || live.has(f.id))}
                ready={Boolean(f.file) || ready.has(f.id)}
                sound={sound}
                still={stills[f.id] && (!f.capturedAt || stills[f.id].at > f.capturedAt) ? stills[f.id].src : null}
                stale={Boolean(f.capturedAt && ((!f.file && f.capturedAt < sourceAt) || f.capturedAt < (f.changedAt ?? 0)))}
                selected={selIds.includes(f.id)}
                dimmed={dimmed.has(f.id)}
                tags={[...(f.view.states ?? []).map((id) => stateLabel(id, doc.catalog))]}
                shield={tool === "select" || spaceDown || wheeling || Boolean(draft) || fileDrag}
                busy={Boolean(draft?.[f.id])}
                onLabelDown={(e) => startMove(e, f)}
                onShieldDown={(e) => onShieldDown(e, f)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  if (!selIds.includes(f.id)) setSelIds([f.id]);
                  setMenu({ x: e.clientX, y: e.clientY, frameId: f.id });
                }}
                onWake={() => activate(f.id)}
              />
            );
          })}
          {pool.slots.map((s) => {
            const f = s.frameId ? (doc.frames.find((x) => x.id === s.frameId) ?? null) : null;
            const onPage = f && f.page === page?.id ? f : null;
            const inView = onPage && onPage.id === active && isVisible(onPage) ? onPage : null;
            const shown = onPage ? { ...onPage, ...worldOf(onPage) } : f;
            const working = Boolean(f && (!s.booted || !ready.has(f.id) || full.has(f.id)));
            return (
              <GuestView
                key={s.key}
                slotKey={s.key}
                partition={s.partition}
                bootView={s.bootView}
                frame={shown}
                rect={inView ? screenRect(inView) : null}
                docked={!inView && working}
                zoom={cam.z}
                settledZoom={settledZoom}
                moving={moving}
                full={Boolean(f && full.has(f.id))}
                ready={Boolean(f && ready.has(f.id))}
                rendererUrl={doc.rendererUrl ?? "http://127.0.0.1:5173"}
                onAttached={pool.attached}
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
            more={picked.more.length}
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

        {(tool === "inspect" || tool === "comment") && !picked && (
          <div className="tool-hint">{!active ? "Click a frame to make it live first." : tool === "inspect" ? "Click an element in the live frame, shift click to pick more. Double click text to edit it." : "Click anything in the live frame to pin a comment, shift click to add more."}</div>
        )}
        {page?.later && !frames.length && <div className="page-later">{page.later}</div>}
        {(spaceDown || wheeling) && <div className="pan-shield" />}
        <AxisBar frames={frames} catalog={doc.catalog} filters={filters} onFilters={setFilters} />
        {adding && (
          <ViewPicker
            catalog={doc.catalog}
            title={`Add a frame to ${page?.title ?? "this page"}`}
            onClose={() => setAdding(false)}
            onPick={(e) => void addFromPicker(e.view)}
            footer={
              <div className="chips">
                {SIZES.map((sz) => (
                  <button key={sz.label} className={`chip${sz.w === newSize.w && sz.h === newSize.h ? " on" : ""}`} title={`${sz.w} x ${sz.h}`} onClick={() => setNewSize({ w: sz.w, h: sz.h })}>
                    {sz.label}
                  </button>
                ))}
              </div>
            }
          />
        )}
        {variantsOf && <Variants frame={variantsOf} frames={frames} catalog={doc.catalog} scenarios={doc.scenarios} traits={doc.traits} onMake={(d) => void makeVariants(d)} onClose={() => setVariantsOf(null)} />}
        {fileDrag && <div className="drop-banner">Drop a video on a frame to add it as a fake clip to its scenario</div>}
        {menu && menuFrame && <FrameMenu menu={menu} frame={menuFrame} pages={doc.pages} live={live.has(menuFrame.id)} onClose={() => setMenu(null)} act={(a, arg) => frameAct(menuFrame, a, arg)} />}
        <ZoomBar zoom={cam.z} onZoom={(f) => zoomAt(f, viewport.w / 2, viewport.h / 2)} onFit={() => fit()} onReset={actualSize} />
        {note && (
          <div className="toast" onClick={() => setNote(null)}>
            {note.text}
          </div>
        )}
        {motionFrame && (
          <Motion
            key={motionFrame.id}
            frame={motionFrame}
            sound={sound}
            onSound={updateSound}
            onClose={() => setMotionId(null)}
            onNote={say}
            agent={(c, clear) => <AgentPanel frame={motionFrame} context={c} onClearContext={clear} threadId={agentThread} onThread={setAgentThread} onNote={say} />}
          />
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
          <button className={tab === "data" ? "on" : ""} onClick={() => setTab("data")} title="Scenario: what it starts from, fake clips">
            <Database size={13} />
          </button>
          <button className={tab === "agent" ? "on" : ""} onClick={() => setTab("agent")} title="Agent: T3 Code threads">
            <Bot size={13} />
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
                more={picked.more}
                target={target}
                tokens={tokens}
                onTarget={(t) => setTarget(sameTarget(t, target) ? target : t)}
                onCommitted={(writes = 1) => {
                  undoStack.current.push({
                    label: writes > 1 ? `${writes} edits` : "edit",
                    run: async () => {
                      for (let i = 0; i < writes; i++) await window.studio.undoLast();
                    },
                  });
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
                traits={doc.traits}
                catalog={doc.catalog}
                onVariants={() => setVariantsOf(primary)}
                onScenario={(name) => {
                  setDataScenario(name);
                  setTab("data");
                }}
                onMotion={primary.file?.kind === "html" ? () => setMotionId(primary.id) : undefined}
                live={live.has(primary.id)}
                count={sel.length}
                onWake={() => activate(primary.id)}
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
                <section className="mask-list">
                  <h4>
                    Demo cast <span className={`pill${cast.on ? " on" : ""}`}>{cast.on ? "on" : "off"}</span>
                  </h4>
                  <label className="check">
                    <input type="checkbox" checked={cast.self} onChange={(e) => updateCast({ self: e.target.checked })} /> your own account too
                  </label>
                  {cast.people.map((p) => (
                    <div key={p.id} className={`cast-row${!cast.self && p.id === cast.selfId ? " is-kept" : ""}`}>
                      <span className="cast-dot" style={{ background: `hsl(${p.hue} 55% 42%)` }}>
                        {p.name[0]}
                      </span>
                      <input
                        defaultValue={p.name}
                        key={p.name}
                        onBlur={(e) => e.target.value.trim() && e.target.value !== p.name && updateCast({ rename: { id: p.id, name: e.target.value } })}
                        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
                      />
                      <span className="cast-real" title={p.names.join(", ")}>
                        {p.id === cast.selfId ? "you, " : ""}
                        {p.names[0]}
                      </span>
                    </div>
                  ))}
                  <p className="hint">{cast.people.length ? "People are found as frames show them, from clip participants, your account and the feed. The same made up name is used in every frame." : "Turn it on and open a few frames, people are found as frames show them."}</p>
                </section>
              </div>
            ))}
          {tab === "comments" && <CommentsPanel comments={comments} frames={doc.frames} focusId={focusComment} onGo={goToComment} />}
          {tab === "tokens" && <TokensPanel tokens={tokens} onCommitted={() => refreshPick()} onNote={say} />}
          {tab === "journal" && <JournalPanel journal={journal} onNote={say} />}
          {tab === "agent" && <AgentPanel frame={primary} context={agentContext} onClearContext={() => setAgentContext(null)} threadId={agentThread} onThread={setAgentThread} onNote={say} />}
          {tab === "data" && <DataPanel scenario={dataScenario ?? primary?.scenario ?? "live"} scenarios={doc.scenarios} traits={doc.traits} catalog={doc.catalog} cast={cast} onScenario={setDataScenario} onNote={say} rev={dataRev} />}
        </div>
      </aside>
    </div>
  );
}
