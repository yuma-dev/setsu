import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Check, Pipette, Trash2 } from "lucide-react";
import Icon, { PICKABLE } from "./Icon";
import { PALETTE } from "./model";
import { inert } from "./motion";
import { MicArt } from "./mics";
import { useThrottle } from "./parts";

// the small things the mix menu and the source page share

export function Switch({ on, onChange, children }: { on: boolean; onChange(on: boolean): void; children: ReactNode }) {
  return (
    <button className="mx-tg" role="switch" aria-checked={on} onClick={() => onChange(!on)}>
      <span>{children}</span>
      <i className="mx-sw" />
    </button>
  );
}

/** goes out on blur or enter, a half typed name is never a windows device name */
export function NameInput({ value, fresh, onName }: { value: string; fresh?: boolean; onName(name: string): void }) {
  const [name, setName] = useState(value);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => setName(value), [value]);
  useEffect(() => {
    if (!fresh) return;
    // the page it is on is still hidden in the first frames, nothing in there takes the focus yet
    const timer = window.setTimeout(() => (input.current?.focus({ preventScroll: true }), input.current?.select()), 90);
    return () => clearTimeout(timer);
  }, [fresh]);
  return (
    <input
      ref={input}
      className="mx-name"
      value={name}
      maxLength={40}
      aria-label="Name"
      onChange={(e) => setName(e.target.value)}
      onBlur={() => (name.trim() && name.trim() !== value ? onName(name.trim()) : setName(value))}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") e.stopPropagation(), setName(value), requestAnimationFrame(() => input.current?.blur());
      }}
    />
  );
}

/** opens and shuts by its height */
export function Fold({ open, children }: { open: boolean; children: ReactNode }) {
  return (
    <div className="mx-fold" data-shut={!open} {...inert(!open)}>
      <div>{children}</div>
    </div>
  );
}

export function LookPick({ icon, color, picture, onIcon, onColor, onPicture }: {
  icon: string; color: string;
  /** a mic look, then there is no icon to pick */
  picture?: string;
  onIcon(icon: string): void; onColor(color: string): void; onPicture?(): void;
}) {
  const send = useThrottle(onColor, 150);
  const own = !PALETTE.includes(color);
  return (
    <div className="mx-look">
      <div role="radiogroup" aria-label="Colour">
        {PALETTE.map((c) => (
          <button key={c} role="radio" aria-checked={color === c} aria-label={c} style={{ "--c": c } as CSSProperties} onClick={() => onColor(c)}>
            <i />
          </button>
        ))}
        <label aria-label="Any colour" data-tip="Any colour" data-on={own} style={{ "--c": own ? color : "transparent" } as CSSProperties}>
          <i>
            <Pipette />
          </i>
          <input type="color" value={color} onChange={(e) => send(e.target.value)} />
        </label>
      </div>
      {onPicture ? (
        <button className="mx-pic" onClick={onPicture}>
          <MicArt look={picture ?? "headset"} />
          <span>
            {picture ? "Change the picture" : "Use a picture"}
            <small>Yours is probably in there</small>
          </span>
        </button>
      ) : null}
      {picture && onPicture && !icon ? null : (
        <div role="radiogroup" aria-label="Icon">
          {PICKABLE.map((key) => (
            <button key={key} role="radio" aria-checked={icon === key} aria-label={key} onClick={() => onIcon(key)}>
              <Icon name={key} size={15} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** the second click does it, and only for a moment */
export function Delete({ label, hint, run }: { label: string; hint: string; run(): Promise<unknown> }) {
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!sure || busy) return;
    const timer = window.setTimeout(() => setSure(false), 6000);
    return () => clearTimeout(timer);
  }, [sure, busy]);
  return (
    <>
      <button className="mx-del" data-sure={sure} disabled={busy} onClick={() => (sure ? (setBusy(true), void run().catch(() => (setBusy(false), setSure(false)))) : setSure(true))}>
        <Trash2 /> {busy ? "One moment" : sure ? "Really? Click again" : label}
      </button>
      {sure ? <p className="mx-note">{hint}</p> : null}
    </>
  );
}

export const Tick = ({ on }: { on: boolean }) => (
  <span className="mx-ck" data-on={on}>
    <Check />
  </span>
);
