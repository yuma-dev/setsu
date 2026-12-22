import type { CSSProperties } from "react";
import { Check, Loader2 } from "lucide-react";
import Icon from "./Icon";
import { tint } from "./parts";
import type { Phase, Update } from "./update";

const STEPS: { phase: Phase; label: string }[] = [
  { phase: "asking", label: "Permission" },
  { phase: "installing", label: "Device service" },
  { phase: "starting", label: "Audio engine" },
  { phase: "devices", label: "Devices" },
];
const ORDER: Phase[] = ["asking", "installing", "starting", "devices", "done"];

function doing({ phase, devices }: Update) {
  if (phase === "asking") return "Waiting for your OK in the Windows prompt";
  if (phase === "installing") return "Replacing the device service, your Setsu Mix devices are away until it is done";
  if (phase === "starting") return "Starting the audio engine";
  if (phase === "done") return "All devices are back";
  const next = devices.find((d) => !d.ready);
  return next ? "Connecting " + next.name : "Almost there";
}

export default function UpdateView({ update }: { update: Update }) {
  const at = ORDER.indexOf(update.phase);
  const ready = update.devices.filter((d) => d.ready).length;
  const next = update.phase === "devices" ? update.devices.find((d) => !d.ready)?.id : "";
  return (
    <section className="sm-upd" data-phase={update.phase} aria-live="polite">
      <h2>{update.phase === "done" ? "Setsu Mix is up to date" : "Updating Setsu Mix"}</h2>
      <p>{doing(update)}</p>
      <ol className="sm-upd-steps">
        {STEPS.map((s, i) => (
          <li key={s.phase} data-state={i < at ? "done" : i === at ? "now" : "next"}>
            {i < at ? <Check /> : i === at ? <Loader2 className="sm-upd-spin" /> : <i />}
            {s.label}
          </li>
        ))}
      </ol>
      {update.devices.length ? (
        <>
          <div className="sm-upd-bar" role="progressbar" aria-valuemin={0} aria-valuemax={update.devices.length} aria-valuenow={ready}>
            {update.devices.map((d) => (
              <i key={d.id} style={tint(d.color)} data-ready={d.ready} />
            ))}
          </div>
          <div className="sm-upd-count">
            {ready} of {update.devices.length} devices ready
          </div>
          <ul className="sm-upd-devices">
            {update.devices.map((d) => (
              <li key={d.id} style={tint(d.color) as CSSProperties} data-ready={d.ready} data-next={d.id === next}>
                <span className="sm-upd-tile">
                  <Icon name={d.icon} size={16} />
                </span>
                <span>{d.name}</span>
                {d.ready ? <Check /> : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {update.phase === "asking" ? <small>Check the taskbar if the Windows prompt does not show up.</small> : null}
    </section>
  );
}
