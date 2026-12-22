import { useEffect, useState } from "react";
import { Toggle } from "./parts";

type Device = Awaited<ReturnType<NonNullable<NonNullable<Window["setsuMix"]>["recorder"]>["list"]>>["devices"][number];

// a mix or source on its own track in setsu's recorder (main/mix/recorder.js). setsu only, the
// standalone window has no recorder access and shows nothing
export default function RecordRow({ id }: { id: string }) {
  const recorder = window.setsuMix?.recorder;
  const [device, setDevice] = useState<Device | null>(null);
  const [note, setNote] = useState("");
  useEffect(() => {
    let live = true;
    recorder?.list().then((r) => live && setDevice((r.recorder && r.devices.find((d) => d.id === id)) || null), () => {});
    return () => {
      live = false;
    };
  }, [recorder, id]);
  if (!recorder || !device) return null;

  async function flip(on: boolean) {
    setDevice((d) => d && { ...d, recorded: on });
    const r = await recorder!.set(id, on).catch((e: Error) => ({ ok: false, error: e.message }));
    if (!r.ok) {
      setDevice((d) => d && { ...d, recorded: !on });
      setNote(r.error === "not_available" ? "Windows does not have this device right now." : (r.error ?? "Did not work."));
    } else setNote("The recorder restarts, its replay buffer starts over.");
  }

  return (
    <>
      <div className="sm-row">
        <span className="sm-k">Clips</span>
        <span className="sm-rec">{device.recorded ? "Its own track in every clip" : "Not recorded"}</span>
        <Toggle on={device.recorded} label="Record in clips" onChange={(on) => void flip(on)} />
      </div>
      {note ? <p className="sm-hint">{note}</p> : null}
    </>
  );
}
