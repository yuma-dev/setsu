import { useEffect, useLayoutEffect, useRef, useState, type DragEvent } from "react";
import { Link2, Plus, Settings2, Volume2, VolumeX, X } from "lucide-react";
import Icon from "./Icon";
import SourcePage from "./SourcePage";
import { MicArt } from "./mics";
import { appName, deviceName, type Mix, type MixState, type Source } from "./model";
import { clamp, inert, useHand, useSize, useSpring } from "./motion";
import { APP_DRAG, AppIcon, addSend, moveSource, muteSource, playApp, setSend, setSource, takeOut, tint, useLevel, useReorder, useWheel } from "./parts";
import type { Notice } from "./Backup";

// strips take the room there is, the list of what is not in the mix stays on the right. with a source
// open they fold up to one row and its page has the space under them
const FOLD = 78;
const SIDE = 190;
const GAP = 10;
const CHIP = 42;

export const subtitle = (s: Source) =>
  s.kind === "mic" ? deviceName(s.device)[0].replace(/^Elgato /, "") : s.isDefault ? "everything else" : s.apps.length ? s.apps.map(appName).join(", ") : "No apps yet";

/** an app dragged from the sidebar onto a source */
export const useAppDrop = (source: Source) => {
  const [over, setOver] = useState(false);
  if (source.kind === "mic") return { over: false, drop: {} };
  return {
    over,
    drop: {
      onDragOver: (e: DragEvent) => {
        if (!e.dataTransfer.types.includes(APP_DRAG)) return;
        e.preventDefault();
        setOver(true);
      },
      onDragLeave: (e: DragEvent) => e.currentTarget.contains(e.relatedTarget as Node) || setOver(false),
      onDrop: (e: DragEvent) => {
        setOver(false);
        const path = e.dataTransfer.getData(APP_DRAG);
        if (!path) return;
        e.preventDefault();
        void playApp(path, source.id);
      },
    },
  };
};

export default function Strips({ state, mix, open, fresh, setOpen, onAdd, onAddMic, notice }: {
  state: MixState; mix: Mix;
  /** the source whose page is open */
  open: string | null; fresh: boolean;
  setOpen(id: string | null): void; onAdd(): void; onAddMic(): void; notice(n: Notice): void;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const { w: W, h: H } = useSize(stage);
  const { h: inner } = useSize(scroll);
  const isIn = (s: Source) => !!s.sends[mix.id] && !s.sends[mix.id].muted;
  const inside = state.sources.filter(isIn);
  const { order, handle, dragging, row } = useReorder(inside.map((s) => s.id), (id, _, next) => void moveSource(state.sources, id, next), true);
  const away = state.sources.filter((s) => !isIn(s));

  const wide = clamp(Math.floor((W - SIDE) / Math.max(1, inside.length)) - GAP, 124, 236);
  const full = inside.length * (wide + GAP);
  // what rounding leaves over goes to the list, it ends where the row on top ends
  const spare = W - SIDE - full;
  const edge = Math.max(0, spare < 0 || spare < inside.length ? W - SIDE : full);
  const over = spare < 0;
  const fold = !!open;
  const tall = fold ? FOLD : inner;

  // the list, then the two buttons share what is left
  const need = away.length ? 34 + away.length * CHIP + 6 : 0;
  const mic = H < 420 ? 64 : 98;
  const list = Math.min(need, Math.max(0, H - mic - 2 * GAP - 64));
  const under = list ? list + GAP : 0;
  const step = away.length > 3 ? (SIDE - 16 - 38) / (away.length - 1) : CHIP;

  // only what comes later slides in, the first picture just stands there
  const settled = useRef(false);
  useLayoutEffect(() => {
    if (W) settled.current = true;
  });

  const side = useRef<HTMLDivElement>(null);
  useSpring(W ? { left: edge } : null, (v) => side.current && (side.current.style.transform = `translateX(${v.left}px)`));
  const wheel = (e: React.WheelEvent) => {
    const el = scroll.current!;
    if (!e.deltaX && el.scrollWidth > el.clientWidth) el.scrollLeft += e.deltaY;
  };
  return (
    <div className="mx-stage" ref={stage} data-narrow={W < 1000}>
      <div className="mx-scroll" ref={scroll} onWheel={wheel} role="group" aria-label={"Sources in " + mix.name}>
        <div className="mx-row" style={{ width: over ? full + SIDE : "100%" }}>
          {W ? state.sources.map((s) => {
            const on = isIn(s);
            const at = on ? order.indexOf(s.id) : away.indexOf(s);
            // out of the mix it goes back into its place in the list, and comes from there
            const spot = { left: edge + (scroll.current?.scrollLeft ?? 0) + 8 + (fold ? at * step : 0), top: fold ? 32 : 34 + at * CHIP, wide: fold ? 38 : SIDE - 16, high: 38, o: 0, d: fold ? 1 : 0 };
            return (
              <Strip
                key={s.id} source={s} mix={mix} on={on} fold={fold} open={open === s.id}
                place={on ? { left: at * (wide + GAP), top: 0, wide, high: tall, o: 1, d: fold ? 1 : 0 } : spot}
                late={settled.current} rowRef={row(s.id)} grip={handle(s.id)} dragging={dragging === s.id}
                toggle={() => setOpen(open === s.id ? null : s.id)}
              />
            );
          }) : null}
        </div>
      </div>
      <div className="mx-side" ref={side} data-over={over} data-fold={fold} style={{ width: SIDE }}>
        <div className="mx-not" style={{ height: list && fold ? FOLD : list, opacity: list ? 1 : 0 }}>
          <small>Not in {mix.name}</small>
          {state.sources.map((s) => {
            const at = away.indexOf(s);
            return <Chip key={s.id} source={s} mix={mix} at={at} fold={fold} step={step} open={open === s.id} pick={() => (fold ? setOpen(s.id) : void addSend(s, mix.id))} settings={() => setOpen(s.id)} />;
          })}
        </div>
        <button className="mx-add" onClick={onAdd} style={{ top: fold ? 0 : under, height: fold ? FOLD : Math.max(56, H - under - mic - GAP), opacity: fold && list ? 0 : 1 }} {...inert(fold && !!list)}>
          <Plus /> New source
        </button>
        <button className="mx-add" onClick={onAddMic} style={{ top: fold ? FOLD : H - mic, height: fold ? 40 : mic, opacity: fold ? 0 : 1 }} {...inert(fold)}>
          <Plus /> Add a mic
        </button>
      </div>
      <Sheet state={state} id={open} fresh={fresh} high={H} close={() => setOpen(null)} notice={notice} />
    </div>
  );
}

type Place = { left: number; top: number; wide: number; high: number; o: number; d: number };

function Strip({ source: s, mix, on, fold, open, place, late, rowRef, grip, dragging, toggle }: {
  source: Source; mix: Mix; on: boolean; fold: boolean; open: boolean; place: Place; late: boolean;
  rowRef(node: HTMLElement | null): void; grip: object; dragging: boolean; toggle(): void;
}) {
  const box = useRef<HTMLElement | null>(null);
  const number = useRef<HTMLSpanElement>(null);
  const small = useRef<HTMLDivElement>(null);
  const fader = useRef<HTMLDivElement>(null);
  const send = s.sends[mix.id];
  const level = useLevel(send?.level ?? 0, (v) => void setSend(s, mix.id, { level: v }));
  const { over, drop } = useAppDrop(s);
  useSpring(
    { ...place, v: on ? level.value : 0 },
    (p) => {
      const el = box.current;
      if (!el) return;
      el.style.transform = `translate(${p.left}px, ${p.top}px)`;
      el.style.width = Math.max(0, p.wide) + "px";
      el.style.height = Math.max(0, p.high) + "px";
      el.style.opacity = String(clamp(p.o));
      el.style.visibility = p.o < 0.01 ? "hidden" : "";
      // too narrow for its own content on the way out
      el.style.setProperty("--c", String(clamp((p.wide - 90) / 40)));
      el.style.setProperty("--n", String(clamp(p.v)));
      el.style.setProperty("--d", String(clamp(p.d)));
      const text = String(Math.round(clamp(p.v) * 100));
      if (number.current) number.current.textContent = text;
      if (small.current) small.current.textContent = text;
    },
    { from: late ? { o: 0 } : undefined },
  );
  // folded up the whole strip is the slider, like a mix. a click goes to its page
  const lying = useHand({ dir: "x", off: !fold || !on, size: () => box.current!.offsetWidth, get: () => level.value, set: level.set, click: toggle });
  const standing = useHand({
    dir: "y",
    size: () => fader.current!.offsetHeight - 16,
    get: () => level.value,
    set: level.set,
    jump: (e) => {
      const r = fader.current!.getBoundingClientRect();
      const at = 1 - (e.clientY - r.top - 8) / (r.height - 16);
      // on the handle itself it is only picked up
      return Math.abs(at - level.value) * (r.height - 16) > 10 ? at : undefined;
    },
  });
  useWheel(fader, level.wheel, !fold);
  useWheel(box, level.wheel, fold && on);
  const quiet = s.muted || mix.muted;
  const pos = Math.round(level.value * 100);
  // two quick clicks on two strips in a row, the next one slid under the mouse meanwhile
  const out = () => {
    if (performance.now() < busy) return;
    busy = performance.now() + 380;
    void takeOut(s, mix.id);
  };
  const others = s.link.length > 1 && s.link.includes(mix.id);
  return (
    <article
      className="mx-strip"
      ref={(node) => ((box.current = node), rowRef(node))}
      data-source={s.id} data-quiet={quiet} data-open={open} data-fold={fold} data-over={over} data-dragging={dragging}
      style={{ ...tint(s.color), zIndex: on ? undefined : 0 }}
      onPointerDown={lying}
      {...inert(!on)}
      {...drop}
    >
      <div className="mx-glow" aria-hidden />
      <div className="mx-hf" aria-hidden />
      <div className="mx-hl" data-meter={`in ${s.id} ${mix.id}`} aria-hidden />
      <div className="mx-hn" ref={small} aria-hidden />
      <div className="mx-in">
        <header {...(fold ? {} : grip)}>
          <span className="mx-tile">{s.kind === "mic" ? <MicArt look={s.mic} /> : <Icon name={s.icon} />}</span>
          <button className="mx-ib" aria-expanded={open} aria-label={s.name + " settings"} data-tip="Settings and effects" onClick={toggle}>
            <Settings2 />
          </button>
          <button className="mx-ib mx-x" aria-label={`Remove ${s.name} from ${mix.name}`} data-tip={"Remove from " + mix.name} onClick={out}>
            <X />
          </button>
        </header>
        <div className="mx-tx">
          <b>{s.name}</b>
          <small>{subtitle(s)}</small>
        </div>
        <div
          className="mx-fw"
          data-meter={`in ${s.id} ${mix.id}`}
          role="slider" tabIndex={fold ? -1 : 0}
          aria-label={`${s.name} in ${mix.name}`} aria-orientation="vertical" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pos}
          onPointerDown={standing}
          onKeyDown={(e) => {
            const by = { ArrowUp: 0.02, ArrowRight: 0.02, ArrowDown: -0.02, ArrowLeft: -0.02, PageUp: 0.1, PageDown: -0.1 }[e.key];
            if (by) e.preventDefault(), level.set(level.value + by);
          }}
        >
          <i />
          <div className="mx-fd" ref={fader} />
          <i />
        </div>
        <div className="mx-nu">
          <span ref={number} />
          <small>%</small>
          {others ? <Link2 aria-label="Moves together with other mixes" data-tip="Moves together with other mixes" /> : null}
        </div>
        <footer>
          {s.level !== undefined && s.level < 0.995 && !s.muted ? (
            // an app or a windows slider did that, setsu itself never turns it down
            <button className="mx-own" data-tip="Windows has it turned down, that counts everywhere. Click for 100" onClick={() => void setSource(s, 1)}>
              Windows {Math.round(s.level * 100)}%
            </button>
          ) : (
            s.apps.slice(0, 4).map((p) => <AppIcon key={p} path={p} size={22} />)
          )}
          <button className="mx-ib" aria-pressed={s.muted} aria-label={(s.muted ? "Unmute " : "Mute ") + s.name} data-tip={s.muted ? "Turn it back on" : s.kind === "mic" ? "Mute, for everyone" : "Mute, everywhere"} onClick={() => void muteSource(s, !s.muted)}>
            {s.muted ? <VolumeX /> : <Volume2 />}
          </button>
        </footer>
      </div>
    </article>
  );
}
let busy = 0;

function Chip({ source: s, mix, at, fold, step, open, pick, settings }: { source: Source; mix: Mix; at: number; fold: boolean; step: number; open: boolean; pick(): void; settings(): void }) {
  const on = at >= 0;
  // the last place it had, it fades there while the others close the gap
  const last = useRef(0);
  if (on) last.current = at;
  const i = last.current;
  const { over, drop } = useAppDrop(s);
  return (
    <div
      className="mx-chip"
      role="button" tabIndex={0}
      style={{ ...tint(s.color), top: fold ? 32 : 34 + i * CHIP, left: fold ? 8 + i * step : 8, width: fold ? 38 : SIDE - 16 }}
      data-on={on} data-open={open} data-over={over}
      data-tip={fold ? s.name : `Put it in ${mix.name}`}
      aria-label={fold ? s.name + " settings" : `Put ${s.name} in ${mix.name}`}
      onClick={pick}
      onKeyDown={(e) => e.target === e.currentTarget && e.key === "Enter" && pick()}
      {...inert(!on)}
      {...drop}
    >
      <span className="mx-tile">{s.kind === "mic" ? <MicArt look={s.mic} /> : <Icon name={s.icon} size={14} />}</span>
      <span>{s.name}</span>
      <button className="mx-ib" aria-label={s.name + " settings"} data-tip="Settings" onClick={(e) => (e.stopPropagation(), settings())}>
        <Settings2 />
      </button>
      <Plus />
    </div>
  );
}

// the page of one source. it comes up exactly as fast as the strips fold, so its edge follows theirs
function Sheet({ state, id, fresh, high, close, notice }: { state: MixState; id: string | null; fresh: boolean; high: number; close(): void; notice(n: Notice): void }) {
  const box = useRef<HTMLElement>(null);
  // the one that leaves fades out while the next one comes in
  const [shown, setShown] = useState<{ id: string; out?: boolean; new?: boolean }[]>([]);
  const now = shown.find((s) => !s.out)?.id;
  const leaving = useRef(0);
  useLayoutEffect(() => {
    if (!id || now === id) return;
    setShown((all) => [...all.filter((s) => s.id !== id).map((s) => ({ ...s, out: true })), { id, new: !!now }]);
    clearTimeout(leaving.current);
    leaving.current = window.setTimeout(() => setShown((all) => all.filter((s) => !s.out)), 140);
  }, [id, now]);
  useEffect(() => () => clearTimeout(leaving.current), []);
  const gone = !!id && !state.sources.some((s) => s.id === id);
  const seen = useRef("");
  if (id && !gone) seen.current = id;
  useLayoutEffect(() => {
    // a source made a second ago can be a moment behind the reply that named it
    if (gone && seen.current === id) close();
  });
  useSpring(
    high ? { top: id ? FOLD + 12 : high + 12 } : null,
    (v) => {
      if (!box.current) return;
      box.current.style.transform = `translateY(${v.top}px)`;
      box.current.style.visibility = !id && v.top > high + 8 ? "hidden" : "visible";
    },
    { end: () => !id && setShown([]) },
  );
  return (
    <section className="mx-page" ref={box} style={{ height: Math.max(0, high - FOLD - 12), visibility: "hidden" }} {...inert(!id)}>
      {shown.map((s) => {
        const source = state.sources.find((o) => o.id === s.id);
        return source ? (
          <div key={s.id} className="mx-pg" data-out={!!s.out} data-new={!!s.new} style={tint(source.color)} {...inert(!!s.out)}>
            <SourcePage state={state} source={source} fresh={fresh} close={close} notice={notice} />
          </div>
        ) : null;
      })}
    </section>
  );
}
