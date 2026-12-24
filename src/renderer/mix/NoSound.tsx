import { useEffect, useState } from "react";
import { VolumeOff, X } from "lucide-react";
import { playOn } from "./MixMenu";
import { deviceName, type MixState } from "./model";
import { inert } from "./motion";

const silent = (state: MixState) => {
  const mine = state.mixes.find((m) => m.kind === "headphones");
  return mine && !mine.output ? { mine, others: state.mixes.filter((m) => m !== mine && m.output && !m.muted) } : null;
};

// my mix can be put on nothing, then something has to say why it is quiet. with another mix still on a
// speaker it can be put away, with none it stays
export default function NoSound({ state }: { state: MixState }) {
  const now = silent(state);
  const [shut, setShut] = useState(false);
  useEffect(() => {
    if (!now) setShut(false);
  }, [!now]); // eslint-disable-line react-hooks/exhaustive-deps
  const on = !!now && !(shut && now.others.length);
  const [last, setLast] = useState(now);
  useEffect(() => {
    if (now) setLast(now);
  }, [state]); // eslint-disable-line react-hooks/exhaustive-deps
  const show = now ?? last;
  if (!show) return null;
  const { mine, others } = show;
  const was = state.outputs.find((o) => o.id === mine.was && o.id !== "windows-default")?.name;
  return (
    <>
    {on ? <div className="mx-barroom" aria-hidden /> : null}
    <div className="mx-bar" role="alert" data-on={on} data-bad={!others.length} {...inert(!on)}>
      <VolumeOff />
      <span>
        <b>{others.length ? `${mine.name} plays nowhere` : "You will not hear anything that goes through Setsu"}</b>
        <small>{others.length ? `You only hear what is in ${others.map((m) => m.name).join(" and ")}.` : "No mix plays on a speaker. Clips, stream and friends still get their sound."}</small>
      </span>
      <button className="mx-back" onClick={() => void playOn(mine, mine.was || "windows-default")}>
        Play on {was ? deviceName(was)[0] : "the Windows speaker"} again
      </button>
      {others.length ? (
        <button className="mx-ib" aria-label="Close" onClick={() => setShut(true)}>
          <X />
        </button>
      ) : null}
    </div>
    </>
  );
}
