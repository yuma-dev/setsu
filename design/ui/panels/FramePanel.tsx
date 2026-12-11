import { useEffect, useState } from "react";
import { ArrowLeftRight, Camera, Code2, Copy, Maximize, Moon, RefreshCw, Sun, Trash2 } from "lucide-react";
import type { Frame, Page, View } from "../types";

export const ROUTES: View["route"][] = ["library", "feed", "playtime", "settings", "profile"];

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
  live: boolean;
  count: number;
  onWake(): void;
  onSleep(): void;
  onFit(): void;
  onRemove(): void;
  onDuplicate(): void;
  onCapture(): void;
}

export default function FramePanel({ frame, pages, scenarios, live, count, onWake, onSleep, onFit, onRemove, onDuplicate, onCapture }: Props) {
  const [title, setTitle] = useState(frame.title);
  const [newScenario, setNewScenario] = useState("");
  useEffect(() => setTitle(frame.title), [frame.title]);
  const patch = (p: Partial<Frame>) => void window.studio.updateFrame(frame.id, p);
  const setView = (v: Partial<View>) => {
    const view = { ...frame.view, ...v };
    void window.studio.updateFrame(frame.id, { view }).then(() => window.studio.navigate(frame.id));
  };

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

      <section>
        <h4>Size</h4>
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
        <h4>View</h4>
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
            placeholder="none, or 0 for the newest"
            defaultValue={frame.view.clip === undefined ? "" : String(frame.view.clip)}
            onBlur={(e) => {
              const v = e.target.value.trim();
              setView({ clip: v === "" ? undefined : /^\d+$/.test(v) ? Number(v) : v });
            }}
          />
        </label>
        <label>
          Run
          <input key={frame.view.run} className="mono" placeholder="js after load, e.g. __showOnboarding()" defaultValue={frame.view.run ?? ""} onBlur={(e) => setView({ run: e.target.value.trim() || undefined })} />
        </label>
      </section>

      <section>
        <h4>Page and scenario</h4>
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
        <label>
          Scenario
          <select value={frame.scenario} onChange={(e) => patch({ scenario: e.target.value })}>
            {scenarios.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
        <div className="row-add">
          <input placeholder="new scenario" value={newScenario} onChange={(e) => setNewScenario(e.target.value)} />
          <button
            onClick={() => {
              if (!newScenario.trim()) return;
              void window.studio.addScenario(newScenario).then((name) => {
                setNewScenario("");
                patch({ scenario: name });
              });
            }}
          >
            Add
          </button>
        </div>
        <p className="hint">Frames in one scenario share their fake changes. A new scenario starts from the real library.</p>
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
