import { useCallback, useEffect, useState } from "react";

// a mix or source on its own track in setsu's recorder (main/mix/recorder.js). null where nothing can be
// done about it: no recorder, or the standalone window, which has no access to it
export function useRecorded(id: string) {
  const recorder = window.setsuMix?.recorder;
  const [on, setOn] = useState<boolean | null>(null);
  const [note, setNote] = useState("");
  useEffect(() => {
    let live = true;
    setOn(null);
    setNote("");
    recorder?.list().then((r) => {
      const device = r.recorder && r.devices.find((d) => d.id === id);
      if (live && device) setOn(device.recorded);
    }, () => {});
    return () => {
      live = false;
    };
  }, [recorder, id]);
  const set = useCallback(
    async (want: boolean) => {
      setOn(want);
      const r = await recorder!.set(id, want).catch((e: Error) => ({ ok: false, error: e.message }));
      if (r.ok) return setNote("The recorder restarts for this, its replay buffer starts over.");
      setOn(!want);
      setNote(r.error === "not_available" ? "Windows does not have this device right now." : (r.error ?? "That did not work."));
    },
    [recorder, id],
  );
  return on === null ? null : { on, set, note };
}
