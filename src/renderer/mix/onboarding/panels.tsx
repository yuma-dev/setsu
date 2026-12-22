import { useState, type KeyboardEvent, type ReactNode } from "react";
import { Check } from "lucide-react";
import MicPicker from "../MicPicker";
import { MicArt } from "../mics";
import { micLookFor } from "../model";
import { AppIcon, Tile, tint } from "../parts";
import { MIXES, SOURCES, plain, type Device } from "./plan";
import type { Ctx } from "./Onboarding";

// arrows walk through a radio group, tab leaves it
function arrows(e: KeyboardEvent<HTMLElement>) {
  const by = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 0;
  if (!by) return;
  e.preventDefault();
  const all = [...e.currentTarget.querySelectorAll<HTMLElement>("[role=radio]")];
  const next = all[(all.indexOf(document.activeElement as HTMLElement) + by + all.length) % all.length];
  next?.focus();
  next?.click();
}

function Choices({ label, list, picked, pick, art, extra }: { label: string; list: Device[]; picked: string | null | undefined; pick(d: Device): void; art(d: Device): ReactNode; extra?: ReactNode }) {
  const names = list.map((d) => plain(d.name));
  const known = picked === null || list.some((d) => d.id === picked);
  return (
    <div className="smo-choices" role="radiogroup" aria-label={label} onKeyDown={arrows}>
      {list.map((d, i) => (
        <button key={d.id} role="radio" aria-checked={picked === d.id} title={d.name} tabIndex={picked === d.id || (!known && !i) ? 0 : -1} onClick={() => pick(d)}>
          {art(d)}
          {/* two of the same model only differ in the part plain() drops */}
          <span>{names.indexOf(names[i]) === names.lastIndexOf(names[i]) ? names[i] : d.name}</span>
          {picked === d.id ? <Check /> : null}
        </button>
      ))}
      {extra}
    </div>
  );
}

export function GearLists({ c }: { c: Ctx }) {
  const { draft, set, setup } = c;
  const [picture, setPicture] = useState(false);
  const mic = draft.mic;
  return (
    <div className="smo-gear">
      <div style={tint(SOURCES.mic.color)}>
        {setup.mics ? (
          <Choices
            label="Your mic"
            list={setup.mics}
            picked={mic && mic.id}
            pick={(d) => d.id !== mic?.id && set({ mic: { id: d.id, name: d.name } })}
            art={(d) => (
              <span className="sm-micart sm-micart-sm">
                <MicArt look={micLookFor(d.name, {})} />
              </span>
            )}
            extra={
              <button role="radio" aria-checked={mic === null} tabIndex={mic === null || !setup.mics.length ? 0 : -1} onClick={() => set({ mic: null })}>
                <Tile icon="mic" color="#8d8d97" size={30} />
                <span>I have no mic</span>
                {mic === null ? <Check /> : null}
              </button>
            }
          />
        ) : (
          <p>{setup.installed ? "Looking for your mics" : "They show up here once Setsu Mix is installed"}</p>
        )}
        {mic ? (
          <button className="sm-link" onClick={() => setPicture(true)}>
            Looks different?
          </button>
        ) : null}
      </div>
      <div style={tint(MIXES.headphones.color)}>
        {setup.outputs.length ? (
          <Choices
            label="Your headphones or speakers"
            list={setup.outputs}
            picked={draft.output}
            pick={(d) => set({ output: d.id })}
            art={(d) => <Tile icon={/speaker|lautsprecher/i.test(d.name) ? "speaker" : /nvidia|amd|display|hdmi|\btv\b/i.test(d.name) ? "tv" : "headphones"} color={MIXES.headphones.color} size={30} />}
          />
        ) : (
          <p>{setup.installed ? "Windows has none right now. You can pick them later in the Mix tab" : "They show up here once Setsu Mix is installed"}</p>
        )}
      </div>
      {picture && mic ? <MicPicker look={c.look} name={plain(mic.name)} device={mic.name} color={SOURCES.mic.color} pick={(look) => set({ mic: { ...mic, look } })} close={() => setPicture(false)} /> : null}
    </div>
  );
}

function Plugged({ into, device, color = "#c9c9d2", note }: { into: string; device: string; color?: string; note?: string }) {
  return (
    <div className="smo-plugged" style={tint(color)}>
      <span>{into}</span>
      <i />
      <b>{device}</b>
      {note ? <small>{note}</small> : null}
    </div>
  );
}

export function SetOnce({ c }: { c: Ctx }) {
  const { setup } = c;
  const voice = setup.found?.voice ?? [];
  const fx = { device: MIXES.fx.windows, color: MIXES.fx.color };
  const speaks = c.have.includes("mic") || c.have.includes("effects");
  return (
    <div className="smo-once">
      <section>
        <header>
          {voice.length ? voice.slice(0, 2).map((a) => <AppIcon key={a.path} path={a.path} size={34} />) : <Tile icon="chat" color={SOURCES.voice.color} size={34} />}
          <h2>{voice.length ? voice.slice(0, 2).map((a) => a.name).join(", ") : "Discord"}</h2>
        </header>
        {speaks ? <Plugged into="Input" {...fx} note="or Default" /> : null}
        <Plugged into="Output" device="Default" note="not your headset" />
      </section>
      <section>
        <header>
          <Tile icon="game" color={SOURCES.games.color} size={34} />
          <h2>Voice chat in games</h2>
        </header>
        {speaks ? <Plugged into="Mic" {...fx} note="or Default" /> : null}
        <Plugged into="Speaker" device="Default" />
      </section>
      <section>
        <header>
          <Tile icon="radio" color={MIXES.stream.color} size={34} />
          <h2>OBS</h2>
        </header>
        <Plugged into="Mic/Aux" device={MIXES.stream.windows} color={MIXES.stream.color} />
        <Plugged into="Desktop Audio" device="Disabled" note="no other audio source" />
      </section>
      <section>
        <header>
          <Tile icon="monitor" color={SOURCES.system.color} size={34} />
          <h2>Everything else</h2>
        </header>
        <Plugged into="Output" device="Default" note="wrong place? drag the app" />
        <Plugged into="Windows" device="Already set" />
      </section>
      <p>Routing in the Mix tab shows all of it as one table, if you like tables.</p>
    </div>
  );
}
