import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Check, ChevronLeft, Pencil, Plus, Trash2 } from "lucide-react";
import Icon from "./Icon";
import LookEditor from "./LookEditor";
import { call, refresh } from "./engine";
import { MicBackup, type Notice } from "./Backup";
import { DefaultStar } from "./Defaults";
import Effects from "./Effects";
import MicPicker from "./MicPicker";
import RecordRow from "./RecordRow";
import { MicArt } from "./mics";
import { GROUPS, LOCAL, type Group, type MixState, type Source } from "./model";
import { APP_DRAG, AppIcon, HSlider, OwnVolume, Toggle, addSend, setLinked, setLook, setSend, tint, useDismiss, useThrottle } from "./parts";

// one page per source, reached from its settings button. identity on the left (look, name, level), the
// chain on the right top to bottom in processing order, then the mixes it goes to. mics have their
// picture and hardware settings on top of that, the rest the apps that play into it
export default function SourcePage({ state, id, fresh, back, open, add, notice }: {
  state: MixState; id: string;
  /** just made, starts with its name selected */
  fresh?: boolean;
  back(): void; open(id: string): void; add(): void; notice(n: Notice): void;
}) {
  const source = state.sources.find((s) => s.id === id);
  const mic = source?.kind === "mic";
  const [looking, setLooking] = useState(!!fresh);
  const [picking, setPicking] = useState(false);
  const picture = () => (setLooking(false), setPicking(true));
  // a new device can be a moment behind the reply that named it
  const seen = useRef(false);
  if (source) seen.current = true;
  const gone = !source && (seen.current || !fresh);
  useEffect(() => {
    if (gone) back();
  }, [gone, back]);
  const card = useRef<HTMLButtonElement>(null);
  useEffect(() => void card.current?.scrollIntoView({ block: "nearest", inline: "nearest" }), [id, !source]);
  if (!source) return null;
  // the wave's own control block belongs to the strip on Mic In
  const wave = source.strip === 0 ? state.wave : null;
  const hear = source.sends[LOCAL];
  const goesTo = state.mixes.filter((m) => source.sends[m.id] && !source.sends[m.id].muted);
  const notIn = state.mixes.filter((m) => !goesTo.includes(m));
  const head = (
    <div className="sm-node sm-node-in">
      <span className="sm-dot-big">
        <Icon name={mic ? "mic" : source.icon} size={13} />
      </span>
      <strong>{source.name}</strong>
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
            <Icon name={m.icon} size={13} /> {m.name} <b>{Math.round(source.sends[m.id].level * 100)}</b>
          </span>
        ))}
        {notIn.length ? <AddTo source={source} mixes={notIn} /> : null}
      </div>
    </div>
  );
  return (
    <div className="sm-micpage" style={tint(source.color)}>
      <header className="sm-top">
        <button className="sm-card sm-back" onClick={back}>
          <ChevronLeft /> Mixer
        </button>
        <span className="sm-sep" />
        <div className="sm-deck sm-sources">
          {state.sources.map((s) => (
            <button key={s.id} ref={s.id === id ? card : undefined} className="sm-card" data-selected={s.id === id} style={tint(s.color)} onClick={() => open(s.id)}>
              {s.kind === "mic" ? (
                <span className="sm-card-tile sm-card-art">
                  <MicArt look={s.mic} />
                </span>
              ) : (
                <span className="sm-card-tile">
                  <Icon name={s.icon} />
                </span>
              )}
              <span className="sm-card-name">{s.name}</span>
            </button>
          ))}
          <button className="sm-add" aria-label="Add a mic" title="Add a mic" onClick={add}>
            <Plus />
          </button>
        </div>
      </header>
      <div className="sm-micbody">
        {looking ? <LookPanel source={source} fresh={!!fresh} close={() => setLooking(false)} picture={picture} /> : null}
        {picking && mic ? (
          <MicPicker look={source.mic} name={source.name} device={source.device} color={source.color} pick={(look) => void setLook(source.id, { icon: "mic-" + look })} close={() => setPicking(false)} />
        ) : null}
        <section className="sm-identity" data-kind={source.kind}>
          <div className="sm-idbtns">
            {mic && source.chain ? <MicBackup key={source.id} source={source} notice={notice} /> : null}
            <button className="sm-chip" data-panel-anchor onClick={() => setLooking(!looking)}>
              <Pencil /> Change look
            </button>
          </div>
          <button className="sm-hero" data-panel-anchor onClick={mic ? picture : () => setLooking(!looking)} aria-label={mic ? "Change picture" : "Change icon"} title={mic ? "Change picture" : "Change icon"}>
            <div className="sm-hero-glow" />
            {mic ? (
              <MicArt look={source.mic} />
            ) : (
              <span className="sm-hero-icon">
                <Icon name={source.icon} size={44} />
              </span>
            )}
          </button>
          <h2>
            {source.name}
            <button className="sm-icon-btn" aria-label="Rename" data-panel-anchor onClick={() => setLooking(true)}>
              <Pencil />
            </button>
          </h2>
          <p className="sm-sub">
            {source.device} in Windows{source.isDefault ? <>, <DefaultStar what="speaker" /> the default speaker</> : null}
          </p>
          <div className="sm-level" data-meter={source.id} aria-label="Input level">
            {Array.from({ length: 24 }, (_, i) => (
              <i key={i} style={{ "--i": i / 24 } as CSSProperties} />
            ))}
          </div>
          {mic ? null : <Apps source={source} />}
          {mic || source.isDefault || !state.autoApps ? null : <Fills source={source} autos={state.autoApps} sources={state.sources} />}
          {wave ? <Gain wave={wave} /> : null}
          {mic ? (
            <div className="sm-row">
              <span>Hear yourself</span>
              <Toggle on={!!hear && !hear.muted} label="Hear yourself" onChange={(on) => void setSend(source, LOCAL, { muted: !on })} />
            </div>
          ) : null}
          {source.level !== undefined ? (
            <div className="sm-row" title="Counts in every mix, in OBS and in your clips. It is the volume Windows shows for it">
              <span>Volume</span>
              <OwnVolume source={source} number />
            </div>
          ) : null}
          <div className="sm-row">
            <span>Same volume in every mix</span>
            <Toggle on={source.linked} label="Same volume in every mix" onChange={(on) => void setLinked(source, on)} />
          </div>
          {mic ? null : <RecordRow key={source.id} id={source.id} />}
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
          {mic && source.chain ? (
            <>
              <div className="sm-row" title="What the effects add on the way from the mic to your mixes">
                <span>Delay</span>
                <span className="sm-v">{source.chain.latencyMs ?? 0} ms</span>
              </div>
              <div className="sm-row" title="Since the engine started">
                <span>Dropouts</span>
                <span className="sm-v" data-mic={source.key + ":dropouts"} />
              </div>
            </>
          ) : null}
          <Remove key={"remove" + source.id} source={source} back={back} />
        </section>
        {source.chain ? <Effects key={source.id} source={source} head={head} foot={foot} /> : <OldChain source={source} head={head} foot={foot} />}
      </div>
    </div>
  );
}

// the apps that play in here, a drop from the sidebar adds one
function Apps({ source: s }: { source: Source }) {
  const [over, setOver] = useState(false);
  return (
    <div
      className="sm-hisapps"
      data-over={over}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes(APP_DRAG)) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={async (e) => {
        setOver(false);
        const path = e.dataTransfer.getData(APP_DRAG);
        if (!path) return;
        e.preventDefault();
        await call({ cmd: "app_route", path, channel: s.id });
        await refresh();
      }}
    >
      {s.apps.length ? s.apps.map((p) => <AppIcon key={p} path={p} size={24} />) : <small>Drag an app here from the sidebar to play it through this.</small>}
    </div>
  );
}

// kinds of apps that come here on their own. each goes to one source only, picking it here takes it
// from the other
function Fills({ source: s, autos, sources }: { source: Source; autos: NonNullable<MixState["autoApps"]>; sources: Source[] }) {
  const set = async (group: Group, on: boolean) => {
    await call({ cmd: "auto_apps", group, on, ...(on ? { channel: s.id } : {}) }).catch(() => undefined);
    await refresh();
  };
  return (
    <div className="sm-fills">
      <span>Fills itself with</span>
      <div role="group" aria-label="Fills itself with">
        {(Object.keys(GROUPS) as Group[]).map((group) => {
          const on = s.groups.includes(group);
          const other = on ? undefined : sources.find((o) => o.id !== s.id && o.groups.includes(group));
          return (
            <button key={group} className="sm-chip" aria-pressed={on} title={other ? `Goes to ${other.name} now` : undefined} onClick={() => void set(group, !on)}>
              {on ? <Check /> : null}
              {GROUPS[group]}
            </button>
          );
        })}
      </div>
      <p className="sm-hint">
        {autos.some((a) => a.on && a.channel === s.id)
          ? "Setsu moves the ones it knows here when they play. Anything you drag somewhere yourself stays there."
          : "Pick one and Setsu moves those apps here on its own. Or drag apps in yourself."}
      </p>
    </div>
  );
}

// an engine from before live edits, it only tells what it runs
function OldChain({ source, head, foot }: { source: Source; head: ReactNode; foot: ReactNode }) {
  return (
    <section className="sm-chain">
      <div className="sm-chain-head">
        <strong>Effects</strong>
        <small>update the audio engine to change them here</small>
      </div>
      <div className="sm-wire">
        {head}
        {source.rack.map((e, i) => (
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
function Remove({ source: s, back }: { source: Source; back(): void }) {
  const [sure, setSure] = useState(false);
  const mic = s.kind === "mic";
  if (s.isDefault) return <p className="sm-hint sm-stays">Windows plays everything here that has no source of its own, so it stays.</p>;
  // an engine before eval.15 has no way to
  if (mic && !s.chain) return null;
  if (!sure) {
    return (
      <button className="sm-link sm-fx-remove" onClick={() => setSure(true)}>
        <Trash2 /> {mic ? "Remove mic" : "Delete source"}
      </button>
    );
  }
  return (
    <div className="sm-remove">
      <p className="sm-hint">{mic ? "Its effects go too, and your sound cuts out for about 2 seconds." : "Its effects go too. Apps that play here go back to the Windows default."}</p>
      <button className="sm-chip" onClick={() => setSure(false)}>
        Keep it
      </button>
      <button className="sm-chip sm-danger" onClick={() => void call(mic ? { cmd: "mic_input", op: "remove", strip: s.strip } : { cmd: "devices", op: "remove", id: s.id }).then(back, () => setSure(false))}>
        {mic ? "Remove" : "Delete"}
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

function AddTo({ source, mixes }: { source: Source; mixes: MixState["mixes"] }) {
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
            <button key={m.id} style={tint(m.color)} onClick={() => (setOpen(false), void addSend(source, m.id))}>
              <Icon name={m.icon} size={14} /> {m.name}
            </button>
          ))}
        </div>
      ) : null}
    </span>
  );
}

function LookPanel({ source: s, fresh, close, picture }: { source: Source; fresh: boolean; close(): void; picture(): void }) {
  const ref = useDismiss(true, close);
  const mic = s.kind === "mic";
  const color = useThrottle((c: string) => void setLook(s.id, { color: c }), 150);
  const note = mic ? `Only Setsu shows this. Windows keeps calling it ${s.device}.` : fresh ? "A new speaker in Windows, under this name." : "Windows shows this name too.";
  return (
    <div className="sm-panel sm-lookpanel" ref={ref} role="dialog" aria-label={s.name + " look"}>
      <div className="sm-panel-head">
        <strong>{mic ? "Your mic" : "Name and look"}</strong>
      </div>
      <LookEditor
        value={{ name: s.name, icon: mic ? "mic-" + s.mic : s.icon, color: s.look.color || s.color }}
        mic={s.mic}
        note={note}
        autoFocus={fresh}
        onName={(name) => void (mic ? setLook(s.id, { name }) : call({ cmd: "devices", op: "rename", id: s.id, name }))}
        onIcon={(icon) => void setLook(s.id, { icon })}
        onColor={color}
        onPicture={picture}
      />
    </div>
  );
}
