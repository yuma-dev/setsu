import { useState, type CSSProperties, type ReactNode } from "react";
import { Dialog } from "@base-ui/react/dialog";

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  children: ReactNode;
  /** Max panel width in px (clamped to viewport). */
  width?: number;
}

// where the last press landed: a modal opening right after one grows out of it (the menu item or
// button that opened it), one opened from the keyboard rises from the middle like before
let lastPress = { x: 0, y: 0, t: -Infinity };
let pressWatch = false;
function watchPresses(): void {
  if (pressWatch) return;
  pressWatch = true;
  window.addEventListener(
    "pointerdown",
    (e) => {
      lastPress = { x: e.clientX, y: e.clientY, t: performance.now() };
    },
    { capture: true, passive: true },
  );
}
const PRESS_WINDOW_MS = 800;
// installed at import, the press that opens the very first modal has to be seen too
watchPresses();

/** transform-origin pointing at the press, relative to a panel centered in the window */
export function originFromPress(): string | null {
  watchPresses();
  if (performance.now() - lastPress.t > PRESS_WINDOW_MS) return null;
  const dx = Math.round(lastPress.x - window.innerWidth / 2);
  const dy = Math.round(lastPress.y - window.innerHeight / 2);
  return `calc(50% + ${dx}px) calc(50% + ${dy}px)`;
}

/** base-ui dialog (focus trap, escape, outside press, aria) with the app's look; the enter and exit
 * are css transitions on data-starting-style / data-ending-style, base-ui waits for them */
export default function Modal({ open, onClose, title, children, width = 460 }: ModalProps) {
  // read once per open, a later press inside the modal must not move where it shrinks back to
  const [origin, setOrigin] = useState<string | null>(null);
  const [wasOpen, setWasOpen] = useState(false);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setOrigin(originFromPress());
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="modal-backdrop" />
        <Dialog.Viewport className="modal-viewport">
          <Dialog.Popup
            className={`modal-panel${origin ? " from-press" : ""}`}
            style={{ width: `min(${width}px, 94vw)`, ...(origin ? ({ "--press-origin": origin } as CSSProperties) : null) }}
          >
            {title ? <Dialog.Title render={<header className="modal-header" />}>{title}</Dialog.Title> : null}
            <div className="modal-body">{children}</div>
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** for the share-style modals that render their own backdrop: class and style for the panel. call it
 * before any early return, it notes the press when `open` turns true */
export function usePressOrigin(open: boolean): { className: string; style: { transformOrigin?: string } } {
  const [state, setState] = useState<{ open: boolean; origin: string | null }>({ open: false, origin: null });
  if (open !== state.open) setState({ open, origin: open ? originFromPress() : state.origin });
  return state.origin ? { className: " grow-in", style: { transformOrigin: state.origin } } : { className: "", style: {} };
}
