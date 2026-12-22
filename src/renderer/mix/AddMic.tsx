import { useEffect, useRef, useState } from "react";
import { Mic, X } from "lucide-react";
import { call } from "./engine";
import { MicArt } from "./mics";
import { micLookFor, type MixState } from "./model";

interface Input {
  id: string;
  name: string;
}

// which windows mic joins. the engine opens mics when it starts, so adding one restarts it
export default function AddMic({ state, added, close }: { state: MixState; added(id: string): void; close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [found, setFound] = useState<{ inputs: Input[]; max: number } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    dialog.current?.showModal();
    let live = true;
    call({ cmd: "inputs" }, true).then(
      (r) => live && setFound(r),
      (e: Error) => live && setError(/unknown cmd|not allowed/.test(e.message) ? "Update the audio engine to add mics here." : e.message),
    );
    return () => {
      live = false;
    };
  }, []);
  const run = async (body: Record<string, unknown>, done: (id: string) => void) => {
    setBusy(true);
    try {
      const reply = await call({ cmd: "mic_input", ...body }, true);
      done(reply.id);
      close();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  const free = found?.inputs.filter((i) => !state.inputs.some((used) => used.device === i.id)) ?? [];
  // unplugged ones have no page of their own to remove them from
  const away = found ? state.inputs.filter((used) => !found.inputs.some((i) => i.id === used.device)) : [];
  const full = !!found && state.inputs.length >= found.max;
  return (
    <dialog ref={dialog} className="sm-picker sm-small" aria-label="Add a mic" onClose={close} onPointerDown={(e) => e.target === dialog.current && close()}>
      <div className="sm-picker-in">
        <header>
          <strong>Add a mic</strong>
          <button className="sm-icon-btn" aria-label="Close" onClick={close}>
            <X />
          </button>
        </header>
        {full ? <p className="sm-hint">Setsu Mix takes {found.max} mics. Remove one first.</p> : null}
        <div className="sm-inputs">
          {free.map((i) => (
            <button key={i.id} disabled={busy || full} onClick={() => void run({ op: "add", device: i.id, name: i.name }, added)}>
              <span className="sm-card-tile sm-card-art">
                <MicArt look={micLookFor(i.name, {})} />
              </span>
              {i.name}
            </button>
          ))}
          {away.map((used) => (
            <div key={used.device} className="sm-input-away">
              <span className="sm-card-tile">
                <Mic />
              </span>
              <span>
                {used.name} <small>not plugged in</small>
              </span>
              <button className="sm-link" disabled={busy} onClick={() => void run({ op: "remove", strip: used.strip }, () => {})}>
                Remove
              </button>
            </div>
          ))}
        </div>
        {found && !free.length ? <p className="sm-hint">Windows has no other mic right now. Plug one in and open this again.</p> : null}
        {found || error ? null : <p className="sm-hint">Looking for mics</p>}
        {error ? <p className="sm-fx-why">{error}</p> : null}
        <p className="sm-hint">{busy ? "Restarting the audio engine." : "Your sound cuts out for about 2 seconds while the engine starts with it. The mic is in no mix until you add it to one."}</p>
      </div>
    </dialog>
  );
}
