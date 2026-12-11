// F9 records frame timing while someone moves around, read it back with
// evaluate_in_studio `window.__perf.summary()`. per frame: the gap since the last one, input that
// came in, and what changed on the canvas (guests shown or moved, veils, captures swapped), so a
// stutter seen on screen can be matched to its cause
type Row = { t: number; gap: number; wheel: number; zoom: number; move: number; guestsShown: number; guestMoves: number; veils: number; shotSwaps: number; frameEls: number; mutations: number };

const state = {
  on: false,
  t0: 0,
  rows: [] as Row[],
  cur: { wheel: 0, zoom: 0, move: 0, guestMoves: 0, veils: 0, shotSwaps: 0, mutations: 0 },
};

let dot: HTMLDivElement | null = null;
let last = 0;
let mo: MutationObserver | null = null;

function tick(now: number) {
  if (!state.on) return;
  const c = state.cur;
  state.rows.push({
    t: Math.round(now - state.t0),
    gap: +(now - last).toFixed(1),
    wheel: c.wheel,
    zoom: c.zoom,
    move: c.move,
    guestsShown: document.querySelectorAll(".guest.is-shown").length,
    guestMoves: c.guestMoves,
    veils: c.veils,
    shotSwaps: c.shotSwaps,
    frameEls: document.querySelectorAll(".frame").length,
    mutations: c.mutations,
  });
  last = now;
  state.cur = { wheel: 0, zoom: 0, move: 0, guestMoves: 0, veils: 0, shotSwaps: 0, mutations: 0 };
  requestAnimationFrame(tick);
}

const onWheel = (e: WheelEvent) => {
  if (e.ctrlKey || e.metaKey) state.cur.zoom++;
  else state.cur.wheel++;
};
const onMove = () => state.cur.move++;

function start() {
  state.on = true;
  state.rows = [];
  state.t0 = last = performance.now();
  window.addEventListener("wheel", onWheel, { capture: true, passive: true });
  window.addEventListener("pointermove", onMove, { capture: true, passive: true });
  mo = new MutationObserver((list) => {
    for (const m of list) {
      state.cur.mutations++;
      const el = m.target as HTMLElement;
      if (m.type === "attributes" && el.classList?.contains("guest")) state.cur.guestMoves++;
      if (m.type === "attributes" && m.attributeName === "src" && el.classList?.contains("frame-shot")) state.cur.shotSwaps++;
      for (const n of m.addedNodes) if ((n as HTMLElement).classList?.contains("guest-veil")) state.cur.veils++;
    }
  });
  mo.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["style", "src", "class"] });
  dot = document.createElement("div");
  dot.style.cssText = "position:fixed;right:12px;bottom:12px;z-index:99999;padding:4px 8px;border-radius:6px;background:#b91c1c;color:#fff;font:600 11px Inter,sans-serif;pointer-events:none";
  dot.textContent = "recording, F9 stops";
  document.body.appendChild(dot);
  requestAnimationFrame(tick);
}

function stop() {
  state.on = false;
  window.removeEventListener("wheel", onWheel, { capture: true });
  window.removeEventListener("pointermove", onMove, { capture: true });
  mo?.disconnect();
  dot?.remove();
  try {
    localStorage.setItem("studio.perf", JSON.stringify(state.rows));
  } catch {
    /* too big, the rows stay on window.__perf */
  }
}

function summary() {
  const rows = state.rows.length ? state.rows : (JSON.parse(localStorage.getItem("studio.perf") || "[]") as Row[]);
  const gaps = rows.map((r) => r.gap).sort((a, b) => a - b);
  const q = (p: number) => gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * p))] ?? 0;
  const slow = rows.filter((r) => r.gap > 25);
  return {
    frames: rows.length,
    seconds: rows.length ? +(rows[rows.length - 1].t / 1000).toFixed(1) : 0,
    median: q(0.5),
    p95: q(0.95),
    max: gaps[gaps.length - 1] ?? 0,
    over25ms: slow.length,
    veils: rows.reduce((n, r) => n + r.veils, 0),
    shotSwaps: rows.reduce((n, r) => n + r.shotSwaps, 0),
    slow: slow.slice(0, 80),
  };
}

window.addEventListener(
  "keydown",
  (e) => {
    if (e.key === "F9") {
      e.preventDefault();
      e.stopPropagation();
      if (state.on) stop();
      else start();
    }
  },
  true,
);

(window as unknown as { __perf: unknown }).__perf = { start, stop, summary, rows: () => state.rows, get on() { return state.on; } };
