import { useCallback, useEffect, useState } from "react";
import { RotateCw, Wrench } from "lucide-react";

type Status = Awaited<ReturnType<NonNullable<NonNullable<Window["setsuMix"]>["status"]>>>;
type Result = Awaited<ReturnType<NonNullable<NonNullable<Window["setsuMix"]>["setup"]>>>;

// setsu only (main/mix/setsu.js), the standalone window has no status and only runs once set up
export function useMixStatus(online: boolean) {
  const [status, setStatus] = useState<Status | null>(null);
  const reload = useCallback(() => {
    window.setsuMix?.status?.().then(setStatus, () => {});
  }, []);
  // again when the engine comes or goes, a restart flips restartPending
  useEffect(reload, [reload, online]);
  return [status, reload] as const;
}

function message(result: Result | null) {
  if (!result) return null;
  if (result.cancelled) return "Setup was cancelled at the Windows prompt. Nothing changed.";
  if (result.restartWindows) return "Restart Windows to finish. Setsu Mix starts on its own after that.";
  if (!result.ok) return result.error ?? "Setup failed.";
  return null;
}

export function SetupCard({ status, reload }: { status: Status | null; reload(): void }) {
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  if (!window.setsuMix?.setup) return <p className="sm-status">Set Setsu Mix up from Setsu first.</p>;
  if (status && !status.bundled) return <p className="sm-status">This build of Setsu has no Setsu Mix engine in it.</p>;

  async function run() {
    setRunning(true);
    setResult(null);
    const r = await window.setsuMix!.setup!().catch((e: Error) => ({ ok: false, error: e.message }));
    setRunning(false);
    setResult(r);
    reload();
  }

  const note = message(result);
  return (
    <section className="sm-setup">
      <h2>Set up Setsu Mix</h2>
      <p>
        Installs the audio engine and its device service on this PC. Windows asks for admin rights once. The first time it also installs a USB audio
        driver, which can take a minute.
      </p>
      <p>After that Setsu Mix starts with Windows in the tray. Ctrl+Alt+M opens it.</p>
      <button className="sm-setup-go" disabled={running} onClick={run}>
        {running ? "Setting up..." : "Set up"}
      </button>
      {running ? <p className="sm-setup-note">Check the taskbar if the Windows prompt does not show up.</p> : null}
      {note ? <p className={"sm-setup-note" + (result?.ok ? "" : " sm-setup-bad")}>{note}</p> : null}
    </section>
  );
}

// a newer engine came with this setsu. the engine is never restarted without this click
export function UpdateBanner({ status, reload }: { status: Status | null; reload(): void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!status || !(status.restartPending || status.serviceOutdated)) return null;

  async function act(fn: () => Promise<{ ok: boolean; error?: string; cancelled?: boolean }>) {
    setBusy(true);
    setError(null);
    const r = await fn().catch((e: Error) => ({ ok: false, error: e.message, cancelled: false }));
    setBusy(false);
    if (!r.ok && !r.cancelled) setError(r.error ?? "Did not work.");
    // the service brings the engine back within a few seconds
    setTimeout(reload, 4000);
  }

  if (status.serviceOutdated) {
    return (
      <div className="sm-update" role="status">
        <Wrench />
        <span>
          This Setsu comes with a newer device service. Repairing asks for admin rights and your Setsu Mix devices drop while it runs.
          {error ? <em> {error}</em> : null}
        </span>
        <button disabled={busy} onClick={() => act(() => window.setsuMix!.repair!())}>
          {busy ? "Repairing..." : "Repair"}
        </button>
      </div>
    );
  }
  return (
    <div className="sm-update" role="status">
      <RotateCw />
      <span>
        Setsu Mix {status.bundledVersion} is installed, {status.runningVersion} is still running. Restarting it is about 3 seconds of silence and your
        devices drop for a moment.
        {error ? <em> {error}</em> : null}
      </span>
      <button disabled={busy} onClick={() => act(() => window.setsuMix!.restartEngine!())}>
        {busy ? "Restarting..." : "Restart engine"}
      </button>
    </div>
  );
}

// installed but nothing answers. the tray app starts the engine, so starting that is the fix
export function NotRunning({ status }: { status: Status | null }) {
  const [asked, setAsked] = useState(false);
  if (!window.setsuMix?.openApp || !status || status.appRunning || status.engineRunning) {
    return <p className="sm-status">Waiting for Setsu Mix to start.</p>;
  }
  return (
    <section className="sm-setup">
      <h2>Setsu Mix is not running</h2>
      <p>The tray app starts the audio engine. It was quit, or it does not start with Windows.</p>
      <button className="sm-setup-go" disabled={asked} onClick={() => (setAsked(true), void window.setsuMix!.openApp!())}>
        {asked ? "Starting..." : "Start Setsu Mix"}
      </button>
    </section>
  );
}
