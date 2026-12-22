import { useEffect, useRef, useState } from "react";
import { Check, RotateCcw, X, ZoomIn, ZoomOut } from "lucide-react";
import { MicArt, builder, codeOf, finishOf, lookOf, micImage, micLookOf, startCode } from "./mics";
import { searchMics, type MicModel } from "./micLibrary";
import { tint } from "./parts";

const GROUPS: [MicModel["group"], string][] = [["model", "Microphones"], ["shape", "Shapes"], ["simple", "Not a mic on a stand"]];
const AXES = [["body", "Body"], ["head", "Grille"], ["mount", "Mount"]] as const;

// the picture of one mic: a library of real ones and general shapes, or your own from parts
export default function MicPicker({ look, name, color, pick, close }: { look: string | undefined; name: string; color: string; pick(look: string): void; close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<"library" | "build">(codeOf(look) ? "build" : "library");
  useEffect(() => dialog.current?.showModal(), []);
  const use = (next: string) => {
    pick(next);
    close();
  };
  return (
    <dialog
      ref={dialog}
      className="sm-picker"
      style={tint(color)}
      aria-label={"Picture for " + name}
      onClose={close}
      // a click that starts in the box and ends outside is a drag, not a dismiss
      onPointerDown={(e) => e.target === dialog.current && close()}
    >
      <div className="sm-picker-in">
        <header>
          <strong>Picture for {name}</strong>
          <div className="sm-seg sm-tabs" role="tablist">
            <button role="tab" aria-selected={tab === "library"} onClick={() => setTab("library")}>Library</button>
            <button role="tab" aria-selected={tab === "build"} onClick={() => setTab("build")}>Build your own</button>
          </div>
          <button className="sm-icon-btn" aria-label="Close" onClick={close}>
            <X />
          </button>
        </header>
        {tab === "library" ? <Library look={look} use={use} /> : <Builder initial={startCode(look)} use={(code) => use(lookOf(code))} cancel={close} />}
      </div>
    </dialog>
  );
}

function Library({ look, use }: { look: string | undefined; use(look: string): void }) {
  const [query, setQuery] = useState("");
  const [credits, setCredits] = useState(false);
  const hits = searchMics(query);
  return (
    <>
      <input className="sm-search" type="search" autoFocus placeholder="Search your mic" value={query} onChange={(e) => setQuery(e.target.value)} />
      <div className="sm-library">
        {GROUPS.map(([group, label]) => {
          const list = hits.filter((m) => m.group === group);
          if (!list.length) return null;
          return (
            <section key={group}>
              <h3>{label}</h3>
              <div className="sm-models" role="radiogroup" aria-label={label}>
                {list.map((m) => (
                  <button key={m.id} role="radio" aria-checked={look === micLookOf(m)} onClick={() => use(micLookOf(m))}>
                    <img src={micImage(m)} alt="" loading="lazy" decoding="async" />
                    <span>{m.name}</span>
                    <small>{m.match !== m.name ? (m.group === "shape" ? "like " + m.match : m.note ?? m.match) : (m.note ?? "")}</small>
                  </button>
                ))}
              </div>
            </section>
          );
        })}
        {hits.length ? null : <p className="sm-hint">No picture of that one. Build your own gets close to most mics.</p>}
      </div>
      <footer>
        <button className="sm-link" aria-expanded={credits} onClick={() => setCredits(!credits)}>3D model credits</button>
        {credits ? (
          <p className="sm-hint">
            Rendered and adapted from models on Sketchfab under CC BY 4.0: SM7B by Marshal, QuadCast S by Sterflycreator, Yeti by anatta, Seiren X by Neeeq,
            Snowball by denijulie, AT2020 by Javild, MV7 by vpainer, NT1-A by Blue Lantern, SM58 by GRIP420, SM57 by Daniel.Sharma, C01 Pro by Mieshu,
            BM-800 by mais1blender. None of them or the makers of these mics endorse Setsu. Links are in mics/CREDITS.md.
          </p>
        ) : null}
      </footer>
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
