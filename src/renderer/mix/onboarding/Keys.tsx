import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { Volume1, Volume2, VolumeX } from "lucide-react";
import { Switch } from "../controls";
import { call, useMixStore } from "../engine";
import type { MixState } from "../model";
import { muteSource, setMix, setSend } from "../parts";
import { useOverlay, type OverlayPrefs } from "../useOverlay";

// the volume keys. nothing in here is a picture of it: the keys do what the ones on the keyboard do, and
// the real overlay comes up on the screen. so it has to come after the sources and mixes are made

const LOOK: Record<OverlayPrefs["look"], { name: string; bars: string[] }> = {
  dock: { name: "Dock", bars: ["20 6 8 8 80% 0%", "30 6 8 8 100% 0%", "40 6 8 8 50% 0%", "50 6 20 8 70% 0%"] },
  strips: { name: "Strips", bars: ["42 22 8.5 25 100% 40%", "52.5 22 8.5 25 100% 25%", "63 22 8.5 25 100% 70%", "73.5 22 8.5 25 100% 35%"] },
  side: { name: "Side", bars: ["6 9 32 7 70% 0%", "6 18 32 7 85% 0%", "6 27 32 7 40% 0%", "6 36 38 7 60% 0%"] },
};
const LOOKS = Object.keys(LOOK) as OverlayPrefs["look"][];
const COLORS = ["#5ce0ba", "#ffc64f", "#cc86eb", "#8695ff"];
const TEN_MINUTES = 600_000;

type Said = "start" | "level" | "app" | "one" | "un" | "all" | "back" | "off" | "wait" | "taken" | OverlayPrefs["look"];
const says = (what: Said, name: string): ReactNode => {
  const other = "Try the others too and keep the one you like.";
  switch (what) {
    case "start": return <>Windows turns everything at once. Setsu turns <b>one thing at a time</b>, like only the game. Press the volume keys on your keyboard, or the ones here.</>;
    case "level": return <>Only <b>{name}</b> changed. The keys turn what is loudest right now, everything else stays as it was.</>;
    case "app": return <>With <b>Shift</b> it is the app you are using, not the loudest. That is the one behind this window now, so <b>{name}</b>.</>;
    case "one": return <><b>{name}</b> is muted. Press mute again to bring it back, or hold it to mute everything you hear.</>;
    case "un": return <><b>{name}</b> is back. Hold mute to mute everything you hear.</>;
    case "all": return <><b>Everything you hear is muted.</b> Hold mute again and it all comes back.</>;
    case "back": return <>And everything is back, as loud as before.</>;
    case "dock": return <><b>Dock</b> is one line at the edge of the screen. {other}</>;
    case "strips": return <><b>Strips</b> are your mixer, but smaller. {other}</>;
    case "side": return <><b>Side</b> comes in from the edge. {other}</>;
    case "off": return <>They turn everything up or down at once, like before. You can change this any time in the settings.</>;
    case "wait": return <>One moment, Setsu is still taking the keys over from Windows.</>;
    case "taken": return <>Another program has the volume keys right now. Setsu takes them as soon as it lets go.</>;
  }
};

/** what the keys can change, to see what they did and to undo it */
const noted = (state: MixState) => ({
  levels: state.sources.flatMap((s) => state.mixes.map((m) => ({ s, m, v: s.sends[m.id]?.level ?? 0 }))),
  muted: state.sources.map((s) => ({ s, on: s.muted })),
  mixes: state.mixes.map((m) => ({ m, on: m.muted, v: m.level })),
});
type Noted = ReturnType<typeof noted>;
const differs = (a: number, b: number) => Math.abs(a - b) > 0.004;

function difference(was: Noted, now: Noted, shift: boolean): [Said, string] | null {
  const mix = now.mixes.find((n) => was.mixes.some((w) => w.m.id === n.m.id && w.on !== n.on));
  if (mix) return [mix.on ? "all" : "back", ""];
  const mute = now.muted.find((n) => was.muted.some((w) => w.s.id === n.s.id && w.on !== n.on));
  if (mute) return [mute.on ? "one" : "un", mute.s.name];
  const level = now.levels.find((n) => was.levels.some((w) => w.s.id === n.s.id && w.m.id === n.m.id && differs(w.v, n.v)));
  return level ? [shift ? "app" : "level", level.s.name] : null;
}

export default function Keys({ fresh, next, done }: { fresh: boolean; next: string; done(): void }) {
  const [prefs, set] = useOverlay();
  const { state } = useMixStore();
  const on = !!prefs?.on;
  const [said, say] = useState<[Said, string]>([on || fresh ? "start" : "off", ""]);
  const [tried, setTried] = useState(false);
  const [dark, setDark] = useState(false);
  const [shift, setShift] = useState(false);
  const [down, setDown] = useState("");
  const drawn = useRef(false);
  const first = useRef<Noted | null>(null);
  const last = useRef<Noted | null>(null);
  const undoing = useRef(0);
  const light = useRef(0);
  // the overlay leaves the page alone here, so the page goes dark on its own, but not the keys
  const dim = () => {
    setDark(true);
    clearTimeout(light.current);
    light.current = window.setTimeout(() => setDark(false), 2900);
  };

  useEffect(() => {
    set({ setup: Date.now() + TEN_MINUTES, ...(fresh ? { on: true } : {}) });
    const key = (e: KeyboardEvent) => e.key === "Shift" && !drawn.current && setShift(e.type === "keydown");
    window.addEventListener("keydown", key);
    window.addEventListener("keyup", key);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("keyup", key);
      clearTimeout(light.current);
      set({ setup: 0 });
      void call({ cmd: "press", key: "mute", up: true, shift: false }, true).catch(() => undefined);
    };
  }, []);

  useEffect(() => {
    if (!state) return;
    const now = noted(state);
    first.current ??= now;
    const change = last.current && difference(last.current, now, shift);
    last.current = now;
    if (!change || !on || performance.now() < undoing.current) return;
    say(change);
    setTried(true);
    dim();
  }, [state]);

  const press = (body: { key?: string; up?: boolean; shift?: boolean }) =>
    call({ cmd: "press", ...body }, true).then(
      () => undefined,
      () => say([prefs?.taken ? "taken" : "wait", ""]),
    );
  // held like a real one, windows repeats those too
  const repeat = useRef(0);
  const hold = (key: string) => ({
    onPointerDown(e: PointerEvent<HTMLElement>) {
      if (e.button) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      setDown(key);
      void press({ key });
      if (key === "mute") return;
      const again = () => {
        void press({ key });
        repeat.current = window.setTimeout(again, 70);
      };
      repeat.current = window.setTimeout(again, 380);
    },
    onLostPointerCapture() {
      clearTimeout(repeat.current);
      setDown("");
      if (key === "mute") void press({ key, up: true });
    },
    // enter and space
    onClick(e: React.MouseEvent) {
      if (e.detail) return;
      void press({ key });
      if (key === "mute") window.setTimeout(() => void press({ key, up: true }), 60);
    },
  });
  const toggleShift = () => {
    drawn.current = !shift;
    setShift(!shift);
    void press({ shift: !shift });
  };

  const changed = !!state && !!first.current && !!difference(first.current, noted(state), false);
  const putBack = () => {
    const was = first.current!;
    const now = noted(state!);
    undoing.current = performance.now() + 900;
    for (const w of was.levels) if (now.levels.some((n) => n.s.id === w.s.id && n.m.id === w.m.id && differs(n.v, w.v))) void setSend(w.s, w.m.id, { level: w.v });
    for (const w of was.muted) if (now.muted.some((n) => n.s.id === w.s.id && n.on !== w.on)) void muteSource(w.s, w.on);
    for (const w of was.mixes) if (now.mixes.some((n) => n.m.id === w.m.id && n.on !== w.on)) void setMix(w.m, { muted: w.on });
    say(["back", ""]);
  };

  if (!prefs) return null;
  const cap = (key: string, icon: ReactNode, name: string, more?: string) => (
    <button className="smo-cap" data-down={down === key} data-hint={key === "down" && on && !tried} disabled={!on} {...hold(key)}>
      <kbd>{icon}</kbd>
      <span>
        {name}
        {more ? <small>{more}</small> : null}
      </span>
    </button>
  );
  return (
    <div className="smo-keys" data-dark={dark && on} data-off={!on}>
      <div className="smo-shade" aria-hidden />
      <div className="smo-words">
        <h1 id="smo-title" tabIndex={-1} key={String(on)}>
          {on ? "Setsu handles your volume keys now, not Windows" : "Windows handles your volume keys"}
        </h1>
        <p role="status" key={said.join()}>
          {says(...said)}
        </p>
      </div>
      <div className="smo-caps">
        {cap("down", <Volume1 />, "Quieter")}
        {cap("up", <Volume2 />, "Louder")}
        {cap("mute", <VolumeX />, "Mute", "hold for all")}
        <i>+</i>
        <button className="smo-cap" data-wide aria-pressed={shift} data-down={shift} disabled={!on} onClick={toggleShift}>
          <kbd>Shift</kbd>
          <span>
            The app you use<small>instead of the loudest</small>
          </span>
        </button>
      </div>
      <button className="smo-back" data-on={on && changed} disabled={!on || !changed} onClick={putBack}>
        Put my volumes back
      </button>
      <div className="smo-looks" role="radiogroup" aria-label="How it looks">
        {LOOKS.map((look) => (
          <button
            key={look} role="radio" aria-checked={prefs.look === look} disabled={!on}
            onClick={() => {
              // the new time makes it show itself, also when it is the same one again
              set({ look, setup: Date.now() + TEN_MINUTES });
              say([look, ""]);
              dim();
            }}
          >
            <span>
              {LOOK[look].bars.map((bar, i) => {
                const [left, top, width, height, wide, from] = bar.split(" ");
                return <i key={bar} style={{ left: left + "px", top: top + "px", width: width + "px", height: height + "px", borderRadius: look === "dock" ? 4 : 2, background: `linear-gradient(${COLORS[i]}, ${COLORS[i]}) left bottom / ${wide} calc(100% - ${from}) no-repeat #050608` }} />;
              })}
            </span>
            {LOOK[look].name}
          </button>
        ))}
      </div>
      <button className="smo-next" data-ok={tried || !on} onClick={done}>
        {tried || !on ? next : "Skip"}
      </button>
      <div className="smo-own">
        <Switch
          on={on}
          onChange={(to) => {
            set({ on: to });
            say([to ? "start" : "off", ""]);
          }}
        >
          Let Setsu handle the volume keys
        </Switch>
      </div>
    </div>
  );
}
