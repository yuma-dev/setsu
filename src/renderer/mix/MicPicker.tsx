import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Check, RotateCcw, Search, X, ZoomIn, ZoomOut } from "lucide-react";
import { MicArt, builder, codeOf, finishOf, lookOf, micLookOf, startCode } from "./mics";
import { BRANDS, MODELS, SHAPES, fullName, micFor, micOf, searchMics, type MicModel } from "./micLibrary";
import { tint } from "./parts";

const AXES = [["body", "Body"], ["head", "Grille"], ["mount", "Mount"]] as const;

type Way = "real" | "build" | "shape";
// the pictures on the three cards, so each one shows what is behind it
const WAYS: [Way, string, string, string[]][] = [
  ["real", "Find your mic", `${MODELS.length} mics and headsets, ${BRANDS.length} brands`, ["lib-hyperx-quadcast-2-s", "lib-shure-sm7b", "lib-razer-blackshark-v3"]],
  ["build", "Build your own", "Pick the body, grille, mount and colour", ["b-0321", "b-2232", "b-4549"]],
  ["shape", "Simple shapes", `${SHAPES.length} plain ones that fit any mic`, ["lib-shape-condenser", "lib-shape-handheld", "headset"]],
];

// the picture of one mic: the real one, your own from parts, or a plain shape
export default function MicPicker({ look, name, device, color, pick, close }: { look: string | undefined; name: string; device: string; color: string; pick(look: string): void; close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [way, setWay] = useState<Way>(codeOf(look) ? "build" : "real");
  // before the effects inside, they focus and scroll and need it on screen
  useLayoutEffect(() => dialog.current?.showModal(), []);
  const use = (next: string) => {
    pick(next);
    close();
  };
  return (
    <dialog
      ref={dialog}
      className="sm-picker sm-micpicker"
      style={tint(color)}
      aria-label={"Picture for " + name}
      onClose={close}
      // a click that starts in the box and ends outside is a drag, not a dismiss
      onPointerDown={(e) => e.target === dialog.current && close()}
    >
      <div className="sm-picker-in">
        <header>
          <strong>Picture for {name}</strong>
          <button className="sm-icon-btn" aria-label="Close" onClick={close}>
            <X />
          </button>
        </header>
        <div className="sm-ways" role="tablist" aria-label="Kind of picture">
          {WAYS.map(([id, title, about, art]) => (
            <button key={id} role="tab" aria-selected={way === id} onClick={() => setWay(id)}>
              <span className="sm-ways-art">
                {art.map((a) => (
                  <MicArt key={a} look={a} />
                ))}
              </span>
              <span>
                <strong>{title}</strong>
                <small>{about}</small>
              </span>
            </button>
          ))}
        </div>
        {way === "real" ? <Real look={look} device={device} use={use} go={setWay} /> : null}
        {way === "build" ? <Builder initial={startCode(look)} use={(code) => use(lookOf(code))} cancel={close} /> : null}
        {way === "shape" ? (
          <div className="sm-library sm-shapes">
            <Tiles list={SHAPES} look={look} use={use} label="Simple shapes" />
          </div>
        ) : null}
      </div>
    </dialog>
  );
}

function Tiles({ list, look, use, label, full }: { list: MicModel[]; look: string | undefined; use(look: string): void; label: string; full?: boolean }) {
  const on = codeOf(look) ? null : micOf(look).id;
  return (
    <div className="sm-models" role="radiogroup" aria-label={label}>
      {list.map((m) => (
        <button key={m.id} role="radio" aria-checked={on === m.id} onClick={() => use(micLookOf(m))}>
          <MicArt look={micLookOf(m)} lazy />
          <span>{full ? fullName(m) : m.name}</span>
        </button>
      ))}
    </div>
  );
}

const KINDS = [["all", "All"], ["mic", "Mics"], ["headset", "Headsets"]] as const;

function Real({ look, device, use, go }: { look: string | undefined; device: string; use(look: string): void; go(way: Way): void }) {
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<(typeof KINDS)[number][0]>("all");
  const [at, setAt] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const hits = useMemo(() => searchMics(query).filter((m) => kind === "all" || (m.kind === "headset") === (kind === "headset")), [query, kind]);
  const groups = useMemo(() => new Map(BRANDS.map((b) => [b, hits.filter((m) => m.brand === b)])), [hits]);
  const shapes = query.trim() ? hits.filter((m) => !m.brand) : [];
  const yours = query.trim() ? undefined : micFor(device);
  const section = (brand: string) => list.current?.querySelector<HTMLElement>(`[data-brand="${brand}"]`);
  const spy = () => {
    const box = list.current!;
    const end = box.scrollTop + box.clientHeight >= box.scrollHeight - 2;
    const seen = [...box.querySelectorAll<HTMLElement>("[data-brand]")].filter((s) => end || s.offsetTop - box.offsetTop <= box.scrollTop + 40);
    setAt(seen[seen.length - 1]?.dataset.brand ?? "");
  };
  const search = useRef<HTMLInputElement>(null);
  // opens at the picture in use, or at the top when windows says it is another mic
  useEffect(() => {
    search.current?.focus();
    if (yours && yours.id !== micOf(look).id) return;
    list.current?.querySelector('[data-brand] [aria-checked="true"]')?.scrollIntoView({ block: "center" });
  }, []);
  useEffect(() => {
    if (query) list.current!.scrollTop = 0;
    spy();
  }, [query, kind]);
  return (
    <>
      <div className="sm-find">
        <label>
          <Search />
          <input ref={search} type="search" placeholder="Search a brand or model, like QuadCast or SM7B" aria-label="Search a brand or model" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        <div className="sm-seg" role="group" aria-label="Show">
          {KINDS.map(([id, label]) => (
            <button key={id} aria-pressed={kind === id} onClick={() => setKind(id)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="sm-shelf">
        <nav className="sm-brands" aria-label="Brands">
          {BRANDS.map((b) => {
            const n = groups.get(b)!.length;
            return (
              <button key={b} disabled={!n} aria-current={at === b || undefined} onClick={() => section(b)?.scrollIntoView({ block: "start" })}>
                {b} <small>{n || ""}</small>
              </button>
            );
          })}
        </nav>
        <div className="sm-library" ref={list} onScroll={spy}>
          {yours ? (
            <section>
              <h3>Looks like yours</h3>
              <Tiles list={[yours]} look={look} use={use} label="Looks like yours" full />
            </section>
          ) : null}
          {BRANDS.map((b) => {
            const mics = groups.get(b)!;
            return mics.length ? (
              <section key={b} data-brand={b} style={{ "--n": mics.length } as CSSProperties}>
                <h3>{b}</h3>
                <Tiles list={mics} look={look} use={use} label={b} />
              </section>
            ) : null;
          })}
          {shapes.length ? (
            <section>
              <h3>{hits.length > shapes.length ? "Simple shapes" : "No picture of that one, this comes close"}</h3>
              <Tiles list={shapes} look={look} use={use} label="Simple shapes" />
            </section>
          ) : null}
          <div className="sm-missing">
            <span>{hits.length ? "Yours is not here?" : `Nothing called "${query.trim()}".`}</span>
            <button onClick={() => go("build")}>Build your own</button>
            <button onClick={() => go("shape")}>Use a simple shape</button>
          </div>
        </div>
      </div>
    </>
  );
}

function Builder({ initial, use, cancel }: { initial: string; use(code: string): void; cancel(): void }) {
  const [draft, setDraft] = useState(initial);
  const [zoom, setZoom] = useState(false);
  const swap = (axis: number, index: number) => draft.slice(0, axis) + index + draft.slice(axis + 1);
  const [body, head, mount] = AXES.map(([axis], i) => builder[axis][Number(draft[i])]);
  const finish = finishOf(draft);
  const setFinish = (token: string) => setDraft(draft.slice(0, 3) + token);
  const label = zoom ? "Show the whole mic" : "Look at the grille";
  // where the grille sits, hanging mics point left
  const focus = mount === "Hanging" || mount === "Upright" ? "27% 53%" : "50% 24%";
  return (
    <>
      <div className="sm-builder">
        <div className="sm-sample">
          <button
            className="sm-zoom"
            aria-label={label}
            title={label}
            aria-pressed={zoom}
            onClick={() => setZoom(!zoom)}
            onPointerMove={(e) => {
              if (!zoom) return;
              const r = e.currentTarget.getBoundingClientRect();
              e.currentTarget.style.setProperty("--focus", `${((e.clientX - r.left) / r.width) * 100}% ${((e.clientY - r.top) / r.height) * 100}%`);
            }}
            onPointerLeave={(e) => e.currentTarget.style.removeProperty("--focus")}
          >
            <MicArt look={lookOf(draft)} className="sm-large" style={{ transformOrigin: `var(--focus, ${focus})` }} />
            <span>{zoom ? <ZoomOut /> : <ZoomIn />}</span>
          </button>
          <div className="sm-sample-as">
            <span className="sm-card-tile sm-card-art">
              <MicArt look={lookOf(draft)} />
            </span>
            <div>
              <strong>{body}</strong>
              <small>{mount}, {head.toLowerCase()} grille</small>
            </div>
          </div>
        </div>
        <div className="sm-parts">
          {AXES.map(([axis, title], i) => (
            <div key={axis} role="group" aria-label={title}>
              <div className="sm-part-label">{title}</div>
              <div className="sm-options">
                {builder[axis].map((part, j) => (
                  <button key={part} aria-pressed={Number(draft[i]) === j} onClick={() => setDraft(swap(i, j))}>
                    <MicArt look={lookOf(swap(i, j))} />
                    {part}
                  </button>
                ))}
              </div>
            </div>
          ))}
          <div role="group" aria-label="Finish">
            <div className="sm-part-label">
              Finish <small>{finish.name}</small>
            </div>
            <div className="sm-colors">
              {builder.finish.map((part, j) => {
                const on = draft.slice(3) === j.toString(16);
                return (
                  <button key={part} title={part} aria-label={part} role="radio" aria-checked={on} style={{ background: builder.swatches[j] }} onClick={() => setFinish(j.toString(16))}>
                    {on ? <Check /> : null}
                  </button>
                );
              })}
              <label className="sm-custom" title="Any colour" aria-checked={draft[3] === "#"} style={draft[3] === "#" ? { background: finish.color } : undefined}>
                <input type="color" aria-label="Any colour" value={finish.color} onChange={(e) => setFinish(e.target.value)} />
              </label>
            </div>
          </div>
        </div>
      </div>
      <footer className="sm-actions">
        <button disabled={initial === draft} onClick={() => setDraft(initial)}>
          <RotateCcw /> Reset
        </button>
        <button onClick={cancel}>Cancel</button>
        <button className="sm-apply" onClick={() => use(draft)}>Use this mic</button>
      </footer>
    </>
  );
}
