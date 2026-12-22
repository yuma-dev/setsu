import { useEffect, useState } from "react";
import { ArrowLeftRight, Camera, ChevronRight, Code2, Copy, FileText, Film, FolderOpen, Grid3x3, Maximize, Moon, RefreshCw, Sun, Trash2 } from "lucide-react";
import type { Catalog, Frame, Page, Traits, View } from "../types";
import ViewPicker from "../ViewPicker";
import { autoTitle, entryFor, statesFor, traitWords, viewLabel } from "../catalog";

export const ROUTES: View["route"][] = ["library", "feed", "playtime", "mix", "settings", "profile"];

// common window sizes plus the ones the app cares about (its min size, a 9:16 promo)
export const SIZES: { label: string; w: number; h: number }[] = [
  { label: "1080p", w: 1920, h: 1080 },
  { label: "Desktop", w: 1600, h: 900 },
  { label: "Laptop", w: 1366, h: 768 },
  { label: "125% 1080p", w: 1536, h: 816 },
  { label: "Small", w: 1280, h: 720 },
  { label: "App minimum", w: 960, h: 600 },
  { label: "1440p", w: 2560, h: 1440 },
  { label: "9:16 promo", w: 1080, h: 1920 },
];

interface Props {
  frame: Frame;
  pages: Page[];
  scenarios: string[];
  traits: Record<string, Traits>;
  catalog: Catalog;
  live: boolean;
  count: number;
  onWake(): void;
  onSleep(): void;
  onFit(): void;
  onRemove(): void;
  onDuplicate(): void;
  onCapture(): void;
  onVariants(): void;
  onScenario(name: string): void;
  onMotion?(): void;
}

export default function FramePanel({ frame, pages, scenarios, traits, catalog, live, count, onWake, onSleep, onFit, onRemove, onDuplicate, onCapture, onVariants, onScenario, onMotion }: Props) {
  const [title, setTitle] = useState(frame.title);
  const [picker, setPicker] = useState<{ x: number; y: number } | null>(null);
  useEffect(() => setTitle(frame.title), [frame.title]);
  const patch = (p: Partial<Frame>) => void window.studio.updateFrame(frame.id, p);

  // a title that was made from the view follows it; a hand written one stays
  const titled = (next: Frame) => {
    const was = [autoTitle(frame, catalog), autoTitle(frame, catalog, true), viewLabel(frame.view, catalog)];
    return was.includes(frame.title) ? autoTitle(next, catalog) : frame.title;
  };
  const setView = (v: Partial<View>) => {
    const view: View = { ...frame.view, ...v };
    for (const k of Object.keys(view) as (keyof View)[]) if (view[k] === undefined) delete view[k];
    if (view.states && !view.states.length) delete view.states;
    void window.studio.updateFrame(frame.id, { view, title: titled({ ...frame, view }) }).then(() => window.studio.navigate(frame.id));
  };

  const entry = entryFor(frame.view, catalog);
  const states = statesFor(frame.view, catalog);
  const on = frame.view.states ?? [];
  const toggleState = (id: string) => setView({ states: on.includes(id) ? on.filter((x) => x !== id) : [...on, id] });
  const words = traitWords(traits[frame.scenario], catalog);

  if (frame.file) {
    const f = frame.file;
    return (
      <div className="insp">
        {count > 1 && <div className="multi">{count} frames selected, this is the last one picked</div>}
        <input className="insp-title" value={title} onChange={(e) => setTitle(e.target.value)} onBlur={() => title !== frame.title && patch({ title })} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
        <div className="insp-id">
          {frame.id}
          <span className="pill">{f.kind}</span>
        </div>
        <section className="actions top">
          <button onClick={onFit} title="Fit (shift 1)">
            <Maximize size={13} /> Fit
          </button>
          {f.kind !== "image" && (
            <button onClick={() => void window.studio.capture(frame.id)} title="Take the still again">
              <Camera size={13} /> Retake still
            </button>
          )}
          <button onClick={() => void window.studio.reveal(frame.id)}>
            <FolderOpen size={13} /> Show in folder
          </button>
          {f.kind === "html" && onMotion && (
            <button className="accent" onClick={onMotion} title="Timeline of its gsap tweens, clips and css animations, edits go into the file">
              <Film size={13} /> Edit motion
            </button>
          )}
        </section>
        <section>
          <h4>File</h4>
          <p className="mono">{f.path}</p>
          <p className="hint">
            From the {f.source} folder in local/sources.json. {f.kind === "html" ? "Click the frame to run it, the still is retaken when the file changes." : f.kind === "video" ? "Click the frame to play it, with sound when the top bar says Sound." : "Shown as it is."}
          </p>
        </section>
        {f.doc && (
          <section>
            <h4>Doc</h4>
            {f.doc.exists ? (
              <button onClick={() => void window.studio.openSource(f.doc!.path)} title={f.doc.path}>
                <FileText size={13} /> Open {f.doc.path.split("/").pop()}
              </button>
            ) : (
              <p className="hint">No doc yet. An agent working on this starts {f.doc.path.split("/").pop()} in its folder with the feedback and style worth keeping, see design/piece-docs.md.</p>
            )}
          </section>
        )}
      </div>
    );
  }

  return (
    <div className="insp">
      {count > 1 && <div className="multi">{count} frames selected, this is the last one picked</div>}
      <input className="insp-title" value={title} onChange={(e) => setTitle(e.target.value)} onBlur={() => title !== frame.title && patch({ title })} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
      <div className="insp-id">
        {frame.id}
        <span className={`pill ${live ? "on" : ""}`}>{live ? "live" : "asleep"}</span>
      </div>

      <section className="actions top">
        {live ? (
          <button onClick={onSleep}>
            <Moon size={13} /> Sleep
          </button>
        ) : (
          <button className="accent" onClick={onWake}>
            <Sun size={13} /> Wake
          </button>
        )}
        <button onClick={onFit} title="Fit (shift 1)">
          <Maximize size={13} /> Fit
        </button>
        <button onClick={onDuplicate} title="Duplicate (ctrl D)">
          <Copy size={13} /> Duplicate
        </button>
        <button disabled={!live} onClick={onCapture}>
          <Camera size={13} /> Capture
        </button>
      </section>

      {frame.note && (
        <section>
          <h4>Release note</h4>
          <p className="hint">v{frame.note} from the setsu-messages clone, the draft as the designer last saved it. A change to feed.json shows here right away.</p>
        </section>
      )}

      <section>
        <h4>Shows</h4>
        <button className="view-btn" onClick={(e) => setPicker(picker ? null : { x: (e.currentTarget as HTMLElement).getBoundingClientRect().left - 410, y: (e.currentTarget as HTMLElement).getBoundingClientRect().top })}>
          <span className="view-btn-group">{entry ? (entry.group !== entry.label ? entry.group : entry.blurb) : frame.view.route}</span>
          <span className="view-btn-label">{entry?.label ?? viewLabel(frame.view, catalog)}</span>
          <ChevronRight size={13} />
        </button>
        {picker && (
          <ViewPicker
            catalog={catalog}
            title="Show in this frame"
            current={frame.view}
            at={picker}
            onClose={() => setPicker(null)}
            onPick={(e) => {
              setPicker(null);
              // states that still make sense on the new screen stay
              const keep = on.filter((id) => statesFor(e.view, catalog).some((s) => s.id === id));
              setView({ route: e.view.route, section: e.view.section, userId: e.view.userId, clip: e.view.clip, run: e.view.run, states: keep });
            }}
          />
        )}
        {(["Interaction", "App"] as const).map((g) => {
          const list = states.filter((s) => s.group === g);
          if (!list.length) return null;
          return (
            <div key={g} className="chips labelled">
              <span className="chips-label">{g === "App" ? "App events" : "Interaction"}</span>
              {list.map((s) => (
                <button key={s.id} className={`chip${on.includes(s.id) ? " on" : ""}`} onClick={() => toggleState(s.id)}>
                  {s.label}
                </button>
              ))}
            </div>
          );
        })}
        <p className="hint">States run after the view is up, in the order picked, with real mouse and keys. Hover states hold until the pointer moves over the frame.</p>
      </section>

      <section>
        <h4>Window size</h4>
        <div className="row2">
          <label>
            W
            <input key={`w${frame.w}`} type="number" defaultValue={frame.w} onBlur={(e) => patch({ w: Math.max(320, Number(e.target.value) || frame.w) })} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
          </label>
          <label>
            H
            <input key={`h${frame.h}`} type="number" defaultValue={frame.h} onBlur={(e) => patch({ h: Math.max(240, Number(e.target.value) || frame.h) })} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
          </label>
          <button className="icon" title="Swap width and height" onClick={() => patch({ w: frame.h, h: frame.w })}>
            <ArrowLeftRight size={13} />
          </button>
        </div>
        <div className="chips">
          {SIZES.map((s) => (
            <button key={s.label} className={`chip${s.w === frame.w && s.h === frame.h ? " on" : ""}`} onClick={() => patch({ w: s.w, h: s.h })} title={`${s.w} x ${s.h}`}>
              {s.label}
            </button>
          ))}
        </div>
        <p className="hint">Or drag the frame's edges in Select (V). Sizes are css pixels, like a window at 100% scaling.</p>
      </section>

      <section>
        <h4>Scenario</h4>
        <div className="chips">
          {scenarios.map((sc) => (
            <button key={sc} className={`chip${sc === frame.scenario ? " on" : ""}`} onClick={() => sc !== frame.scenario && patch({ scenario: sc })}>
              {sc}
            </button>
          ))}
        </div>
        <button className="link" onClick={() => onScenario(frame.scenario)}>
          {words.length ? words.join(", ") : "real library, signed in, online"}, edit {frame.scenario}
        </button>
      </section>

      <section>
        <button className="wide" onClick={onVariants}>
          <Grid3x3 size={13} /> Make variants
          <span className="hint">sizes x states x scenarios</span>
        </button>
      </section>

      <section>
        <details className="advanced">
          <summary>Advanced</summary>
          <label>
            Route
            <select value={frame.view.route} onChange={(e) => setView({ route: e.target.value as View["route"] })}>
              {ROUTES.map((r) => (
                <option key={r}>{r}</option>
              ))}
            </select>
          </label>
          {frame.view.route === "settings" && (
            <label>
              Section
              <input key={frame.view.section} defaultValue={frame.view.section ?? ""} onBlur={(e) => setView({ section: e.target.value || undefined })} />
            </label>
          )}
          {frame.view.route === "profile" && (
            <label>
              User id
              <input key={frame.view.userId} defaultValue={frame.view.userId ?? ""} onBlur={(e) => setView({ userId: e.target.value || undefined })} />
            </label>
          )}
          <label>
            Player clip
            <input
              key={String(frame.view.clip)}
              placeholder="0 newest, -1 oldest, or a file name"
              defaultValue={frame.view.clip === undefined ? "" : String(frame.view.clip)}
              onBlur={(e) => {
                const v = e.target.value.trim();
                setView({ clip: v === "" ? undefined : /^-?\d+$/.test(v) ? Number(v) : v });
              }}
            />
          </label>
          <label>
            Run
            <input key={frame.view.run} className="mono" placeholder="js after load, e.g. __showOnboarding()" defaultValue={frame.view.run ?? ""} onBlur={(e) => setView({ run: e.target.value.trim() || undefined })} />
          </label>
          <label>
            Page
            <select value={frame.page} onChange={(e) => patch({ page: e.target.value })}>
              {pages.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title}
                </option>
              ))}
            </select>
          </label>
        </details>
      </section>

      <section className="actions">
        <button disabled={!live} onClick={() => void window.studio.navigate(frame.id)}>
          <RefreshCw size={13} /> Re-apply view
        </button>
        <button disabled={!live} onClick={() => void window.studio.devtools(frame.id)}>
          <Code2 size={13} /> Devtools
        </button>
        <button className="danger" onClick={onRemove}>
          <Trash2 size={13} /> Remove
        </button>
      </section>
    </div>
  );
}
