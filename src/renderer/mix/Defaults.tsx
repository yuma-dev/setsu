import { useEffect, useState } from "react";
import { Star } from "lucide-react";
import { call } from "./engine";
import type { MixState } from "./model";
import { Toggle, useDismiss } from "./parts";

// what windows gives an app that has nothing picked: one speaker, one mic. the star marks both on the
// page, this is where they are chosen and held. the engine does the holding (vdev/failsafe.rs)

const MEANS = {
  speaker: "Default speaker in Windows. Apps without a source of their own play here",
  mic: "Default mic in Windows. Apps use it unless you pick another one in them",
};

export const DefaultStar = ({ what }: { what: "speaker" | "mic" }) => (
  <span className="sm-star" role="img" aria-label={MEANS[what]} title={MEANS[what]}>
    <Star />
  </span>
);

type Now = Record<"speaker" | "mic", { name: string; id: string | null } | null>;

export default function Defaults({ state }: { state: MixState }) {
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState<Now | null>(null);
  const ref = useDismiss(open, () => setOpen(false));
  // windows can change it while this is open, and right after a pick it needs a moment
  useEffect(() => {
    if (!open) return setNow(null);
    let live = true;
    const load = () => call({ cmd: "defaults" }, true).then((r) => live && setNow(r as Now), () => undefined);
    load();
    const timer = window.setInterval(load, 1000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [open]);
  if (state.keepDefaults === undefined) return null;

  const speaker = state.sources.find((s) => s.isDefault)?.id ?? "";
  const mic = state.mixes.find((m) => m.isDefault)?.device ?? "";
  const rows = [
    { key: "speaker", label: "Speaker", value: speaker, list: state.sources.filter((s) => s.kind === "source").map((s) => [s.id, s.name]), hint: "Apps without a source of their own play here." },
    { key: "mic", label: "Mic", value: mic, list: state.mixes.filter((m) => m.device).map((m) => [m.device!, m.name]), hint: "Apps use this one unless you pick another in them." },
  ] as const;
  return (
    <span className="sm-addmenu">
      <span className="sm-seg">
        <button data-panel-anchor aria-expanded={open} aria-label="Default devices in Windows" title="Default devices in Windows" onClick={() => setOpen(!open)}>
          <Star />
        </button>
      </span>
      {open ? (
        <div className="sm-panel sm-defaults" ref={ref} role="dialog" aria-label="Default devices in Windows">
          <div className="sm-panel-head">
            <strong>Default devices in Windows</strong>
          </div>
          <p className="sm-hint">What an app uses when nothing else is picked for it. The star marks them.</p>
          {rows.map((r) => {
            const real = now?.[r.key];
            return (
              <div className="sm-default" key={r.key}>
                <label>
                  <span className="sm-k">{r.label}</span>
                  <select className="sm-select" value={r.value} onChange={(e) => void call({ cmd: "set_defaults", [r.key]: e.target.value || null })}>
                    {r.list.map(([id, name]) => (
                      <option key={id} value={id}>
                        {name}
                      </option>
                    ))}
                    <option value="">Leave it to Windows</option>
                  </select>
                </label>
                <p className="sm-hint" data-off={!!r.value && !!real && real.id !== r.value}>
                  {real && real.id !== r.value ? `Windows uses ${real.name} right now.` : r.hint}
                </p>
              </div>
            );
          })}
          <div className="sm-row">
            <span>
              Always keep these
              <small>If Windows or an app changes them, Setsu Mix changes them back.</small>
            </span>
            <Toggle on={state.keepDefaults} label="Always keep these" onChange={(keep) => void call({ cmd: "set_defaults", keep })} />
          </div>
        </div>
      ) : null}
    </span>
  );
}
