import { useEffect, useState } from "react";
import { CircleHelp, FolderOpen, Save, X } from "lucide-react";
import { Fold, Switch } from "./controls";
import { call } from "./engine";
import type { MixState } from "./model";
import { useOverlay } from "./useOverlay";

type Now = Record<"speaker" | "mic", { name: string; id: string | null } | null>;

export const LOOKS = [
  ["dock", "Dock"],
  ["strips", "Strips"],
  ["side", "Side"],
] as const;
const PLACES = { dock: [["a", "Top"], ["b", "Bottom"]], strips: [["a", "Right"], ["b", "Left"]], side: [["a", "Left"], ["b", "Right"]] } as const;

// what is not about one mix or one source
export default function Gear({ state, onHelp, onSave, onRestore, close }: { state: MixState; onHelp(): void; onSave?(): void; onRestore?(): void; close(): void }) {
  const [now, setNow] = useState<Now | null>(null);
  // windows can change it while this is open, and right after a pick it needs a moment
  useEffect(() => {
    let live = true;
    const load = () => call({ cmd: "defaults" }, true).then((r) => live && setNow(r as Now), () => undefined);
    load();
    const timer = window.setInterval(load, 1000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, []);
  const [keys, setKeys] = useOverlay();
  const speaker = state.sources.find((s) => s.isDefault)?.id ?? "";
  const mic = state.mixes.find((m) => m.isDefault)?.device ?? "";
  const rows = [
    { key: "speaker", label: "It plays in", value: speaker, list: state.sources.filter((s) => s.kind === "source").map((s) => [s.id, s.name]) },
    { key: "mic", label: "Its mic is", value: mic, list: state.mixes.filter((m) => m.device).map((m) => [m.device!, m.name]) },
  ] as const;
  return (
    <>
      <div className="mx-ph">
        <strong>Settings</strong>
        <button className="mx-ib" aria-label="Close" onClick={close}>
          <X />
        </button>
      </div>
      {keys ? (
        <div className="mx-set">
          <Switch on={keys.on} onChange={(on) => setKeys({ on })}>
            Setsu handles the volume keys<small>{keys.on && keys.taken ? "another program has them right now" : "they turn what is loudest, with Shift the app you use"}</small>
          </Switch>
          <Fold open={keys.on}>
            <Choice label="Looks like" value={keys.look} list={LOOKS} pick={(look) => setKeys({ look })} />
            <Choice label="Where" value={keys.place[keys.look]} list={PLACES[keys.look]} pick={(at) => setKeys({ place: { ...keys.place, [keys.look]: at } })} />
            <label className="mx-pick">
              <span>Turns</span>
              <select className="sm-select" value={keys.mix || state.mixes[0]?.id} onChange={(e) => setKeys({ mix: e.target.value })}>
                {state.mixes.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
            <Switch on={keys.dark} onChange={(dark) => setKeys({ dark })}>
              Darken the screen behind it
            </Switch>
          </Fold>
        </div>
      ) : null}
      {state.keepDefaults === undefined ? null : (
        <div className="mx-set">
          <div className="mx-lab">When nothing is picked in an app</div>
          {rows.map((r) => (
            <label className="mx-pick" key={r.key}>
              <span>{r.label}</span>
              <select className="sm-select" value={r.value} onChange={(e) => void call({ cmd: "set_defaults", [r.key]: e.target.value || null })}>
                {r.list.map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
                <option value="">Leave it to Windows</option>
              </select>
              {r.value && now?.[r.key] && now[r.key]!.id !== r.value ? <small>Windows uses {now[r.key]!.name} right now</small> : null}
            </label>
          ))}
          <Switch on={state.keepDefaults} onChange={(keep) => void call({ cmd: "set_defaults", keep })}>
            Always keep these<small>if something changes them, Setsu changes them back</small>
          </Switch>
        </div>
      )}
      <div className="mx-set mx-do">
        {onSave && onRestore ? (
          <>
            <button onClick={onSave}>
              <Save /> Save a backup
            </button>
            <button onClick={onRestore}>
              <FolderOpen /> Restore a backup
            </button>
          </>
        ) : null}
        <button onClick={onHelp}>
          <CircleHelp /> Go through the setup again
        </button>
      </div>
    </>
  );
}

function Choice<T extends string>({ label, value, list, pick }: { label: string; value: T; list: readonly (readonly [T, string])[]; pick(v: T): void }) {
  return (
    <div className="mx-pick">
      <span>{label}</span>
      <div className="mx-cs" role="radiogroup" aria-label={label}>
        {list.map(([id, name]) => (
          <button key={id} role="radio" aria-checked={value === id} onClick={() => pick(id)}>
            {name}
          </button>
        ))}
      </div>
    </div>
  );
}
