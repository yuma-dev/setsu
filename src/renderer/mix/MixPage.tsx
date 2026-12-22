import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Columns3, Plus, Rows3, Settings2, Star, Trash2, Volume2, VolumeX, X } from "lucide-react";
import AddMic from "./AddMic";
import BackupMenu, { NoticeBar, type Notice } from "./Backup";
import Icon from "./Icon";
import LookEditor from "./LookEditor";
import MicPage from "./MicPage";
import RecordRow from "./RecordRow";
import Routing from "./Routing";
import { NotRunning, SetupCard, UpdateBanner, useMixStatus } from "./Setup";
import { call, clearError, refresh, useMeters, useMixStore } from "./engine";
import { MicArt } from "./mics";
import { PALETTE, appName, type Mix, type MixState, type Source } from "./model";
import { APP_DRAG, AppIcon, HSlider, Tile, VFader, setLook, setMix, setSend, tint, useDismiss, useThrottle, usePreview } from "./parts";
import "./mix.css";

type View = { page: "mixer" | "routing" } | { page: "mic"; id: string };
const remember = (key: string, value?: string) => {
  try {
    if (value === undefined) return localStorage.getItem(key) ?? "";
    localStorage.setItem(key, value);
  } catch {
    /* private window */
  }
  return value ?? "";
};

export default function MixPage() {
  const { online, state, error } = useMixStore();
  const root = useRef<HTMLElement>(null);
  const [view, setView] = useState<View>({ page: "mixer" });
  const [selected, select] = useState(() => remember("mix-selected"));
  const [dense, setDense] = useState(() => remember("mix-dense") === "1");
  const [panel, setPanel] = useState<{ kind: "mix" | "source"; id: string; fresh?: boolean } | null>(null);
  const [addingMic, setAddingMic] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  useMeters(root, online);
  const [status, reloadStatus] = useMixStatus(online);
  const [top, setTop] = useState<HTMLElement | null>(null);
  const wrap = useWrap(top, (state?.mixes.length ?? 0) + view.page);

  const mixes = state?.mixes ?? [];
  const mix = mixes.find((m) => m.id === selected) ?? mixes[0];
  useEffect(() => {
    if (mix && mix.id !== selected) select(mix.id);
  }, [mix, selected]);

  const choose = (id: string) => {
    select(id);
    remember("mix-selected", id);
  };

  async function addMix() {
    const n = mixes.length + 1;
    const reply = await call({ cmd: "devices", op: "add", kind: "mix", name: "Mix " + n });
    await setLook(reply.id, { color: PALETTE[n % PALETTE.length], icon: "lines" });
    choose(reply.id);
    setPanel({ kind: "mix", id: reply.id, fresh: true });
  }

  async function addSource() {
    const n = (state?.sources.filter((s) => s.kind === "source").length ?? 0) + 1;
    const reply = await call({ cmd: "devices", op: "add", kind: "source", name: "Source " + n });
    await setLook(reply.id, { color: PALETTE[(n + 5) % PALETTE.length], icon: "lines" });
    setPanel({ kind: "source", id: reply.id, fresh: true });
  }

  let body;
  if (!window.setsuMix) body = <p className="sm-status">Turn on Setsu Mix in Settings, Experimental.</p>;
  else if (!(status?.installed ?? window.setsuMix.installed)) body = <SetupCard status={status} reload={reloadStatus} />;
  else if (!online || !state) body = <NotRunning status={status} />;
  else if (view.page === "mic") {
    body = <MicPage state={state} id={view.id} back={() => setView({ page: "mixer" })} open={(id) => setView({ page: "mic", id })} add={() => setAddingMic(true)} />;
  } else {
    body = (
      <>
        <header className="sm-top" ref={setTop} data-wrap={wrap}>
          {view.page === "mixer" ? (
            <Cards
              mixes={mixes}
              selected={mix?.id}
              openId={panel?.kind === "mix" ? panel.id : ""}
              onSelect={(m) => (m.id === mix?.id ? setPanel(panel?.id === m.id ? null : { kind: "mix", id: m.id }) : (choose(m.id), setPanel(null)))}
              onMenu={(m) => setPanel({ kind: "mix", id: m.id })}
              onAdd={addMix}
            />
          ) : (
            <p className="sm-help">Click an empty box to send a source to that mix. Drag or scroll to set how loud, right-click to take it out.</p>
          )}
          {view.page === "mixer" ? (
            <div className="sm-seg" role="group" aria-label="Strip size">
              <button aria-pressed={!dense} aria-label="Wide strips" onClick={() => (setDense(false), remember("mix-dense", "0"))}>
                <Columns3 />
              </button>
              <button aria-pressed={dense} aria-label="Compact strips" onClick={() => (setDense(true), remember("mix-dense", "1"))}>
                <Rows3 />
              </button>
            </div>
          ) : null}
          <BackupMenu notice={setNotice} />
          <div className="sm-seg sm-tabs" role="tablist">
            {(["mixer", "routing"] as const).map((p) => (
              <button key={p} role="tab" aria-selected={view.page === p} onClick={() => (setView({ page: p }), setPanel(null))}>
                {p === "mixer" ? "Mixer" : "Routing"}
              </button>
            ))}
          </div>
        </header>
        {panel?.kind === "mix" && mixes.find((m) => m.id === panel.id) ? (
          <MixPanel key={panel.id} mix={mixes.find((m) => m.id === panel.id)!} state={state} fresh={!!panel.fresh} close={() => setPanel(null)} />
        ) : null}
        {view.page === "routing" ? (
          <Routing
            state={state}
            onMix={(m) => (choose(m.id), setView({ page: "mixer" }))}
            onMic={(s) => setView({ page: "mic", id: s.id })}
            onAddMix={() => void addMix().then(() => setView({ page: "mixer" }))}
            onAddSource={() => void addSource().then(() => setView({ page: "mixer" }))}
          />
        ) : mix ? (
          <Strips
            state={state}
            mix={mix}
            dense={dense}
            panel={panel?.kind === "source" ? panel : null}
            setPanel={setPanel}
            onMic={(s) => setView({ page: "mic", id: s.id })}
            onAdd={addSource}
            onAddMic={() => setAddingMic(true)}
          />
        ) : null}
      </>
    );
  }

  return (
    <main ref={root} className={"sm" + (dense ? " sm-dense" : "")}>
      {error ? (
        <button className="sm-error" role="alert" onClick={clearError}>
          {error} <X />
        </button>
      ) : null}
      {online ? <UpdateBanner status={status} reload={reloadStatus} /> : null}
      {notice && online ? <NoticeBar notice={notice} set={setNotice} /> : null}
      {addingMic && state ? <AddMic state={state} added={(id) => setView({ page: "mic", id })} close={() => setAddingMic(false)} /> : null}
      {body}
    </main>
  );
}

// true when the cards need more room than is left beside the view buttons. the cards' own width
// does not change with the wrap, so this cannot flip back and forth
function useWrap(top: HTMLElement | null, key: string) {
  const [wrap, setWrap] = useState(false);
  useEffect(() => {
    const deck = top?.querySelector<HTMLElement>(".sm-deck");
    if (!top || !deck) return setWrap(false);
    const check = () => {
      const rest = [...top.children].reduce((w, c) => (c === deck ? w : w + (c as HTMLElement).offsetWidth + 8), 0);
      // each card's natural width: the deck's own scrollWidth is the row once wrapped, and wrapped
      // cards shrink
      const need = [...deck.children].reduce((w, c) => w + Math.max((c as HTMLElement).scrollWidth, (c as HTMLElement).offsetWidth) + 8, 4 - 8);
      setWrap(need > top.clientWidth - rest + 1);
    };
    check();
    const ro = new ResizeObserver(check);
    ro.observe(top);
    ro.observe(deck);
    for (const c of deck.children) ro.observe(c);
    return () => ro.disconnect();
  }, [top, key]);
  return wrap;
}

// the mix cards are the mix masters. fill = volume in the mix's colour, wheel changes it, a click on
// the selected one opens its settings, the deck scrolls sideways with shift or a trackpad
function Cards({ mixes, selected, openId, onSelect, onMenu, onAdd }: {
  mixes: Mix[]; selected?: string; openId: string;
  onSelect(m: Mix): void; onMenu(m: Mix): void; onAdd(): void;
}) {
  const deckRef = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  useEffect(() => {
    const el = deckRef.current;
    if (!el) return;
    const check = () => setOverflow(el.scrollWidth > el.clientWidth + 1);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [mixes.length]);
  return (
    <div className={"sm-deck" + (overflow ? " sm-overflow" : "")} ref={deckRef}>
      {mixes.map((m) => (
        <Card key={m.id} mix={m} selected={m.id === selected} open={m.id === openId} onClick={() => onSelect(m)} onMenu={() => onMenu(m)} />
      ))}
      <button className="sm-add" aria-label="New mix" title="New mix" onClick={onAdd}>
        <Plus />
      </button>
    </div>
  );
}

function Card({ mix, selected, open, onClick, onMenu }: { mix: Mix; selected: boolean; open: boolean; onClick(): void; onMenu(): void }) {
  const preview = usePreview(mix.level);
  const send = useThrottle((v: number) => void setMix(mix, { level: v }));
  const plays = mix.output && mix.output !== "PCM_IN_01_V_00_SD2";
  const ref = useRef<HTMLButtonElement>(null);
  // react's wheel listener is passive, preventDefault needs a native one
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      const v = Math.max(0, Math.min(1, (Number(el.dataset.level) || 0) - Math.sign(e.deltaY) * 0.02));
      el.dataset.level = String(v);
      preview.hold(v);
      send(v);
      preview.release();
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  });
  return (
    <button
      ref={ref}
      className="sm-card"
      data-id={mix.id}
      data-selected={selected}
      data-muted={mix.muted}
      data-panel-anchor
      data-level={preview.value}
      aria-pressed={selected}
      aria-expanded={selected ? open : undefined}
      title={`${mix.name}, ${Math.round(preview.value * 100)}%. Scroll to change`}
      style={{ ...tint(mix.color), "--amount": preview.value * 100 + "%" } as CSSProperties}
      onClick={onClick}
      onContextMenu={(e) => (e.preventDefault(), onMenu())}
    >
      <span className="sm-card-tile">
        <Icon name={mix.icon} />
      </span>
      <span className="sm-card-name">{mix.name}</span>
      {plays ? <Volume2 className="sm-badge" aria-label="plays on a device" /> : null}
      {mix.isDefault ? <Star className="sm-badge sm-badge-star" aria-label="Windows default mic" /> : null}
      {mix.muted ? <VolumeX className="sm-badge sm-badge-mute" aria-label="muted" /> : null}
      {selected ? <span className="sm-card-value">{Math.round(preview.value * 100)}</span> : null}
    </button>
  );
}

function MixPanel({ mix, state, fresh, close }: { mix: Mix; state: MixState; fresh: boolean; close(): void }) {
  const ref = useDismiss(true, close);
  const color = useThrottle((c: string) => void setLook(mix.id, { color: c }), 150);
  // under its card, kept inside the page. css only had a fixed spot at the left edge
  useLayoutEffect(() => {
    const el = ref.current;
    const page = el?.offsetParent as HTMLElement | null;
    const card = page?.querySelector<HTMLElement>(`.sm-card[data-id="${CSS.escape(mix.id)}"]`);
    if (!el || !page || !card) return;
    const p = page.getBoundingClientRect();
    const c = card.getBoundingClientRect();
    el.style.left = Math.max(12, Math.min(c.left - p.left, p.width - el.offsetWidth - 12)) + "px";
    el.style.top = c.bottom - p.top + 8 + "px";
  });
  const virtualOnly = mix.kind === "stream" ? "PCM_IN_01_V_00_SD2" : "";
  const outputs = mix.kind === "headphones" ? state.outputs : state.outputs.filter((o) => o.id !== "windows-default");
  const rename = async (name: string) => {
    if (mix.device) await call({ cmd: "devices", op: "rename", id: mix.device, name });
    // headphones and stream also keep it as a look, the engine names those from its own table
    if (mix.kind !== "custom" || mix.look.name) await setLook(mix.id, { name: mix.kind === "custom" ? "" : name });
  };
  return (
    <div className="sm-panel sm-mixpanel" ref={ref} style={tint(mix.color)} role="dialog" aria-label={mix.name + " settings"}>
      <div className="sm-panel-head">
        <strong>{mix.name}</strong>
        <small>scroll on the card to change</small>
      </div>
      <div className="sm-row">
        <span className="sm-k">Volume</span>
        <HSlider label={mix.name + " volume"} value={mix.level} onChange={(v) => void setMix(mix, { level: v })} />
        <span className="sm-v">{Math.round(mix.level * 100)}</span>
      </div>
      <div className="sm-row">
        <span className="sm-k">Apps see</span>
        <span className="sm-mic-name">
          <Icon name="mic" size={13} /> {mix.name}
        </span>
        <small>a microphone</small>
      </div>
      <div className="sm-row">
        <span className="sm-k">Listen on</span>
        <select
          className="sm-select"
          value={mix.output}
          onChange={(e) => void call({ cmd: "deck", method: "setOutputDevice", params: { mixId: mix.id, id: e.target.value || "off" } })}
        >
          {mix.kind !== "headphones" ? <option value={virtualOnly}>Nowhere</option> : null}
          {outputs.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name}
            </option>
          ))}
        </select>
      </div>
      <div className="sm-row sm-row-look">
        <LookEditor
          value={{ name: mix.name, icon: mix.icon, color: mix.look.color || mix.color }}
          note={fresh ? "A new mix is a new microphone in Windows. Name it after what records it." : undefined}
          autoFocus={fresh}
          onName={(n) => void rename(n)}
          onIcon={(i) => void setLook(mix.id, { icon: i })}
          onColor={color}
        />
      </div>
      <RecordRow id={mix.id} />
      <div className="sm-panel-foot">
        <button onClick={() => void setMix(mix, { muted: !mix.muted })}>{mix.muted ? <><VolumeX /> Unmute</> : <><Volume2 /> Mute</>}</button>
        {mix.kind === "custom" && !mix.isDefault ? (
          <button
            className="sm-danger"
            onClick={async () => {
              await call({ cmd: "devices", op: "remove", id: mix.device });
              close();
            }}
          >
            <Trash2 /> Delete
          </button>
        ) : null}
      </div>
    </div>
  );
}

function Strips({ state, mix, dense, panel, setPanel, onMic, onAdd, onAddMic }: {
  state: MixState; mix: Mix; dense: boolean;
  panel: { id: string; fresh?: boolean } | null;
  setPanel(p: { kind: "source"; id: string; fresh?: boolean } | null): void;
  onMic(s: Source): void; onAdd(): void; onAddMic(): void;
}) {
  const row = useRef<HTMLElement>(null);
  return (
    <section
      className="sm-strips"
      ref={row}
      aria-label={"Sources in " + mix.name}
      onWheel={(e) => {
        const el = e.currentTarget;
        if (!e.deltaX && el.scrollWidth > el.clientWidth && (e.target as Element).closest(".sm-gap, .sm-strips") === el) el.scrollLeft += e.deltaY;
      }}
    >
      {state.sources.map((s) => (
        <Strip
          key={s.id}
          source={s}
          mix={mix}
          dense={dense}
          editing={panel?.id === s.id ? panel : null}
          onEdit={() => (s.kind === "mic" ? onMic(s) : setPanel(panel?.id === s.id ? null : { kind: "source", id: s.id }))}
          closeEdit={() => setPanel(null)}
          onMic={() => onMic(s)}
        />
      ))}
      <div className="sm-ghosts">
        <button className="sm-strip sm-ghost" onClick={onAdd}>
          <span className="sm-plus">
            <Plus />
          </span>
          <strong>New source</strong>
          {!dense ? <small>A new speaker in Windows. Drag apps onto it to control them on their own.</small> : null}
        </button>
        <button className="sm-strip sm-ghost" onClick={onAddMic}>
          <span className="sm-plus">
            <Plus />
          </span>
          <strong>Add a mic</strong>
        </button>
      </div>
    </section>
  );
}

function Strip({ source: s, mix, dense, editing, onEdit, closeEdit, onMic }: {
  source: Source; mix: Mix; dense: boolean;
  editing: { fresh?: boolean } | null;
  onEdit(): void; closeEdit(): void; onMic(): void;
}) {
  const send = s.sends[mix.id];
  const [over, setOver] = useState(false);
  const inMix = send && !send.muted;
  const subtitle = s.kind === "mic" ? s.device.replace(/^Microphone \(\d+- |\)$/g, "").replace(/^Elgato /, "") : s.apps.length ? s.apps.slice(0, 2).map(appName).join(", ") + (s.apps.length > 2 ? " +" + (s.apps.length - 2) : "") : "";
  const drop = s.kind === "source";
  return (
    <article
      className="sm-strip"
      style={tint(s.color)}
      data-out={!inMix}
      data-over={over}
      onDragOver={drop ? (e) => {
        if (!e.dataTransfer.types.includes(APP_DRAG)) return;
        e.preventDefault();
        setOver(true);
      } : undefined}
      onDragLeave={() => setOver(false)}
      onDrop={drop ? async (e) => {
        setOver(false);
        const path = e.dataTransfer.getData(APP_DRAG);
        if (!path) return;
        e.preventDefault();
        await call({ cmd: "app_route", path, channel: s.id });
        await refresh();
      } : undefined}
    >
      <div className="sm-glow" aria-hidden />
      <div className="sm-head">
        {s.kind === "mic" ? (
          <button className="sm-micart" onClick={onMic} aria-label={s.name + " settings"}>
            <MicArt look={s.mic} />
          </button>
        ) : (
          <Tile icon={s.icon} color={s.color} />
        )}
        <div className="sm-titles">
          <strong>{s.name}</strong>
          {!dense && subtitle ? <small>{subtitle}</small> : null}
        </div>
        {!dense ? (
          <button className="sm-gear" aria-label={"Edit " + s.name} data-panel-anchor onClick={onEdit}>
            <Settings2 />
          </button>
        ) : null}
      </div>
      {editing && s.kind === "source" ? <SourcePanel source={s} fresh={!!editing.fresh} close={closeEdit} /> : null}
      {inMix ? (
        <>
          <div className="sm-fader">
            <div className="sm-peak" data-meter={s.id} aria-hidden>
              <i />
              <i />
            </div>
            <VFader label={s.name + " in " + mix.name} value={send.level} muted={mix.muted} onChange={(v) => void setSend(s, mix.id, { level: v })} />
          </div>
          <output className="sm-value">
            {Math.round(send.level * 100)}
            <small>%</small>
          </output>
          <div className="sm-apps">
            {s.apps.slice(0, dense ? 2 : 4).map((p) => (
              <AppIcon key={p} path={p} size={dense ? 18 : 24} />
            ))}
            {s.apps.length > (dense ? 2 : 4) ? <span className="sm-more">+{s.apps.length - (dense ? 2 : 4)}</span> : null}
          </div>
          <div className="sm-foot">
            {s.kind === "mic" ? (
              <button onClick={onMic}>
                <Settings2 /> {dense ? "Mic" : "Mic settings"}
              </button>
            ) : s.rack.length ? (
              <button
                data-on={!s.bypassed}
                title={s.bypassed ? "Effects are off, click to turn them on" : "Click to turn the effects off"}
                onClick={() => void call({ cmd: "deck", method: "setChannel", params: { id: s.id, isBypassed: !s.bypassed } })}
              >
                {s.rack.length} FX
              </button>
            ) : null}
            <button onClick={() => void setSend(s, mix.id, { muted: true })} title={"Take " + s.name + " out of " + mix.name}>
              Mute
            </button>
          </div>
        </>
      ) : (
        <button className="sm-addto" onClick={() => void setSend(s, mix.id, { muted: false })}>
          <span className="sm-plus">
            <Plus />
          </span>
          Add to {mix.name}
        </button>
      )}
    </article>
  );
}

function SourcePanel({ source: s, fresh, close }: { source: Source; fresh: boolean; close(): void }) {
  const ref = useDismiss(true, close);
  const color = useThrottle((c: string) => void setLook(s.id, { color: c }), 150);
  return (
    <div className="sm-panel sm-srcpanel" ref={ref} role="dialog" aria-label={s.name + " settings"} style={tint(s.color)}>
      <LookEditor
        value={{ name: s.name, icon: s.icon, color: s.look.color || s.color }}
        note={fresh ? "A new speaker in Windows. Drag apps onto it from the sidebar." : "Windows shows this name too."}
        autoFocus={fresh}
        onName={(n) => void call({ cmd: "devices", op: "rename", id: s.id, name: n })}
        onIcon={(i) => void setLook(s.id, { icon: i })}
        onColor={color}
      />
      <RecordRow id={s.id} />
      {s.isDefault ? (
        <p className="sm-hint">Windows plays everything here that has no source of its own, so it stays.</p>
      ) : (
        <div className="sm-panel-foot">
          <button
            className="sm-danger"
            onClick={async () => {
              await call({ cmd: "devices", op: "remove", id: s.id });
              close();
            }}
          >
            <Trash2 /> Delete source
          </button>
        </div>
      )}
    </div>
  );
}
