import { useCallback, useEffect, useMemo, useState } from "react";
import { Database, Film, FlaskConical, Plus, RotateCcw, Sparkles, Star, Trash2, Upload } from "lucide-react";
import type { Cast, Catalog, FakeClip, LibClip, Traits } from "../types";
import ClipEditor from "./ClipEditor";
import { timeAgo } from "../fields";

// datetime-local wants local time without a zone
const localInput = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60e3).toISOString().slice(0, 16);

// one click scenarios for the states people check most
const PRESETS: { name: string; label: string; traits: (c: Catalog) => Traits }[] = [
  { name: "empty", label: "Empty library", traits: () => ({ library: "empty" }) },
  { name: "few", label: "Six clips", traits: () => ({ library: "few" }) },
  { name: "signed-out", label: "Signed out", traits: () => ({ account: "out" }) },
  { name: "offline", label: "Offline", traits: () => ({ network: "offline" }) },
  { name: "experiments", label: "Experiments on", traits: (c) => ({ experiments: c.experiments.map((e) => e.id) }) },
];

interface Props {
  scenario: string;
  scenarios: string[];
  traits: Record<string, Traits>;
  catalog: Catalog;
  cast: Cast;
  onScenario(name: string): void;
  onNote(t: string): void;
  // bumped when the canvas added a dropped video
  rev: number;
}

// fake clips for a scenario: one by hand, a batch from the generator, or a video dropped in
export default function DataPanel({ scenario, scenarios, traits, catalog, cast, onScenario, onNote, rev }: Props) {
  const [restarting, setRestarting] = useState(false);
  const mine = traits[scenario] ?? {};
  const setTrait = async (next: Traits) => {
    setRestarting(true);
    try {
      await window.studio.setTraits(scenario, next);
      onNote(`${scenario} restarted with the new start, its frames reload`);
    } catch (e) {
      onNote(String((e as Error).message));
    } finally {
      setRestarting(false);
    }
  };
  const addPreset = async (p: (typeof PRESETS)[number]) => {
    let name = p.name;
    for (let i = 2; scenarios.includes(name); i++) name = `${p.name}-${i}`;
    const made = await window.studio.addScenario(name, p.traits(catalog));
    onScenario(made);
    onNote(`scenario ${made}: ${p.label.toLowerCase()}. Pick it on a frame, or use Make variants`);
  };
  const [fakes, setFakes] = useState<FakeClip[]>([]);
  const [clips, setClips] = useState<LibClip[]>([]);
  const [busy, setBusy] = useState(false);
  const [source, setSource] = useState("");
  const [query, setQuery] = useState("");
  const [name, setName] = useState("");
  const [date, setDate] = useState(() => localInput(new Date()));
  const [favorite, setFavorite] = useState(false);
  const [count, setCount] = useState(6);
  const [span, setSpan] = useState(3);
  const [longNames, setLongNames] = useState(false);
  const [over, setOver] = useState(false);

  const err = useCallback((e: unknown) => onNote(String((e as Error).message).replace(/^Error invoking remote method '[^']+': (Error: )?/, "")), [onNote]);

  const load = useCallback(() => {
    void window.studio.data(scenario, "list").then((v) => setFakes(v as FakeClip[])).catch(err);
    void window.studio.data(scenario, "clips", { limit: 300 }).then((v) => setClips(v as LibClip[])).catch(err);
  }, [scenario, err]);
  useEffect(load, [load, rev]);

  const run = async (op: "add" | "remove" | "generate", args: Record<string, unknown>, done: (v: unknown) => string) => {
    setBusy(true);
    try {
      onNote(done(await window.studio.data(scenario, op, args)));
      load();
    } catch (e) {
      err(e);
    } finally {
      setBusy(false);
    }
  };

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (q ? clips.filter((c) => c.name.toLowerCase().includes(q)) : clips).filter((c) => !c.fake).slice(0, 60);
  }, [clips, query]);

  const picked = clips.find((c) => c.file === source);

  return (
    <div className="insp data">
      <section className="top">
        <h4>
          <Database size={12} /> Scenario
        </h4>
        <select value={scenario} onChange={(e) => onScenario(e.target.value)}>
          {scenarios.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        <p className="hint">Frames in one scenario share one running copy of main.js and its fake changes. Nothing reaches the real library.</p>
      </section>

      <section>
        <h4>Starts from</h4>
        {(Object.keys(catalog.traits) as (keyof Catalog["traits"])[]).map((k) => {
          const def = catalog.traits[k];
          const cur = (mine[k] as string | undefined) ?? def.options[0].id;
          return (
            <div key={k} className="trait">
              <span className="trait-label">{def.label}</span>
              <div className="seg small">
                {def.options.map((o) => (
                  <button key={o.id} className={cur === o.id ? "on" : ""} disabled={restarting} onClick={() => cur !== o.id && void setTrait({ ...mine, [k]: o.id })}>
                    {o.label}
                  </button>
                ))}
              </div>
            </div>
          );
        })}
        {catalog.experiments.length > 0 && (
          <div className="trait">
            <span className="trait-label">
              <FlaskConical size={11} /> Experiments
            </span>
            <div className="chips">
              <button className={`chip${!mine.experiments ? " on" : ""}`} disabled={restarting} onClick={() => mine.experiments && void setTrait({ ...mine, experiments: undefined })} title="whatever the real profile has turned on">
                As in the app
              </button>
              {catalog.experiments.map((e) => {
                const onNow = mine.experiments?.includes(e.id) ?? false;
                return (
                  <button
                    key={e.id}
                    className={`chip${onNow ? " on" : ""}`}
                    disabled={restarting}
                    title={`${e.stage}, ${onNow ? "forced on" : "click to force on"}`}
                    onClick={() => void setTrait({ ...mine, experiments: onNow ? (mine.experiments ?? []).filter((x) => x !== e.id) : [...(mine.experiments ?? []), e.id] })}
                  >
                    {e.title}
                  </button>
                );
              })}
            </div>
          </div>
        )}
        <p className="hint">{restarting ? "restarting the backend..." : "A change restarts this scenario's main.js and reloads its frames. Empty and six clips hide real clips, fakes stay."}</p>
      </section>

      <section>
        <h4>
          <Plus size={12} /> New scenario
        </h4>
        <div className="chips">
          {PRESETS.map((p) => (
            <button key={p.name} className="chip" onClick={() => void addPreset(p)}>
              {p.label}
            </button>
          ))}
        </div>
      </section>

      <ClipEditor scenario={scenario} clips={clips} cast={cast} onNote={onNote} onErr={err} onSaved={load} />

      <section>
        <h4>Add a clip</h4>
        <input placeholder="search your clips for a source" value={query} onChange={(e) => setQuery(e.target.value)} />
        <div className="clip-pick">
          {shown.map((c) => (
            <button
              key={c.file}
              className={c.file === source ? "on" : ""}
              onClick={() => {
                setSource(c.file);
                if (!name) setName(c.name);
              }}
              title={c.file}
            >
              <Film size={11} />
              <span className="clip-name">{c.name}</span>
              <span className="clip-age">{timeAgo(c.createdAt)}</span>
            </button>
          ))}
          {!shown.length && <p className="hint pad">No clips match.</p>}
        </div>
        <div
          className={`drop-hint${over ? " over" : ""}`}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setOver(false);
            const files = [...e.dataTransfer.files];
            void (async () => {
              for (const f of files) await run("add", { source: window.studio.pathOf(f), date: new Date().toISOString() }, (v) => `added "${(v as FakeClip).name}" to ${scenario}`);
            })();
          }}
        >
          <Upload size={12} /> Drop an .mp4, .mov or .avi here or on a frame to add it as is
        </div>
        <label>
          Name <input value={name} placeholder={picked?.name ?? "shown name"} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          Recorded <input type="datetime-local" value={date} onChange={(e) => setDate(e.target.value)} />
        </label>
        <label className="check">
          <input type="checkbox" checked={favorite} onChange={(e) => setFavorite(e.target.checked)} /> Favorite
        </label>
        <button
          className="accent"
          disabled={busy || !source}
          onClick={() =>
            void run("add", { source, name: name || undefined, date: new Date(date).toISOString(), favorite }, (v) => {
              setName("");
              return `added "${(v as FakeClip).name}" to ${scenario}`;
            })
          }
        >
          Add to {scenario}
        </button>
      </section>

      <section>
        <h4>
          <Sparkles size={12} /> Generate
        </h4>
        <div className="row2">
          <label>
            <span>n</span>
            <input type="number" min={1} max={100} value={count} onChange={(e) => setCount(Number(e.target.value))} title="how many" />
          </label>
          <label>
            <span>h</span>
            <input type="number" min={0} value={span} onChange={(e) => setSpan(Number(e.target.value))} title="dated over the last this many hours" />
          </label>
          <span />
        </div>
        <label className="check">
          <input type="checkbox" checked={longNames} onChange={(e) => setLongNames(e.target.checked)} /> Long names
        </label>
        <div className="chips">
          <button className="chip" onClick={() => { setCount(6); setSpan(3); setLongNames(false); }}>Fresh session</button>
          <button className="chip" onClick={() => { setCount(30); setSpan(24 * 30); setLongNames(false); }}>Busy month</button>
          <button className="chip" onClick={() => { setCount(4); setSpan(1); setLongNames(true); }}>Name overflow</button>
        </div>
        <button disabled={busy} onClick={() => void run("generate", { count, spanHours: span, longNames }, (v) => `${(v as FakeClip[]).length} fake clips in ${scenario}`)}>
          <Sparkles size={12} /> Generate {count}
        </button>
      </section>

      <section>
        <h4>
          Fake clips <span className="pill">{fakes.length}</span>
        </h4>
        {fakes
          .slice()
          .reverse()
          .map((f) => (
            <div key={f.file} className="fake-row">
              {f.favorite ? <Star size={11} className="fav" /> : <Film size={11} />}
              <span className="clip-name" title={f.source}>
                {f.name}
              </span>
              <span className="clip-age">{timeAgo(Date.parse(f.date))}</span>
              <button className="icon tiny" title="Remove" disabled={busy} onClick={() => void run("remove", { file: f.file }, () => `removed "${f.name}"`)}>
                <Trash2 size={11} />
              </button>
            </div>
          ))}
        {!fakes.length && <p className="hint">None yet.</p>}
        <button
          className="ghost"
          disabled={busy}
          onClick={() =>
            void (async () => {
              setBusy(true);
              try {
                await window.studio.resetScenario(scenario);
                onNote(`${scenario} is back to the real library`);
                setTimeout(load, 1500);
              } catch (e) {
                err(e);
              } finally {
                setBusy(false);
              }
            })()
          }
        >
          <RotateCcw size={12} /> Reset {scenario}
        </button>
        <p className="hint">Reset drops every fake change in the scenario, fake clips and anything done in its frames.</p>
      </section>
    </div>
  );
}
