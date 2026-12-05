// a card paints its thumbnail's average colour until the image is decoded, so a fast scroll and the
// launch (thumbnail paths land after the reveal) show tinted blocks instead of a loading gif. colours
// come from images the grid decoded and from an idle pass over every thumbnail on disk without one
// (8x5 resize), kept in main (main/thumb-colors.js) and handed out once at launch
const colors = new Map<string, string>();
const learning = new Set<string>();
let unsent: Record<string, string> = {};
let sendTimer = 0;
let loaded: Promise<void> | null = null;

// dev: __placeholders() hides every thumbnail so the colours show, __placeholders(false) brings them back
if (import.meta.env.DEV) {
  (window as unknown as Record<string, unknown>).__placeholders = (on = true) => {
    document.body.classList.toggle("ph-preview", Boolean(on));
    return `${colors.size} clips have a colour`;
  };
}

export function thumbColor(name: string): string | undefined {
  return colors.get(name);
}

function paintCard(name: string, hex: string): void {
  document.querySelector<HTMLElement>(`.clip-item[data-original-name="${CSS.escape(name)}"]`)?.style.setProperty("--ph", hex);
}

/** once per session. cards mounted before the answer get their colour set here, later ones read it on mount */
export function loadThumbColors(): Promise<void> {
  if (loaded) return loaded;
  // the export harness's mock clips api has no colours
  loaded = (window.clips.getThumbColors?.() ?? Promise.resolve({}))
    .then((all) => {
      for (const [name, hex] of Object.entries(all || {})) if (!colors.has(name)) colors.set(name, hex);
      document.querySelectorAll<HTMLElement>(".clip-item[data-original-name]").forEach((el) => {
        const hex = colors.get(el.dataset.originalName ?? "");
        if (hex) el.style.setProperty("--ph", hex);
      });
    })
    .catch(() => undefined);
  return loaded;
}

async function measure(img: HTMLImageElement): Promise<string | null> {
  const w = 8;
  const h = 5;
  const bmp = await createImageBitmap(img, { resizeWidth: w, resizeHeight: h, resizeQuality: "medium" });
  const ctx = new OffscreenCanvas(w, h).getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  const d = ctx.getImageData(0, 0, w, h).data;
  let r = 0;
  let g = 0;
  let b = 0;
  for (let i = 0; i < d.length; i += 4) {
    r += d[i];
    g += d[i + 1];
    b += d[i + 2];
  }
  const n = d.length / 4;
  const hex = (v: number) => Math.round(v / n).toString(16).padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

function remember(name: string, hex: string): void {
  colors.set(name, hex);
  paintCard(name, hex);
  unsent[name] = hex;
  if (!sendTimer) {
    sendTimer = window.setTimeout(() => {
      sendTimer = 0;
      const batch = unsent;
      unsent = {};
      window.clips.setThumbColors?.(batch);
    }, 3000);
  }
}

/** the thumbnail was regenerated (trim), its next load measures again */
export function forgetThumbColor(name: string): void {
  colors.delete(name);
}

/** call from the thumbnail's load event; no-op once the clip has a colour */
export function learnThumbColor(name: string, img: HTMLImageElement): void {
  // the fallback image is not the clip
  if (colors.has(name) || learning.has(name) || !img.src.includes("thumbnail-cache")) return;
  learning.add(name);
  window.requestIdleCallback(() => {
    measure(img)
      .then((hex) => hex && remember(name, hex))
      .catch(() => undefined)
      .finally(() => learning.delete(name));
  }, { timeout: 4000 });
}

// background pass: thumbnails on disk without a colour, two at a time with a gap between. not
// requestIdleCallback: a page that's never fully idle only ran it on its timeout, with no time left,
// and the pass stalled. the decode is off the main thread (img.decode), the 8x5 average is tiny
const queue = new Map<string, string>();
let draining = false;
const PAIR_GAP_MS = 30;
const SCROLL_WAIT_MS = 250;

async function measurePath(name: string, path: string): Promise<void> {
  if (colors.has(name) || learning.has(name)) return;
  learning.add(name);
  try {
    const img = new Image();
    img.src = `file://${path}`;
    await img.decode();
    const hex = await measure(img);
    if (hex) remember(name, hex);
  } catch {
    /* missing or unreadable thumbnail, the card shows the neutral block */
  } finally {
    learning.delete(name);
  }
}

function drain(): void {
  if (draining) return;
  draining = true;
  const step = async () => {
    // a scroll keeps the frame budget, the pass waits for it to stop
    if (document.querySelector(".clip-scroll.is-scrolling")) {
      window.setTimeout(step, SCROLL_WAIT_MS);
      return;
    }
    const it = queue.entries();
    const pair = [it.next().value, it.next().value].filter((e): e is [string, string] => Boolean(e));
    for (const [name] of pair) queue.delete(name);
    await Promise.all(pair.map(([name, path]) => measurePath(name, path)));
    if (queue.size) window.setTimeout(step, PAIR_GAP_MS);
    else draining = false;
  };
  window.setTimeout(step, PAIR_GAP_MS);
}

/** queue every clip that has a thumbnail but no colour yet */
export function fillThumbColors(paths: Map<string, string | null>): void {
  void loadThumbColors().then(() => {
    for (const [name, path] of paths) if (path && !colors.has(name)) queue.set(name, path);
    if (queue.size) drain();
  });
}
