import { useEffect, useRef, useState } from "react";
import { Check, Pipette } from "lucide-react";
import Icon, { PICKABLE } from "./Icon";
import { PALETTE, type MicLook } from "./model";
import { MIC_LOOKS, micArt } from "./mics";

export interface LookValue {
  name: string;
  icon: string;
  color: string;
}

// name, icon and colour for a source or mix, or name, mic look and colour for a mic. every change
// goes out at once, the name on blur or enter so a half typed name is never a windows device name
export default function LookEditor({
  value,
  mic,
  note,
  onName,
  onIcon,
  onColor,
  autoFocus,
}: {
  value: LookValue;
  mic?: MicLook;
  note?: string;
  onName(name: string): void;
  onIcon(icon: string): void;
  onColor(color: string): void;
  autoFocus?: boolean;
}) {
  const [name, setName] = useState(value.name);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => setName(value.name), [value.name]);
  useEffect(() => {
    if (autoFocus) input.current?.select();
  }, [autoFocus]);
  const commit = () => {
    const next = name.trim();
    if (next && next !== value.name) onName(next);
    else setName(value.name);
  };
  const custom = !PALETTE.includes(value.color);
  return (
    <div className="sm-look">
      <input
        ref={input}
        className="sm-name"
        value={name}
        maxLength={40}
        aria-label="Name"
        onChange={(e) => setName(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
          if (e.key === "Escape") setName(value.name);
        }}
      />
      {note ? <p className="sm-hint">{note}</p> : null}
      {mic ? (
        <div className="sm-mics" role="radiogroup" aria-label="Look">
          {MIC_LOOKS.map(([key, label]) => (
            <button key={key} role="radio" aria-checked={mic === key} onClick={() => onIcon("mic-" + key)}>
              <img src={micArt(key)} alt="" />
              {label}
            </button>
          ))}
        </div>
      ) : (
        <div className="sm-icons" role="radiogroup" aria-label="Icon">
          {PICKABLE.map((key) => (
            <button key={key} role="radio" aria-checked={value.icon === key} aria-label={key} onClick={() => onIcon(key)}>
              <Icon name={key} />
            </button>
          ))}
        </div>
      )}
      <div className="sm-colors" role="radiogroup" aria-label="Colour">
        {PALETTE.map((c) => (
          <button key={c} role="radio" aria-checked={value.color === c} aria-label={c} style={{ background: c }} onClick={() => onColor(c)}>
            {value.color === c ? <Check /> : null}
          </button>
        ))}
        <label className="sm-custom" aria-checked={custom} title="Any colour" style={custom ? { background: value.color } : undefined}>
          <Pipette />
          <input type="color" value={value.color} onChange={(e) => onColor(e.target.value)} />
        </label>
      </div>
    </div>
  );
}
