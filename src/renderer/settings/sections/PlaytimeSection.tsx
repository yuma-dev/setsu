import { Clock } from "lucide-react";
import Toggle from "../../ui/Toggle";
import { useConfirm } from "../../ui/ConfirmDialog";
import { useAppNav } from "../../shell/appNav";
import { SetGroup, SetRow } from "../rows";
import { useTracking } from "../../playtime/tracking";
import { GameIcon } from "../../playtime/charts";
import { dlong } from "../../playtime/model";

// the same controls as the gear on the Playtime page, for people who look for them in settings
export default function PlaytimeSection() {
  const tr = useTracking();
  const nav = useAppNav();
  const confirm = useConfirm();
  const games = [...tr.games].sort((a, b) => a.name.localeCompare(b.name));
  const nHidden = games.filter((g) => tr.hidden.has(g.id)).length;

  const recorder = !tr.supported
    ? "Setsu Recorder can't run on this PC, so playtime can't be tracked here."
    : tr.running === false
      ? "Not running. Nothing gets tracked until it is."
      : tr.running
        ? "Running. It does not have to be recording clips."
        : "Checking...";

  return (
    <>
      <SetGroup
        title="Tracking"
        aside={
          <button type="button" className="btn" onClick={() => nav.openPlaytime()}>
            <Clock size={13} />
            Open Playtime
          </button>
        }
      >
        <SetRow
          title="Track playtime"
          description="Notes which game is in front and, when Discord is open, who is in your call with you. Days run from 06:00 to 06:00. Stays on this PC."
        >
          <Toggle checked={tr.enabled !== false} disabled={tr.enabled === null} onChange={tr.onEnabled} aria-label="Track playtime" />
        </SetRow>
        <SetRow title="Setsu Recorder" description={`Playtime is logged by the recorder, not by this app. ${recorder}`}>
          {tr.running === false && tr.supported ? (
            <button type="button" className="btn" onClick={tr.onStart}>
              Start it
            </button>
          ) : null}
        </SetRow>
      </SetGroup>

      <SetGroup title="Games" aside={games.length ? <span className="pt-set-count">{nHidden ? `${nHidden} hidden` : "all shown"}</span> : null}>
        {games.length === 0 ? (
          <SetRow title="No games on record yet" description="Games show up here once the recorder has seen one." />
        ) : (
          <div className="pt-set-games">
            {games.map((g) => (
              <label key={g.id} className={tr.hidden.has(g.id) ? "off" : ""}>
                <GameIcon g={g} size={20} radius={6} />
                <span>{g.name}</span>
                <Toggle checked={!tr.hidden.has(g.id)} onChange={(v) => tr.onHidden(g.id, !v)} aria-label={`Show ${g.name}`} />
              </label>
            ))}
          </div>
        )}
      </SetGroup>

      <SetGroup title="History">
        <SetRow
          title="Delete history"
          description={
            !tr.since || !tr.hasData
              ? "Nothing stored."
              : tr.gamesSince && tr.gamesSince.getTime() !== tr.since.getTime()
                ? `PC time since ${dlong(tr.since)}, games since ${dlong(tr.gamesSince)}. Your clips are not touched.`
                : `Everything since ${dlong(tr.since)}. Your clips are not touched.`
          }
        >
          <button
            type="button"
            className="btn btn-danger"
            disabled={!tr.hasData}
            onClick={async () => {
              const ok = await confirm.confirm({
                title: "Delete playtime history",
                message: "All playtime history on this PC goes. Your clips are not touched. This cannot be undone.",
                confirmLabel: "Delete",
                danger: true,
              });
              if (ok) await tr.onDelete();
            }}
          >
            Delete
          </button>
        </SetRow>
      </SetGroup>
    </>
  );
}
