import { useState, type KeyboardEvent, type ReactNode } from "react";
import { Check, Search } from "lucide-react";
import Icon from "../Icon";
import MicPicker from "../MicPicker";
import { MODELS, fullName, micFor, micOf, suggestMics } from "../micLibrary";
import { MicArt, codeOf, micLookOf } from "../mics";
import { PALETTE, micLookFor } from "../model";
import { Tile, tint } from "../parts";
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

function Colors({ color, pick }: { color: string; pick(color: string): void }) {
  return (
    <div className="smo-colors" role="radiogroup" aria-label="Colour" onKeyDown={arrows}>
      {PALETTE.map((c, i) => (
        <button key={c} role="radio" aria-checked={c === color} aria-label={`Colour ${i + 1}`} tabIndex={c === color || (!i && !PALETTE.includes(color)) ? 0 : -1} style={{ background: c }} onClick={() => pick(c)} />
      ))}
    </div>
  );
}

// the pictures it could be, right under the big one. the name of the device picks one, this shows that
// there are others. `plain` is the picture when the name says nothing
function Pictures({ device, headset, look, plain: none, color, pick }: { device: string; headset: boolean; look: string; plain: string; color: string; pick(look: string): void }) {
  const [all, setAll] = useState(false);
  const known = micFor(device);
  const found = known ? micLookOf(known) : "";
  const fits = [...new Set([found || none, ...suggestMics(device, headset).map(micLookOf)])].slice(0, 6);
  // one from the big list or built. it stays in the row when another is picked, so nothing jumps
  const [own, setOwn] = useState(fits.includes(look) ? null : look);
  const row = own === null || fits.includes(own) ? fits : [own, ...fits.slice(0, 5)];
  const nameOf = (l: string) => (!l ? "Speakers" : codeOf(l) ? "Your own" : fullName(micOf(l)));
  const guess = !found && !!none && look === none;
  return (
    <>
      <div className="smo-shelf">
        <p aria-live="polite">
          {guess ? <strong>Which one is yours?</strong> : <strong>{nameOf(look)}</strong>}
          {!look ? ", or is it a headset?" : look === found ? " found by its name" : null}
        </p>
        <div role="radiogroup" aria-label="Picture" onKeyDown={arrows}>
          {row.map((l) => (
            <button key={l} role="radio" aria-checked={l === look} aria-label={nameOf(l)} title={nameOf(l)} tabIndex={l === look ? 0 : -1} onClick={() => pick(l)}>
              {l ? <MicArt look={l} /> : <Icon name="speaker" size={24} />}
            </button>
          ))}
          <button className="smo-all" onClick={() => setAll(true)}>
            <Search />
            <span>All {MODELS.length}</span>
          </button>
        </div>
      </div>
      {all ? <MicPicker look={look || "headset"} name={plain(device)} device={device} color={color} pick={(l) => (setOwn(l), pick(l))} close={() => setAll(false)} /> : null}
    </>
  );
}

export function Phones({ c }: { c: Ctx }) {
  const { draft, set } = c;
  const { output, phones } = draft;
  return (
    <div className="smo-gear" style={tint(c.colors.headphones)}>
      {output ? <Pictures key={output.id} device={output.name} headset look={c.outputLook} plain={c.outputPlain} color={c.colors.headphones} pick={(look) => set({ phones: { ...phones, look } })} /> : null}
      <Colors color={c.colors.headphones} pick={(color) => set({ phones: { ...phones, color } })} />
      {c.outputs.length ? (
        <Choices
          label="What you listen on"
          list={c.outputs}
          picked={output?.id}
          pick={(d) => d.id !== output?.id && set({ output: { id: d.id, name: d.name }, phones: { color: phones.color } })}
          art={(d) => {
            const known = micFor(d.name);
            if (!known) return <Tile icon={/speaker|lautsprecher/i.test(d.name) ? "speaker" : /nvidia|amd|display|hdmi|\btv\b/i.test(d.name) ? "tv" : "headphones"} color={c.colors.headphones} size={30} />;
            return (
              <span className="sm-micart sm-micart-sm">
                <MicArt look={micLookOf(known)} />
              </span>
            );
          }}
        />
      ) : (
        <p>Windows shows none right now. Plug one in, or pick it later.</p>
      )}
    </div>
  );
}

export function Mics({ c }: { c: Ctx }) {
  const { draft, set } = c;
  const mic = draft.mic;
  return (
    <div className="smo-gear" style={tint(c.colors.mic)}>
      {mic ? <Pictures key={mic.id} device={mic.name} headset={/head|kopfh|ear|buds/i.test(mic.name)} look={c.look} plain={micLookFor(mic.name, {})} color={c.colors.mic} pick={(look) => set({ mic: { ...mic, look } })} /> : null}
      <Colors color={c.colors.mic} pick={(color) => mic && set({ mic: { ...mic, color } })} />
      <Choices
        label="Your mic"
        list={c.mics ?? []}
        picked={mic && mic.id}
        pick={(d) => d.id !== mic?.id && set({ mic: { id: d.id, name: d.name, color: mic?.color } })}
        art={(d) => (
          <span className="sm-micart sm-micart-sm">
            <MicArt look={micLookFor(d.name, {})} />
          </span>
        )}
        extra={
          <button role="radio" aria-checked={mic === null} tabIndex={mic === null || !c.mics?.length ? 0 : -1} onClick={() => set({ mic: null })}>
            <Tile icon="mic" color="#8d8d97" size={30} />
            <span>I have no mic</span>
            {mic === null ? <Check /> : null}
          </button>
        }
      />
    </div>
  );
}

// the settings only the user can change. they live in the other app, so they look like a note and not
// like something to click here
export function Apps({ c }: { c: Ctx }) {
  const discord = /discord/i.test(c.voiceApp);
  const list = {
    voice: { app: c.voiceApp, icon: "chat", color: SOURCES.voice.color, way: discord ? "User Settings, then Voice & Video" : "In its voice settings", rows: [[discord ? "Input Device" : "Microphone", MIXES.fx.windows]], more: "Default is fine too, that's the same mic." },
    obs: { app: "OBS", icon: "radio", color: MIXES.stream.color, way: "Settings, then Audio", rows: [["Desktop Audio", "Disabled"], ["Mic/Auxiliary Audio", MIXES.stream.windows]], more: "Your apps are in the Stream mix already." },
  };
  return (
    <div className="smo-todo">
      {c.todo.map((key) => {
        const a = list[key];
        const did = c.did.includes(key);
        return (
          <section key={key} style={tint(a.color)} data-did={did} aria-label={"In " + a.app}>
            <header>
              <Tile icon={a.icon} color={a.color} size={40} />
              <div>
                <strong>Open {a.app}</strong>
                <span>{a.way}</span>
              </div>
            </header>
            <dl>
              {a.rows.map(([name, value]) => (
                <div key={name}>
                  <dt>{name}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
            <p>{a.more}</p>
            <button aria-pressed={did} onClick={() => c.tick(key)}>
              <i>{did ? <Check /> : null}</i> I did this
            </button>
          </section>
        );
      })}
    </div>
  );
}
