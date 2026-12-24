import { useEffect, useRef, type CSSProperties } from "react";
import { Link2, Plus, Volume2, VolumeX, X } from "lucide-react";
import Icon from "./Icon";
import { useAppDrop } from "./Strips";
import { MicArt } from "./mics";
import type { Mix, MixState, Source } from "./model";
import { clamp, setVar, useHand, useSpring } from "./motion";
import { AppIcons, addSend, moveSource, muteSource, setSend, takeOut, tint, useLevel, useReorder, useWheel } from "./parts";

// every source in every mix at once. a full box is how loud it is there, an empty one puts it in
export default function Overview({ state, mix, onSource, onAdd, onAddMic }: { state: MixState; mix?: Mix; onSource(id: string): void; onAdd(): void; onAddMic(): void }) {
  const { order, handle, dragging, row } = useReorder(state.sources.map((s) => s.id), (id, _, next) => void moveSource(state.sources, id, next));
  const list = order.map((id) => state.sources.find((s) => s.id === id)).filter((s) => !!s);
  const box = useRef<HTMLDivElement>(null);
  // more mixes than fit, the picked one is brought into view
  useEffect(() => {
    const el = box.current;
    const at = el?.querySelector<HTMLElement>('.mx-ovh[data-on="true"]');
    if (el && at && el.scrollWidth > el.clientWidth) el.scrollTo({ left: at.offsetLeft - 250, behavior: "smooth" });
  }, [mix?.id]);
  return (
    <div className="mx-ov" ref={box} style={{ "--cols": state.mixes.length } as CSSProperties}>
      <div className="mx-ovc" />
      {state.mixes.map((m) => (
        <div key={m.id} className="mx-ovh" style={tint(m.color)} data-on={m.id === mix?.id} data-off={m.muted}>
          <Icon name={m.icon} size={14} />
          <span>{m.name}</span>
          {m.muted ? <VolumeX aria-label="muted" /> : null}
        </div>
      ))}
      {list.map((s) => (
        <Row key={s.id} source={s} mixes={state.mixes} current={mix?.id} open={() => onSource(s.id)} rowRef={row(s.id)} grip={handle(s.id)} dragging={dragging === s.id} />
      ))}
      <div className="mx-ovadd">
        <button className="mx-add" onClick={onAdd}>
          <Plus /> New source
        </button>
        <button className="mx-add" onClick={onAddMic}>
          <Plus /> Add a mic
        </button>
      </div>
    </div>
  );
}

function Row({ source: s, mixes, current, open, rowRef, grip, dragging }: { source: Source; mixes: Mix[]; current?: string; open(): void; rowRef(node: HTMLElement | null): void; grip: object; dragging: boolean }) {
  const { over, drop } = useAppDrop(s);
  return (
    <>
      <div className="mx-ovs" ref={rowRef} style={tint(s.color)} data-source={s.id} data-off={s.muted} data-dragging={dragging} data-over={over} {...grip} {...drop}>
        <button className="mx-ovn" data-tip="Settings and effects" onClick={open}>
          <span className="mx-tile">{s.kind === "mic" ? <MicArt look={s.mic} /> : <Icon name={s.icon} size={15} />}</span>
          <span className="mx-tx">
            <b>{s.name}</b>
          </span>
          <AppIcons paths={s.apps} size={18} max={3} />
        </button>
        <button className="mx-ib" aria-pressed={s.muted} aria-label={(s.muted ? "Unmute " : "Mute ") + s.name} data-tip={s.muted ? "Turn it back on" : "Mute, everywhere"} onClick={() => void muteSource(s, !s.muted)}>
          {s.muted ? <VolumeX /> : <Volume2 />}
        </button>
      </div>
      {mixes.map((m) => (
        <Cell key={m.id} source={s} mix={m} current={m.id === current} />
      ))}
    </>
  );
}

function Cell({ source: s, mix: m, current }: { source: Source; mix: Mix; current: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const number = useRef<HTMLSpanElement>(null);
  const send = s.sends[m.id];
  const on = !!send && !send.muted;
  const level = useLevel(send?.level ?? 0, (v) => void setSend(s, m.id, { level: v }));
  const put = () => void addSend(s, m.id);
  const out = () => void takeOut(s, m.id);
  const hand = useHand({ dir: "x", size: () => box.current!.offsetWidth, get: () => level.value, set: (v) => on && level.set(v), click: () => on || put() });
  useWheel(box, level.wheel, on);
  useSpring({ v: on ? level.value : 0 }, (p) => {
    if (box.current) setVar(box.current, "--n", p.v);
    if (number.current) number.current.textContent = String(Math.round(clamp(p.v) * 100));
  });
  const pos = Math.round(level.value * 100);
  return (
    <div
      className="mx-cell"
      ref={box}
      style={tint(s.color)}
      data-on={on}
      data-current={current}
      data-off={m.muted || s.muted}
      data-tip={on ? undefined : `Put ${s.name} in ${m.name}`}
      role={on ? "slider" : "button"}
      tabIndex={0}
      aria-label={`${s.name} in ${m.name}`}
      {...(on ? { "aria-valuenow": pos, "aria-valuemin": 0, "aria-valuemax": 100 } : {})}
      onPointerDown={hand}
      onContextMenu={(e) => (e.preventDefault(), on ? out() : put())}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (!on) return void ((e.key === "Enter" || e.key === " ") && (e.preventDefault(), put()));
        if (e.key === "Delete" || e.key === "Backspace") return e.preventDefault(), out();
        const by = { ArrowRight: 0.02, ArrowUp: 0.02, ArrowLeft: -0.02, ArrowDown: -0.02 }[e.key];
        if (by) e.preventDefault(), level.set(level.value + by);
      }}
    >
      {on ? (
        <>
          <button className="mx-ib mx-cx" tabIndex={-1} aria-label={`Remove ${s.name} from ${m.name}`} data-tip={"Remove from " + m.name} onClick={out}>
            <u>
              <Icon name={s.kind === "mic" ? "mic" : s.icon} size={15} />
            </u>
            <u>
              <X />
            </u>
          </button>
          {s.link.length > 1 && s.link.includes(m.id) ? <Link2 aria-label="Moves together with other mixes" /> : null}
          <span ref={number} />
        </>
      ) : (
        <Plus />
      )}
    </div>
  );
}
