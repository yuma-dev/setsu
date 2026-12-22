import { useState, type CSSProperties, type ReactNode } from "react";
import { Check, MicOff } from "lucide-react";
import Icon from "../Icon";
import { MicArt } from "../mics";
import { AppIcon, Tile, Toggle, tint } from "../parts";
import logo from "../app/logo.png";
import World, { useGrip, type Cable, type Place, type Signal, type Thing } from "./World";
import { GearLists, SetOnce } from "./panels";
import { GROUPS, MIXES, ORDER, SOURCES, inside, type Group, type MixKey, type SourceKey } from "./plan";
import type { Ctx, StepId } from "./Onboarding";

const KEYS = Object.keys(MIXES) as MixKey[];
const APP = "Tavern Tales";
const MAX = 3;
const sig = (s: SourceKey, level = 0.75): Signal => ({ color: SOURCES[s].color, level });
/** x for a column, y for its i-th of n */
const row = (x: number, i: number, n: number, more?: Partial<Place>): Place => ({ x, y: (i + 0.5) / n, ...more });

function AppBody({ path, icon, color, name }: { path?: string; icon: string; color: string; name: string }) {
  return (
    <div className="smo-app">
      {path ? <AppIcon path={path} size={42} /> : <Tile icon={icon} color={color} size={42} />}
      <small>{name}</small>
    </div>
  );
}

// a cable end the user can pull. a click or enter does the right thing without dragging
function PlugBody({ id, label, targets, go, tap, ask }: { id: string; label: string; targets: string[]; go(target: string | null): void; tap(): void; ask: boolean }) {
  const { drag } = useGrip();
  return (
    <button className="smo-plug" data-ask={ask} aria-label={label} title={label} onPointerDown={(e) => drag(e, id, targets, go)} onClick={tap}>
      <i />
    </button>
  );
}

function LostBody({ at, targets, go }: { at: SourceKey; targets: SourceKey[]; go(s: SourceKey): void }) {
  const { drag } = useGrip();
  return (
    <button
      className="smo-app smo-lost"
      data-ask={at === "system"}
      aria-label={`${APP} plays in ${SOURCES[at].name}. Press to move it to the next source`}
      onPointerDown={(e) => drag(e, "lost", targets, (t) => t && go(t as SourceKey))}
      onClick={() => go(targets[(targets.indexOf(at) + 1) % targets.length])}
    >
      <span className="sm-app sm-app-letter">T</span>
      <small>{APP}</small>
    </button>
  );
}

function Level({ label, value, color, set, up }: { label: string; value: number; color: string; set?(v: number): void; up?: boolean }) {
  return (
    <input
      className={up ? "sm-vfader" : "sm-hslider"}
      type="range"
      aria-label={label}
      disabled={!set}
      value={Math.round(value * 100)}
      style={{ ...tint(color), "--level": value * 100 + "%" } as CSSProperties}
      onChange={(e) => set?.(e.currentTarget.valueAsNumber / 100)}
    />
  );
}

export default function Scene({ c, id, state }: { c: Ctx; id: StepId; state: "ghost" | "busy" | "live" }) {
  const { draft, set, setup, have } = c;
  // the demo, none of it reaches the engine. lives here so going back finds it as it was
  const [one, setOne] = useState(0.75); // the music in the one speaker
  const [levels, setLevels] = useState<Record<string, number>>({});
  const [turned, setTurned] = useState<[MixKey | "one", SourceKey?] | null>(null);
  const [lost, setLost] = useState<SourceKey>("system");
  const [voice, setVoice] = useState<"raw" | "fx">("raw");
  const [muted, setMuted] = useState(false);
  const [mic, setMic] = useState<"fx" | "stream">("fx");
  const [desktop, setDesktop] = useState(true);

  const at = (m: MixKey, s: SourceKey) => levels[m + s] ?? 0.75;
  const turn = (m: MixKey, s: SourceKey) => (v: number) => (setLevels((l) => ({ ...l, [m + s]: v })), setTurned([m, s]));
  const mixed = (m: MixKey) => inside(m, have).map((s) => sig(s, at(m, s)));
  const flows = state === "live";
  const bins = ORDER.filter((s) => s !== "mic");
  const binned = id === "sort" || id === "unknown";
  const found = (g: Group) => setup.found?.[g] ?? [];
  const teach: SourceKey[] = ["games", "voice", "music", "system"];
  // whose app stands for a source. a browser has no source of its own by default, so it shows what System is
  const appOf = (s: SourceKey) => (s === "system" ? (have.includes("browser") && id !== "pile" && id !== "split" ? "" : "browser0") : s === "effects" ? "board" : s === "mic" ? "" : s + "0");

  const places: Record<string, Place> = {};
  const cables: Cable[] = [];
  const cable = (id: string, from: Cable["from"], to: Cable["to"], signal: Signal[], delay = 0) => cables.push({ id, from, to, signal: flows ? signal : [], dim: !flows, delay });
  let title = "";
  let sub: ReactNode = "";

  if (id === "pile") {
    title = "Right now, everything is one sound";
    sub = turned?.[0] === "one" ? "Gone for your viewers too. There is only one sound to share." : "You and your stream get the same. Turn the music down for yourself.";
    teach.forEach((s, i) => {
      places[appOf(s)] = row(0.12, i, 4, { delay: i * 90 });
      cable("a:" + s, [appOf(s), "r"], ["one", "l", (i - 1.5) * 0.16], [sig(s, 0.85)], 200 + i * 90);
    });
    places.one = { x: 0.48, y: 0.5 };
    places.headset = { x: 0.88, y: 0.26 };
    places.viewers = { x: 0.88, y: 0.76 };
    const all = teach.map((s) => sig(s, s === "music" ? one : 0.75));
    cable("w:one", ["one", "r", -0.15], ["headset", "l"], all, 500);
    cable("w:two", ["one", "r", 0.15], ["viewers", "l"], all, 600);
  } else if (id === "split") {
    title = "So every sound gets its own speaker";
    sub = (
      <>
        An app can only plug into a speaker, so you get a few more of them. They are your <b>sources</b>.
      </>
    );
    teach.forEach((s, i) => {
      places[appOf(s)] = row(0.12, i, 4);
      places[s] = row(0.48, i, 4, { delay: 150 + i * 130, out: "one" });
      cable("a:" + s, [appOf(s), "r"], [s, "l"], [sig(s, 0.85)], 250 + i * 130);
      cable("w:headphones:" + s, [s, "r"], ["headset", "l"], [sig(s, at("headphones", s))], 700 + i * 130);
    });
    places.headset = { x: 0.88, y: 0.5 };
  } else if (id === "listeners" || id === "install" || id === "map") {
    if (id === "listeners") {
      title = "And everyone gets their own mix";
      const s = turned?.[1];
      const m = turned?.[0];
      const other = m === "headphones" ? "stream" : "headphones";
      sub =
        s && m && m !== "one" && m !== "fx" && inside(other, have).includes(s)
          ? m === "headphones"
            ? `${SOURCES[s].name} at ${Math.round(at(m, s) * 100)} for you, still ${Math.round(at(other, s) * 100)} for your viewers.`
            : `${SOURCES[s].name} at ${Math.round(at(m, s) * 100)} for your viewers, still ${Math.round(at(other, s) * 100)} for you.`
          : `Sources are what plays. A mix is who hears it. Pull ${SOURCES[have.includes("music") ? "music" : "system"].name} down for yourself.`;
    } else if (id === "install") {
      title = setup.installed ? "They are on your PC" : "Let's put them on your PC";
      sub = setup.installed ? "Windows has a new speaker for every source now, and a new mic for every mix." : "Windows asks once. It takes up to a minute, and the first time maybe a restart.";
    } else {
      title = c.locked ? "This is how it runs" : "This is yours";
      sub = c.locked ? "You can change all of it in the Mix tab." : "You can change all of it later in the Mix tab.";
    }
    have.forEach((s, i) => {
      const spot = row(0.29, i, have.length, { delay: i * 40 });
      const from = s === "mic" ? "mic" : s;
      places[from] = s === "mic" ? { ...spot, s: 0.62 } : spot;
      const app = appOf(s);
      if (app) {
        places[app] = row(0.07, i, have.length, { s: 0.86 });
        cable("a:" + s, [app, "r"], [s, "l"], [sig(s, 0.85)], 150);
      }
      KEYS.forEach((m) => {
        const feed = inside(m, have);
        const k = feed.indexOf(s);
        if (k >= 0) cable(`w:${m}:${s}`, [from, "r"], [m, "l", ((k + 0.5) / feed.length - 0.5) * 0.7], [sig(s, at(m, s))], 350 + i * 50);
      });
    });
    KEYS.forEach((m, j) => {
      const end = m === "headphones" ? "headset" : m === "stream" ? "viewers" : "friends";
      places[m] = row(0.675, j, 3, { delay: j * 110 });
      places[end] = row(0.935, j, 3, { s: m === "headphones" ? 0.72 : 1, delay: j * 110 });
      cable("e:" + m, [m, "r"], [end, "l"], mixed(m), 700 + j * 110);
    });
  } else if (id === "gear") {
    title = "Your mic, your headphones";
    sub = "Setsu Mix sits right between them. Pick the ones you really use.";
    places.mic = { x: 0.25, y: 0.22, s: 1.45 };
    places.hub = { x: 0.5, y: 0.22 };
    places.headset = { x: 0.75, y: 0.22, s: 1.45 };
    cable("g:in", ["mic", "r"], ["hub", "l"], draft.mic ? [sig("mic", 0.9)] : []);
    cable("g:out", ["hub", "r"], ["headset", "l"], draft.output ? teach.map((s) => sig(s, 0.8)) : []);
  } else if (binned) {
    bins.forEach((s, i) => (places[s] = { x: (i + 0.5) / bins.length, y: 0.5, delay: i * 40 }));
    const filled: Partial<Record<SourceKey, number>> = {};
    const put = (app: string, s: SourceKey, i: number) => {
      const n = (filled[s] = (filled[s] ?? 0) + 1) - 1;
      places[app] = { at: [s, "b", [0, -1, 1][n % 3] * 46, -64 - Math.floor(n / 3) * 44], hop: true, drop: true, s: 0.92, delay: i * 80 };
    };
    let i = 0;
    for (const g of GROUPS) found(g).slice(0, MAX).forEach((_, k) => put(g + k, draft.sources[g] && draft.auto[g] ? g : "system", id === "sort" ? 3 + i++ : 0));
    if (draft.sources.effects) put("board", "effects", id === "sort" ? 3 + i : 0);
    if (id === "sort") {
      title = "The apps we know sort themselves";
      sub = c.locked ? "Games, voice, music and browsers, new ones too." : "Turn one off and its apps play in System, with everything else.";
    } else {
      put("lost", lost, 2);
      title = lost === "system" ? "We don't know this one, so it lands in System" : `${SOURCES[lost].name} it is, from now on`;
      sub = lost === "system" ? "Every unknown app does. It plays fine there, but drag it where it belongs." : `What you move always stays. Picking ${SOURCES[lost].name} as the output inside the app does the same.`;
    }
  } else if (id === "voice") {
    const raw = voice === "raw";
    title = raw ? `Pull ${c.voiceApp} over to Microphone FX` : "Your effects, your sounds, a mute that works";
    sub = raw
      ? `On your real mic, your friends get you without any of this. ${have.includes("effects") ? "No effects, no soundboard" : "No effects"}, no mute.`
      : muted
        ? "Muted. On your real mic they would still hear you."
        : "An app can only record a mic, so this mix is one. It is the Windows default, so apps on Default have it already.";
    const dirty = [sig("mic", 0.95)];
    const clean = [...(muted ? [] : [sig("mic", 0.95)]), ...(have.includes("effects") ? [sig("effects", 0.7)] : [])];
    places.mic = { x: 0.1, y: 0.6 };
    if (have.includes("effects")) places.board = { x: 0.1, y: 0.14 };
    places.fx = { x: 0.4, y: 0.33 };
    places.raw = { x: 0.4, y: 0.84 };
    places.voice0 = { x: 0.7, y: 0.52, s: 1.5 };
    places.friends = { x: 0.92, y: 0.52 };
    places.pvoice = { at: [voice, "r", 4] };
    cable("w:fx:mic", ["mic", "r"], ["fx", "l", 0.2], dirty);
    if (have.includes("effects")) cable("w:fx:effects", ["board", "r"], ["fx", "l", -0.2], [sig("effects", 0.8)]);
    cable("v:raw", ["mic", "r"], ["raw", "l"], dirty, 200);
    cable("v:in", ["pvoice", "c"], ["voice0", "l"], raw ? dirty : clean, 300);
    cable("v:out", ["voice0", "r"], ["friends", "l"], raw ? dirty : clean, 500);
  } else if (id === "stream") {
    const right = mic === "stream" && !desktop;
    title = right ? "That's all OBS needs" : "OBS needs one plug, Stream";
    sub = right
      ? "Every fader in Stream is now your stream. What you hear stays yours."
      : mic === "stream"
        ? "System gets there twice now. Pull Desktop Audio out."
        : "This is how OBS starts, half your sound is missing. Pull its mic over to Stream.";
    have.forEach((s, i) => {
      const from = s === "mic" ? "mic" : s;
      places[from] = row(0.09, i, have.length, s === "mic" ? { s: 0.62 } : undefined);
      const feed = inside("stream", have);
      cable("w:stream:" + s, [from, "r"], ["stream", "l", ((feed.indexOf(s) + 0.5) / feed.length - 0.5) * 0.7], [sig(s, at("stream", s))]);
    });
    places.stream = { x: 0.4, y: 0.53 };
    places.fx = { x: 0.4, y: 0.9 };
    if (have.includes("mic")) cable("w:fx:mic", ["mic", "r"], ["fx", "l"], [sig("mic", 0.9)]);
    places.obs = { x: 0.71, y: 0.34 };
    places.viewers = { x: 0.91, y: 0.34 };
    places.pmic = { at: [mic, "r", 4] };
    places.pdesk = desktop ? { at: ["system", "r", 4] } : { x: 0.56, y: 0.12 };
    const heard = [...(desktop ? [sig("system", 0.75)] : []), ...mixed(mic)];
    cable("o:desk", ["pdesk", "c"], ["obs", "l", -0.25], desktop ? [sig("system", 0.75)] : [], 300);
    cable("o:mic", ["pmic", "c"], ["obs", "l", 0.25], mixed(mic), 300);
    cable("o:out", ["obs", "r"], ["viewers", "l"], heard, 500);
  } else {
    title = "Set this once";
    sub = "An app that plugs straight into your headset goes around Setsu Mix. Then no fader reaches it.";
  }

  const things: Thing[] = [];
  const thing = (id: string, body: ReactNode, z?: number) => things.push({ id, body, z });
  for (const g of GROUPS) {
    const apps = found(g).slice(0, MAX);
    const stand = { games: "A game", voice: "Discord", music: "Spotify", browser: "Browser" }[g];
    // nothing found, the first steps still need somebody to play
    for (let i = 0; i < Math.max(1, apps.length); i++) thing(g + i, <AppBody path={apps[i]?.path} name={apps[i]?.name ?? stand} icon={SOURCES[g].icon} color={SOURCES[g].color} />, 3);
  }
  thing("board", <AppBody icon="zap" color={SOURCES.effects.color} name="Soundboard" />, 3);
  thing("lost", <LostBody at={lost} targets={bins.filter((s) => have.includes(s))} go={setLost} />, 5);
  thing(
    "one",
    <div className="smo-one">
      <Icon name="speaker" size={30} />
      <strong>Your speaker</strong>
      <label style={tint(SOURCES.music.color)} data-ask={turned?.[0] !== "one"}>
        <Icon name="music" size={15} />
        <Level label="Music volume" value={one} color={SOURCES.music.color} set={(v) => (setOne(v), setTurned(["one"]))} />
      </label>
    </div>,
  );
  for (const s of bins) {
    const group = GROUPS.find((g) => g === s);
    const on = s === "system" || draft.sources[s as Exclude<SourceKey, "system" | "mic">];
    if (binned) {
      const more = group ? Math.max(0, found(group).length - MAX) : 0;
      thing(
        s,
        <div className="smo-bin" style={{ ...tint(SOURCES[s].color), "--n": bins.length } as CSSProperties} data-on={on}>
          <header>
            <Tile icon={SOURCES[s].icon} color={SOURCES[s].color} size={28} />
            {s === "system" || c.locked || id === "unknown" ? null : <Toggle on={on} label={SOURCES[s].name} onChange={(v) => set({ sources: { ...draft.sources, [s]: v } })} />}
          </header>
          <strong>{SOURCES[s].name}</strong>
          <footer>
            {s === "system" ? (
              <small>everything else</small>
            ) : s === "effects" ? (
              <small>soundboard, alerts</small>
            ) : group && on && !c.locked && id === "sort" ? (
              <button role="checkbox" className="smo-check" aria-checked={draft.auto[group]} aria-label={`Sort ${SOURCES[s].name} apps in for me`} onClick={() => set({ auto: { ...draft.auto, [group]: !draft.auto[group] } })}>
                <i>{draft.auto[group] ? <Check /> : null}</i> auto{more ? `, +${more}` : ""}
              </button>
            ) : (
              <small>{on ? (more ? `+${more} more` : "") : "off"}</small>
            )}
          </footer>
        </div>,
      );
    } else
      thing(
        s,
        <div className="smo-source" style={tint(SOURCES[s].color)}>
          <Tile icon={SOURCES[s].icon} color={SOURCES[s].color} size={30} />
          <span>
            <strong>{SOURCES[s].name}</strong>
            {id === "split" ? <Level label={SOURCES[s].name + " volume"} value={at("headphones", s)} color={SOURCES[s].color} set={turn("headphones", s)} /> : null}
          </span>
        </div>,
      );
  }
  for (const m of KEYS) {
    const chain = m === "fx" && id === "voice";
    const bare = m === "fx" && id === "stream";
    thing(
      m,
      <div className="smo-mix" style={tint(MIXES[m].color)} data-chain={chain} data-bare={bare}>
        <header>
          <Icon name={MIXES[m].icon} size={15} />
          <strong>{MIXES[m].name}</strong>
          {chain ? (
            <button aria-pressed={muted} onClick={() => setMuted(!muted)}>
              <MicOff /> {muted ? "Muted" : "Mute"}
            </button>
          ) : null}
        </header>
        {bare ? null : chain ? (
          <ul>
            <li>noise removal</li>
            <li>equalizer</li>
            <li>plugins</li>
          </ul>
        ) : (
          <div className="smo-faders">
            {inside(m, have).map((s) => (
              <label key={s} style={tint(SOURCES[s].color)} data-ask={id === "listeners" && m === "headphones" && turned?.[0] !== "headphones" && s === (have.includes("music") ? "music" : "system")}>
                <Level up label={`${SOURCES[s].name} in ${MIXES[m].name}`} value={at(m, s)} color={SOURCES[s].color} set={turn(m, s)} />
                <Icon name={SOURCES[s].icon} size={13} />
              </label>
            ))}
          </div>
        )}
      </div>,
      2,
    );
  }
  thing("mic", <Pic look={c.look} color={SOURCES.mic.color} name={id === "gear" ? "" : "You"} off={draft.mic === null} />, 2);
  thing("headset", <Pic look={c.outputLook} color={MIXES.headphones.color} name={id === "gear" ? "" : "You hear"} />, 2);
  thing(
    "hub",
    <div className="smo-hub">
      <img src={logo} alt="" width={40} height={40} />
    </div>,
  );
  const twice = desktop && mic === "stream";
  thing(
    "viewers",
    <div className="smo-end" style={tint(MIXES.stream.color)}>
      <Icon name="users" size={26} />
      <small>Your viewers</small>
      {id === "stream" ? (
        <ul role="img" aria-label={"They hear " + inside(mic, have).map((s) => SOURCES[s].name).join(", ")}>
          {inside("stream", have).map((s) => (
            <li key={s} title={SOURCES[s].name} style={tint(SOURCES[s].color)} data-on={(desktop && s === "system") || inside(mic, have).includes(s)}>
              <Icon name={SOURCES[s].icon} size={13} />
              {twice && s === "system" ? <b>2x</b> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>,
  );
  thing(
    "friends",
    <div className="smo-end" style={tint(MIXES.fx.color)}>
      <Icon name="chat" size={26} />
      <small>Your friends</small>
    </div>,
  );
  thing(
    "raw",
    <div className="smo-raw">
      <Icon name="mic" size={15} />
      <strong>{c.micName}</strong>
    </div>,
    2,
  );
  thing(
    "obs",
    <div className="smo-obs">
      <span>Desktop Audio</span>
      <strong>OBS</strong>
      <span>Mic/Aux</span>
    </div>,
  );
  thing("pvoice", <PlugBody id="pvoice" label={`${c.voiceApp} input, in ${voice === "raw" ? c.micName : "Microphone FX"}`} ask={voice === "raw"} targets={["fx", "raw"]} go={(t) => t && setVoice(t as "raw" | "fx")} tap={() => setVoice(voice === "raw" ? "fx" : "raw")} />, 6);
  thing("pmic", <PlugBody id="pmic" label={`OBS mic, in ${MIXES[mic].name}`} ask={mic === "fx"} targets={["stream", "fx"]} go={(t) => t && setMic(t as "stream" | "fx")} tap={() => setMic(mic === "fx" ? "stream" : "fx")} />, 6);
  // let go anywhere but on System and it is out
  thing("pdesk", <PlugBody id="pdesk" label={desktop ? "OBS desktop audio, in System" : "OBS desktop audio, off"} ask={desktop && mic === "stream"} targets={["system"]} go={(t) => setDesktop(t === "system")} tap={() => setDesktop(!desktop)} />, 6);

  return (
    <>
      <div className="smo-words" key={id}>
        <h1 id="smo-title" tabIndex={-1}>
          {title}
        </h1>
        <p role="status">{sub}</p>
      </div>
      <div className="smo-stage" data-state={state} data-step={id}>
        <World things={things} places={places} cables={cables}>
          {id === "gear" ? <GearLists c={c} /> : null}
          {id === "apps" ? <SetOnce c={c} /> : null}
        </World>
      </div>
    </>
  );
}

function Pic({ look, color, name, off }: { look: string; color: string; name: string; off?: boolean }) {
  return (
    <div className="smo-pic" style={tint(color)} data-off={off}>
      <i />
      {look ? <MicArt look={look} /> : <Icon name="speaker" size={64} />}
      {name ? <small>{name}</small> : null}
    </div>
  );
}
