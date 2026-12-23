import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { MicOff, Plus, Star } from "lucide-react";
import Icon from "../Icon";
import { MicArt } from "../mics";
import { Tile, Toggle, tint, useAppIcon } from "../parts";
import World, { useGrip, type Cable, type Place, type Signal, type Stage, type Thing } from "./World";
import { play, type Guide } from "./guide";
import { Apps, Mics, Phones } from "./panels";
import { GROUPS, MIXES, ORDER, SOURCES, inside, type Group, type MixKey, type SourceKey } from "./plan";
import type { Ctx, StepId } from "./Onboarding";

const APP = "Tavern Tales";
const MAX = 3;
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

// far enough down to see it in the picture
const DOWN = 0.5;

/** what the user did so far. nothing of it reaches the engine, and it is only ever things setsu can do.
 * dragging a plug of discord around looked like it changed discord, that is on the last page instead */
export interface Demo {
  /** turned down: the one volume, then only the game, then one source for the viewers */
  all: boolean;
  game: boolean;
  quiet: boolean;
  lost: SourceKey;
  /** the soundboard is in the mic mix */
  board: boolean;
}
export const START: Demo = { all: false, game: false, quiet: false, lost: "system", board: false };
/** steps with something to do, Next waits for it */
export const DOES: StepId[] = ["pile", "split", "unknown", "voice", "obs"];
export function todo(id: StepId, d: Demo, have: SourceKey[]): keyof Demo | "" {
  if (id === "pile" && !d.all) return "all";
  if (id === "split" && !d.game) return "game";
  if (id === "unknown" && d.lost === "system") return "lost";
  if (id === "voice" && !d.board && have.includes("effects")) return "board";
  if (id === "obs" && !d.quiet) return "quiet";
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

export default function Scene({ c, id, state, demo, change, nudge }: { c: Ctx; id: StepId; state: "busy" | "live"; demo: Demo; change(next: Partial<Demo>): void; nudge: number }) {
  const { draft, set, have, colors } = c;
  const stage = useRef<Stage | null>(null);
  const [levels, setLevels] = useState<Record<string, number>>({});
  const [muted, setMuted] = useState(false);
  const [open, setOpen] = useState<MixKey>("headphones");
  const [picked, setPicked] = useState(false);
  const [told, setTold] = useState<{ what: "mix" | "source" | "mic"; n: number }>({ what: "mix", n: 0 });
  const [telling, setTelling] = useState(false);
  const tell = (what: "mix" | "source" | "mic") => (setTold(({ n }) => ({ what, n: n + 1 })), setTelling(true));
  useEffect(() => {
    const timer = window.setTimeout(() => setTelling(false), 6000);
    return () => clearTimeout(timer);
  }, [told]);
  useEffect(() => setTelling(false), [id]);
  // the ghost is gone while somebody tries it, after a miss it comes back
  const [again, setAgain] = useState(0);
  const task = todo(id, demo, have);

  // what somebody would not want on stream
  const unwanted = have.includes("music") ? "music" : have.includes("voice") ? "voice" : "system";
  // the mixes differ a little, so switching between them moves something
  const at = (key: string) => levels[key] ?? ({ streamgames: 0.6, fxeffects: 0.55 }[key] || 0.75);
  const turn = (key: string) => (v: number) => {
    setLevels((l) => ({ ...l, [key]: v }));
    if (v > DOWN) return;
    if (task === "all" && key === "one") change({ all: true });
    if (task === "game" && key === "headphonesgames") change({ game: true });
    if (task === "quiet" && key === "stream" + unwanted) change({ quiet: true });
  };
  const sig = (s: SourceKey, level = 0.75): Signal => ({ color: s === "mic" ? colors.mic : SOURCES[s].color, level });
  // what is in a mix, on the mic step the soundboard is not yet
  const into = (m: MixKey) => inside(m, have).filter((s) => !(task === "board" && m === "fx" && s === "effects"));
  const mixed = (m: MixKey) => into(m).filter((s) => !(muted && s === "mic")).map((s) => sig(s, at(m + s)));
  const teach: SourceKey[] = ["system", "games", "voice", "music"];
  const bins = ORDER.filter((s) => s !== "mic");
  const binned = id === "sort" || id === "unknown";
  const found = (g: Group) => c.setup.found?.[g] ?? [];
  const sounds = have.includes("effects");
  const mixes = (["headphones", "fx", "stream"] as MixKey[]).filter((m) => (m === "fx" ? sounds || have.includes("mic") : m === "headphones" || draft.stream));
  // the mix whose sources are down there, like in the mix tab
  const shows: MixKey = id === "voice" ? "fx" : id === "obs" ? "stream" : id === "map" && mixes.includes(open) ? open : "headphones";
  const home: SourceKey = have.includes("games") ? "games" : have.find((s) => s !== "system" && s !== "mic") ?? "system";

  // where the app the user has to move ends up. the bins fill while the ghost already runs
  const landing = useRef<Place>({});
  const IN: Place = { at: ["fx", "b", -38, 2] };
  const next = mixes.find((m) => m !== open);
  const hint: ((g: Guide) => Promise<void>) | null =
    task === "all" ? (g) => g.slide('[data-thing="one"] input', 0.15)
    : task === "game" ? (g) => g.slide('[data-thing="s:games"] input', 0.15)
    : task === "lost" ? (g) => g.carry("lost", landing.current)
    : task === "board" ? (g) => g.carry("pboard", IN)
    : task === "quiet" ? (g) => g.slide(`[data-thing="s:${unwanted}"] input`, 0.05)
    : id === "map" && next && !picked ? (g) => g.tap(`[data-thing="${next}"]`)
    : null;
  useEffect(() => {
    if (!stage.current || state !== "live" || !hint) return;
    const stop = new AbortController();
    let timer = 0;
    // a click on the waiting Next wants an answer now, else things get there first
    void play(stage.current, stop.signal, nudge ? 60 : 1300, calm(), hint);
    const taken = (e: Event) => {
      if (e instanceof KeyboardEvent && !/^(Arrow|Enter| )/.test(e.key)) return;
      if (!(e.target as Element).closest?.(".smo-world")) return;
      stop.abort();
      clearTimeout(timer);
      timer = window.setTimeout(() => setAgain((n) => n + 1), 5000);
    };
    window.addEventListener("pointerdown", taken, true);
    window.addEventListener("keydown", taken, true);
    return () => {
      stop.abort();
      clearTimeout(timer);
      window.removeEventListener("pointerdown", taken, true);
      window.removeEventListener("keydown", taken, true);
    };
    // the hint is a new function each time, what it does only changes with these
  }, [id, task, state, again, nudge, !!hint]);

  const places: Record<string, Place> = {};
  const cables: Cable[] = [];
  const cable = (key: string, from: Cable["from"], to: Cable["to"], signal: Signal[], delay = 0, dim = false) => cables.push({ id: key, from, to, signal: state === "live" ? signal : [], dim: dim || state !== "live", delay });
  // the form of the mix tab: cards on top, below them the sources of the one that is open
  const LOW = 0.76;
  const CARD = 0.37;
  const ears = c.outputLook ? "headphones" : "speakers";
  const strips = (m: MixKey, x: number) => {
    const feed = inside(m, have);
    feed.forEach((s, i) => {
      places["s:" + s] = { at: ["row", "c", (i - (feed.length - 1) / 2) * 114, 0], w: 104, h: 0.44 };
      if (s !== "system" && s !== "mic") places[s === "effects" ? "board" : s + "0"] = { at: ["s:" + s, "b", 0, -24], s: 0.72 };
      else if (s === "system" && !have.includes("browser")) places.browser0 = { at: ["s:system", "b", 0, -24], s: 0.72 };
      if (m === "fx" && s === "effects" && id === "voice") cable("m:" + s, ["s:" + s, "t"], ["pboard", "c"], task ? [] : [sig(s, at(m + s))], 350);
      else cable("m:" + s, ["s:" + s, "t"], [m, "b", ((i + 0.5) / feed.length - 0.5) * 0.7], muted && s === "mic" ? [] : [sig(s, at(m + s))], 350);
    });
    places.row = { x, y: LOW };
  };
  // a mix is a box with its sources in it, as wide as it has to be
  const card = (m: MixKey, x: number, more?: Partial<Place>) => (places[m] = { x, y: CARD, w: Math.max(190, inside(m, have).length * 38 + 26), h: 88, ...more });
  let title = "";
  let sub: ReactNode = "";
  let over: ReactNode = null;

  if (id === "phones" || id === "mic") {
    const phones = id === "phones";
    title = phones ? "What do you listen on?" : "Which mic do you use?";
    sub = phones ? "Pick your headphones or speakers, then a picture and a colour." : "Pick the one you talk into, then a picture and a colour.";
    places.headset = phones ? { x: 0.5, y: 0.22, s: 1.75 } : { x: 0.82, y: 0.22, s: 0.95, o: 0.55 };
    if (!phones) places.mic = { x: 0.5, y: 0.22, s: 1.75 };
    over = phones ? <Phones c={c} /> : <Mics c={c} />;
  } else if (id === "pile" || id === "split") {
    const one = id === "pile";
    if (one) {
      title = task ? "Windows has one volume for everything" : "The game got quieter, but so did your friends";
      sub = task ? "Say your game is too loud. Turn it down." : "Setsu Mix gives each of them a volume of its own.";
    } else {
      title = task ? "Now each of them has its own volume" : "Only the game got quieter";
      sub = task ? (
        "Turn down just the game."
      ) : (
        <>
          Each of these is a <b>source</b>. It holds one kind of sound and has its own volume.
        </>
      );
    }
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
    const slot = (s: SourceKey): Place => {
      const n = filled[s] ?? 0;
      return { at: ["s:" + s, "b", [0, -1, 1][n % 3] * 48, -62 - Math.floor(n / 3) * 48] };
    };
    const put = (app: string, s: SourceKey, i: number) => {
      places[app] = { ...slot(s), hop: true, drop: true, delay: i * 80 };
      filled[s] = (filled[s] ?? 0) + 1;
    };
    let i = 0;
    for (const g of GROUPS) found(g).slice(0, MAX).forEach((_, k) => put(g + k, draft.sources[g] ? g : "system", id === "sort" ? 4 + i++ : 0));
    if (id === "sort") {
      title = "Your apps sort themselves";
      sub = "Games, voice chats and music apps go to their source. Everything else plays in System. Switch off what you don't want.";
    } else {
      landing.current = slot(home);
      put("lost", demo.lost, 2);
      const name = SOURCES[demo.lost].name;
      title = task ? `Setsu doesn't know ${APP} yet` : `${APP} is in ${name} now`;
      sub = task ? `That's why it plays in System. Drag it to ${SOURCES[home].name}.` : "Setsu remembers it for next time. You can move any app like this in the Mix tab.";
    }
  } else if (id === "you") {
    title = "All your sources together are a mix";
    sub = `This one is your mix. It goes to your ${ears}, so it's what you hear.`;
    strips("headphones", 0.5);
    card("headphones", 0.5);
    places.headset = { x: 0.5, y: 0.12, s: 0.95 };
    cable("e:headphones", ["headphones", "t"], ["headset", "b"], mixed("headphones"), 600);
    places.top = { x: 0.13, y: CARD };
    places.low = { x: 0.13, y: LOW };
  } else if (id === "voice") {
    title = !sounds ? "Your mic has its own mix" : task ? "Your mic has its own mix too" : "Now your friends hear your soundboard too";
    sub = muted ? (
      "Now you're muted in every app at once."
    ) : task ? (
      <>
        It's called <b>Microphone FX</b> and it's what your friends hear. Only your mic is in it so far. Drag Effects in, that's your soundboard.
      </>
    ) : !sounds ? (
      <>
        It's called <b>Microphone FX</b>. It's your mic with your effects on it, and it's what your friends hear.
      </>
    ) : (
      "A mix can have anything in it. Setsu starts you off with this one, you can change it any time."
    );
    card("headphones", 0.12, { o: 0.45 });
    places.headset = { x: 0.12, y: 0.12, s: 0.8, o: 0.45 };
    cable("e:headphones", ["headphones", "t"], ["headset", "b"], [], 0, true);
    strips("fx", 0.45);
    card("fx", 0.45, { delay: 200, w: 216 });
    if (sounds) places.pboard = task ? { at: ["s:effects", "t", -72, -26] } : IN;
    places.mic = { x: 0.74, y: LOW, s: 1.15 };
    places.voice0 = { x: 0.45, y: 0.1, s: 1.1 };
    places.friends = { x: 0.74, y: 0.15 };
    cable("f:mic", ["mic", "l"], ["s:mic", "r"], [sig("mic", 0.95)], 350);
    cable("v:in", ["fx", "t"], ["voice0", "b"], mixed("fx"), 500);
    cable("v:out", ["voice0", "r"], ["friends", "l"], mixed("fx"), 650);
  } else if (id === "ask") {
    title = "Do you stream?";
    sub = "If you do, your viewers get their own mix too.";
    const xs = mixes.includes("fx") ? [0.2, 0.5, 0.8] : [0.3, 0.7, 0.7];
    card("headphones", xs[0]);
    places.headset = { x: xs[0], y: 0.12, s: 0.8 };
    cable("e:headphones", ["headphones", "t"], ["headset", "b"], mixed("headphones"), 300);
    if (mixes.includes("fx")) {
      card("fx", xs[1]);
      places.friends = { x: xs[1], y: 0.13 };
      cable("e:fx", ["fx", "t"], ["friends", "b"], mixed("fx"), 300);
    }
    places.empty = { x: xs[2], y: CARD, w: 216, h: 88, delay: 300 };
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
  } else if (id === "defaults") {
    const talks = mixes.includes("fx") && have.includes("mic");
    title = "Should every app use Setsu Mix on its own?";
    sub = (
      <>
        Windows has a <b>default speaker</b>{talks ? <> and a <b>default mic</b></> : null}. Apps use {talks ? "them" : "it"} when nothing else is picked.
      </>
    );
    // left what plays, right what listens
    const x = talks ? [0.17, 0.34, 0.66, 0.83] : [0.4, 0.6];
    places.browser0 = { x: x[0], y: 0.26, s: 1.1 };
    places["s:system"] = { x: x[1], y: 0.26, w: 112, h: 0.4 };
    places.star1 = { at: ["s:system", "b", 0, 16] };
    cable("a:system", ["browser0", "r"], ["s:system", "l"], [sig("system", 0.85)], 300);
    if (talks) {
      card("fx", x[2], { y: 0.26 });
      places.star2 = { at: ["fx", "b", 0, 16] };
      places.voice0 = { x: x[3], y: 0.26, s: 1.1 };
      cable("v:in", ["fx", "r"], ["voice0", "l"], mixed("fx"), 300);
    }
    over = (
      <div className="smo-ask smo-allow" role="group" aria-label={title}>
        <button aria-pressed={draft.defaults === true} onClick={() => c.allow(true)}>
          <strong>Yes, and keep it that way</strong>
          <small>If something changes it, Setsu Mix changes it back</small>
        </button>
        <button aria-pressed={draft.defaults === false} onClick={() => c.allow(false)}>
          <strong>No, I'll set it up myself</strong>
          <small>Windows stays how it is, you pick Setsu Mix in each app</small>
        </button>
      </div>
    );
  } else if (id === "obs") {
    const what = { music: "your music", voice: "your friends", system: "Windows sounds" }[unwanted];
    title = task ? "Your viewers get their own mix" : `Your viewers don't hear ${what}, but you still do`;
    sub = task ? `Say you don't want ${what} on stream. Turn ${SOURCES[unwanted].name} down in the Stream mix.` : "Every mix has its own volumes. Changing one leaves the others alone.";
    card("headphones", 0.14);
    places.headset = { x: 0.14, y: 0.12, s: 0.8 };
    cable("e:headphones", ["headphones", "t"], ["headset", "b"], mixed("headphones"), 300);
    card("stream", 0.56);
    strips("stream", 0.56);
    places.obs = { x: 0.56, y: 0.12 };
    places.viewers = { x: 0.82, y: 0.14 };
    cable("o:mic", ["stream", "t"], ["obs", "b"], mixed("stream"), 500);
    cable("o:out", ["obs", "r"], ["viewers", "l"], mixed("stream"), 700);
  } else if (id === "apps") {
    title = "This last part is up to you";
    sub = c.todo.length > 1 ? "Setsu can't change settings in other apps. Open them and set these once." : `Setsu can't change settings in ${c.todo[0] === "obs" ? "OBS" : c.voiceApp}. Open it and set this once.`;
    over = <Apps c={c} />;
  } else {
    title = c.made ? "Setsu Mix is on" : c.locked ? "This is your Mix tab" : "This will be your Mix tab";
    sub = c.made && !c.todo.length ? "That's all. Have fun." : "Click a mix to see what's in it. With + you can add more mixes, sources and mics later.";
    places.page = { x: 0.5, y: 0.5, w: 0.96, h: 1 };
    // the order the tab has them in
    const cards = (["headphones", "stream", "fx"] as MixKey[]).filter((m) => mixes.includes(m));
    cards.forEach((m, i) => {
      places[m] = { at: ["page", "tl", 132 + i * 242, 94], w: 224, h: 48 };
      places["t:" + m] = { at: ["page", "tl", 132 + i * 242, 34], w: 224, h: 40 };
    });
    strips(shows, 0.5);
    // no more cables, from here on it is the mix tab
    cables.length = 0;
    const feed = inside(shows, have);
    // all seven and the + have to fit the smallest window
    const wide = feed.length > 5 ? 110 : 122;
    const strip = (i: number): Place => ({ at: ["page", "l", 20 + (wide - 10) / 2 + i * wide, 62], w: wide - 10, h: 0.72 });
    feed.forEach((s, i) => (places["s:" + s] = strip(i)));
    places.adds = strip(feed.length);
    places.addmix = { at: ["page", "tl", 20 + cards.length * 242 + 70, 94], w: 140, h: 48 };
    places["t:own"] = { at: ["page", "tl", 20 + cards.length * 242 + 70, 34], w: 140, h: 40 };
    // over whatever has room next to the button
    if (telling) places.told = told.what === "mix" ? { at: ["addmix", "b", 0, 72] } : { at: ["adds", ...(feed.length > 4 ? (["l", -146] as const) : (["r", 146] as const)), told.what === "mic" ? 110 : -40] };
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
        {id === "map" ? (
          <button className="sm-card" data-selected={shows === m} aria-pressed={shows === m} style={{ "--amount": "100%" } as CSSProperties} onClick={() => (setOpen(m), setPicked(true), setTelling(false))}>
            <span className="sm-card-tile">
              {m === "headphones" && c.outputLook ? <MicArt look={c.outputLook} /> : <Icon name={MIXES[m].icon} />}
            </span>
            <span className="sm-card-name">{MIXES[m].name}</span>
          </button>
        ) : (
          <div className="smo-group">
            <strong>{MIXES[m].name}</strong>
            <ul aria-label={"In " + MIXES[m].name}>
              {into(m).map((s) => (
                <li key={s} title={SOURCES[s].name} style={{ ...tint(sig(s).color), "--level": (muted && s === "mic" ? 0 : at(m + s)) * 100 + "%" } as CSSProperties}>
                  <Icon name={SOURCES[s].icon} size={15} />
                </li>
              ))}
            </ul>
          </div>
        )}
        {m === "fx" && id === "voice" && !task ? (
          <button className="smo-mute" aria-pressed={muted} aria-label="Mute" title="Mute" onClick={() => setMuted(!muted)}>
            <MicOff />
          </button>
        ) : null}
      </div>,
      3,
    );
  thing("star1", <Default what="speaker" />, 3);
  thing("star2", <Default what="mic" />, 3);
  thing("empty", <div className="smo-empty" />);
  // the buttons of the mix tab, here they only say where to find them
  thing(
    "addmix",
    <button className="sm-add smo-add" onClick={() => tell("mix")}>
      <Plus /> New mix
    </button>,
    3,
  );
  thing(
    "adds",
    <div className="smo-adds">
      {(["source", "mic"] as const).map((what) => (
        <button key={what} className="sm-strip sm-ghost" onClick={() => tell(what)}>
          <span className="sm-plus">
            <Plus />
          </span>
          <strong>{what === "mic" ? "Add a mic" : "New source"}</strong>
        </button>
      ))}
    </div>,
    3,
  );
  thing(
    "told",
    <div className="smo-told" role="status" key={told.n}>
      <strong>This is just a demo</strong>
      {{ mix: "In the real Mix tab this button makes a new mix, as many as you want.", source: "In the real Mix tab this button makes a new source. Then you drag apps onto it.", mic: "In the real Mix tab this button adds a second mic." }[told.what]}
    </div>,
    7,
  );
  thing("top", <Side name="Mix" what="all of it together" />);
  thing("low", <Side name="Sources" what="one volume each" />);
  thing("mic", <Pic look={c.look} color={colors.mic} off={draft.mic === null} />, 2);
  thing("headset", <Pic look={c.outputLook} color={colors.headphones} />, 2);
  thing(
    "viewers",
    <End icon="users" name="Your viewers" color={MIXES.stream.color}>
      <ul>
        {inside("stream", have).map((s) => (
          <li key={s} title={SOURCES[s].name} style={tint(sig(s).color)} data-on={at("stream" + s) > DOWN}>
            <Icon name={SOURCES[s].icon} size={13} />
          </li>
        ))}
      </ul>
    </End>,
  );
  thing(
    "friends",
    <End icon="chat" name={id === "voice" ? "Your friends hear" : "Your friends"} color={MIXES.fx.color}>
      {id === "voice" ? (
        <ol>
          {([["mic", "your voice", !muted], ["lines", "effects on your voice", !muted], ["zap", "your soundboard", !task]] as const).map(([icon, text, on], i) =>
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
  thing("t:headphones", <Note who="What you hear" how={`Plays on your ${ears}`} />, 2);
  thing("t:fx", <Note who="What your friends hear" how={`Your mic in ${c.voiceApp}`} />, 2);
  thing("t:stream", <Note who="What your viewers hear" how="Goes into OBS" />, 2);
  thing("t:own", <Note who="Your own" how="Any mix you like" />, 2);
  thing("obs", <div className="smo-obs">OBS</div>);
  thing("pboard", <PlugBody id="pboard" label={task ? "Soundboard, not in the mix. Press to put it in" : "Soundboard, in the mix"} targets={["fx"]} go={(t) => change({ board: !!t })} tap={() => change({ board: !demo.board })} />, 6);

  return (
    <>
      <div className="smo-words" key={id}>
        <h1 id="smo-title" tabIndex={-1}>
          {title}
        </h1>
        <p role="status" key={nudge}>
          {sub}
        </p>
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

// the star of the mix tab, with its name
function Default({ what }: { what: string }) {
  return (
    <div className="smo-default">
      <Star /> Default {what}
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

// who a mix is for and what to do with it, above its card
function Note({ who, how }: { who: string; how: string }) {
  return (
    <div className="smo-note">
      <strong>{who}</strong>
      <small title={how}>{how}</small>
    </div>
  );
}
