import { useEffect, useState } from "react";
import { X } from "lucide-react";
import Icon from "./Icon";
import { playOn } from "./MixMenu";
import { call } from "./engine";
import { MicArt } from "./mics";
import { appName, deviceName, type Mix, type MixState, type Source } from "./model";
import { AppIcon, addSend, muteSource, playApp, setMix, setSend, setSource, tint } from "./parts";

const WINDOWS = "windows-default";
interface App {
  path: string;
  route: string | null;
  active?: boolean;
}
interface Fault {
  text: string;
  why?: string;
  source?: Source;
  app?: string;
  fix?: [string, () => unknown];
}

/** what sits between a sound and the ears of who listens to this mix, the surest first. maybe is what
 * could be on purpose */
function look(state: MixState, m: Mix, apps: App[], speaker: { id: string | null; name: string } | null) {
  const sure: Fault[] = [];
  const maybe: Fault[] = [];
  const mine = m.kind === "headphones";
  const base = state.sources.find((s) => s.isDefault);
  const gone = !!m.output && m.output !== WINDOWS && !state.outputs.some((o) => o.id === m.output);
  if (gone) sure.push({ text: "What it plays on is not plugged in", why: "It plays there again as soon as it is back.", fix: ["Use the Windows speaker", () => playOn(m, mine ? WINDOWS : "")] });
  if (mine && !m.output) sure.push({ text: `${m.name} plays nowhere`, fix: [`Play on ${plays(state, m.was)}`, () => playOn(m, m.was || WINDOWS)] });
  if (m.muted) sure.push({ text: `${m.name} is muted`, fix: ["Turn it on", () => setMix(m, { muted: false })] });
  if (m.level < 0.02) sure.push({ text: `${m.name} is all the way down`, fix: ["Turn it up", () => setMix(m, { level: 1 })] });
  if (mine && base && speaker && speaker.id !== base.id)
    sure.push({ text: "Windows sends new apps past Setsu", why: `Its default speaker is ${deviceName(speaker.name)[0]}, not ${base.name}.`, fix: ["Put it back", () => call({ cmd: "set_defaults", speaker: base.id })] });

  const playing = apps.filter((a) => a.active);
  for (const a of playing.filter((a) => a.route === "Other Windows device"))
    (mine ? maybe : sure).push({ text: `${appName(a.path)} does not play through Setsu`, why: "It picked a speaker in its own settings.", app: a.path, fix: base && ["Play it in " + base.name, () => playApp(a.path, base.id)] });
  for (const s of state.sources) {
    const mic = s.kind === "mic";
    // nobody wants to hear their own mic
    if (mic && mine) continue;
    const send = s.sends[m.id];
    const inside = !!send && !send.muted;
    const heard = mic || playing.some((a) => (a.route ? a.route === s.id : s.isDefault));
    const list = heard ? sure : maybe;
    if (!inside) {
      if (heard) maybe.push({ text: `${s.name} is not in ${m.name}`, source: s, fix: ["Put it in", () => addSend(s, m.id)] });
      continue;
    }
    if (s.muted) list.push({ text: `${s.name} is muted`, source: s, fix: ["Turn it on", () => muteSource(s, false)] });
    if (s.level !== undefined && s.level < 0.02) list.push({ text: `Windows has ${s.name} at 0`, source: s, fix: ["Back to 100", () => setSource(s, 1)] });
    if (send.level < 0.02) list.push({ text: `${s.name} is at 0 in ${m.name}`, source: s, fix: ["Turn it up", () => setSend(s, m.id, { level: 1 })] });
    else if (send.level < 0.2) maybe.push({ text: `${s.name} is only at ${Math.round(send.level * 100)}% in ${m.name}`, source: s, fix: ["Turn it up", () => setSend(s, m.id, { level: 1 })] });
  }
  return { sure, maybe };
}

const plays = (state: MixState, id?: string) => {
  const name = state.outputs.find((o) => o.id === id && o.id !== WINDOWS)?.name;
  return name ? deviceName(name)[0] : "the Windows speaker";
};

export default function Check({ state, mix, close }: { state: MixState; mix: Mix; close(): void }) {
  const [picked, pick] = useState(mix.id);
  const [apps, setApps] = useState<App[]>([]);
  const [speaker, setSpeaker] = useState<{ id: string | null; name: string } | null>(null);
  useEffect(() => {
    let live = true;
    const load = () => {
      call({ cmd: "apps" }, true).then((r) => live && setApps(r.apps ?? []), () => undefined);
      call({ cmd: "defaults" }, true).then((r) => live && setSpeaker(r.speaker ?? null), () => undefined);
    };
    load();
    const timer = window.setInterval(load, 1500);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, []);
  const m = state.mixes.find((o) => o.id === picked) ?? mix;
  const { sure, maybe } = look(state, m, apps, speaker);
  const row = (f: Fault, first: boolean) => (
    <div className="mx-found" key={f.text} data-first={first} style={f.source ? tint(f.source.color) : undefined}>
      {f.app ? <AppIcon path={f.app} size={26} /> : <span className="mx-tile">{f.source?.kind === "mic" ? <MicArt look={f.source.mic} /> : <Icon name={f.source?.icon ?? m.icon} size={15} />}</span>}
      <span>
        <b>{f.text}</b>
        {f.why ? <small>{f.why}</small> : null}
      </span>
      {f.fix ? (
        <button data-go={first} onClick={() => void Promise.resolve(f.fix![1]()).catch(() => undefined)}>
          {f.fix[0]}
        </button>
      ) : null}
    </div>
  );
  return (
    <>
      <div className="mx-ph">
        <strong>{m.kind === "headphones" ? "I can't hear something" : `Nobody hears ${m.name}`}</strong>
        <button className="mx-ib" aria-label="Close" onClick={close}>
          <X />
        </button>
      </div>
      <div className="mx-cs mx-which" role="radiogroup" aria-label="Which mix">
        {state.mixes.map((o) => (
          <button key={o.id} role="radio" aria-checked={o === m} style={tint(o.color)} onClick={() => pick(o.id)}>
            {o.name}
          </button>
        ))}
      </div>
      <h4 aria-live="polite">{sure.length ? (sure.length > 1 ? `Found ${sure.length} things` : "Found it") : "Nothing in Setsu is in the way"}</h4>
      {sure.map((f, i) => row(f, !i))}
      {m.kind === "headphones" ? null : (
        <p className="mx-note">
          {m.kind === "stream" ? "OBS" : "The other app"} has to use <b>{m.windows}</b> as its mic. Setsu can't look into other apps.
        </p>
      )}
      {maybe.length ? (
        <>
          <h5>{sure.length ? "Also" : "Could it be this?"}</h5>
          {maybe.map((f) => row(f, false))}
        </>
      ) : null}
      <p className="mx-note">{m.kind === "headphones" ? "Still nothing? Setsu can't see the volume inside the app and on the headset itself." : "Still nothing? Most apps have their own mic volume, Setsu can't see it."}</p>
    </>
  );
}
