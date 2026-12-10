import { useEffect, useState } from "react";
import { FlaskConical, RefreshCw, UploadCloud } from "lucide-react";
import { SetGroup, SetRow, StatusLine } from "../rows";
import Toggle from "../../ui/Toggle";
import { useSettings } from "../SettingsContext";
import { useToast } from "../../ui/Toast";
import { useExperiments } from "../../experiments/store";
import type { ExperimentItem } from "../../../types/clips";

const REASONS: Record<string, string> = {
  crash: "it crashed",
  verify: "a clip it saved did not check out. That clip was saved the old way, nothing was lost",
  remote: "it was switched off for this version",
};

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });

function Experiment({ e, forced }: { e: ExperimentItem; forced: boolean }) {
  const { set } = useExperiments();
  const toast = useToast();
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);

  const restart = async () => {
    const { relaunched } = await window.clips.experimentsRelaunch();
    if (!relaunched) toast.show("Restart npm run dev to apply", "info");
  };

  const report = async () => {
    if (sending || !note.trim()) return;
    setSending(true);
    try {
      const res = await window.clips.uploadDiagnosticsBundle({ note: `[experiment ${e.id}] ${note.trim()}` });
      if (!res?.success) throw new Error(res?.error ?? "Unknown error");
      setNote("");
      toast.show("Report sent, thank you", "success");
    } catch (err) {
      toast.show(`Could not send the report: ${(err as Error).message}`, "error");
    } finally {
      setSending(false);
    }
  };

  let status = null;
  if (e.killed) {
    status = <StatusLine tone="error">Switched off for this version{e.killed.reason ? `: ${e.killed.reason}` : "."}</StatusLine>;
  } else if (e.restartNeeded) {
    status = (
      <StatusLine tone="info">
        {e.on ? "Starts" : "Stops"} after a restart.{e.recorder ? " The recorder restarts too, which clears its replay buffer." : ""}
      </StatusLine>
    );
  } else if (e.struck && !e.on) {
    status = (
      <StatusLine tone="error">
        Turned off on {day(e.struck.at)} because {REASONS[e.struck.reason] ?? e.struck.reason}.
        {e.retry ? " It has had fixes since, you can try it again." : ""}
      </StatusLine>
    );
  }

  return (
    <SetGroup title={e.title} aside={<span className={`exp-stage exp-stage-${e.stage}`}>{e.stage}</span>}>
      <SetRow title="Turn it on" description={e.description} status={status ? <div className="exp-status">{status}</div> : null}>
        <div className="set-btn-row">
          {e.restartNeeded ? (
            <button type="button" className="btn" onClick={() => void restart()}>
              <RefreshCw size={13} /> Restart now
            </button>
          ) : null}
          <Toggle
            checked={e.on}
            disabled={forced || Boolean(e.killed)}
            onChange={(v) => void set(e.id, v)}
            aria-label={e.title}
          />
        </div>
      </SetRow>
      {e.on || e.everOn ? (
        <SetRow
          title="Report a problem"
          description="Sends your note with the app and recorder logs, the same bundle as About, Report a problem."
          stacked
        >
          <textarea
            className="cliplib-input"
            style={{ width: "100%", minHeight: 72, resize: "vertical" }}
            rows={3}
            value={note}
            placeholder="What happened?"
            onChange={(ev) => setNote(ev.target.value)}
          />
          <div className="set-btn-row">
            <button type="button" className="btn" disabled={sending || !note.trim()} onClick={() => void report()}>
              <UploadCloud size={13} /> {sending ? "Sending..." : "Send report"}
            </button>
          </div>
        </SetRow>
      ) : null}
    </SetGroup>
  );
}

export default function ExperimentalSection() {
  const { state, refresh } = useExperiments();
  const { settings } = useSettings();
  const telemetryOff = settings.telemetry?.enabled === false;

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return (
    <>
      <SetGroup title="Experiments" aside={<FlaskConical size={14} />}>
        <SetRow
          title="How these work"
          description="Things still being tried out. They can break. If one crashes or saves a bad clip, Setsu turns it off by itself and tells you. Each one applies after a restart."
          status={
            state?.forced ? (
              <StatusLine tone="info">Set by SETSU_EXPERIMENTS, the toggles do nothing.</StatusLine>
            ) : telemetryOff ? (
              <StatusLine tone="info">Anonymous diagnostics are off, so we will not hear how they run for you. That is fine, they work the same.</StatusLine>
            ) : undefined
          }
        />
      </SetGroup>
      {state?.items.map((e) => <Experiment key={e.id} e={e} forced={state.forced} />)}
    </>
  );
}
