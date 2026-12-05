// a card paints its thumbnail's average colour until the image is decoded, so a fast scroll shows
// tinted blocks instead of black holes. colours are learned from images the grid already decoded
// (8x5 resize, idle time), kept in main (main/thumb-colors.js) and handed out once at launch
const colors = new Map<string, string>();
const learning = new Set<string>();
let unsent: Record<string, string> = {};
let sendTimer = 0;
let loadStarted = false;

export function thumbColor(name: string): string | undefined {
  return colors.get(name);
}

/** once per session. cards mounted before the answer get their colour set here, later ones read it on mount */
export function loadThumbColors(): void {
  if (loadStarted) return;
  loadStarted = true;
  // the export harness's mock clips api has no colours
  window.clips
    .getThumbColors?.()
    ?.then((all) => {
      for (const [name, hex] of Object.entries(all || {})) if (!colors.has(name)) colors.set(name, hex);
      document.querySelectorAll<HTMLElement>(".clip-item[data-original-name]").forEach((el) => {
        const hex = colors.get(el.dataset.originalName ?? "");
        if (hex) el.style.setProperty("--ph", hex);
      });
    })
    .catch(() => undefined);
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

/** the thumbnail was regenerated (trim), its next load measures again */
export function forgetThumbColor(name: string): void {
  colors.delete(name);
}

/** call from the thumbnail's load event; no-op once the clip has a colour */
export function learnThumbColor(name: string, img: HTMLImageElement): void {
  // the shimmer and the fallback image are not the clip
  if (colors.has(name) || learning.has(name) || !img.src.includes("thumbnail-cache")) return;
  learning.add(name);
  window.requestIdleCallback(() => {
    measure(img)
      .then((hex) => {
        if (!hex) return;
        colors.set(name, hex);
        unsent[name] = hex;
        if (!sendTimer) {
          sendTimer = window.setTimeout(() => {
            sendTimer = 0;
            const batch = unsent;
            unsent = {};
            window.clips.setThumbColors?.(batch);
          }, 3000);
        }
      })
      .catch(() => undefined)
      .finally(() => learning.delete(name));
  }, { timeout: 4000 });
}
