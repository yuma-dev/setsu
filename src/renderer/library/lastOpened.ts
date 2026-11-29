// the card the player closed on: scrolled back to when off screen (prev/next can leave the grid far
// behind), always highlighted. a card in a windowed row only mounts once scrolled to, so the
// highlight waits for it

// a card mounting later than this after the close is a plain scroll past, not the reveal
const MOUNT_WINDOW_MS = 1000;

let pending: { name: string; until: number } | null = null;
let revealer: ((name: string) => void) | null = null;

/** ClipGrid's scroll-to-card, null while the library isn't mounted. */
export function setClipRevealer(fn: (name: string) => void): () => void {
  revealer = fn;
  return () => {
    if (revealer === fn) revealer = null;
  };
}

export function revealClip(name: string): void {
  document.querySelectorAll(".clip-item.last-opened").forEach((el) => el.classList.remove("last-opened"));
  pending = { name, until: performance.now() + MOUNT_WINDOW_MS };
  revealer?.(name);
  const card = document.querySelector<HTMLElement>(`.clip-item[data-original-name="${CSS.escape(name)}"]`);
  if (card) flash(card);
}

/** ClipCard mount: the card the reveal scrolled to gets its highlight here. */
export function takeHighlight(el: HTMLElement, name: string): void {
  if (pending?.name !== name) return;
  if (performance.now() < pending.until) flash(el);
  pending = null;
}

function flash(el: HTMLElement): void {
  pending = null;
  el.classList.remove("last-opened");
  // restart the fade when the same card is closed on twice in a row
  void el.offsetWidth;
  el.classList.add("last-opened");
  const done = (e: AnimationEvent) => {
    if (e.animationName !== "last-opened-fade") return;
    el.classList.remove("last-opened");
    el.removeEventListener("animationend", done);
  };
  el.addEventListener("animationend", done);
}
