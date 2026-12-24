import { ArrowRight, Check } from "lucide-react";
import { Tile } from "../parts";
import { MIXES, SOURCES, plain, type ClipPlan, type ClipTrack } from "./plan";

// what the recorder records now and what it would be. nothing changes before the button is pressed

const CARDS = [...Object.values(SOURCES), ...Object.values(MIXES)];
/** what stands for a device of ours in the pictures */
const cardOf = (t: ClipTrack) => (t.name === MIXES.fx.name ? SOURCES.mic : CARDS.find((c) => c.name === t.name));

/** voice chat waits for a yes, those are other people */
export const picked = (plan: ClipPlan) => plan.next.filter((t) => t.name !== SOURCES.voice.name).map((t) => t.id!);

/** the same tracks already, so there is nothing to ask */
export const settled = (plan: ClipPlan) => {
  const ids = picked(plan);
  return !ids.length || (plan.now.length === ids.length && plan.now.every((t) => t.id && ids.includes(t.id)));
};

function Row({ t }: { t: ClipTrack }) {
  const mic = t.kind === "microphone";
  const card = t.id ? cardOf(t) : undefined;
  return (
    <>
      <Tile icon={card?.icon ?? (mic ? "mic" : "speaker")} color={t.color ?? card?.color ?? "#8d8d97"} size={30} />
      <span>
        {card?.name ?? (t.name ? plain(t.name) : mic ? "Default mic" : "Default speaker")}
        {t.name || mic ? null : <small>That's only System now</small>}
      </span>
    </>
  );
}

export default function Clips({ plan, on, set, busy }: { plan: ClipPlan; on: string[]; set(on: string[]): void; busy: boolean }) {
  const quiet = plan.next.some((t) => t.name === SOURCES.voice.name && !on.includes(t.id!));
  return (
    <div className="smo-clips">
      <div className="smo-words">
        <h1 id="smo-title" tabIndex={-1}>
          Your sources can go into your clips
        </h1>
        <p>The Setsu recorder gives each one its own track, so you can still turn the music down in a clip later. This replaces what it records now.</p>
      </div>
      <div className="smo-swap">
        <section aria-labelledby="smo-now">
          <h2 id="smo-now">Now</h2>
          <ul>
            {plan.now.map((t, i) => (
              <li key={i}>
                <Row t={t} />
              </li>
            ))}
            {plan.now.length ? null : <li>No sound</li>}
          </ul>
        </section>
        <ArrowRight aria-hidden />
        <section aria-labelledby="smo-then">
          <h2 id="smo-then">After the change</h2>
          <ul>
            {plan.next.map((t) => (
              <li key={t.id}>
                <button role="checkbox" aria-checked={on.includes(t.id!)} disabled={busy} onClick={() => set(on.includes(t.id!) ? on.filter((id) => id !== t.id) : [...on, t.id!])}>
                  <Row t={t} />
                  <i>
                    <Check />
                  </i>
                </button>
              </li>
            ))}
          </ul>
        </section>
      </div>
      <p className="smo-quiet" data-on={quiet}>
        Without Voice Chat your friends are not in your clips.
      </p>
    </div>
  );
}
