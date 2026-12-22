import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Plus, VolumeX, X } from "lucide-react";
import Icon from "./Icon";
import { micArt } from "./mics";
import type { Mix, MixState, Source } from "./model";
import { AppIcon, Tile, setSend, tint, useThrottle } from "./parts";

// rows are sources, columns are mixes. a click on an empty box sends the source there, a filled box
// shows how loud: drag across it or scroll on it, right-click or its x takes the source out again.
// hovering dims what is outside the hovered row and column so the lane is easy to follow
export default function Routing({ state, onMix, onMic, onAddMix, onAddSource }: {
  state: MixState;
  onMix(m: Mix): void;
  onMic(s: Source): void;
  onAddMix(): void;
  onAddSource(): void;
}) {
  const [hover, setHover] = useState<{ row: string; col: string } | null>(null);
  return (
    <div
      className="sm-routing"
      data-hover={!!hover}
      style={{ "--cols": state.mixes.length } as CSSProperties}
      onPointerLeave={() => setHover(null)}
    >
      <div className="sm-rt-corner" />
      {state.mixes.map((m) => (
        <button
          key={m.id}
          className="sm-rt-mix"
          data-lit={hover?.col === m.id}
          data-muted={m.muted}
          style={tint(m.color)}
          onClick={() => onMix(m)}
          title={"Open " + m.name + " in the mixer"}
        >
          <span className="sm-card-tile">
            <Icon name={m.icon} />
          </span>
          <span className="sm-card-name">{m.name}</span>
          {m.muted ? <VolumeX className="sm-badge sm-badge-mute" aria-label="muted" /> : null}
        </button>
      ))}
      <button className="sm-rt-new sm-rt-newmix" onClick={onAddMix} title="New mix">
        <Plus />
      </button>
      {state.sources.map((s) => (
        <Row key={s.id} source={s} mixes={state.mixes} hover={hover} setHover={setHover} onMic={onMic} />
      ))}
      <button className="sm-rt-new sm-rt-newsource" onClick={onAddSource}>
        <Plus /> New source
      </button>
    </div>
  );
}

function Row({ source: s, mixes, hover, setHover, onMic }: {
  source: Source; mixes: Mix[];
  hover: { row: string; col: string } | null;
  setHover(h: { row: string; col: string } | null): void;
  onMic(s: Source): void;
}) {
  const sent = mixes.filter((m) => s.sends[m.id] && !s.sends[m.id].muted).length;
  return (
    <>
      <div className="sm-rt-source" data-lit={hover?.row === s.id} style={tint(s.color)}>
        {s.kind === "mic" ? (
          <button className="sm-micart sm-micart-sm" onClick={() => onMic(s)} aria-label={s.name + " settings"}>
            <img src={micArt(s.mic)} alt="" />
          </button>
        ) : (
          <Tile icon={s.icon} color={s.color} size={30} />
        )}
        <div className="sm-titles">
          <strong>{s.name}</strong>
          {s.apps.length ? (
            <span className="sm-rt-apps">
              {s.apps.slice(0, 4).map((p) => (
                <AppIcon key={p} path={p} size={14} />
              ))}
              {s.apps.length > 4 ? <small>+{s.apps.length - 4}</small> : null}
            </span>
          ) : (
            <small>{sent ? `in ${sent} of ${mixes.length}` : "not in any mix"}</small>
          )}
        </div>
      </div>
      {mixes.map((m) => (
        <Cell
          key={m.id}
          source={s}
          mix={m}
          lit={!hover || hover.row === s.id || hover.col === m.id}
          onHover={() => setHover({ row: s.id, col: m.id })}
        />
      ))}
      <div className="sm-rt-pad" />
    </>
  );
}

function Cell({ source: s, mix: m, lit, onHover }: { source: Source; mix: Mix; lit: boolean; onHover(): void }) {
  const send = s.sends[m.id];
  const engineOn = !!send && !send.muted;
  // what the click asked for, until the engine's model says the same
  const [want, setWant] = useState<boolean>();
  const on = want ?? engineOn;
  useEffect(() => setWant(undefined), [engineOn]);

  const [drag, setDrag] = useState<number>();
  const press = useRef<{ x: number; moved: boolean } | null>(null);
  const push = useThrottle((v: number) => void setSend(s, m.id, { level: v }));
  const box = useRef<HTMLDivElement>(null);
  const at = (x: number) => {
    const r = box.current!.getBoundingClientRect();
    return Math.max(0, Math.min(1, (x - r.left) / r.width));
  };
  const level = drag ?? send?.level ?? 0;
  const pct = Math.round(level * 100);

  const add = () => {
    setWant(true);
    // a send left at 0 would look empty right after the click
    void setSend(s, m.id, (send?.level ?? 0) < 0.02 ? { muted: false, level: 1 } : { muted: false });
  };
  const remove = () => {
    setWant(false);
    void setSend(s, m.id, { muted: true });
  };

  // react's wheel listener is passive, preventDefault needs a native one
  useEffect(() => {
    const el = box.current;
    if (!el || !on) return;
    const wheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      const v = Math.max(0, Math.min(1, (Number(el.dataset.level) || 0) - Math.sign(e.deltaY) * 0.02));
      el.dataset.level = String(v);
      setDrag(v);
      push(v);
      window.clearTimeout(Number(el.dataset.timer));
      el.dataset.timer = String(window.setTimeout(() => setDrag(undefined), 400));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [on, push]);

  return (
    <div
      ref={box}
      className="sm-cell"
      role={on ? "slider" : "button"}
      tabIndex={0}
      data-on={on}
      data-lit={lit}
      data-drag={drag !== undefined}
      data-mix-muted={m.muted}
      data-level={level}
      style={{ ...tint(s.color), "--fill": pct + "%" } as CSSProperties}
      aria-label={`${s.name} in ${m.name}`}
      aria-valuenow={on ? pct : undefined}
      aria-valuemin={on ? 0 : undefined}
      aria-valuemax={on ? 100 : undefined}
      title={on ? `${s.name} in ${m.name}, ${pct}%. Drag or scroll to change, right-click to take it out` : `Send ${s.name} to ${m.name}`}
      onPointerEnter={onHover}
      onPointerDown={(e) => {
        if (!on || e.button !== 0 || (e.target as Element).closest(".sm-cell-x")) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        press.current = { x: e.clientX, moved: false };
      }}
      onPointerMove={(e) => {
        const p = press.current;
        if (!p) return;
        // a plain click never moves the level, only a drag does
        if (!p.moved && Math.abs(e.clientX - p.x) < 4) return;
        p.moved = true;
        const v = at(e.clientX);
        setDrag(v);
        push(v);
      }}
      onPointerUp={() => {
        press.current = null;
        window.setTimeout(() => setDrag(undefined), 300);
      }}
      onClick={() => {
        if (!on) add();
      }}
      onDoubleClick={() => on && void setSend(s, m.id, { level: 1 })}
      onContextMenu={(e) => {
        e.preventDefault();
        if (on) remove();
        else add();
      }}
      onKeyDown={(e) => {
        if (!on && (e.key === "Enter" || e.key === " ")) return e.preventDefault(), add();
        if (!on) return;
        if (e.key === "Delete" || e.key === "Backspace") return e.preventDefault(), remove();
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        void setSend(s, m.id, { level: Math.max(0, Math.min(1, level + (e.key === "ArrowRight" ? 0.05 : -0.05))) });
      }}
    >
      {on ? (
        <>
          <span className="sm-cell-fill" />
          <Icon name={s.kind === "mic" ? "mic" : s.icon} size={15} className="sm-cell-icon" />
          <span className="sm-cell-value">{pct}</span>
          <button className="sm-cell-x" aria-label={`Take ${s.name} out of ${m.name}`} title="Take out" onClick={remove}>
            <X />
          </button>
        </>
      ) : (
        <span className="sm-cell-add">
          <Plus /> Add
        </span>
      )}
    </div>
  );
}
