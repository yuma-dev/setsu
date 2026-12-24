import { useEffect, useRef, useState, type CSSProperties } from "react";
import { AudioLines, ChevronRight, Clapperboard, Ellipsis, Link2, Plus, Volume2, VolumeX, X } from "lucide-react";
import Icon from "./Icon";
import Effects from "./Effects";
import MicPicker from "./MicPicker";
import { MicBackup, type Notice } from "./Backup";
import { Delete, Fold, LookPick, NameInput, Switch, Tick } from "./controls";
import { call, refresh } from "./engine";
import { MicArt } from "./mics";
import { GROUPS, appName, deviceName, type Group, type Mix, type MixState, type Source } from "./model";
import { clamp, setVar, useHand, useSpring } from "./motion";
import { AppIcon, addSend, muteSource, playApp, setLook, setSend, takeOut, tint, toggleLink, useLevel, useWheel } from "./parts";
import { useAppDrop } from "./Strips";
import { useRecorded } from "./useRecorded";

const BARS = 28;

// left to right the way the sound goes: what it is, what happens to it, which mixes get it
export default function SourcePage({ state, source: s, fresh, close, notice }: { state: MixState; source: Source; fresh: boolean; close(): void; notice(n: Notice): void }) {
  const mic = s.kind === "mic";
  const [looking, setLooking] = useState(false);
  const [picking, setPicking] = useState(false);
  const [more, setMore] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const clips = useRecorded(mic ? "" : s.id);
  // the wave's own controls belong to the mic on the first strip
  const wave = s.strip === 0 ? state.wave : null;
  const rename = (name: string) => void (mic ? setLook(s.id, { name }) : call({ cmd: "devices", op: "rename", id: s.id, name }));
  useEffect(() => {
    if (!more) return;
    const timer = window.setTimeout(() => scroll.current?.scrollTo({ top: 9999, behavior: "smooth" }), 290);
    return () => clearTimeout(timer);
  }, [more]);
  return (
    <>
      <section className="mx-cd mx-id" aria-label={s.name}>
        <div className="mx-glow" data-meter={s.id} aria-hidden />
        <div className="mx-scr" ref={scroll}>
          <button className="mx-big" data-pic={mic} data-tip="Change how it looks" aria-label="Change how it looks" aria-expanded={looking} onClick={() => setLooking(!looking)}>
            {mic ? <MicArt look={s.mic} /> : <Icon name={s.icon} size={40} />}
          </button>
          <Fold open={looking}>
            <LookPick
              icon={mic ? "" : s.icon} color={s.look.color || s.color} picture={mic ? s.mic : undefined}
              onIcon={(icon) => void setLook(s.id, { icon })} onColor={(color) => void setLook(s.id, { color })} onPicture={mic ? () => setPicking(true) : undefined}
            />
          </Fold>
          <NameInput value={s.name} fresh={fresh} onName={rename} />
          {mic ? <span className="mx-sub">{deviceName(s.device)[0]}</span> : null}
          <div className="mx-lvl" data-meter={s.id} aria-hidden>
            {Array.from({ length: BARS }, (_, i) => (
              <i key={i} style={{ "--i": i / BARS } as CSSProperties} />
            ))}
          </div>
          <div className="mx-duo">
            <button role="switch" aria-checked={s.muted} data-bad onClick={() => void muteSource(s, !s.muted)}>
              {s.muted ? <VolumeX /> : <Volume2 />}
              <span>{s.muted ? "Muted" : "Mute"}</span>
            </button>
            {wave ? (
              <button role="switch" aria-checked={wave.clipguard} data-tip="The mic itself turns shouting down" onClick={() => void call({ cmd: "wave", clipguard: !wave.clipguard })}>
                <AudioLines />
                <span>Clipguard</span>
              </button>
            ) : clips ? (
              <button role="switch" aria-checked={clips.on} data-tip="Its own track in clips from the Setsu recorder" onClick={() => void clips.set(!clips.on)}>
                <Clapperboard />
                <span>In clips</span>
              </button>
            ) : null}
          </div>
          {clips?.note ? <p className="mx-note">{clips.note}</p> : null}
          {wave ? <Gain wave={wave} /> : null}
          {mic ? null : <Playing source={s} />}
          {mic || s.isDefault || !state.autoApps ? null : <Fills source={s} sources={state.sources} />}
          <div className="mx-gap" />
          <button className="mx-more" aria-expanded={more} onClick={() => setMore(!more)}>
            <Ellipsis /> More
          </button>
          <Fold open={more}>
            {mic || state.keepDefaults === undefined ? null : (
              <Switch on={s.isDefault} onChange={(on) => void call({ cmd: "set_defaults", speaker: on ? s.id : null })}>
                Default speaker in Windows
              </Switch>
            )}
            {mic && s.chain ? (
              <>
                <p className="mx-ro">
                  <span>Delay from the effects</span>
                  {s.chain.latencyMs ?? 0} ms
                </p>
                <p className="mx-ro">
                  <span>Dropouts</span>
                  <b data-mic={s.key + ":dropouts"}>0</b>
                </p>
                <MicBackup source={s} notice={notice} />
              </>
            ) : null}
            {s.isDefault ? (
              <p className="mx-note">The default speaker can not be deleted.</p>
            ) : (
              <Delete
                label={mic ? "Remove mic" : "Delete source"}
                hint={mic ? "Its effects go too, and your sound cuts out for about 2 seconds." : "Its effects go too. What plays here goes back to the Windows default."}
                run={() => call(mic ? { cmd: "mic_input", op: "remove", strip: s.strip } : { cmd: "devices", op: "remove", id: s.id }).then(close)}
              />
            )}
          </Fold>
        </div>
      </section>
      <div className="mx-cv" data-meter={s.id} aria-hidden>
        <ChevronRight />
      </div>
      <section className="mx-cd mx-fx">{s.chain ? <Effects source={s} /> : <p className="mx-note">Update the audio engine to change effects here.</p>}</section>
      <div className="mx-cv mx-cv2" data-meter={"after " + s.id} aria-hidden>
        <ChevronRight />
      </div>
      <section className="mx-cd mx-toc">
        <h3>Goes to</h3>
        <div className="mx-goes">
          {state.mixes.map((m) => (
            <GoesTo key={m.id} source={s} mix={m} />
          ))}
        </div>
      </section>
      <button className="mx-ib mx-close" aria-label="Back to the sliders" data-tip="Back to the sliders" onClick={close}>
        <X />
      </button>
      {picking ? <MicPicker look={s.mic} name={s.name} device={s.device} color={s.color} pick={(look) => void setLook(s.id, { icon: "mic-" + look })} close={() => setPicking(false)} /> : null}
    </>
  );
}

function GoesTo({ source: s, mix: m }: { source: Source; mix: Mix }) {
  const box = useRef<HTMLDivElement>(null);
  const number = useRef<HTMLElement>(null);
  const send = s.sends[m.id];
  const on = !!send && !send.muted;
  const level = useLevel(send?.level ?? 0, (v) => void setSend(s, m.id, { level: v }));
  const flip = () => void (on ? takeOut(s, m.id) : addSend(s, m.id));
  const hand = useHand({ dir: "x", size: () => box.current!.offsetWidth, get: () => level.value, set: (v) => on && level.set(v), click: flip });
  useWheel(box, level.wheel, on);
  useSpring({ v: on ? level.value : 0 }, (p) => {
    if (box.current) setVar(box.current, "--n", p.v);
    if (number.current) number.current.textContent = String(Math.round(clamp(p.v) * 100));
  });
  const tied = s.link.includes(m.id);
  return (
    <div
      className="mx-go" ref={box} style={tint(m.color)} data-on={on}
      role="checkbox" aria-checked={on} aria-label={`${s.name} in ${m.name}`} tabIndex={0}
      onPointerDown={hand}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === " " || e.key === "Enter") return e.preventDefault(), flip();
        const by = { ArrowRight: 0.02, ArrowUp: 0.02, ArrowLeft: -0.02, ArrowDown: -0.02 }[e.key];
        if (by && on) e.preventDefault(), level.set(level.value + by);
      }}
    >
      <Tick on={on} />
      <Icon name={m.icon} size={15} />
      <b>{m.name}</b>
      <em ref={number} />
      <button
        className="mx-ch" aria-pressed={tied} aria-label="Move together with other mixes"
        data-tip={tied ? (s.link.length > 1 ? "Moves together with the other marked ones" : "Now mark another one, then they move together") : "Move it together with another one"}
        onClick={() => void toggleLink(s, m.id)}
      >
        <Link2 />
      </button>
    </div>
  );
}

function Playing({ source: s }: { source: Source }) {
  const { over, drop } = useAppDrop(s);
  return (
    <>
      <div className="mx-lab">Playing in it</div>
      <div className="mx-aps" data-over={over} {...drop}>
        {s.apps.length ? (
          s.apps.map((p) => (
            <span key={p}>
              <AppIcon path={p} size={22} />
              {appName(p)}
              {s.isDefault ? null : (
                <button className="mx-ib" aria-label={`Take ${appName(p)} out`} data-tip="Back to where everything else plays" onClick={() => void playApp(p, null)}>
                  <X />
                </button>
              )}
            </span>
          ))
        ) : (
          <small>{s.isDefault ? "Everything without its own source" : "Drag an app here"}</small>
        )}
      </div>
    </>
  );
}

// kinds of apps that come here on their own. each goes to one source only, picking it here takes it from
// the other. the ones that are off fold away, ten of them are too much to look at
function Fills({ source: s, sources }: { source: Source; sources: Source[] }) {
  const set = async (group: Group, on: boolean) => {
    await call({ cmd: "auto_apps", group, on, ...(on ? { channel: s.id } : {}) }).catch(() => undefined);
    await refresh();
  };
  const [all, setAll] = useState(false);
  const [found, setFound] = useState<Partial<Record<Group, { name: string }[]>>>({});
  useEffect(() => {
    if (all) call({ cmd: "auto_found" }, true).then((r) => setFound(r.found ?? {}), () => {});
  }, [all]);
  const chip = (group: Group) => {
    const on = s.groups.includes(group);
    const other = on ? undefined : sources.find((o) => o.id !== s.id && o.groups.includes(group));
    const here = found[group]?.slice(0, 4).map((a) => a.name).join(", ");
    return (
      <button key={group} aria-pressed={on} data-tip={[here, other && `goes to ${other.name} now`].filter(Boolean).join(", ") || undefined} onClick={() => void set(group, !on)}>
        {GROUPS[group]}
      </button>
    );
  };
  const kinds = Object.keys(GROUPS) as Group[];
  return (
    <>
      <div className="mx-lab">Goes here automatically</div>
      <div className="mx-cs" role="group" aria-label="Goes here automatically">
        {kinds.filter((g) => s.groups.includes(g)).map(chip)}
        <button className="mx-cs-more" aria-expanded={all} aria-label={all ? "Fewer kinds" : "More kinds of apps"} data-tip={all ? undefined : "More kinds of apps"} onClick={() => setAll(!all)}>
          <Plus />
        </button>
      </div>
      <Fold open={all}>
        <div className="mx-cs mx-cs-off">{kinds.filter((g) => !s.groups.includes(g)).map(chip)}</div>
      </Fold>
    </>
  );
}

function Gain({ wave }: { wave: NonNullable<MixState["wave"]> }) {
  const bar = useRef<HTMLDivElement>(null);
  const level = useLevel(wave.gainLevel / 100, (v) => void call({ cmd: "wave", gainLevel: Math.round(v * 100) }, true));
  const at = (e: PointerEvent) => {
    const r = bar.current!.getBoundingClientRect();
    return (e.clientX - r.left - 7) / (r.width - 14);
  };
  const hand = useHand({ dir: "x", size: () => bar.current!.offsetWidth - 14, get: () => level.value, set: level.set, jump: at });
  return (
    <div className="mx-kn">
      <span>Mic gain</span>
      <div
        className="mx-hs" ref={bar} role="slider" tabIndex={0} aria-label="Mic gain" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(level.value * 100)}
        style={{ "--n": level.value } as CSSProperties}
        onPointerDown={hand}
        onKeyDown={(e) => {
          const by = { ArrowRight: 0.02, ArrowUp: 0.02, ArrowLeft: -0.02, ArrowDown: -0.02 }[e.key];
          if (by) e.preventDefault(), level.set(level.value + by);
        }}
      />
      <output>{wave.gainDb.toFixed(0)} dB</output>
    </div>
  );
}
