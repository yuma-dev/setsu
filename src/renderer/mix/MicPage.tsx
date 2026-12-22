import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { ChevronLeft, Pencil, Plus, Trash2 } from "lucide-react";
import Icon from "./Icon";
import LookEditor from "./LookEditor";
import { call } from "./engine";
import Effects from "./Effects";
import MicPicker from "./MicPicker";
import { MicArt } from "./mics";
import { LOCAL, type MixState, type Source } from "./model";
import { HSlider, Toggle, setLook, setSend, tint, useDismiss, useThrottle } from "./parts";

// one page per hardware mic, reached from the picture or Mic settings on its strip. identity on the
// left (look, name, level, gain, hear yourself), the chain on the right top to bottom in processing
// order, then the mixes it goes to
export default function MicPage({ state, id, back, open, add }: { state: MixState; id: string; back(): void; open(id: string): void; add(): void }) {
  const mics = state.sources.filter((s) => s.kind === "mic");
  const mic = mics.find((m) => m.id === id) ?? mics[0];
  const [looking, setLooking] = useState(false);
  const [picking, setPicking] = useState(false);
  const picture = () => (setLooking(false), setPicking(true));
  useEffect(() => {
    if (!mic) back();
  }, [mic, back]);
  if (!mic) return null;
  // the wave's own control block belongs to the strip on Mic In
  const wave = mic.strip === 0 ? state.wave : null;
  const hear = mic.sends[LOCAL];
  const goesTo = state.mixes.filter((m) => mic.sends[m.id] && !mic.sends[m.id].muted);
  const notIn = state.mixes.filter((m) => !goesTo.includes(m));
  const head = (
    <div className="sm-node sm-node-in">
      <span className="sm-dot-big">
        <Icon name="mic" size={13} />
      </span>
      <strong>{mic.name}</strong>
      <small>goes in here first</small>
    </div>
  );
  const foot = (
    <div className="sm-node sm-node-out">
      <span className="sm-dot-big">
        <Icon name="lines" size={13} />
      </span>
      <strong>Goes to</strong>
      <div className="sm-goes">
        {goesTo.map((m) => (
          <span key={m.id} className="sm-chip" style={tint(m.color)}>
            <Icon name={m.icon} size={13} /> {m.name} <b>{Math.round(mic.sends[m.id].level * 100)}</b>
          </span>
        ))}
        {notIn.length ? <AddTo mic={mic} mixes={notIn} /> : null}
      </div>
    </div>
  );
  return (
    <div className="sm-micpage" style={tint(mic.color)}>
      <header className="sm-top">
        <div className="sm-deck">
          <button className="sm-card sm-back" onClick={back}>
            <ChevronLeft /> Mixer
          </button>
          <span className="sm-sep" />
          {mics.map((m) => (
            <button key={m.id} className="sm-card" data-selected={m.id === mic.id} style={tint(m.color)} onClick={() => open(m.id)}>
              <span className="sm-card-tile sm-card-art">
                <MicArt look={m.mic} />
              </span>
              <span className="sm-card-name">{m.name}</span>
            </button>
          ))}
          <button className="sm-add" aria-label="Add a mic" title="Add a mic" onClick={add}>
            <Plus />
          </button>
        </div>
      </header>
      <div className="sm-micbody">
        {looking ? <MicLookPanel mic={mic} close={() => setLooking(false)} picture={picture} /> : null}
        {picking ? (
          <MicPicker look={mic.mic} name={mic.name} color={mic.color} pick={(look) => void setLook(mic.id, { icon: "mic-" + look })} close={() => setPicking(false)} />
        ) : null}
        <section className="sm-identity">
          <button className="sm-chip sm-lookbtn" data-panel-anchor onClick={() => setLooking(!looking)}>
            <Pencil /> Change look
          </button>
          <button className="sm-hero" onClick={picture} aria-label="Change picture" title="Change picture">
            <div className="sm-hero-glow" />
            <MicArt look={mic.mic} />
          </button>
          <h2>
            {mic.name}
            <button className="sm-icon-btn" aria-label="Rename" data-panel-anchor onClick={() => setLooking(true)}>
              <Pencil />
            </button>
          </h2>
          <p className="sm-sub">{mic.device} in Windows</p>
          <div className="sm-level" data-meter={mic.id} aria-label="Input level">
            {Array.from({ length: 24 }, (_, i) => (
              <i key={i} style={{ "--i": i / 24 } as CSSProperties} />
            ))}
          </div>
          {wave ? <Gain wave={wave} /> : null}
          <div className="sm-row">
            <span>Hear yourself</span>
            <Toggle on={!!hear && !hear.muted} label="Hear yourself" onChange={(on) => void setSend(mic, LOCAL, { muted: !on })} />
          </div>
          {wave ? (
            <>
              <div className="sm-row">
                <span>Mute on the mic</span>
                <Toggle on={wave.muted} label="Mute" onChange={(on) => void call({ cmd: "mic_mute", muted: on })} />
              </div>
              <div className="sm-row">
                <span>Clipguard</span>
                <Toggle on={wave.clipguard} label="Clipguard" onChange={(on) => void call({ cmd: "wave", clipguard: on })} />
              </div>
            </>
          ) : null}
          {mic.chain ? (
            <>
              <div className="sm-row" title="What the effects add on the way from the mic to your mixes">
                <span>Delay</span>
                <span className="sm-v">{mic.chain.latencyMs} ms</span>
              </div>
              <div className="sm-row" title="Since the engine started">
                <span>Dropouts</span>
                <span className="sm-v" data-mic={mic.strip + ":dropouts"} />
              </div>
            </>
          ) : null}
          <Remove key={mic.id} mic={mic} back={back} />
        </section>
        {mic.chain ? <Effects mic={mic} head={head} foot={foot} /> : <OldChain mic={mic} head={head} foot={foot} />}
      </div>
    </div>
  );
}

// an engine from before live edits, it only tells what it runs
function OldChain({ mic, head, foot }: { mic: Source; head: ReactNode; foot: ReactNode }) {
  return (
    <section className="sm-chain">
      <div className="sm-chain-head">
        <strong>Effects</strong>
        <small>update the audio engine to change them here</small>
      </div>
      <div className="sm-wire">
        {head}
        {mic.rack.map((e, i) => (
          <div key={i} className="sm-node" data-off={!e.enabled}>
            <span className="sm-num">{i + 1}</span>
            <div className="sm-effect">
              <strong>{e.name}</strong>
              <small>VST3</small>
              <span className="sm-pill" data-on={e.enabled}>
                {e.enabled ? "On" : "Off"}
              </span>
            </div>
          </div>
        ))}
        {foot}
      </div>
    </section>
  );
}

// two clicks, its effects and looks go with it
function Remove({ mic, back }: { mic: Source; back(): void }) {
  const [sure, setSure] = useState(false);
  // an engine before eval.15 has no way to
  if (!mic.chain) return null;
  if (!sure) {
    return (
      <button className="sm-link sm-fx-remove" onClick={() => setSure(true)}>
        <Trash2 /> Remove mic
      </button>
    );
  }
  return (
    <div className="sm-remove">
      <p className="sm-hint">Its effects go too, and your sound cuts out for about 2 seconds.</p>
      <button className="sm-chip" onClick={() => setSure(false)}>
        Keep it
      </button>
      <button className="sm-chip sm-danger" onClick={() => void call({ cmd: "mic_input", op: "remove", strip: mic.strip }).then(back, () => setSure(false))}>
        Remove
      </button>
    </div>
  );
}

function Gain({ wave }: { wave: NonNullable<MixState["wave"]> }) {
  return (
    <div className="sm-row">
      <span>Gain</span>
      <HSlider label="Mic gain" value={wave.gainLevel / 100} onChange={(v) => void call({ cmd: "wave", gainLevel: Math.round(v * 100) }, true)} />
      <span className="sm-v">{wave.gainDb.toFixed(1)} dB</span>
    </div>
  );
}

function AddTo({ mic, mixes }: { mic: Source; mixes: MixState["mixes"] }) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  return (
    <span className="sm-addmenu">
      <button className="sm-chip sm-chip-dash" data-panel-anchor onClick={() => setOpen(!open)}>
        <Plus /> Add to a mix
      </button>
      {open ? (
        <div className="sm-panel sm-menu" ref={ref}>
          {mixes.map((m) => (
            <button key={m.id} style={tint(m.color)} onClick={() => (setOpen(false), void setSend(mic, m.id, { muted: false }))}>
              <Icon name={m.icon} size={14} /> {m.name}
            </button>
          ))}
        </div>
      ) : null}
    </span>
  );
}

function MicLookPanel({ mic, close, picture }: { mic: Source; close(): void; picture(): void }) {
  const ref = useDismiss(true, close);
  const color = useThrottle((c: string) => void setLook(mic.id, { color: c }), 150);
  return (
    <div className="sm-panel sm-lookpanel" ref={ref} role="dialog" aria-label="Your mic">
      <div className="sm-panel-head">
        <strong>Your mic</strong>
      </div>
      <LookEditor
        value={{ name: mic.name, icon: "mic-" + mic.mic, color: mic.look.color || mic.color }}
        mic={mic.mic}
        note={`Only Setsu shows this. Windows keeps calling it ${mic.device}.`}
        onName={(n) => void setLook(mic.id, { name: n })}
        onIcon={(i) => void setLook(mic.id, { icon: i })}
        onColor={color}
        onPicture={picture}
      />
    </div>
  );
}
