import { useEffect, useState } from "react";
import type { Device } from "./plan";

// mics and speakers before there is an engine to ask. chromium hides windows' own ids, so these only
// hold until the engine is there, then the name finds the real one
export function useDevices(on: boolean) {
  const [list, setList] = useState<{ mics: Device[]; outputs: Device[] } | null>(null);
  useEffect(() => {
    if (!on) return;
    let live = true;
    const load = async () => {
      const all = await navigator.mediaDevices?.enumerateDevices().catch(() => []);
      const pick = (kind: MediaDeviceKind) => {
        const some = (all ?? []).filter((d) => d.kind === kind && d.label);
        const first = some.find((d) => d.deviceId === "default")?.label ?? "";
        return some
          .filter((d) => d.deviceId !== "default" && d.deviceId !== "communications" && !/\(Setsu Mix\)/i.test(d.label))
          // chromium adds the usb id, windows does not
          .map((d) => ({ id: "name:" + d.label, name: d.label.replace(/ \([\da-f]{4}:[\da-f]{4}\)$/i, ""), isDefault: first.endsWith(d.label) }));
      };
      if (live) setList({ mics: pick("audioinput"), outputs: pick("audiooutput") });
    };
    void load();
    navigator.mediaDevices?.addEventListener("devicechange", load);
    return () => {
      live = false;
      navigator.mediaDevices?.removeEventListener("devicechange", load);
    };
  }, [on]);
  return list;
}
