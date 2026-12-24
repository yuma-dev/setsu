import { useEffect, useRef, type RefObject } from "react";
import { clamp } from "./motion";

// what a button without words does, for everything with data-tip on the page. the one of windows takes
// a second, does not wrap and sits under the pointer
export default function Tips({ root }: { root: RefObject<HTMLElement | null> }) {
  const tip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const page = root.current;
    const box = tip.current;
    if (!page || !box) return;
    let timer = 0;
    let over: Element | null = null;
    const hide = () => {
      clearTimeout(timer);
      box.dataset.on = "false";
    };
    const enter = (e: PointerEvent) => {
      const el = (e.target as Element).closest?.<HTMLElement>("[data-tip]") ?? null;
      if (el === over) return;
      over = el;
      hide();
      if (!el?.dataset.tip) return;
      timer = window.setTimeout(() => {
        if (!el.isConnected || !el.dataset.tip) return;
        box.textContent = el.dataset.tip;
        const [at, all] = [el.getBoundingClientRect(), page.getBoundingClientRect()];
        const below = at.bottom + 7 + box.offsetHeight < all.bottom;
        box.style.left = clamp(at.left - all.left + at.width / 2 - box.offsetWidth / 2, 8, all.width - box.offsetWidth - 8) + "px";
        box.style.top = (below ? at.bottom + 7 : at.top - 7 - box.offsetHeight) - all.top + "px";
        box.dataset.on = "true";
      }, 450);
    };
    const gone = () => ((over = null), hide());
    page.addEventListener("pointerover", enter);
    page.addEventListener("pointerleave", gone);
    page.addEventListener("pointerdown", hide, true);
    return () => {
      hide();
      page.removeEventListener("pointerover", enter);
      page.removeEventListener("pointerleave", gone);
      page.removeEventListener("pointerdown", hide, true);
    };
  }, [root]);
  return <div className="mx-tip" ref={tip} role="tooltip" data-on="false" />;
}
