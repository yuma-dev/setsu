import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointer, type ReactNode } from "react";
import { Headphones, Settings2, Unplug, VolumeX, X } from "lucide-react";
import Icon from "./Icon";
import { addMeters, call, deck, refresh } from "./engine";
import { MicArt } from "./mics";
import { GROUPS, appName, type Mix, type MixState, type Source } from "./model";
import { APP_DRAG, AppIcon, HSlider, Tile, addSend, setSend, tint } from "./parts";

const ROW = 54;
const GAP = 10;
const NOWHERE = "PCM_IN_01_V_00_SD2";
const GREY = "#a9adb8";
// an app that went quiet stays on its own this long, then it is back with the others
const KEEP = 60000;
// an app turned far down still counts, only the noise of an open stream does not
const FAINT = 0.0001;

/** what is in the hand. `was` is where the line it was taken from ended, without it a new line is drawn */
type Drag = { kind: "app"; from: string; path: string; was: string } | { kind: "send"; from: string; was?: string } | { kind: "out"; from: string; was?: string };
type Wire = { id: string; from: string; to: string; color: string; level: number; off: boolean; drag?: Drag; sound?: string };
/** an app that was just heard. place is a source id or "direct <device>" */
type Heard = { id: string; path: string; place: string; device: string };
type Note = { text: string; undo?(): unknown };
type Grab = (e: ReactPointer<Element>, d: Drag) => void;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const outOf = (m: Mix) => (m.output && m.output !== NOWHERE ? "out " + m.output : "");
const goes = (s: Source, m: Mix) => !!s.sends[m.id] && !s.sends[m.id].muted;

// where a sound comes from and where it ends up, left to right. what sounds right now is lit, a click
// on anything leaves only its way, and dragging a line or a box sends it somewhere else
export default function Flow({ state, onSource, onMix }: { state: MixState; onSource(s: Source): void; onMix(m: Mix): void }) {
  const [picked, pick] = useState("");
  const [hover, setHover] = useState("");
  const [note, setNote] = useState<Note | null>(null);
  const { heard, moved, hold } = useHeard(state, setNote);
  useEffect(() => {
    if (!note) return;
    const t = window.setTimeout(() => setNote(null), 9000);
    return () => clearTimeout(t);
  }, [note]);

  const { sources, mixes } = state;
  const grid = useRef<HTMLDivElement>(null);
  const { drag, over, grab, ghost } = useDrag(grid, hold, targets, drop);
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
      return !own.length || quiet.get(s.id)!.length ? [...own, "in " + s.id] : own;
    }),
    ...heard.filter((h) => direct.includes(h.place)).map((h) => h.id),
  ];
  const used = [...new Set(mixes.map(outOf).filter(Boolean))];
  // the other speakers only show up while there is a line to put on them
  const spare = drag?.kind === "out" ? state.outputs.map((o) => "out " + o.id).filter((id) => !used.includes(id)) : [];
  const outName = (id: string) => state.outputs.find((o) => "out " + o.id === id)?.name ?? "Not plugged in";

  const feeds: Wire[] = [
    ...heard.map((h): Wire => {
      const s = sources.find((s) => s.id === h.place);
      return { id: h.id + ">", from: h.id, to: h.place, color: s?.color ?? GREY, level: 0.6, off: !!s?.muted, sound: h.id, drag: appOf(h) };
    }),
    ...sources
      .filter((s) => starts.includes("in " + s.id))
      .map((s): Wire => ({ id: "in " + s.id + ">", from: "in " + s.id, to: s.id, color: s.color, level: 0.4, off: s.muted, sound: s.kind === "mic" ? s.id : undefined, drag: onlyApp(s, quiet.get(s.id)!) })),
  ];
  const sends = sources.flatMap((s) =>
    mixes.filter((m) => goes(s, m)).map((m): Wire => ({ id: s.id + ">" + m.id, from: s.id, to: m.id, color: s.color, level: s.sends[m.id].level, off: s.muted || m.muted, sound: `send ${s.id} ${m.id}`, drag: { kind: "send", from: s.id, was: m.id } })),
  );
  const plays = mixes.filter(outOf).map((m): Wire => ({ id: m.id + ">", from: m.id, to: outOf(m), color: m.color, level: m.level, off: m.muted, sound: "mix " + m.id, drag: { kind: "out", from: m.id, was: outOf(m) } }));
  const wires = [...feeds, ...sends, ...plays];

  const line = sends.find((w) => w.id === picked);
  // what was picked can be gone, an app that went quiet or a deleted source
  const focus = drag ? "" : picked && [...wires.flatMap((w) => [w.id, w.from, w.to]), ...sources.map((s) => s.id)].includes(picked) ? picked : hover;
  const lit = trace(focus, wires);

  const tall = Math.max(starts.length, sources.length + direct.length, mixes.length, used.length, 1);
  const step = ROW + GAP;
  // short columns sit in the middle, the wires stay shorter. spare ones fill the room around them
  const place = (ids: string[], extra: string[] = []) => {
    const top = (tall - ids.length) / 2;
    const first = Math.floor(top);
    const slots = Array.from({ length: tall + extra.length }, (_, i) => i).filter((i) => i < first || i >= first + ids.length);
    return new Map([...ids.map((id, i): [string, number] => [id, (top + i) * step]), ...extra.map((id, i): [string, number] => [id, (slots[i] + top - first) * step])]);
  };
  const at = [place(starts), place([...sources.map((s) => s.id), ...direct]), place(mixes.map((m) => m.id)), place(used, spare)];
  const height = Math.max(tall * step, ...[...at[3].values()].map((top) => top + step)) - GAP;

  function targets(d: Drag) {
    if (d.kind === "app") return sources.filter((s) => s.kind === "source" && s.id !== d.was).map((s) => s.id);
    if (d.kind === "send") return mixes.filter((m) => !goes(sources.find((s) => s.id === d.from)!, m)).map((m) => m.id);
    return state.outputs.map((o) => "out " + o.id).filter((id) => id !== outOf(mixes.find((m) => m.id === d.from)!));
  }

  // to is empty when it was let go over nothing. every change can be taken back from the line on top
  function drop(d: Drag, to: string) {
    if (d.kind === "app") {
      const s = sources.find((s) => s.id === to);
      if (!s) return;
      const from = sources.find((s) => s.id === d.was);
      const mine = !!from && from.apps.some((p) => same(p, d.path)) && !from.sorted.some((p) => same(p, d.path));
      const route = async (channel: string | null, auto: boolean, place: string) => {
        moved(d.path, place);
        await call({ cmd: "app_route", path: d.path, channel, ...(auto ? { auto } : {}) });
        await refresh();
      };
      void route(s.id, false, s.id).catch(() => undefined);
      // where an app with its own speaker came from is not ours to set
      return setNote({ text: `${appName(d.path)} plays into ${s.name} now` + (s.muted ? ", which is muted" : ""), undo: from ? () => route(mine || !from.isDefault ? from.id : null, !mine, from.id) : undefined });
    }
    if (d.kind === "send") {
      const s = sources.find((s) => s.id === d.from)!;
      const old = mixes.find((m) => m.id === d.was);
      const next = mixes.find((m) => m.id === to);
      if (!old && !next) return;
      const level = old && s.sends[old.id].level;
      const before = next && s.sends[next.id]?.level;
      if (next) void (level === undefined ? addSend(s, next.id) : setSend(s, next.id, { muted: false, level }));
      if (old) void setSend(s, old.id, { muted: true });
      pick("");
      return setNote({
        text: !next ? `${s.name} is out of ${old!.name}` : old ? `${s.name} plays in ${next.name} now, not in ${old.name}` : `${s.name} plays in ${next.name} too`,
        undo: () => {
          if (old) void setSend(s, old.id, { muted: false, level });
          if (next) void setSend(s, next.id, { muted: true, ...(before && !s.linked ? { level: before } : {}) });
        },
      });
    }
    const m = mixes.find((m) => m.id === d.from)!;
    // your own mix always plays somewhere
    if (!to && (!d.was || m.kind === "headphones")) return;
    const play = (id: string) => deck("setOutputDevice", { mixId: m.id, id: id || (m.kind === "stream" ? NOWHERE : "off") });
    const was = m.output;
    void play(to.slice(4));
    setNote({ text: to ? `${m.name} plays on ${short(outName(to))} now` : `${m.name} is not played on a speaker now`, undo: () => play(was) });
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
      if (was !== id) drop({ kind: "app", from: "", path, was }, id);
    },
  });

  const node = (column: number, id: string, color: string, body: ReactNode, extra: { off?: boolean; label: string; sound?: string; drag?: Drag; app?: boolean }) => (
    <button
      key={id}
      className="sm-stop"
      style={{ ...tint(color), top: at[column].get(id) } as CSSProperties}
      data-stop={id}
      data-lit={!focus || lit.has(id)}
      data-off={extra.off}
      data-live-of={extra.sound}
      data-drag={!!extra.drag}
      data-held={drag?.from === id}
      data-target={drag ? targets(drag).includes(id) : undefined}
      data-over={over === id}
      aria-pressed={picked === id}
      aria-label={extra.label}
      onPointerDown={(e) => extra.drag && grab(e, extra.drag)}
      onPointerEnter={() => setHover(id)}
      onPointerLeave={() => setHover("")}
      onClick={(e) => (e.stopPropagation(), setNote(null), pick(picked === id ? "" : id))}
      {...(extra.app ? fromRail(id) : {})}
    >
      {body}
    </button>
  );
  const lines = (list: Wire[], from: number) => (
    <Wires
      wires={list} a={at[from]} b={at[from + 1]} height={height} focus={focus} lit={lit} held={drag} grab={grab} hover={setHover}
      pick={(id) => (setNote(null), pick(id))}
    />
  );

  const source = sources.find((s) => s.id === picked.replace(/^in /, ""));
  const mix = mixes.find((m) => m.id === picked);
  const app = heard.find((h) => h.id === picked);
  const lineOf = line && { source: sources.find((s) => s.id === line.from)!, mix: mixes.find((m) => m.id === line.to)! };
  const say = () => {
    if (drag) return hint(drag, over, mixes);
    if (note) return note.text;
    if (app) return sayApp(app, sources, mixes);
    if (source) return sayOut(source, mixes);
    if (mix) return sayIn(mix, sources);
    if (lineOf) return `${lineOf.source.name} in ${lineOf.mix.name}`;
    if (used.includes(picked)) return `${short(outName(picked))} plays ${list(mixes.filter((m) => outOf(m) === picked).map((m) => m.name))}`;
    if (direct.includes(picked)) return `No mix gets this, it plays on ${short(picked.slice(7))} itself. Drag the app onto a source to change that`;
    return "Moving dots are what plays right now. Drag a line to send it somewhere else, or off to nothing to take it out";
  };
  return (
    <section className="sm-flow" data-dragging={!!drag} onClick={() => pick("")}>
      <div className="sm-flow-say" aria-live="polite" onClick={(e) => e.stopPropagation()}>
        <p>{say()}</p>
        {drag ? null : note ? (
          note.undo ? <button onClick={() => (setNote(null), void Promise.resolve(note.undo!()).catch(() => undefined))}>Undo</button> : null
        ) : lineOf ? (
          <>
            <span className="sm-flow-level">
              <HSlider key={picked} label={say()} value={line.level} number onChange={(v) => void setSend(lineOf.source, lineOf.mix.id, { level: v })} />
            </span>
            <button onClick={() => drop(line.drag!, "")}>
              <Unplug /> Take out
            </button>
          </>
        ) : source || mix ? (
          <button onClick={() => (source ? onSource(source) : onMix(mix!))}>
            <Settings2 /> {source ? "Settings" : "Open in the mixer"}
          </button>
        ) : null}
        {picked && !drag && !note ? (
          <button aria-label="Show everything" title="Show everything" onClick={() => pick("")}>
            <X />
          </button>
        ) : null}
      </div>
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
              if (h) {
                return node(0, id, sources.find((s) => s.id === h.place)?.color ?? GREY, <Playing id={id} path={h.path} />, { label: appName(h.path), sound: id, drag: appOf(h) });
              }
              const s = sources.find((s) => "in " + s.id === id)!;
              const apps = quiet.get(s.id)!;
              return node(0, id, s.color, <Feeds source={s} apps={apps} grab={grab} />, { off: s.muted, label: "What plays into " + s.name, sound: s.kind === "mic" ? s.id : undefined, drag: onlyApp(s, apps) });
            })}
          </div>
          {lines(feeds, 0)}
          <div className="sm-flow-col">
            {sources.map((s) =>
              node(1, s.id, s.color, (
                <>
                  {s.kind === "mic" ? <span className="sm-micart sm-micart-sm"><MicArt look={s.mic} /></span> : <Tile icon={s.icon} color={s.color} size={32} />}
                  <span className="sm-titles">
                    <strong>{s.name}</strong>
                    <small>{s.muted ? "Muted" : levels(s, mixes)}</small>
                  </span>
                  {s.muted ? <VolumeX className="sm-stop-off" /> : null}
                  <i className="sm-beat" data-meter={s.id} aria-hidden />
                </>
              ), { off: s.muted, label: s.name, sound: s.id, drag: { kind: "send", from: s.id }, app: s.kind === "source" }),
            )}
            {direct.map((id) =>
              node(1, id, GREY, (
                <span className="sm-titles">
                  <strong>Not through Setsu</strong>
                  <small title={id.slice(7)}>Straight to {short(id.slice(7))}</small>
                </span>
              ), { label: "Not through Setsu, straight to " + id.slice(7) }),
            )}
          </div>
          {lines(sends, 1)}
          <div className="sm-flow-col">
            {mixes.map((m) =>
              node(2, m.id, m.color, (
                <>
                  <span className="sm-card-tile">{m.picture ? <MicArt look={m.picture} /> : <Icon name={m.icon} />}</span>
                  <span className="sm-titles">
                    <strong>{m.name}</strong>
                    <small>{m.muted ? "Muted" : pct(m.level) + (outOf(m) ? "" : ", a mic for apps")}</small>
                  </span>
                  {m.muted ? <VolumeX className="sm-stop-off" /> : null}
                  <i className="sm-beat" data-meter={"mix " + m.id} aria-hidden />
                </>
              ), { off: m.muted, label: m.name, sound: "mix " + m.id, drag: { kind: "out", from: m.id } }),
            )}
          </div>
          {lines(plays, 2)}
          <div className="sm-flow-col">
            {[...used, ...spare].map((id) =>
              node(3, id, GREY, (
                <>
                  <span className="sm-card-tile"><Headphones /></span>
                  <span className="sm-titles">
                    <strong title={outName(id)}>{short(outName(id))}</strong>
                    <small>{parts(outName(id))[1]}</small>
                  </span>
                </>
              ), { label: outName(id), sound: used.includes(id) ? id : undefined }),
            )}
          </div>
          <svg className="sm-flow-ghost" style={tint(colorOf(drag, state))} aria-hidden>
            <path ref={ghost} />
          </svg>
        </div>
      </div>
    </section>
  );
}

const pct = (v: number) => Math.round(v * 100) + "%";
const list = (names: string[]) => (names.length < 2 ? (names[0] ?? "nothing") : names.slice(0, -1).join(", ") + " and " + names[names.length - 1]);
// "Headphones (3- Arctis Nova Pro Wireless)" is the part in brackets, "Smart TV (NVIDIA High Definition Audio)" the other
const parts = (name: string) => {
  const [, kind, device] = name.match(/^(.*?) \((?:\d+- )?(.+)\)$/) ?? [];
  if (!kind) return [name, "Speaker"];
  return /^(\d+- )?(speakers?|headphones?|headset|microphone|lautsprecher|kopfh.rer|mikrofon)\b/i.test(kind) ? [device, kind] : [kind, device];
};
const short = (name: string) => parts(name)[0];
// windows' own dings have no exe a rule could go by
const appOf = (h: Heard): Drag | undefined => (/[\\/]/.test(h.path) ? { kind: "app", from: h.id, path: h.path, was: h.place } : undefined);
// a box with one app in it is a handle for that app
const onlyApp = (s: Source, apps: string[]): Drag | undefined => (apps.length === 1 ? { kind: "app", from: "in " + s.id, path: apps[0], was: s.id } : undefined);
const colorOf = (d: Drag | null, state: MixState) =>
  (d?.kind === "app" ? state.sources.find((s) => s.id === d.was) : [...state.sources, ...state.mixes].find((x) => x.id === d?.from))?.color ?? GREY;

const inMixes = (s: Source, mixes: Mix[]) => mixes.filter((m) => goes(s, m));
function levels(s: Source, mixes: Mix[]) {
  const all = [...new Set(inMixes(s, mixes).map((m) => Math.round(s.sends[m.id].level * 100)))].sort((a, b) => a - b);
  return !all.length ? "Not in any mix" : all.length === 1 ? all[0] + "%" : `${all[0]} to ${all[all.length - 1]}%`;
}
const heardIn = (s: Source, mixes: Mix[]) => list(inMixes(s, mixes).map((m) => `${pct(s.sends[m.id].level)} in ${m.name}`));
function sayOut(s: Source, mixes: Mix[]) {
  if (s.muted) return `${s.name} is muted`;
  return inMixes(s, mixes).length ? `${s.name} plays at ${heardIn(s, mixes)}` : `${s.name} is not in any mix`;
}
function sayApp(h: Heard, sources: Source[], mixes: Mix[]) {
  const s = sources.find((s) => s.id === h.place);
  if (!s) return `${appName(h.path)} plays straight to ${short(h.device)}, no mix gets it`;
  return `${appName(h.path)} plays into ${s.name}, ` + (s.muted ? "which is muted" : inMixes(s, mixes).length ? "at " + heardIn(s, mixes) : "which is not in any mix");
}
function sayIn(m: Mix, sources: Source[]) {
  const from = sources.filter((s) => goes(s, m) && !s.muted);
  return m.muted ? `${m.name} is muted` : `${m.name} has ${list(from.map((s) => `${s.name} at ${pct(s.sends[m.id].level)}`))}`;
}
function hint(d: Drag, over: string, mixes: Mix[]) {
  if (over) return "Let go to connect them";
  if (d.kind === "app") return `Drop ${appName(d.path)} on a source`;
  if (d.kind === "send") return d.was ? "Drop it on another mix, or on nothing to take it out" : "Drop it on a mix";
  return d.was && mixes.find((m) => m.id === d.from)?.kind !== "headphones" ? "Drop it on another speaker, or on nothing to stop playing it" : "Drop it on a speaker";
}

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

// the apps heard in the last moments, each with the speaker it really plays on, and the levels the
// engine has no meter for: a send, a mix and a speaker are what goes into them
function useHeard(state: MixState, say: (n: Note) => void) {
  const [heard, setHeard] = useState<Heard[]>([]);
  const rows = useRef(new Map<string, Heard & { last: number }>());
  const hold = useRef(false);
  const waiting = useRef<{ path: string; to: string; at: number } | null>(null);
  const latest = useRef({ state, say });
  latest.current = { state, say };
  const show = () => setHeard([...rows.current.values()].map(({ id, path, place, device }) => ({ id, path, place, device })));
  useEffect(() => {
    let stale = false;
    addMeters((peaks, apps) => {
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
        // one that went on somewhere else is not kept here as well
        const left = (r: Heard & { last: number }) => [...rows.current.values()].some((o) => same(o.path, r.path) && o.last > r.last + 1000);
        for (const [id, r] of rows.current) if (now - r.last > KEEP || left(r)) rows.current.delete(id), (stale = true);
        if (stale) show(), (stale = false);
      }

      const loudest = (list: number[][]): [number, number] => [Math.max(0, ...list.map((p) => p[0])), Math.max(0, ...list.map((p) => p[1]))];
      const at = (p: number[] | undefined, level: number) => (p ?? [0, 0]).map((v) => v * level ** 1.75);
      const speakers = new Map<string, number[][]>();
      for (const m of state.mixes) {
        const parts = state.sources.filter((s) => goes(s, m)).map((s) => {
          const p = at(peaks.get(s.id), s.muted || m.muted ? 0 : s.sends[m.id].level);
          peaks.set(`send ${s.id} ${m.id}`, [p[0], p[1]]);
          return p;
        });
        const p = loudest(parts.map((p) => at(p, m.level)));
        peaks.set("mix " + m.id, p);
        const out = outOf(m);
        if (out) speakers.set(out, [...(speakers.get(out) ?? []), p]);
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
  return { heard, moved, hold };
}

// a line from its box to the pointer. it catches on a box it can end on, the page only renders when
// that box changes
function useDrag(grid: React.RefObject<HTMLDivElement | null>, hold: React.MutableRefObject<boolean>, targets: (d: Drag) => string[], drop: (d: Drag, to: string) => void) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const [over, setOver] = useState("");
  const ghost = useRef<SVGPathElement>(null);
  const fns = useRef({ targets, drop });
  fns.current = { targets, drop };
  const pointer = useRef({ x: 0, y: 0 });
  const box = (id: string) => grid.current?.querySelector(`[data-stop="${CSS.escape(id)}"]`)?.getBoundingClientRect();
  const draw = (d: Drag, to: string) => {
    const g = grid.current?.getBoundingClientRect();
    const a = box(d.from);
    const b = to ? box(to) : undefined;
    if (!a || !g) return;
    const [x1, y1] = [a.right - g.left, a.top + a.height / 2 - g.top];
    const [x2, y2] = b ? [b.left - g.left, b.top + b.height / 2 - g.top] : [pointer.current.x - g.left, pointer.current.y - g.top];
    const bend = Math.max(24, Math.abs(x2 - x1) / 2);
    ghost.current?.setAttribute("d", `M${x1} ${y1} C${x1 + bend} ${y1} ${x2 - bend} ${y2} ${x2} ${y2}`);
  };
  useLayoutEffect(() => {
    if (drag) draw(drag, over);
    else ghost.current?.removeAttribute("d");
  });
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);

  const grab: Grab = (e, d) => {
    if (e.button) return;
    e.stopPropagation();
    const from = [e.clientX, e.clientY];
    let moved = false;
    let to = "";
    const done = new AbortController();
    const end = () => {
      done.abort();
      stop.current = null;
      hold.current = false;
      setDrag(null);
      setOver("");
      if (!moved) return;
      // letting go over a box is not a click on it
      const eat = (c: MouseEvent) => (c.stopPropagation(), c.preventDefault());
      window.addEventListener("click", eat, { capture: true, once: true });
      window.setTimeout(() => window.removeEventListener("click", eat, true), 0);
    };
    stop.current = end;
    const on = { signal: done.signal };
    window.addEventListener("pointermove", (e) => {
      pointer.current = { x: e.clientX, y: e.clientY };
      if (!moved) {
        if (Math.hypot(e.clientX - from[0], e.clientY - from[1]) < 5) return;
        moved = hold.current = true;
        setDrag(d);
      }
      const hit = fns.current.targets(d).find((id) => {
        const r = box(id);
        return r && e.clientX > r.left - 24 && e.clientX < r.right + 12 && e.clientY > r.top - GAP / 2 && e.clientY <= r.bottom + GAP / 2;
      }) ?? "";
      if (hit !== to) setOver((to = hit));
      draw(d, to);
    }, on);
    window.addEventListener("pointerup", (e) => {
      const own = d.was ? box(d.was) : undefined;
      const near = !!own && e.clientX > own.left - 30 && e.clientX < own.right + 12 && e.clientY > own.top - 6 && e.clientY < own.bottom + 6;
      // back on the box it came from, or hardly pulled off it
      const back = !to && (near || Math.hypot(e.clientX - from[0], e.clientY - from[1]) < 40);
      end();
      if (moved && !back) fns.current.drop(d, to);
    }, on);
    window.addEventListener("pointercancel", end, on);
    // before the page's own escape
    window.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !moved) return;
      e.stopImmediatePropagation();
      end();
    }, { ...on, capture: true });
  };
  return { drag, over, grab, ghost };
}

function Playing({ id, path }: { id: string; path: string }) {
  return (
    <>
      <AppIcon path={path} size={26} />
      <span className="sm-titles">
        <strong>{appName(path)}</strong>
        <small className="sm-stop-now">Playing</small>
        <small className="sm-stop-was">Quiet</small>
      </span>
      <i className="sm-beat" data-meter={id} aria-hidden />
    </>
  );
}

function Feeds({ source: s, apps, grab }: { source: Source; apps: string[]; grab: Grab }) {
  if (s.kind === "mic")
    return (
      <>
        <span className="sm-titles">
          <strong>{short(s.device)}</strong>
          <small>Mic</small>
        </span>
        <i className="sm-beat" data-meter={s.id} aria-hidden />
      </>
    );
  if (!apps.length)
    return (
      <span className="sm-titles sm-stop-empty">
        <strong>{s.groups.length ? list(s.groups.map((g) => GROUPS[g])) : "No apps yet"}</strong>
        <small>{s.groups.length ? "Come here on their own" : "Drag one onto the source"}</small>
      </span>
    );
  return (
    <>
      <span className="sm-stop-apps">
        {apps.slice(0, 3).map((p) => (
          <span key={p} className="sm-stop-app" title={`Drag ${appName(p)} onto another source`} onPointerDown={(e) => grab(e, { kind: "app", from: "in " + s.id, path: p, was: s.id })}>
            <AppIcon path={p} size={22} />
          </span>
        ))}
      </span>
      <span className="sm-titles sm-stop-empty">
        <strong>{apps.slice(0, apps.length > 2 ? 1 : 2).map(appName).join(", ")}</strong>
        <small>{apps.length > 2 ? `and ${apps.length - 1} more, quiet` : "Quiet"}</small>
      </span>
    </>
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
            style={{ ...tint(w.color), "--thick": 1.25 + 1.75 * w.level } as CSSProperties}
            data-live-of={w.off ? "" : (w.sound ?? "")}
            data-off={w.off}
            data-lit={!focus || on(w)}
            data-on={on(w)}
            data-held={!!held?.was && w.from === held.from && w.to === held.was}
          >
            <path className="sm-wire-line" style={d} />
            {w.off ? null : <path className="sm-wire-run" style={d} />}
            {w.drag ? (
              <path
                className="sm-wire-grip"
                style={d}
                onPointerDown={(e) => grab(e, w.drag!)}
                onPointerEnter={() => hover(w.id)}
                onPointerLeave={() => hover("")}
                onClick={(e) => (e.stopPropagation(), pick(w.drag!.kind === "send" ? w.id : w.from))}
              />
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}
