import { useEffect, useState, type CSSProperties } from "react";
import { Circle, Play, Square } from "lucide-react";
import { call, loud } from "./engine";

interface Take {
  state: "empty" | "recording" | "ready" | "playing";
  strip: number;
  seconds: number;
  max: number;
  dry: boolean;
  bars: number[];
  error: string;
}

const BARS = 90;
const ask = (body: Record<string, unknown>, quiet = false): Promise<Take> => call({ cmd: "mic_take", ...body }, quiet).then((r) => r.take);
const time = (s: number) => "0:" + String(Math.floor(s)).padStart(2, "0");

// record the raw mic once and loop it through the effects while tuning them, so nobody has to talk
// and turn knobs at the same time. the loop runs in the engine, in the mic's place
export default function TakeRow({ strip }: { strip: number }) {
  const [take, setTake] = useState<Take | null>(null);
  useEffect(() => {
    let live = true;
    // an engine from before eval.21 does not know it, then there is no row
    ask({ op: "keep" }, true).then((t) => live && setTake(t), () => undefined);
    return () => {
      live = false;
      void ask({ op: "clear" }, true).catch(() => undefined);
    };
  }, [strip]);
  const mine = take?.strip === strip;
  const state = take && mine ? take.state : "empty";
  // the engine stops a loop nobody asks about for 5 s, the mic is silent for everyone meanwhile
  useEffect(() => {
    if (state !== "recording" && state !== "playing") return;
    const timer = window.setInterval(() => void ask({ op: "keep" }, true).then(setTake, () => undefined), state === "recording" ? 200 : 1000);
    return () => clearInterval(timer);
  }, [state]);
  if (!take) return null;
  const go = (op: string, more?: object) => void ask({ op, strip, ...more }).then(setTake, () => undefined);
  const recording = state === "recording";
  const playing = state === "playing";
  const has = state === "ready" || playing;
  const hint = take.error
    ? take.error
    : recording
      ? `Talk the way you normally do, up to ${take.max} seconds.`
      : playing
        ? "Only you hear this, at the volume others get you. Your mic is silent for them until you stop."
        : "";
  return (
    <div className="sm-take" data-state={state}>
      <div className="sm-take-row">
        <button className="sm-chip sm-take-rec" onClick={() => go(recording ? "stop" : "record")}>
          {recording ? <Square /> : <Circle />} {recording ? "Stop" : has ? "Record again" : "Record"}
        </button>
        {has ? (
          <button className="sm-chip" onClick={() => go(playing ? "stop" : "play")}>
            {playing ? <Square /> : <Play />} {playing ? "Stop" : "Play"}
          </button>
        ) : null}
        {state === "empty" ? (
          <p className="sm-hint">Record your mic once, then tune the effects while it loops.</p>
        ) : (
          <>
            <div className="sm-wave" data-mic={strip + ":take"} aria-hidden>
              {squeeze(take.bars).map((v, i) => (
                <i key={i} style={{ "--v": loud(v).toFixed(2) } as CSSProperties} />
              ))}
            </div>
            <span className="sm-v">{time(take.seconds)}</span>
          </>
        )}
        {has ? (
          <div className="sm-seg" role="group" aria-label="What you hear">
            <button aria-pressed={!take.dry} onClick={() => go("dry", { on: false })}>
              Effects
            </button>
            <button aria-pressed={take.dry} onClick={() => go("dry", { on: true })}>
              Raw
            </button>
          </div>
        ) : null}
      </div>
      {hint ? <p className={take.error ? "sm-fx-why" : "sm-hint"}>{hint}</p> : null}
    </div>
  );
}

// ten bars a second, 30 seconds would be too many to draw
function squeeze(bars: number[]) {
  if (bars.length <= BARS) return bars;
  return Array.from({ length: BARS }, (_, i) => Math.max(...bars.slice(Math.floor((i * bars.length) / BARS), Math.floor(((i + 1) * bars.length) / BARS))));
}
