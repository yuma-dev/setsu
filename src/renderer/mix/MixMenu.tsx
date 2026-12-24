import { useState } from "react";
import { Check, Headphones, Monitor, Speaker, Tv, VolumeOff, X } from "lucide-react";
import Icon from "./Icon";
import MicPicker from "./MicPicker";
import { Delete, Fold, LookPick, NameInput, Switch } from "./controls";
import { call, deck } from "./engine";
import { MicArt } from "./mics";
import { NOWHERE, deviceName, type Mix, type MixState } from "./model";
import { setLook } from "./parts";
import { useRecorded } from "./useRecorded";

const WINDOWS = "windows-default";
const glyph = (name: string) => (/head|kopfh|ear|buds|arctis/i.test(name) ? <Headphones /> : /\btv\b|nvidia|hdmi|display/i.test(name) ? <Tv /> : <Speaker />);

export const playOn = (mix: Mix, id: string) => deck("setOutputDevice", { mixId: mix.id, id: id || (mix.kind === "stream" ? NOWHERE : "off") });
export async function renameMix(mix: Mix, name: string) {
  if (mix.device) await call({ cmd: "devices", op: "rename", id: mix.device, name });
  // my mix and the stream mix keep it as a look too, the engine names those from its own table
  if (mix.kind !== "custom" || mix.look.name) await setLook(mix.id, { name: mix.kind === "custom" ? "" : name });
}

export default function MixMenu({ mix, state, fresh, close }: { mix: Mix; state: MixState; fresh: boolean; close(): void }) {
  const [looking, setLooking] = useState(false);
  const [picking, setPicking] = useState(false);
  const clips = useRecorded(mix.id);
  const mine = mix.kind === "headphones";
  const list = state.outputs.filter((o) => o.id !== WINDOWS);
  // unplugged. it stays picked and plays again when it is back
  if (mix.output && mix.output !== WINDOWS && !list.some((o) => o.id === mix.output)) list.unshift({ id: mix.output, name: "Not plugged in" });
  const row = (id: string, icon: JSX.Element, name: string, small?: string) => (
    <button key={id} role="radio" aria-checked={mix.output === id} onClick={() => void playOn(mix, id)}>
      {icon}
      <span>
        {name}
        {small ? <small>{small}</small> : null}
      </span>
      <Check />
    </button>
  );
  return (
    <>
      <div className="mx-ph">
        <button className="mx-tile" data-tip="Change how it looks" aria-label="Change how it looks" aria-expanded={looking} onClick={() => setLooking(!looking)}>
          {mix.picture ? <MicArt look={mix.picture} /> : <Icon name={mix.icon} size={19} />}
        </button>
        <NameInput value={mix.name} fresh={fresh} onName={(name) => void renameMix(mix, name)} />
        <button className="mx-ib" aria-label="Close" data-tip="Close" onClick={close}>
          <X />
        </button>
      </div>
      <Fold open={looking}>
        <LookPick
          icon={mix.picture ? "" : mix.icon}
          color={mix.look.color || mix.color}
          picture={mix.picture}
          onIcon={(icon) => void setLook(mix.id, { icon })}
          onColor={(color) => void setLook(mix.id, { color })}
          onPicture={mine ? () => setPicking(true) : undefined}
        />
      </Fold>
      {fresh ? <p className="mx-note">A new mix is a new mic in Windows, under this name.</p> : null}
      <div className="mx-lab">{mine ? "You hear this on" : "Play it out loud on"}</div>
      <div className="mx-devs" role="radiogroup" aria-label="Plays on">
        {list.map((o) => row(o.id, glyph(o.name), deviceName(o.name)[0], deviceName(o.name)[1]))}
        {mine ? row(WINDOWS, <Monitor />, "Whatever Windows uses") : null}
        {row("", <VolumeOff />, "Nowhere", mine ? "you hear nothing, the rest keeps going" : "apps still get it as a mic")}
      </div>
      <div className="mx-tgs">
        {clips ? (
          <Switch on={clips.on} onChange={(on) => void clips.set(on)}>
            In clips<small>one track, just like it sounds</small>
          </Switch>
        ) : null}
        {clips?.note ? <p className="mx-note">{clips.note}</p> : null}
        {state.keepDefaults === undefined || !mix.device ? null : (
          <Switch on={mix.isDefault} onChange={(on) => void call({ cmd: "set_defaults", mic: on ? mix.device : null })}>
            Default mic<small>what apps listen to in Windows</small>
          </Switch>
        )}
      </div>
      <p className="mx-note">
        Apps hear this mix when they use <b>{mix.windows}</b> as their mic.
      </p>
      {mix.kind === "custom" ? (
        mix.isDefault ? null : <Delete label="Delete mix" hint="Its mic is gone from Windows then." run={() => call({ cmd: "devices", op: "remove", id: mix.device }).then(close)} />
      ) : null}
      {picking ? (
        <MicPicker look={mix.picture ?? "headset"} name={mix.name} device={state.outputs.find((o) => o.id === mix.output)?.name ?? ""} color={mix.color} pick={(look) => void setLook(mix.id, { icon: "mic-" + look })} close={() => setPicking(false)} />
      ) : null}
    </>
  );
}
