import { useMemo, useState, type Dispatch, type SetStateAction } from "react";
import { Grid3x3, X } from "lucide-react";
import type { Catalog, Frame, Traits } from "./types";
import { SIZES } from "./panels/FramePanel";
import { autoTitle, sameScreen, sizeLabel, statesFor, traitWords } from "./catalog";

// more than this in one go is a wall nobody looks at, and every frame wants a capture
const MAX_MADE = 60;
const GAP = 160;

interface Props {
  frame: Frame;
  frames: Frame[];
  catalog: Catalog;
  scenarios: string[];
  traits: Record<string, Traits>;
  onMake(defs: Omit<Frame, "id">[]): void;
  onClose(): void;
}

const NONE = "";
const stateKey = (states: string[] | undefined) => (states ?? []).join("+");

// one frame for every size x state x scenario picked, laid out as a grid under the page:
// a row per scenario and state, a column per size
export default function Variants({ frame, frames, catalog, scenarios, traits, onMake, onClose }: Props) {
  const states = statesFor(frame.view, catalog);
  const [sizes, setSizes] = useState<string[]>([`${frame.w}x${frame.h}`]);
  const [picked, setPicked] = useState<string[]>([frame.view.states?.[0] ?? NONE]);
  const [scens, setScens] = useState<string[]>([frame.scenario]);

  const toggle = (set: Dispatch<SetStateAction<string[]>>, v: string) => set((list) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]));

  const plan = useMemo(() => {
    const sizeList = SIZES.filter((s) => sizes.includes(`${s.w}x${s.h}`));
    if (sizes.includes(`${frame.w}x${frame.h}`) && !sizeList.some((s) => s.w === frame.w && s.h === frame.h)) sizeList.unshift({ label: sizeLabel(frame.w, frame.h), w: frame.w, h: frame.h });
    const rows: { scenario: string; state: string }[] = [];
    for (const sc of scens) for (const st of picked) rows.push({ scenario: sc, state: st });
    const out: (Omit<Frame, "id"> & { exists: boolean })[] = [];
    let y = 0;
    for (const row of rows) {
      let x = 0;
      let rowH = 0;
      for (const s of sizeList) {
        const view = { ...frame.view, states: row.state ? [row.state] : undefined };
        if (!view.states) delete view.states;
        const exists = frames.some((o) => sameScreen(o.view, view) && stateKey(o.view.states) === stateKey(view.states) && o.w === s.w && o.h === s.h && o.scenario === row.scenario);
        const def = { page: frame.page, view, scenario: row.scenario, w: s.w, h: s.h, x, y, title: "" };
        def.title = autoTitle(def, catalog, sizeList.length > 1);
        out.push({ ...def, exists });
        x += s.w + GAP;
        rowH = Math.max(rowH, s.h);
      }
      y += rowH + GAP;
    }
    return out;
  }, [sizes, picked, scens, frame, frames, catalog]);

  const fresh = plan.filter((p) => !p.exists);
  const tooMany = fresh.length > MAX_MADE;

  return (
    <div className="modal-back" onPointerDown={onClose}>
      <div className="modal variants" onPointerDown={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <Grid3x3 size={14} />
          <span>
            Variants of <b>{frame.title}</b>
          </span>
          <button className="icon small" title="Close (esc)" onClick={onClose}>
            <X size={13} />
          </button>
        </div>
        <p className="hint">Pick values on each axis. Every combination becomes a frame, a row per scenario and state, a column per size, under what the page has now.</p>

        <section>
          <h4>Window sizes</h4>
          <div className="chips">
            {!SIZES.some((s) => s.w === frame.w && s.h === frame.h) && (
              <button className={`chip${sizes.includes(`${frame.w}x${frame.h}`) ? " on" : ""}`} onClick={() => toggle(setSizes, `${frame.w}x${frame.h}`)}>
                This one, {frame.w} x {frame.h}
              </button>
            )}
            {SIZES.map((s) => (
              <button key={s.label} className={`chip${sizes.includes(`${s.w}x${s.h}`) ? " on" : ""}`} title={`${s.w} x ${s.h}`} onClick={() => toggle(setSizes, `${s.w}x${s.h}`)}>
                {s.label}
              </button>
            ))}
          </div>
        </section>

        <section>
          <h4>States</h4>
          {(["Interaction", "App"] as const).map((g) => {
            const list = states.filter((s) => s.group === g);
            if (!list.length) return null;
            return (
              <div key={g} className="chips labelled">
                <span className="chips-label">{g === "App" ? "App events" : "Interaction"}</span>
                {g === "Interaction" && (
                  <button className={`chip${picked.includes(NONE) ? " on" : ""}`} onClick={() => toggle(setPicked, NONE)}>
                    As is
                  </button>
                )}
                {list.map((s) => (
                  <button key={s.id} className={`chip${picked.includes(s.id) ? " on" : ""}`} onClick={() => toggle(setPicked, s.id)}>
                    {s.label}
                  </button>
                ))}
              </div>
            );
          })}
        </section>

        <section>
          <h4>Scenarios</h4>
          <div className="chips">
            {scenarios.map((sc) => {
              const words = traitWords(traits[sc], catalog);
              return (
                <button key={sc} className={`chip${scens.includes(sc) ? " on" : ""}`} title={words.join(", ") || "the real library as it is"} onClick={() => toggle(setScens, sc)}>
                  {sc}
                  {words.length > 0 && <small>{words.join(", ")}</small>}
                </button>
              );
            })}
          </div>
          <p className="hint">A scenario sets the library, account, network and experiments. Make new ones in the rail under Scenarios.</p>
        </section>

        <div className="modal-foot">
          <span className={`hint${tooMany ? " warn" : ""}`}>
            {plan.length === 0
              ? "pick at least one value on each axis"
              : tooMany
                ? `${fresh.length} frames, at most ${MAX_MADE} at once`
                : `${fresh.length} new frame${fresh.length === 1 ? "" : "s"}${plan.length - fresh.length ? `, ${plan.length - fresh.length} already on the page` : ""}`}
          </span>
          <button className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="accent" disabled={!fresh.length || tooMany} onClick={() => onMake(fresh.map(({ exists: _e, ...d }) => d))}>
            Make {fresh.length || ""} frame{fresh.length === 1 ? "" : "s"}
          </button>
        </div>
      </div>
    </div>
  );
}
