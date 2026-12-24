import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointer, type ReactNode } from "react";
import { Ear, Headphones, Mic, Plus, Settings2, VolumeX, X } from "lucide-react";
import Icon from "./Icon";
import { addMeters, call, refresh } from "./engine";
import { MicArt } from "./mics";
import { playOn } from "./MixMenu";
import { PALETTE, appName, deviceName, type Mix, type MixState, type Source } from "./model";
import { eatClick, inert } from "./motion";
import { APP_DRAG, AppIcon, HSlider, Tile, addSend, setLink, setLook, setSend, takeOut, tint } from "./parts";

const ROW = 48;
const GAP = 10;
const GREY = "#a9adb8";
// an app that went quiet stays on its own this long, then it is back with the others
const KEEP = 60000;
// an app turned far down still counts, only the noise of an open stream does not
const FAINT = 0.0001;
const NEW = "new";

/** what is in the hand. `was` is what it hangs on now. `pull` came off a line, letting go over nothing
 * takes it out. `back` holds the left end of a line, the mix stays and another source takes its place */
type Drag = { from: string; was?: string; pull?: boolean; back?: boolean } & (
  | { kind: "app"; path: string }
  | { kind: "mic"; device: string; name: string }
  | { kind: "send" }
  | { kind: "out" }
);
type Wire = { id: string; from: string; to: string; color: string; off: boolean; drag?: Drag; sound?: string };
/** an app that was just heard. place is a source id or "direct <device>" */
type Heard = { id: string; path: string; place: string; device: string };
type Note = { text: string; undo?(): unknown };
type Grab = (e: ReactPointer<Element>, d: Drag) => void;
type Input = { id: string; name: string };

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const outOf = (m: Mix) => (m.output ? "out " + m.output : "");
const goes = (s: Source, m: Mix) => !!s.sends[m.id] && !s.sends[m.id].muted;
const short = (name: string) => deviceName(name)[0];

// another mic restarts the engine and the page with it, the note is back after that
let kept: { note: Note; at: number } | null = null;

// where a sound comes from and where it ends up, left to right. a line is as thick as what runs through
// it right now. everything on the left can be pulled onto something to its right, and a line taken off
export default function Flow({ state, mix: current, onSource, onMix }: { state: MixState; mix?: Mix; onSource(s: Source): void; onMix(m: Mix): void }) {
  const [picked, pick] = useState("");
  const { hover, setHover } = useHover();
  const [note, setNote] = useState<Note | null>(() => (kept && Date.now() - kept.at < 12000 ? kept.note : null));
  const { heard, ears, moved, hold } = useHeard(state, setNote);
  // picked in the row on top
  const first = useRef(current?.id);
  useEffect(() => {
    if (!current || current.id === first.current) return;
    first.current = current.id;
    pick(current.id);
  }, [current]);
  useEffect(() => {
    if (!note) return;
    const t = window.setTimeout(() => setNote(null), 7000);
    return () => clearTimeout(t);
  }, [note]);

  const { sources, mixes } = state;
  const spares = useSpares(state);
  const grid = useRef<HTMLDivElement>(null);
  // something from the sidebar is over the page, that is windows' own drag and not ours
  const [railing, setRailing] = useState(false);
  const { drag, over, grab, ghost, puck } = useDrag(grid, hold, targets, drop);
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && pick("");
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  const quiet = new Map(sources.map((s) => [s.id, s.apps.filter((p) => !heard.some((h) => same(h.path, p)))]));
  const direct = [...new Set(heard.filter((h) => h.place.startsWith("direct ")).map((h) => h.place))];
  const starts = [
    ...sources.flatMap((s) => {
      const own = heard.filter((h) => h.place === s.id).map((h) => h.id);
      return s.kind === "mic" || quiet.get(s.id)!.length ? [...own, "in " + s.id] : own;
    }),
    ...heard.filter((h) => direct.includes(h.place)).map((h) => h.id),
    ...(spares.list.length ? ["spare"] : []),
  ];
  const used = [...new Set(mixes.map(outOf).filter(Boolean))];
  // the other speakers and a new source only show up while there is something to put on them
  const spare = drag?.kind === "out" ? state.outputs.map((o) => "out " + o.id).filter((id) => !used.includes(id)) : [];
  const room = railing || (drag && targets(drag).includes(NEW)) ? [NEW] : [];
  const outName = (id: string) => state.outputs.find((o) => "out " + o.id === id)?.name ?? "Not plugged in";

  const feeds: Wire[] = [
    ...heard.map((h): Wire => {
      const s = sources.find((s) => s.id === h.place);
      return { id: h.id + ">", from: h.id, to: h.place, color: s?.color ?? GREY, off: !!s?.muted, sound: h.id, drag: appOf(h, s) };
    }),
    ...sources
      .filter((s) => starts.includes("in " + s.id))
      .map((s): Wire => ({ id: "in " + s.id + ">", from: "in " + s.id, to: s.id, color: s.color, off: s.muted, sound: s.kind === "mic" ? s.id : undefined, drag: micOf(s, state) ?? onlyApp(s, quiet.get(s.id)!) })),
  ];
  const sends = sources.flatMap((s) =>
    mixes.filter((m) => goes(s, m)).map((m): Wire => ({ id: s.id + ">" + m.id, from: s.id, to: m.id, color: s.color, off: s.muted || m.muted, sound: `send ${s.id} ${m.id}`, drag: { kind: "send", from: s.id, was: m.id, pull: true } })),
  );
  const plays = mixes.filter(outOf).map((m): Wire => ({ id: m.id + ">", from: m.id, to: outOf(m), color: m.color, off: m.muted, sound: "mix " + m.id, drag: { kind: "out", from: m.id, was: outOf(m), pull: true } }));
  const wires = [...feeds, ...sends, ...plays];

  // what was picked can be gone, an app that went quiet or a deleted source
  const there = (id: string) => wires.some((w) => [w.id, w.from, w.to].includes(id)) || sources.some((s) => s.id === id);
  const focus = drag ? "" : hover || (there(picked) ? picked : "");
  const lit = trace(focus, wires);
  const line = wires.find((w) => w.id === focus && w.drag);

  const tall = Math.max(starts.length, sources.length + direct.length, mixes.length, used.length, 1);
  const step = ROW + GAP;
  // short columns sit in the middle, the wires stay shorter. extra ones fill the room around them
  const place = (ids: string[], extra: string[] = []) => {
    const top = (tall - ids.length) / 2;
    const first = Math.floor(top);
    const slots = Array.from({ length: tall + extra.length }, (_, i) => i).filter((i) => i < first || i >= first + ids.length);
    // under the others first, that is where a new one ends up
    slots.sort((a, b) => Number(a < first) - Number(b < first) || a - b);
    return new Map([...ids.map((id, i): [string, number] => [id, (top + i) * step]), ...extra.map((id, i): [string, number] => [id, (slots[i] + top - first) * step])]);
  };
  const at = [place(starts), place([...sources.map((s) => s.id), ...direct], room), place(mixes.map((m) => m.id)), place(used, spare)];
  const height = Math.max(tall * step, ...[at[1], at[3]].flatMap((col) => [...col.values()].map((top) => top + step))) - GAP;

  function targets(d: Drag): string[] {
    if (d.kind === "app") return [...sources.filter((s) => s.kind === "source").map((s) => s.id), NEW];
    if (d.kind === "mic") return [...sources.filter((s) => s.kind === "mic").map((s) => s.id), ...(d.was || state.inputs.length >= spares.max ? [] : [NEW])];
    if (d.kind === "out") return state.outputs.map((o) => "out " + o.id);
    if (d.back) return sources.filter((s) => s.id === d.from || !goes(s, mixes.find((m) => m.id === d.was)!)).map((s) => s.id);
    return mixes.filter((m) => m.id === d.was || !goes(sources.find((s) => s.id === d.from)!, m)).map((m) => m.id);
  }

  // to is empty when it was let go over nothing. every change can be taken back from the note
  function drop(d: Drag, to: string) {
    if (to === (d.back ? d.from : d.was) || (!to && !d.pull)) return;
    if (d.kind === "app") return dropApp(d.path, d.was ?? "", to);
    if (d.kind === "mic") return dropMic(d, to);
    if (d.kind === "send") return d.back ? trade(d, to) : dropSend(d, to);
    const m = mixes.find((m) => m.id === d.from)!;
    const was = m.output;
    void playOn(m, to.slice(4));
    setNote({ text: to ? `${m.name} plays on ${short(outName(to))}` : `${m.name} plays nowhere`, undo: () => playOn(m, was) });
  }

  function dropApp(path: string, was: string, to: string) {
    const from = sources.find((s) => s.id === was);
    const mine = !!from && from.apps.some((p) => same(p, path)) && !from.sorted.some((p) => same(p, path));
    const main = sources.find((s) => s.isDefault);
    const route = async (channel: string | null, auto: boolean, place: string) => {
      moved(path, place);
      await call({ cmd: "app_route", path, channel, ...(auto ? { auto } : {}) });
      await refresh();
    };
    // where an app with its own speaker came from is not ours to set
    const back = from ? () => route(mine || !from.isDefault ? from.id : null, !mine, from.id) : undefined;
    if (to === NEW) {
      return void ownSource(path, from ?? main).then((id) => {
        void route(id, false, id);
        setNote({ text: `${appName(path)} has its own source`, undo: async () => (await back?.(), await call({ cmd: "devices", op: "remove", id })) });
      }, () => undefined);
    }
    const s = sources.find((s) => s.id === to);
    void route(s?.id ?? null, false, s?.id ?? main?.id ?? "").catch(() => undefined);
    setNote({ text: s ? `${appName(path)} plays in ${s.name}` + (s.muted ? ", which is muted" : "") : `${appName(path)} is out of ${from?.name}`, undo: back });
  }

  // as loud in every mix as where it came from, only on its own slider from now on
  async function ownSource(path: string, like?: Source) {
    const { id } = await call({ cmd: "devices", op: "add", kind: "source", name: appName(path).slice(0, 40) });
    await setLook(id, { color: PALETTE[(sources.length + 5) % PALETTE.length], icon: "lines" });
    for (const m of mixes) if (like && goes(like, m)) await setSend({ id }, m.id, { muted: false, level: like.sends[m.id].level });
    return id as string;
  }

  function dropMic(d: Drag & { kind: "mic" }, to: string) {
    const s = sources.find((s) => s.id === to);
    const old = state.inputs.find((i) => i.strip === s?.strip);
    const put = (input: { device: string; name: string }) => call({ cmd: "mic_input", op: "swap", strip: s!.strip, device: input.device, name: input.name });
    const say = (note: Note) => (setNote(note), (kept = { note, at: Date.now() }));
    if (!s) return void call({ cmd: "mic_input", op: "add", device: d.device, name: d.name }).then(() => say({ text: `${short(d.name)} is a source now, in no mix yet` }), () => undefined);
    void put(d).then(() => say({ text: `${s.name} listens to ${short(d.name)}`, undo: old && (() => put(old)) }), () => undefined);
  }

  function dropSend(d: Drag, to: string) {
    const s = sources.find((s) => s.id === d.from)!;
    const old = mixes.find((m) => m.id === d.was);
    const next = mixes.find((m) => m.id === to);
    if (!old && !next) return;
    const level = old && s.sends[old.id].level;
    const before = next && s.sends[next.id]?.level;
    if (next) void (level === undefined ? addSend(s, next.id) : setSend(s, next.id, { muted: false, level }));
    if (old) void takeOut(s, old.id);
    pick("");
    setNote({
      text: next ? `${s.name} is in ${next.name}` : `${s.name} is out of ${old!.name}`,
      undo: () => {
        if (next) void setSend(s, next.id, { muted: true, ...(before && !s.link.includes(next.id) ? { level: before } : {}) });
        if (old) void setSend(s, old.id, { muted: false, level }).then(() => (s.link.includes(old.id) ? setLink(s, s.link) : undefined));
      },
    });
  }

  function trade(d: Drag, to: string) {
    const s = sources.find((s) => s.id === d.from)!;
    const other = sources.find((s) => s.id === to);
    if (!other) return dropSend({ ...d, back: false }, "");
    const m = mixes.find((m) => m.id === d.was)!;
    void addSend(other, m.id);
    void takeOut(s, m.id);
    setNote({ text: `${other.name} is in ${m.name}, ${s.name} is not`, undo: () => (void takeOut(other, m.id), addSend(s, m.id)) });
  }

  // the sidebar's apps can be dropped on a source here too
  const fromRail = (id: string) => ({
    onDragOver: (e: React.DragEvent<HTMLElement>) => {
      if (!e.dataTransfer.types.includes(APP_DRAG)) return;
      e.preventDefault();
      e.currentTarget.dataset.over = "true";
    },
    onDragLeave: (e: React.DragEvent<HTMLElement>) => void (e.currentTarget.dataset.over = "false"),
    onDrop: (e: React.DragEvent<HTMLElement>) => {
      e.currentTarget.dataset.over = "false";
      const path = e.dataTransfer.getData(APP_DRAG);
      if (!path) return;
      e.preventDefault();
      const was = heard.find((h) => same(h.path, path))?.place ?? sources.find((s) => s.apps.some((p) => same(p, path)))?.id ?? "";
      if (was !== id) dropApp(path, was, id);
    },
  });

  type Extra = { off?: boolean; label: string; sound?: string; drag?: Drag; app?: boolean; ports: "in" | "out" | "both" | ""; open?(): void; hears?: string };
  const node = (column: number, id: string, color: string, body: ReactNode, x: Extra) => (
    <div
      key={id}
      className="sm-stop"
      role="button"
      tabIndex={0}
      data-current={id === current?.id}
      style={{ ...tint(color), translate: `0 ${at[column].get(id)}px` } as CSSProperties}
      data-stop={id}
      data-ports={x.ports}
      data-lit={!focus || lit.has(id)}
      data-off={x.off}
      data-live-of={x.sound}
      data-drag={!!x.drag}
      data-held={!!drag && (drag.back ? drag.was : drag.from) === id}
      data-target={drag ? targets(drag).includes(id) : undefined}
      data-over={over === id}
      aria-pressed={picked === id}
      aria-label={x.label}
      onPointerDown={(e) => x.drag && grab(e, x.drag)}
      onPointerEnter={() => setHover(id)}
      onPointerLeave={() => setHover("")}
      onClick={(e) => (e.stopPropagation(), pick(picked === id ? "" : id))}
      onKeyDown={(e) => e.target === e.currentTarget && (e.key === "Enter" || e.key === " ") && (e.preventDefault(), pick(picked === id ? "" : id))}
      {...(x.app ? fromRail(id) : {})}
    >
      {body}
      {x.hears ? <Listeners paths={ears.get(x.hears) ?? []} name={x.label} /> : null}
      {x.open ? (
        <button className="mx-ib sm-stop-gear" aria-label={x.label + " settings"} data-tip="Settings" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => (e.stopPropagation(), x.open!())}>
          <Settings2 />
        </button>
      ) : null}
    </div>
  );
  const lines = (list: Wire[], from: number) => {
    const w = line && list.includes(line) ? line : undefined;
    const [a, b] = [at[from], at[from + 1]];
    return (
      <div className="sm-gap">
        <Wires wires={list} a={a} b={b} height={height} focus={focus} lit={lit} held={drag} grab={grab} hover={setHover} pick={(id) => pick(picked === id ? "" : id)} />
        <Chip line={w} top={w ? (a.get(w.from)! + b.get(w.to)! + ROW) / 2 : 0} state={state} hover={setHover} cut={(w) => (setHover(""), drop({ ...w.drag!, pull: true, back: false }, ""))} />
      </div>
    );
  };
  const held = drag && !over && drag.pull;
  const says = held ? { text: "Let go here to take it out" } : drag ? null : note;
  return (
    <section
      className="sm-flow"
      data-dragging={!!drag}
      onClick={() => pick("")}
      onDragStart={(e) => e.preventDefault()}
      onDragOver={(e) => e.dataTransfer.types.includes(APP_DRAG) && !railing && setRailing(true)}
      onDragLeave={(e) => e.currentTarget.contains(e.relatedTarget as Node) || setRailing(false)}
      onDrop={() => setRailing(false)}
    >
      <div className="sm-flow-scroll">
        <div className="sm-flow-grid" ref={grid} style={{ "--flow-h": height + "px" } as CSSProperties}>
          <h3>Apps and mics</h3>
          <span />
          <h3>Sources</h3>
          <span />
          <h3>Mixes</h3>
          <span />
          <h3>Played on</h3>
          <div className="sm-flow-col">
            {starts.map((id) => {
              const h = heard.find((h) => h.id === id);
              const place = h && sources.find((s) => s.id === h.place);
              if (h) {
                return node(0, id, place?.color ?? GREY, (
                  <>
                    <AppIcon path={h.path} size={26} />
                    <strong>{appName(h.path)}</strong>
                    <i className="sm-beat" data-meter={id} aria-hidden />
                  </>
                ), { label: appName(h.path), sound: id, drag: appOf(h, place, true), ports: "out" });
              }
              if (id === "spare") return node(0, id, GREY, <Spares list={spares.list} grab={grab} />, { label: "Mics that are not in use", ports: "" });
              const s = sources.find((s) => "in " + s.id === id)!;
              const apps = quiet.get(s.id)!;
              return node(0, id, s.color, <Feeds source={s} apps={apps} grab={grab} />, { off: s.muted, label: "What plays into " + s.name, sound: s.kind === "mic" ? s.id : undefined, drag: micOf(s, state) ?? onlyApp(s, apps), ports: "out" });
            })}
          </div>
          {lines(feeds, 0)}
          <div className="sm-flow-col">
            {sources.map((s) =>
              node(1, s.id, s.color, (
                <>
                  {s.kind === "mic" ? <span className="sm-micart sm-micart-sm"><MicArt look={s.mic} /></span> : <Tile icon={s.icon} color={s.color} size={30} />}
                  <strong>{s.name}</strong>
                  {s.muted ? <VolumeX className="sm-stop-off" aria-label="muted" /> : null}
                  <i className="sm-beat" data-meter={s.id} aria-hidden />
                </>
              ), { off: s.muted, label: s.name, sound: s.id, drag: { kind: "send", from: s.id }, app: s.kind === "source", ports: "both", open: () => onSource(s), hears: s.id }),
            )}
            {direct.map((id) =>
              node(1, id, GREY, (
                <span className="sm-titles">
                  <strong>Not through Setsu</strong>
                  <small title={id.slice(7)}>Straight to {short(id.slice(7))}</small>
                </span>
              ), { label: "Not through Setsu, straight to " + id.slice(7), ports: "in" }),
            )}
            {room.map((id) => node(1, id, GREY, <><Plus /><strong>New source</strong></>, { label: "New source", ports: "in", app: true }))}
          </div>
          {lines(sends, 1)}
          <div className="sm-flow-col">
            {mixes.map((m) =>
              node(2, m.id, m.color, (
                <>
                  <span className="sm-card-tile">{m.picture ? <MicArt look={m.picture} /> : <Icon name={m.icon} />}</span>
                  <strong>{m.name}</strong>
                  {m.muted ? <VolumeX className="sm-stop-off" aria-label="muted" /> : null}
                  <i className="sm-beat" data-meter={"mix " + m.id} aria-hidden />
                </>
              ), { off: m.muted, label: m.name, sound: "mix " + m.id, drag: { kind: "out", from: m.id, was: outOf(m) || undefined }, ports: "both", open: () => onMix(m), hears: m.id }),
            )}
          </div>
          {lines(plays, 2)}
          <div className="sm-flow-col">
            {[...used, ...spare].map((id) =>
              node(3, id, GREY, (
                <>
                  <span className="sm-card-tile"><Headphones /></span>
                  <strong title={outName(id)}>{short(outName(id))}</strong>
                </>
              ), { label: outName(id), sound: used.includes(id) ? id : undefined, ports: "in" }),
            )}
          </div>
          <svg className="sm-flow-ghost" style={tint(colorOf(drag, state))} aria-hidden>
            <path ref={ghost} />
          </svg>
          <div className="sm-flow-puck" ref={puck} style={tint(colorOf(drag, state))} data-kind={drag?.kind} aria-hidden>
            {drag?.kind === "app" ? <AppIcon path={drag.path} size={26} /> : drag?.kind === "mic" ? <Mic /> : null}
          </div>
        </div>
      </div>
      <Toast says={says} close={() => setNote(null)} />
    </section>
  );
}

// windows' own dings have no exe a rule could go by. off the line it goes back to where everything plays,
// which is where it is already on the default source
const appOf = (h: Heard, s?: Source, box?: boolean): Drag | undefined => (/[\\/]/.test(h.path) ? { kind: "app", from: h.id, path: h.path, was: h.place, pull: !box && !!s && !s.isDefault } : undefined);
const micOf = (s: Source, state: MixState): Drag | undefined => {
  const input = s.kind === "mic" && state.inputs.find((i) => i.strip === s.strip);
  return input ? { kind: "mic", from: "in " + s.id, device: input.device, name: s.device, was: s.id } : undefined;
};
// a box with one app in it is a handle for that app
const onlyApp = (s: Source, apps: string[]): Drag | undefined => (apps.length === 1 ? { kind: "app", from: "in " + s.id, path: apps[0], was: s.id } : undefined);
const colorOf = (d: Drag | null, state: MixState) => [...state.sources, ...state.mixes].find((x) => x.id === (d?.kind === "app" || d?.kind === "mic" ? d.was : d?.from))?.color ?? GREY;

// everything upstream and everything downstream, not what else hangs on the same mix
function trace(id: string, wires: Wire[]) {
  const line = wires.find((w) => w.id === id);
  const seen = new Set<string>(id ? [id] : []);
  const walk = (start: string, from: "from" | "to", to: "from" | "to") => {
    seen.add(start);
    const todo = [start];
    for (let at = todo.pop(); at; at = todo.pop()) for (const w of wires) if (w[from] === at && !seen.has(w[to])) seen.add(w[to]), todo.push(w[to]);
  };
  if (id) walk(line?.to ?? id, "from", "to"), walk(line?.from ?? id, "to", "from");
  return seen;
}

// off a line and onto the buttons on it there is a gap to cross
function useHover() {
  const [hover, set] = useState("");
  const timer = useRef(0);
  useEffect(() => () => clearTimeout(timer.current), []);
  const setHover = (id: string) => {
    clearTimeout(timer.current);
    if (id) set(id);
    else timer.current = window.setTimeout(() => set(""), 160);
  };
  return { hover, setHover };
}

// the mics windows has that are in no source
function useSpares(state: MixState) {
  const [found, setFound] = useState<{ inputs: Input[]; max: number }>({ inputs: [], max: 3 });
  const key = state.inputs.map((i) => i.device).join();
  useEffect(() => {
    let live = true;
    call({ cmd: "inputs" }, true).then((r) => live && setFound({ inputs: r.inputs ?? [], max: r.max ?? 3 }), () => {});
    return () => {
      live = false;
    };
  }, [key]);
  return { list: found.inputs.filter((i) => !state.inputs.some((used) => used.device === i.id)), max: found.max };
}

// the apps heard in the last moments, each with the speaker it really plays on, and who listens to what.
// a speaker has no meter, it is as loud as the loudest mix on it
function useHeard(state: MixState, say: (n: Note) => void) {
  const [heard, setHeard] = useState<Heard[]>([]);
  const [ears, setEars] = useState(new Map<string, string[]>());
  const rows = useRef(new Map<string, Heard & { last: number }>());
  const hold = useRef(false);
  const waiting = useRef<{ path: string; to: string; at: number } | null>(null);
  const latest = useRef({ state, say });
  latest.current = { state, say };
  const show = () => setHeard([...rows.current.values()].map(({ id, path, place, device }) => ({ id, path, place, device })));
  useEffect(() => {
    let stale = false;
    let who = "";
    addMeters((peaks, apps, listening) => {
      const { state, say } = latest.current;
      const now = Date.now();
      for (const a of apps) {
        const place = a.source && state.sources.some((s) => s.id === a.source) ? a.source : "direct " + a.device;
        const id = `app ${a.path.toLowerCase()} ${place}`;
        peaks.set(id, [a.peak, a.peak]);
        if (a.peak < FAINT) continue;
        const w = waiting.current;
        if (w && same(w.path, a.path)) {
          // the old stream can ring out for a moment after the move
          if (place !== w.to && now - w.at < 4000) continue;
          if (place !== w.to && now - w.at < 60000) say({ text: `${appName(a.path)} still plays on ${short(a.device)}. Check the speaker in its own settings` });
          waiting.current = null;
        }
        const row = rows.current.get(id);
        if (row) row.last = now;
        else rows.current.set(id, { id, path: a.path, place, device: a.device, last: now }), (stale = true);
      }
      // the boxes stay put while something is in the hand
      if (!hold.current) {
        // one that went on somewhere else is not kept here as well, and one that turned out to only listen
        // is not kept at all
        const listens = (r: Heard) => listening.some((e) => same(e.path, r.path)) && !apps.some((a) => same(a.path, r.path));
        const left = (r: Heard & { last: number }) => [...rows.current.values()].some((o) => same(o.path, r.path) && o.last > r.last + 1000);
        for (const [id, r] of rows.current) if (now - r.last > KEEP || left(r) || listens(r)) rows.current.delete(id), (stale = true);
        if (stale) show(), (stale = false);
        const next = listening.map((e) => e.at + e.path).sort().join();
        if (next !== who) {
          who = next;
          const map = new Map<string, string[]>();
          for (const e of listening) {
            const id = state.mixes.find((m) => m.device === e.at)?.id ?? e.at;
            map.set(id, [...(map.get(id) ?? []), e.path]);
          }
          setEars(map);
        }
      }

      const loudest = (list: number[][]): [number, number] => [Math.max(0, ...list.map((p) => p[0])), Math.max(0, ...list.map((p) => p[1]))];
      const speakers = new Map<string, number[][]>();
      for (const m of state.mixes) {
        const p = peaks.get("mix " + m.id);
        const out = outOf(m);
        if (out && p) speakers.set(out, [...(speakers.get(out) ?? []), p]);
      }
      for (const [id, all] of speakers) peaks.set(id, loudest(all));
    });
    return () => addMeters(null);
  }, []);
  const moved = (path: string, place: string) => {
    let playing = false;
    for (const [id, r] of rows.current) if (same(r.path, path)) rows.current.delete(id), (playing = true);
    const id = `app ${path.toLowerCase()} ${place}`;
    if (playing) rows.current.set(id, { id, path, place, device: "", last: Date.now() });
    waiting.current = { path, to: place, at: Date.now() };
    show();
  };
  return { heard, ears, moved, hold };
}

// a line from its box to the hand. it catches on a box it can end on and goes back home when it was let
// go over nothing. react only renders when that box changes, the line itself is drawn every frame
function useDrag(grid: React.RefObject<HTMLDivElement | null>, hold: React.MutableRefObject<boolean>, targets: (d: Drag) => string[], drop: (d: Drag, to: string) => void) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const [over, setOver] = useState("");
  const ghost = useRef<SVGPathElement>(null);
  const puck = useRef<HTMLDivElement>(null);
  const fns = useRef({ targets, drop });
  fns.current = { targets, drop };
  const box = (id: string) => grid.current?.querySelector(`[data-stop="${CSS.escape(id)}"]`)?.getBoundingClientRect();
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);

  const grab: Grab = (e, d) => {
    if (e.button || stop.current) return;
    e.stopPropagation();
    const from = [e.clientX, e.clientY];
    const hand = { x: e.clientX, y: e.clientY };
    let moved = false;
    let home = false;
    let to = "";
    let frame = 0;
    let last = 0;
    let at: { x: number; y: number } | null = null;
    const done = new AbortController();
    const finish = () => {
      cancelAnimationFrame(frame);
      stop.current = null;
      hold.current = false;
      ghost.current?.removeAttribute("d");
      if (puck.current) puck.current.style.opacity = "0";
      setDrag(null);
      setOver("");
    };
    const draw = (now: number) => {
      const g = grid.current?.getBoundingClientRect();
      // the end that stays, on the side of its box the line comes out of
      const a = box(d.back ? d.was! : d.from);
      if (!g || !a) return finish();
      const fixed = { x: (d.back ? a.left : a.right) - g.left, y: a.top + a.height / 2 - g.top };
      const b = to ? box(to) : undefined;
      const goal = home ? fixed : b ? { x: (d.back ? b.right : b.left) - g.left, y: b.top + b.height / 2 - g.top } : { x: hand.x - g.left, y: hand.y - g.top };
      at ??= { x: from[0] - g.left, y: from[1] - g.top };
      const k = 1 - Math.exp(-Math.min(0.05, (now - last) / 1000) * (home ? 20 : b ? 26 : 60));
      last = now;
      at.x += (goal.x - at.x) * k;
      at.y += (goal.y - at.y) * k;
      if (home && Math.hypot(goal.x - at.x, goal.y - at.y) < 3) return finish();
      const [l, r] = d.back ? [at, fixed] : [fixed, at];
      const bend = Math.max(24, Math.abs(r.x - l.x) / 2);
      ghost.current?.setAttribute("d", `M${l.x} ${l.y} C${l.x + bend} ${l.y} ${r.x - bend} ${r.y} ${r.x} ${r.y}`);
      if (puck.current) {
        puck.current.style.opacity = "1";
        puck.current.style.translate = `${at.x}px ${at.y}px`;
      }
      frame = requestAnimationFrame(draw);
    };
    const end = () => {
      done.abort();
      if (moved) eatClick();
      else finish();
    };
    stop.current = () => (done.abort(), finish());
    const on = { signal: done.signal };
    window.addEventListener("pointermove", (e) => {
      hand.x = e.clientX;
      hand.y = e.clientY;
      if (!moved) {
        if (Math.hypot(e.clientX - from[0], e.clientY - from[1]) < 4) return;
        moved = hold.current = true;
        setDrag(d);
        last = performance.now();
        frame = requestAnimationFrame(draw);
      }
      const hit = fns.current.targets(d).find((id) => {
        const r = box(id);
        return r && e.clientX > r.left - 30 && e.clientX < r.right + 30 && e.clientY > r.top - GAP / 2 && e.clientY <= r.bottom + GAP / 2;
      }) ?? "";
      if (hit !== to) setOver((to = hit));
    }, on);
    window.addEventListener("pointerup", (e) => {
      end();
      if (!moved) return;
      // hardly pulled off it is a click that slipped
      const slipped = !to && Math.hypot(e.clientX - from[0], e.clientY - from[1]) < 24;
      const nothing = slipped || (!to && !d.pull) || to === (d.back ? d.from : d.was);
      if (nothing && !to) return setOver(""), void (home = true);
      finish();
      if (!nothing) fns.current.drop(d, to);
    }, on);
    window.addEventListener("pointercancel", () => (done.abort(), finish()), on);
    // before the page's own escape
    window.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !moved) return;
      e.stopImmediatePropagation();
      done.abort();
      setOver((to = ""));
      home = true;
    }, { ...on, capture: true });
  };
  return { drag, over, grab, ghost, puck };
}

function Feeds({ source: s, apps, grab }: { source: Source; apps: string[]; grab: Grab }) {
  if (s.kind === "mic")
    return (
      <>
        <span className="sm-card-tile"><Mic /></span>
        <strong>{short(s.device)}</strong>
        <i className="sm-beat" data-meter={s.id} aria-hidden />
      </>
    );
  if (apps.length === 1)
    return (
      <>
        <AppIcon path={apps[0]} size={26} />
        <strong className="sm-stop-quiet">{appName(apps[0])}</strong>
      </>
    );
  return (
    <span className="sm-stop-apps">
      {apps.slice(0, 7).map((p) => (
        <span key={p} className="sm-stop-app" data-tip={appName(p)} onPointerDown={(e) => grab(e, { kind: "app", from: "in " + s.id, path: p, was: s.id })}>
          <AppIcon path={p} size={24} />
        </span>
      ))}
      {apps.length > 7 ? <em>+{apps.length - 7}</em> : null}
    </span>
  );
}

function Spares({ list, grab }: { list: Input[]; grab: Grab }) {
  return (
    <>
      <span className="sm-stop-apps">
        {list.slice(0, 4).map((i) => (
          <span key={i.id} className="sm-stop-app" data-tip={`${short(i.name)}. Drag it onto a mic to use this one`} onPointerDown={(e) => grab(e, { kind: "mic", from: "spare", device: i.id, name: i.name })}>
            <span className="sm-card-tile"><Mic /></span>
          </span>
        ))}
      </span>
      <strong className="sm-stop-quiet">Not in use</strong>
    </>
  );
}

const and = (names: string[]) => (names.length < 2 ? names.join() : names.slice(0, -1).join(", ") + " and " + names[names.length - 1]);

// an app that only takes the sound in. it is no box with a line, those are for what makes sound
function Listeners({ paths, name }: { paths: string[]; name: string }) {
  if (!paths.length) return null;
  return (
    <span className="sm-ears" data-tip={`${and(paths.map(appName))} ${paths.length > 1 ? "listen" : "listens"} to ${name}`}>
      <Ear />
      {paths.slice(0, 3).map((p) => (
        <AppIcon key={p} path={p} size={16} />
      ))}
    </span>
  );
}

// the volume of the line under the mouse and the way to cut it, in its middle
function Chip({ line, top, state, hover, cut }: { line?: Wire; top: number; state: MixState; hover(id: string): void; cut(w: Wire): void }) {
  const last = useRef<{ line: Wire; top: number } | null>(null);
  if (line) last.current = { line, top };
  if (!last.current) return null;
  const { line: w, top: y } = last.current;
  const send = w.drag!.kind === "send";
  const s = state.sources.find((s) => s.id === w.from);
  const m = state.mixes.find((m) => m.id === w.to);
  const volume = send && s && m && s.sends[m.id];
  // a mic is taken out on its page, its effects go with it. on the default source an app is out already
  const loose = send || w.drag!.kind === "out" || !!w.drag!.pull;
  if (!volume && !loose) return null;
  return (
    <div className="sm-chipline" key={w.id} data-on={!!line} style={{ ...tint(w.color), top: y } as CSSProperties} onPointerEnter={() => hover(w.id)} onPointerLeave={() => hover("")} onClick={(e) => e.stopPropagation()} {...inert(!line)}>
      {volume ? <HSlider label={`${s.name} in ${m.name}`} value={volume.level} number onChange={(v) => void setSend(s, m.id, { level: v })} /> : null}
      {loose ? (
        <button className="mx-ib mx-x" aria-label="Take it out" data-tip={send ? `Take ${s?.name} out of ${m?.name}` : w.drag!.kind === "out" ? "Stop playing it here" : "Back to where everything else plays"} onClick={() => cut(w)}>
          <X />
        </button>
      ) : null}
    </div>
  );
}

function Toast({ says, close }: { says: Note | null; close(): void }) {
  const last = useRef<Note>({ text: "" });
  if (says) last.current = says;
  const { text, undo } = last.current;
  return (
    <div className="sm-toast" data-on={!!says} aria-live="polite" onClick={(e) => e.stopPropagation()} {...inert(!says)}>
      <span>{text}</span>
      {undo ? <button onClick={() => (close(), void Promise.resolve(undo()).catch(() => undefined))}>Undo</button> : null}
    </div>
  );
}

// stretched to the gap between two columns, the strokes keep their width
function Wires({ wires, a, b, height, focus, lit, held, grab, pick, hover }: {
  wires: Wire[]; a: Map<string, number>; b: Map<string, number>; height: number; focus: string; lit: Set<string>; held: Drag | null;
  grab: Grab; pick(id: string): void; hover(id: string): void;
}) {
  // a line that is followed lights only itself in its own gap
  const own = wires.some((w) => w.id === focus);
  const on = (w: Wire) => !!focus && (own ? w.id === focus : lit.has(w.from) && lit.has(w.to));
  const take = (e: ReactPointer<Element>, d: Drag) => {
    const r = e.currentTarget.closest("svg")!.getBoundingClientRect();
    grab(e, d.kind === "send" && e.clientX < r.left + r.width * 0.35 ? { ...d, back: true } : d);
  };
  return (
    <svg className="sm-wires" viewBox={`0 0 100 ${height}`} preserveAspectRatio="none" style={{ height }} aria-hidden>
      {wires.map((w) => {
        const y1 = a.get(w.from);
        const y2 = b.get(w.to);
        if (y1 === undefined || y2 === undefined) return null;
        const [p, q] = [y1 + ROW / 2, y2 + ROW / 2];
        // as css and not as an attribute, only that slides when the boxes do
        const d = { d: `path("M0 ${p} C50 ${p} 50 ${q} 100 ${q}")` } as CSSProperties;
        return (
          <g
            key={w.id}
            style={tint(w.color)}
            data-meter={w.off ? undefined : w.sound}
            data-live-of={w.off ? "" : (w.sound ?? "")}
            data-off={w.off}
            data-lit={!focus || on(w)}
            data-on={on(w)}
            data-held={!!held?.pull && w.from === held.from && w.to === held.was}
          >
            <path className="sm-wire-line" style={d} />
            {w.off ? null : <path className="sm-wire-run" style={d} />}
            {w.drag ? (
              <path
                className="sm-wire-grip"
                style={d}
                onPointerDown={(e) => take(e, w.drag!)}
                onPointerEnter={() => hover(w.id)}
                onPointerLeave={() => hover("")}
                onClick={(e) => (e.stopPropagation(), pick(w.id))}
              />
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}
