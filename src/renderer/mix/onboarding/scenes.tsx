import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ChevronDown, MicOff } from "lucide-react";
import Icon from "../Icon";
import { MicArt } from "../mics";
import { Tile, Toggle, tint, useAppIcon } from "../parts";
import World, { useGrip, type Cable, type Place, type Signal, type Stage, type Thing } from "./World";
import { play, type Guide } from "./guide";
import { Mics, Phones } from "./panels";
import { GROUPS, MIXES, ORDER, SOURCES, inside, type Group, type MixKey, type SourceKey } from "./plan";
import type { Ctx, StepId } from "./Onboarding";

const APP = "Tavern Tales";
const MAX = 3;
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** what the user moved around. nothing of it reaches the engine */
export interface Demo {
  lost: SourceKey;
  voice: "raw" | "fx";
  obs: "fx" | "stream";
  desktop: boolean;
}
export const START: Demo = { lost: "system", voice: "raw", obs: "fx", desktop: true };
/** what has to happen on a step before going on makes sense */
export function todo(id: StepId, d: Demo): keyof Demo | "" {
  if (id === "unknown" && d.lost === "system") return "lost";
  if (id === "voice" && d.voice === "raw") return "voice";
  if (id === "obs" && d.obs === "fx") return "obs";
  if (id === "obs" && d.desktop) return "desktop";
  return "";
}

// an exe without an icon of its own gets the one of its source, a letter says nothing
function AppBody({ path, icon, color, name }: { path?: string; icon: string; color: string; name: string }) {
  const src = useAppIcon(path ?? "");
  return (
    <div className="smo-app" style={tint(color)}>
      {/* 32 px is all windows gives us, bigger only gets blurry */}
      <span>{path && src ? <img src={src} width={32} height={32} alt="" /> : <Icon name={icon} size={22} />}</span>
      <small>{name}</small>
    </div>
  );
}

// a cable end the user can pull. a click or enter does the right thing without dragging
function PlugBody({ id, label, targets, go, tap }: { id: string; label: string; targets: string[]; go(target: string | null): void; tap(): void }) {
  const { drag } = useGrip();
  return (
    <button className="smo-plug" aria-label={label} title={label} onPointerDown={(e) => drag(e, id, targets, go)} onClick={tap}>
      <i />
    </button>
  );
}

function LostBody({ at, targets, go }: { at: SourceKey; targets: SourceKey[]; go(s: SourceKey): void }) {
  const { drag } = useGrip();
  return (
    <button
      className="smo-app smo-lost"
      aria-label={`${APP} plays in ${SOURCES[at].name}. Press to move it to the next source`}
      onPointerDown={(e) => drag(e, "lost", targets.map((s) => "s:" + s), (t) => t && go(t.slice(2) as SourceKey))}
      onClick={() => go(targets[(targets.indexOf(at) + 1) % targets.length])}
    >
      <span>T</span>
      <small>{APP}</small>
    </button>
  );
}

export default function Scene({ c, id, state, demo, change, show, shown }: { c: Ctx; id: StepId; state: "busy" | "live"; demo: Demo; change(next: Partial<Demo>): void; show: boolean; shown(): void }) {
  const { draft, set, have, colors } = c;
  const stage = useRef<Stage | null>(null);
  const [levels, setLevels] = useState<Record<string, number>>({});
  const [muted, setMuted] = useState(false);
  const [open, setOpen] = useState<MixKey>("headphones");
  // the cursor stops for good once somebody takes a fader, after a missed drag it comes back
  const [mine, setMine] = useState<StepId | "">("");
  const [again, setAgain] = useState(0);
  const task = todo(id, demo);

  // the mixes differ a little, so switching between them moves something
  const at = (key: string) => levels[key] ?? ({ streammusic: 0.45, streamgames: 0.6, fxeffects: 0.55 }[key] || 0.75);
  const turn = (key: string) => (v: number) => setLevels((l) => ({ ...l, [key]: v }));
  const sig = (s: SourceKey, level = 0.75): Signal => ({ color: s === "mic" ? colors.mic : SOURCES[s].color, level });
  const mixed = (m: MixKey) => inside(m, have).filter((s) => !(muted && s === "mic")).map((s) => sig(s, at(m + s)));
  const teach: SourceKey[] = ["games", "voice", "music", "system"];
  const bins = ORDER.filter((s) => s !== "mic");
  const binned = id === "sort" || id === "unknown";
  const found = (g: Group) => c.setup.found?.[g] ?? [];
  const sounds = have.includes("effects");
  const mixes = (["headphones", "fx", "stream"] as MixKey[]).filter((m) => (m === "fx" ? sounds || have.includes("mic") : m === "headphones" || draft.stream));
  // the mix whose sources are down there, like in the mix tab
  const shows: MixKey = id === "voice" ? "fx" : id === "obs" ? "stream" : id === "map" && mixes.includes(open) ? open : "headphones";
  const home: SourceKey = have.includes("games") ? "games" : have.find((s) => s !== "system" && s !== "mic") ?? "system";
  const right = (what: keyof Demo) => change(what === "lost" ? { lost: home } : what === "voice" ? { voice: "fx" } : what === "obs" ? { obs: "stream" } : { desktop: false });

  const script = async (g: Guide): Promise<void> => {
    const loop = async (one: () => Promise<void>) => {
      await g.wait(1500);
      for (;;) {
        await one();
        await g.wait(1800);
      }
    };
    const dip = async (key: string, thing: string, to: number) => {
      const from = at(key);
      await g.slide(`[data-thing="${thing}"] input`, from, to, turn(key));
      await g.wait(700);
      await g.slide(`[data-thing="${thing}"] input`, to, from, turn(key));
      await g.wait(500);
    };
    if (task) {
      const [thing, to] = { lost: ["lost", "s:" + home], voice: ["pvoice", "fx"], obs: ["pobs", "stream"], desktop: ["pdesk", "out"] }[task];
      if (show) return g.carry(thing, to, false, () => right(task));
      return loop(() => g.carry(thing, to, true, () => {}));
    }
    const loud: SourceKey = have.includes("music") ? "music" : "system";
    if (id === "pile") return loop(() => dip("one", "one", 0.15));
    if (id === "split") return loop(() => dip("headphonesgames", "s:games", 0.15).then(() => dip("headphonesmusic", "s:music", 0.2)));
    if (id === "you") return loop(() => dip("headphones" + loud, "s:" + loud, 0.2));
    if (id === "map" && mixes.length > 1)
      return loop(async () => {
        for (const m of [...mixes.slice(1), mixes[0]]) {
          await g.click(`[data-thing="${m}"]`, () => setOpen(m));
          await g.wait(1900);
        }
      });
  };
  useEffect(() => {
    if (!stage.current || state !== "live") return;
    if (show && task && calm()) {
      right(task);
      return shown();
    }
    if (!show && (mine === id || calm())) return;
    const stop = new AbortController();
    let timer = 0;
    void play(stage.current, stop.signal, script).then(() => {
      // time to see what it did before the button says Next
      if (show && !stop.signal.aborted) timer = window.setTimeout(shown, 600);
    });
    const taken = (e: Event) => {
      if (show || (e instanceof KeyboardEvent && !/^(Arrow|Enter| )/.test(e.key))) return;
      if (!(e.target as Element).closest?.(".smo-world")) return;
      stop.abort();
      if (task) timer = window.setTimeout(() => setAgain((n) => n + 1), 5000);
      else setMine(id);
    };
    window.addEventListener("pointerdown", taken, true);
    window.addEventListener("keydown", taken, true);
    return () => {
      stop.abort();
      clearTimeout(timer);
      window.removeEventListener("pointerdown", taken, true);
      window.removeEventListener("keydown", taken, true);
    };
    // a script reads its start values once, and while it shows something its own result must not restart it
  }, [id, show ? "" : task, show, state, again, mine]);

  const places: Record<string, Place> = {};
  const cables: Cable[] = [];
  const cable = (key: string, from: Cable["from"], to: Cable["to"], signal: Signal[], delay = 0, dim = false) => cables.push({ id: key, from, to, signal: state === "live" ? signal : [], dim: dim || state !== "live", delay });
  // the form of the mix tab: cards on top, below them the sources of the one that is open
  const LOW = 0.76;
  const CARD = 0.37;
  const WIDE = 196;
  const strips = (m: MixKey, x: number) => {
    const feed = inside(m, have);
    feed.forEach((s, i) => {
      places["s:" + s] = { at: ["row", "c", (i - (feed.length - 1) / 2) * 114, 0], w: 104, h: 0.44 };
      if (s !== "system" && s !== "mic") places[s === "effects" ? "board" : s + "0"] = { at: ["s:" + s, "b", 0, -24], s: 0.72 };
      else if (s === "system" && !have.includes("browser")) places.browser0 = { at: ["s:system", "b", 0, -24], s: 0.72 };
      cable("m:" + s, ["s:" + s, "t"], [m, "b", ((i + 0.5) / feed.length - 0.5) * 0.7], muted && s === "mic" ? [] : [sig(s, at(m + s))], 350);
    });
    places.row = { x, y: LOW };
  };
  const card = (m: MixKey, x: number, more?: Partial<Place>) => (places[m] = { x, y: CARD, w: WIDE, h: 48, ...more });
  let title = "";
  let sub: ReactNode = "";
  let over: ReactNode = null;

  if (id === "phones" || id === "mic") {
    const phones = id === "phones";
    title = phones ? "What do you listen on?" : "And your mic?";
    sub = phones ? "Pick it, then give it your colour." : "The one you talk into.";
    places.headset = phones ? { x: 0.5, y: 0.22, s: 1.75 } : { x: 0.82, y: 0.22, s: 0.95, o: 0.55 };
    if (!phones) places.mic = { x: 0.5, y: 0.22, s: 1.75 };
    over = phones ? <Phones c={c} /> : <Mics c={c} />;
  } else if (id === "pile" || id === "split") {
    const one = id === "pile";
    title = one ? "Right now there is one volume for everything" : "Now every sound has its own";
    sub = one ? (
      "Turn it down and your friends go with the game."
    ) : (
      <>
        Game too loud? Only the game goes down. These are your <b>sources</b>.
      </>
    );
    places.headset = { x: 0.5, y: 0.12, s: 0.95 };
    if (one) places.one = { x: 0.5, y: 0.52, w: 168, h: 0.42 };
    teach.forEach((s, i) => {
      const x = 0.5 + (i - 1.5) * 0.14;
      const slot = (i - 1.5) * 0.24;
      places[s === "system" ? "browser0" : s + "0"] = { x, y: 0.9, delay: one ? i * 70 : 0 };
      if (!one) places["s:" + s] = { x, y: 0.52, w: 104, h: 0.42, out: ["one", i, 4] };
      cable("a:" + s, [s === "system" ? "browser0" : s + "0", "t"], one ? ["one", "b", slot] : ["s:" + s, "b"], [sig(s, 0.85)], one ? 200 + i * 70 : 0);
      cable("m:" + s, one ? ["one", "t", slot] : ["s:" + s, "t"], ["headset", "b", (i - 1.5) * 0.1], [sig(s, at(one ? "one" : "headphones" + s))], one ? 500 : 0);
    });
  } else if (binned) {
    bins.forEach((s, i) => (places["s:" + s] = { x: (i + 0.5) / bins.length, y: 0.5, w: 1 / bins.length - 0.011, h: 0.94 }));
    const filled: Partial<Record<SourceKey, number>> = {};
    const put = (app: string, s: SourceKey, i: number) => {
      const n = (filled[s] = (filled[s] ?? 0) + 1) - 1;
      places[app] = { at: ["s:" + s, "b", [0, -1, 1][n % 3] * 48, -62 - Math.floor(n / 3) * 48], hop: true, drop: true, delay: i * 80 };
    };
    let i = 0;
    for (const g of GROUPS) found(g).slice(0, MAX).forEach((_, k) => put(g + k, draft.sources[g] ? g : "system", id === "sort" ? 4 + i++ : 0));
    if (id === "sort") {
      title = "The apps we know sort themselves";
      sub = "Switch one off and its apps play in System, with everything else.";
    } else {
      put("lost", demo.lost, 2);
      const name = SOURCES[demo.lost].name;
      title = task ? "This one we don't know, so it's in System" : `${name} it is, from now on`;
      sub = task ? "Drag it where it belongs." : `Works for every app, any time. Or pick ${name} as the speaker in the app itself.`;
    }
  } else if (id === "you") {
    title = "Mixes on top, sources below";
    sub = "The strips are what plays. The card is who hears it, and this one is you.";
    strips("headphones", 0.5);
    card("headphones", 0.5);
    places.headset = { x: 0.5, y: 0.12, s: 0.95 };
    cable("e:headphones", ["headphones", "t"], ["headset", "b"], mixed("headphones"), 600);
    places.top = { x: 0.13, y: CARD };
    places.low = { x: 0.13, y: LOW };
  } else if (id === "voice") {
    const raw = demo.voice === "raw";
    title = raw ? `${c.voiceApp} still uses your bare mic` : "Your friends get a mix of their own";
    sub = raw ? (
      <>
        Drag its plug over to <b>Microphone FX</b>.
      </>
    ) : muted ? (
      "Muted, in every app at once."
    ) : (
      <>
        Pick <b>Microphone FX</b> as the mic wherever you talk. Apps on Default already have it.
      </>
    );
    card("headphones", 0.12, { o: 0.45 });
    places.headset = { x: 0.12, y: 0.12, s: 0.8, o: 0.45 };
    cable("e:headphones", ["headphones", "t"], ["headset", "b"], [], 0, true);
    strips("fx", 0.4);
    card("fx", 0.4, { delay: 200, w: 236 });
    places.mic = { x: 0.74, y: LOW, s: 1.15 };
    places.raw = { x: 0.74, y: CARD, delay: 200 };
    places.voice0 = { x: 0.57, y: 0.1, s: 1.1 };
    places.friends = { x: 0.86, y: 0.13 };
    places.pvoice = { at: [demo.voice, "t", 0, -4] };
    const bare = [sig("mic", 0.95)];
    const heard = raw ? bare : mixed("fx");
    cable("f:mic", ["mic", "l"], ["s:mic", "r"], bare, 350);
    cable("v:raw", ["mic", "t"], ["raw", "b"], bare, 350);
    cable("v:in", ["pvoice", "c"], ["voice0", "b"], heard, 500);
    cable("v:out", ["voice0", "r"], ["friends", "l"], heard, 650);
  } else if (id === "ask") {
    title = "Do you stream?";
    sub = "Then your viewers get a mix too.";
    const xs = mixes.includes("fx") ? [0.2, 0.5, 0.8] : [0.3, 0.7, 0.7];
    card("headphones", xs[0]);
    places.headset = { x: xs[0], y: 0.12, s: 0.8 };
    cable("e:headphones", ["headphones", "t"], ["headset", "b"], mixed("headphones"), 300);
    if (mixes.includes("fx")) {
      card("fx", xs[1]);
      places.friends = { x: xs[1], y: 0.13 };
      cable("e:fx", ["fx", "t"], ["friends", "b"], mixed("fx"), 300);
    }
    places.empty = { x: xs[2], y: CARD, w: WIDE, h: 48, delay: 300 };
    over = (
      <div className="smo-ask" role="group" aria-label="Do you stream?">
        <button aria-pressed={draft.stream === false} onClick={() => c.answer(false)}>
          <Icon name="game" size={22} /> No, I just play
        </button>
        <button aria-pressed={draft.stream === true} onClick={() => c.answer(true)}>
          <Icon name="radio" size={22} /> Yes, with OBS
        </button>
      </div>
    );
  } else if (id === "obs") {
    title = task === "obs" ? "OBS only has half of it" : task ? "Now System is in there twice" : "Your viewers have their own mix";
    sub =
      task === "obs" ? (
        <>
          Drag its mic plug to <b>Stream</b>.
        </>
      ) : task ? (
        "Pull the Desktop Audio plug out."
      ) : (
        <>
          What you turn down for yourself stays loud for them. In OBS: <b>{MIXES.stream.windows}</b> as the mic, Desktop Audio disabled.
        </>
      );
    card("headphones", 0.12, { o: 0.45 });
    places.headset = { x: 0.12, y: 0.12, s: 0.8, o: 0.45 };
    cable("e:headphones", ["headphones", "t"], ["headset", "b"], [], 0, true);
    if (mixes.includes("fx")) card("fx", 0.33, { o: demo.obs === "fx" ? 1 : 0.45 });
    card("stream", 0.56);
    strips("stream", 0.5);
    places.obs = { x: 0.68, y: 0.1 };
    places.viewers = { x: 0.9, y: 0.13 };
    places.pobs = { at: [demo.obs === "fx" && !mixes.includes("fx") ? "empty" : demo.obs, "t", 0, -4] };
    if (!mixes.includes("fx")) places.empty = { x: 0.33, y: CARD, w: WIDE, h: 48 };
    places.out = { x: 0.86, y: 0.42 };
    places.pdesk = { at: demo.desktop ? ["s:system", "t", 30, 0] : ["out", "c"] };
    const desk = demo.desktop ? [sig("system")] : [];
    cable("o:desk", ["pdesk", "c"], ["obs", "b", 0.27], desk, 500);
    cable("o:mic", ["pobs", "c"], ["obs", "b", -0.27], mixed(demo.obs), 500);
    cable("o:out", ["obs", "r"], ["viewers", "l"], [...desk, ...mixed(demo.obs)], 700);
  } else {
    title = c.made ? "It's running" : c.locked ? "This is your Mix tab" : "This will be your Mix tab";
    sub = c.made ? "Set these once in your apps." : "Pick who on top, set what they hear below.";
    places.page = { x: 0.5, y: 0.5, w: 0.96, h: 1 };
    mixes.forEach((m, i) => (places[m] = { at: ["page", "tl", 116 + i * 206, 46], w: WIDE, h: 48 }));
    places["t:" + shows] = { at: ["page", "tr", -140, 54] };
    strips(shows, 0.5);
    // no more cables, from here on it is the mix tab
    cables.length = 0;
    inside(shows, have).forEach((s, i) => (places["s:" + s] = { at: ["page", "l", 74 + i * 122, 40], w: 112, h: 0.81 }));
  }

  const things: Thing[] = [];
  const thing = (key: string, body: ReactNode, z?: number) => things.push({ id: key, body, z });
  thing("page", <div className="smo-page" />, 0);
  thing("row", null, 0);
  for (const g of GROUPS) {
    const apps = found(g).slice(0, MAX);
    const stand = { games: "A game", voice: "Discord", music: "Spotify", browser: "Browser" }[g];
    // nothing found, the first steps still need somebody to play
    for (let i = 0; i < Math.max(1, apps.length); i++) thing(g + i, <AppBody path={apps[i]?.path} name={apps[i]?.name ?? stand} icon={SOURCES[g].icon} color={SOURCES[g].color} />, 4);
  }
  thing("board", <AppBody icon="zap" color={SOURCES.effects.color} name="Soundboard" />, 4);
  thing("lost", <LostBody at={demo.lost} targets={bins.filter((s) => have.includes(s))} go={(lost) => change({ lost })} />, 5);
  // one element per source through all steps, it only changes its size
  const strip = (key: string, name: string, tile: ReactNode, color: string, level: string, extra?: ReactNode, foot?: ReactNode, on = true) =>
    thing(
      key,
      <div className="smo-strip" data-bin={binned} data-on={on} style={tint(color)}>
        <header>
          {tile}
          {extra}
        </header>
        <strong>{name}</strong>
        <div>
          <input
            className="sm-vfader"
            type="range"
            aria-label={name + " volume"}
            value={Math.round(at(level) * 100)}
            style={{ "--level": at(level) * 100 + "%" } as CSSProperties}
            onChange={(e) => turn(level)(e.currentTarget.valueAsNumber / 100)}
          />
        </div>
        <output>
          {Math.round(at(level) * 100)}
          <small>%</small>
        </output>
        <footer>{foot}</footer>
      </div>,
      2,
    );
  strip("one", "Windows volume", <Tile icon="speaker" color="#d6d6dc" size={28} />, "#d6d6dc", "one");
  for (const s of ORDER) {
    const own = s === "system" || s === "mic" ? null : s;
    const on = !own || draft.sources[own];
    const more = own && own !== "effects" ? Math.max(0, found(own).length - MAX) : 0;
    const tile =
      s === "mic" ? (
        <span className="sm-micart sm-micart-sm" style={tint(colors.mic)}>
          <MicArt look={c.look} />
        </span>
      ) : (
        <Tile icon={SOURCES[s].icon} color={SOURCES[s].color} size={28} />
      );
    strip(
      "s:" + s,
      SOURCES[s].name,
      tile,
      s === "mic" ? colors.mic : SOURCES[s].color,
      shows + s,
      own && id === "sort" && !c.locked ? <Toggle on={on} label={SOURCES[s].name} onChange={(v) => set({ sources: { ...draft.sources, [own]: v } })} /> : null,
      !binned ? null : !on ? "off" : s === "system" ? "everything else" : s === "effects" ? "your soundboard" : more ? `+${more} more` : "",
      on || !binned,
    );
  }
  for (const m of Object.keys(MIXES) as MixKey[])
    thing(
      m,
      <div className="smo-card" style={tint(m === "headphones" ? colors.headphones : MIXES[m].color)}>
        <button className="sm-card" data-selected={shows === m && id !== "ask"} aria-pressed={shows === m} disabled={id !== "map"} style={{ "--amount": "100%" } as CSSProperties} onClick={() => setOpen(m)}>
          <span className="sm-card-tile">
            {m === "headphones" && c.outputLook ? <MicArt look={c.outputLook} /> : <Icon name={MIXES[m].icon} />}
          </span>
          <span className="sm-card-name">{MIXES[m].name}</span>
        </button>
        {m === "fx" && id === "voice" && demo.voice === "fx" ? (
          <button className="smo-mute" aria-pressed={muted} aria-label="Mute" title="Mute" onClick={() => setMuted(!muted)}>
            <MicOff />
          </button>
        ) : null}
      </div>,
      3,
    );
  thing("empty", <div className="smo-empty" />);
  thing("top", <Side name="Mixes" what="who hears it" />);
  thing("low", <Side name="Sources" what="what plays" />);
  thing("mic", <Pic look={c.look} color={colors.mic} off={draft.mic === null} />, 2);
  thing("headset", <Pic look={c.outputLook} color={colors.headphones} />, 2);
  const inObs = inside(demo.obs, have);
  thing(
    "viewers",
    <End icon="users" name="Your viewers" color={MIXES.stream.color}>
      <ul role="img" aria-label={"They hear " + inObs.map((s) => SOURCES[s].name).join(", ")}>
        {inside("stream", have).map((s) => (
          <li key={s} title={SOURCES[s].name} style={tint(sig(s).color)} data-on={(demo.desktop && s === "system") || inObs.includes(s)}>
            <Icon name={SOURCES[s].icon} size={13} />
            {s === "system" && task === "desktop" ? <b>2x</b> : null}
          </li>
        ))}
      </ul>
    </End>,
  );
  const clean = demo.voice === "fx";
  thing(
    "friends",
    <End icon="chat" name={id === "voice" ? "Your friends hear" : "Your friends"} color={MIXES.fx.color}>
      {id === "voice" ? (
        <ol>
          {([["mic", "your voice", !muted], ["lines", "your effects on it", clean && !muted], ["zap", "your soundboard", clean]] as const).map(([icon, text, on], i) =>
            icon === "zap" && !sounds ? null : (
              <li key={icon} data-on={on} style={{ ...tint(icon === "zap" ? SOURCES.effects.color : colors.mic), "--i": i } as CSSProperties}>
                <Icon name={icon} size={14} /> {text}
              </li>
            ),
          )}
        </ol>
      ) : null}
    </End>,
  );
  thing("raw", <Pick label="your bare mic" value={c.micName} under />, 2);
  thing("t:headphones", <Pick label="Speaker, in every app" value="Default" />, 2);
  thing("t:fx", <Pick label={`Mic, in ${c.voiceApp} and your games`} value={MIXES.fx.windows} color={MIXES.fx.color} />, 2);
  thing("t:stream", <Pick label="Mic in OBS, Desktop Audio off" value={MIXES.stream.windows} color={MIXES.stream.color} />, 2);
  thing(
    "obs",
    <div className="smo-obs">
      <strong>OBS</strong>
      <span>Mic/Aux</span>
      <span>Desktop</span>
    </div>,
  );
  thing("out", <div className="smo-out">out</div>);
  thing("pvoice", <PlugBody id="pvoice" label={`${c.voiceApp} mic, in ${clean ? "Microphone FX" : c.micName}`} targets={["fx", "raw"]} go={(t) => t && change({ voice: t as Demo["voice"] })} tap={() => change({ voice: clean ? "raw" : "fx" })} />, 6);
  thing("pobs", <PlugBody id="pobs" label={`OBS mic, in ${MIXES[demo.obs].name}`} targets={["stream", "fx"]} go={(t) => t && change({ obs: t as Demo["obs"] })} tap={() => change({ obs: demo.obs === "fx" ? "stream" : "fx" })} />, 6);
  // let go anywhere but on System and it is out
  thing("pdesk", <PlugBody id="pdesk" label={demo.desktop ? "OBS desktop audio, in System" : "OBS desktop audio, off"} targets={["s:system"]} go={(t) => change({ desktop: !!t })} tap={() => change({ desktop: !demo.desktop })} />, 6);

  return (
    <>
      <div className="smo-words" key={id}>
        <h1 id="smo-title" tabIndex={-1}>
          {title}
        </h1>
        <p role="status">{sub}</p>
      </div>
      <div className="smo-stage" data-state={state} data-step={id}>
        <World things={things} places={places} cables={cables} stage={stage}>
          {over}
        </World>
      </div>
    </>
  );
}

function Pic({ look, color, off }: { look: string; color: string; off?: boolean }) {
  return (
    <div className="smo-pic" style={tint(color)} data-off={off}>
      <i />
      {look ? <MicArt look={look} /> : <Icon name="speaker" size={64} />}
    </div>
  );
}

function Side({ name, what }: { name: string; what: string }) {
  return (
    <div className="smo-side">
      <strong>{name}</strong>
      <small>{what}</small>
    </div>
  );
}

function End({ icon, name, color, children }: { icon: string; name: string; color: string; children?: ReactNode }) {
  return (
    <div className="smo-end" style={tint(color)}>
      <Icon name={icon} size={24} />
      <small>{name}</small>
      {children}
    </div>
  );
}

// looks like the dropdown it is about
function Pick({ label, value, color = "#c9c9d2", under }: { label: string; value: string; color?: string; under?: boolean }) {
  return (
    <div className="smo-pick" data-under={under} style={tint(color)}>
      <small>{label}</small>
      <b>
        {value} <ChevronDown />
      </b>
    </div>
  );
}
