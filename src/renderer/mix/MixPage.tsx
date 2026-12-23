import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { CircleHelp, Columns3, Plus, Rows3, Settings2, Trash2, Volume2, VolumeX, X } from "lucide-react";
import UpdateView from "./UpdateView";
import { clearUpdateError, useUpdate } from "./update";
import AddMic from "./AddMic";
import BackupMenu, { NoticeBar, type Notice } from "./Backup";
import Defaults, { DefaultStar } from "./Defaults";
import Icon from "./Icon";
import LookEditor from "./LookEditor";
import MicPicker from "./MicPicker";
import Onboarding, { TestRun } from "./onboarding/Onboarding";
import { useSetup } from "./starter";
import RecordRow from "./RecordRow";
import Flow from "./Flow";
import Routing from "./Routing";
import SourcePage from "./SourcePage";
import { NotRunning, SetupCard, UpdateBanner, useMixStatus } from "./Setup";
import { call, clearError, refresh, showMix, useMeters, useMixStore } from "./engine";
import { MicArt } from "./mics";
import { PALETTE, STREAM, appName, type Mix, type MixState, type Source } from "./model";
import { APP_DRAG, AppIcon, HSlider, LinkButton, SOURCE_DRAG, Tile, VFader, addSend, moveSource, muteSource, setLook, setMix, setSend, tint, useDismiss, useLevel, useReorder, useThrottle, useWheel } from "./parts";
import "./mix.css";

type View = { page: "mixer" | "routing" | "flow" } | { page: "source"; id: string; fresh?: boolean };
const remember = (key: string, value?: string) => {
  try {
    if (value === undefined) return localStorage.getItem(key) ?? "";
    localStorage.setItem(key, value);
  } catch {
    /* private window */
  }
  return value ?? "";
};

/** dev: the ? shows the whole first setup and not only the part that explains */
export default function MixPage({ dev = false }: { dev?: boolean }) {
  const { online, state, error } = useMixStore();
  const root = useRef<HTMLElement>(null);
  const [view, setView] = useState<View>({ page: "mixer" });
  const [selected, select] = useState(() => remember("mix-selected"));
  const [dense, setDense] = useState(() => remember("mix-dense") === "1");
  const [panel, setPanel] = useState<{ id: string; fresh?: boolean } | null>(null);
  const [addingMic, setAddingMic] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  useMeters(root, online);
  const [status, reloadStatus] = useMixStatus(online);
  const update = useUpdate();
  const updating = update.phase !== "idle";
  useEffect(() => {
    if (!updating) reloadStatus();
  }, [updating, reloadStatus]);
  const installed = status?.installed ?? window.setsuMix?.installed ?? false;
  const fresh = !!window.setsuMix && (!installed ? !!window.setsuMix.setup && status?.bundled !== false : online && !!state && !state.ready);
  // stays through the engine restarts it causes, only its own close ends it
  const [guide, setGuide] = useState<"" | "setup" | "closed" | "replay">("");
  useEffect(() => {
    if (fresh && !guide) setGuide("setup");
  }, [fresh, guide]);
  const guiding = guide === "setup" || guide === "replay";
  const setup = useSetup(installed, guiding);
  const [top, setTop] = useState<HTMLElement | null>(null);
  const wrap = useWrap(top, (state?.mixes.length ?? 0) + view.page);

  const mixes = state?.mixes ?? [];
  const mix = mixes.find((m) => m.id === selected) ?? mixes[0];
  useEffect(() => {
    if (mix && mix.id !== selected) select(mix.id);
  }, [mix, selected]);
  const shown = online && view.page === "mixer" ? (mix?.id ?? "") : "";
  useEffect(() => {
    showMix(shown);
    return () => showMix("");
  }, [shown]);

  const choose = (id: string) => {
    select(id);
    remember("mix-selected", id);
  };

  const openSource = (id: string, fresh?: boolean) => (setPanel(null), setView({ page: "source", id, fresh }));

  async function addMix() {
    const n = mixes.length + 1;
    const reply = await call({ cmd: "devices", op: "add", kind: "mix", name: "Mix " + n });
    choose(reply.id);
    setPanel({ id: reply.id, fresh: true });
    await setLook(reply.id, { color: PALETTE[n % PALETTE.length], icon: "lines" });
  }

  async function addStream() {
    await call({ cmd: "devices", op: "add", kind: "stream", name: "Stream Mix" });
    choose(STREAM);
  }

  async function addSource() {
    const n = (state?.sources.filter((s) => s.kind === "source").length ?? 0) + 1;
    const reply = await call({ cmd: "devices", op: "add", kind: "source", name: "Source " + n });
    // first, it exists whatever happens to the rest
    openSource(reply.id, true);
    await setLook(reply.id, { color: PALETTE[(n + 5) % PALETTE.length], icon: "lines" });
    // made while looking at this mix, so it goes in here
    if (mix) await setSend({ id: reply.id }, mix.id, { muted: false });
  }

  let body;
  if (!window.setsuMix) body = <p className="sm-status">Turn on Setsu Mix in Settings, Experimental.</p>;
  else if (updating) body = <UpdateView update={update} />;
  else if (guide === "replay" && dev) body = <TestRun setup={setup} close={() => setGuide("closed")} />;
  else if (guiding) body = <Onboarding setup={setup} replay={guide === "replay"} close={() => (setGuide("closed"), reloadStatus())} />;
  else if (fresh) body = <Unfinished open={() => setGuide("setup")} />;
  else if (!installed) body = <SetupCard status={status} reload={reloadStatus} />;
  else if (!online || !state) body = <NotRunning status={status} />;
  else if (view.page === "source") {
    body = <SourcePage key={view.fresh ? view.id : ""} state={state} id={view.id} fresh={view.fresh} back={() => setView({ page: "mixer" })} open={openSource} add={() => setAddingMic(true)} notice={setNotice} />;
  } else {
    body = (
      <>
        <header className="sm-top" ref={setTop} data-wrap={wrap}>
          {view.page === "mixer" ? (
            <Cards
              mixes={mixes}
              selected={mix?.id}
              openId={panel?.id ?? ""}
              onSelect={(m) => (m.id === mix?.id ? setPanel(panel?.id === m.id ? null : { id: m.id }) : (choose(m.id), setPanel(null)))}
              onMenu={(m) => setPanel({ id: m.id })}
              onAdd={addMix}
              onAddStream={addStream}
            />
          ) : (
            <p className="sm-help">{view.page === "routing" ? "Click an empty box to send a source to that mix. Drag or scroll to set how loud, right-click to take it out." : ""}</p>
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
          <Defaults state={state} />
          <BackupMenu notice={setNotice} />
          <button className="sm-help-btn" aria-label="How this works" title="How this works" onClick={() => setGuide("replay")}>
            <CircleHelp />
          </button>
          <div className="sm-seg sm-tabs" role="tablist">
            {(["mixer", "routing", "flow"] as const).map((p) => (
              <button key={p} role="tab" aria-selected={view.page === p} onClick={() => (setView({ page: p }), setPanel(null))}>
                {{ mixer: "Mixer", routing: "Routing", flow: "Flow" }[p]}
              </button>
            ))}
          </div>
        </header>
        {panel && mixes.find((m) => m.id === panel.id) ? (
          <MixPanel key={panel.id} mix={mixes.find((m) => m.id === panel.id)!} state={state} fresh={!!panel.fresh} close={() => setPanel(null)} />
        ) : null}
        {view.page === "routing" ? (
          <Routing
            state={state}
            onMix={(m) => (choose(m.id), setView({ page: "mixer" }))}
            onSource={(s) => openSource(s.id)}
            onAddMix={() => void addMix().then(() => setView({ page: "mixer" }))}
            onAddSource={() => void addSource()}
          />
        ) : view.page === "flow" ? (
          <Flow state={state} onSource={(s) => openSource(s.id)} onMix={(m) => (choose(m.id), setView({ page: "mixer" }))} />
        ) : mix ? (
          <Strips
            state={state}
            mix={mix}
            dense={dense}
            onSource={(s) => openSource(s.id)}
            onAdd={addSource}
            onAddMic={() => setAddingMic(true)}
          />
        ) : null}
      </>
    );
  }

  return (
    <main ref={root} className={"sm" + (dense ? " sm-dense" : "")}>
      {error && !updating ? (
        <button className="sm-error" role="alert" onClick={clearError}>
          {error} <X />
        </button>
      ) : null}
      {online && !updating && !guiding ? <UpdateBanner status={status} state={state} reload={reloadStatus} /> : null}
      {update.error && !status?.serviceOutdated ? (
        <button className="sm-error" role="alert" onClick={clearUpdateError}>
          {update.error} <X />
        </button>
      ) : null}
      {notice && online ? <NoticeBar notice={notice} set={setNotice} /> : null}
      {addingMic && state ? <AddMic state={state} added={openSource} close={() => setAddingMic(false)} /> : null}
      {body}
    </main>
  );
}

// closed before the end. nothing was made, so there is nothing to show yet
function Unfinished({ open }: { open(): void }) {
  return (
    <section className="sm-setup">
      <h2>Setsu Mix is not set up yet</h2>
      <p>Pick your mic and what you want on its own volume. It takes about two minutes.</p>
      <button className="sm-setup-go" onClick={open}>
        Set up
      </button>
    </section>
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
function Cards({ mixes, selected, openId, onSelect, onMenu, onAdd, onAddStream }: {
  mixes: Mix[]; selected?: string; openId: string;
  onSelect(m: Mix): void; onMenu(m: Mix): void; onAdd(): void; onAddStream(): void;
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
      {mixes.some((m) => m.kind === "stream") ? null : (
        <button className="sm-add sm-add-stream" title="A mix for your viewers, OBS records it like a mic" onClick={onAddStream}>
          <Icon name="radio" /> Stream
        </button>
      )}
      <button className="sm-add" aria-label="New mix" title="New mix" onClick={onAdd}>
        <Plus />
      </button>
    </div>
  );
}

function Card({ mix, selected, open, onClick, onMenu }: { mix: Mix; selected: boolean; open: boolean; onClick(): void; onMenu(): void }) {
  const level = useLevel(mix.level, (v) => void setMix(mix, { level: v }));
  const pos = Math.round(level.value * 100);
  const plays = mix.output && mix.output !== "PCM_IN_01_V_00_SD2";
  const ref = useRef<HTMLButtonElement>(null);
  useWheel(ref, level.wheel);
  return (
    <button
      ref={ref}
      className="sm-card"
      data-id={mix.id}
      data-selected={selected}
      data-muted={mix.muted}
      data-panel-anchor
      aria-pressed={selected}
      aria-expanded={selected ? open : undefined}
      title={`${mix.name}, ${pos}%. Scroll to change`}
      style={{ ...tint(mix.color), "--amount": pos + "%" } as CSSProperties}
      onClick={onClick}
      onContextMenu={(e) => (e.preventDefault(), onMenu())}
    >
      <span className="sm-card-tile">
        {mix.picture ? <MicArt look={mix.picture} /> : <Icon name={mix.icon} />}
      </span>
      <span className="sm-card-name">{mix.name}</span>
      {plays ? <Volume2 className="sm-badge" aria-label="plays on a device" /> : null}
      {mix.isDefault ? <DefaultStar what="mic" /> : null}
      {mix.muted ? <VolumeX className="sm-badge sm-badge-mute" aria-label="muted" /> : null}
      {selected ? <span className="sm-card-value">{pos}</span> : null}
    </button>
  );
}

function MixPanel({ mix, state, fresh, close }: { mix: Mix; state: MixState; fresh: boolean; close(): void }) {
  const ref = useDismiss(true, close);
  const color = useThrottle((c: string) => void setLook(mix.id, { color: c }), 150);
  const [picking, setPicking] = useState(false);
  const plays = state.outputs.find((o) => o.id === mix.output)?.name ?? "";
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
        <HSlider label={mix.name + " volume"} value={mix.level} number onChange={(v) => void setMix(mix, { level: v })} />
      </div>
      <div className="sm-row">
        <span className="sm-k">Apps see</span>
        <span className="sm-mic-name">
          <Icon name="mic" size={13} /> {mix.name}
        </span>
        <small>a microphone</small>
      </div>
      {mix.isDefault ? (
        <p className="sm-hint sm-isdefault">
          <DefaultStar what="mic" /> The default mic in Windows. Apps use it unless you pick another one in them.
        </p>
      ) : null}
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
          value={{ name: mix.name, icon: mix.picture ? "" : mix.icon, color: mix.look.color || mix.color }}
          note={fresh ? "A new mix is a new microphone in Windows. Name it after what records it." : undefined}
          autoFocus={fresh}
          onName={(n) => void rename(n)}
          onIcon={(i) => void setLook(mix.id, { icon: i })}
          onColor={color}
        />
      </div>
      {mix.kind === "headphones" ? (
        <button className="sm-picture" onClick={() => setPicking(true)}>
          <MicArt look={mix.picture ?? "headset"} />
          <span>
            {mix.picture ? "Change picture" : "Use a picture"}
            <small>Your headset instead of the icon</small>
          </span>
        </button>
      ) : null}
      {picking ? <MicPicker look={mix.picture ?? "headset"} name={mix.name} device={plays} color={mix.color} pick={(look) => void setLook(mix.id, { icon: "mic-" + look })} close={() => setPicking(false)} /> : null}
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

function Strips({ state, mix, dense, onSource, onAdd, onAddMic }: {
  state: MixState; mix: Mix; dense: boolean;
  onSource(s: Source): void; onAdd(): void; onAddMic(): void;
}) {
  const row = useRef<HTMLElement>(null);
  const [over, setOver] = useState(false);
  const inside = state.sources.filter((s) => s.sends[mix.id] && !s.sends[mix.id].muted);
  const { order, handle, dragging, row: strip } = useReorder(inside.map((s) => s.id), (id, _, next) => void moveSource(state.sources, id, next), true);
  useSlide(row, mix.id);
  return (
    <section
      className="sm-strips"
      ref={row}
      aria-label={"Sources in " + mix.name}
      data-over={over}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes(SOURCE_DRAG)) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={(e) => e.currentTarget.contains(e.relatedTarget as Node) || setOver(false)}
      onDrop={(e) => {
        setOver(false);
        const source = state.sources.find((s) => s.id === e.dataTransfer.getData(SOURCE_DRAG));
        if (!source) return;
        e.preventDefault();
        void addSend(source, mix.id);
      }}
      onWheel={(e) => {
        const el = e.currentTarget;
        if (!e.deltaX && el.scrollWidth > el.clientWidth && (e.target as Element).closest(".sm-gap, .sm-strips") === el) el.scrollLeft += e.deltaY;
      }}
    >
      {order.map((id) => inside.find((s) => s.id === id)).filter((s) => !!s).map((s) => (
        <Strip key={s.id} rowRef={strip(s.id)} grip={handle(s.id)} dragging={dragging === s.id} source={s} mix={mix} dense={dense} open={() => onSource(s)} />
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

// a strip that comes or goes leaves the others where they are and they slide to their new place,
// not when another mix is picked, those are other strips
function useSlide(row: React.RefObject<HTMLElement | null>, mix: string) {
  const was = useRef<{ mix: string; at: Map<string, number> }>({ mix, at: new Map() });
  useLayoutEffect(() => {
    const el = row.current;
    if (!el) return;
    const at = new Map<string, number>();
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches || was.current.mix !== mix || !was.current.at.size;
    for (const node of el.querySelectorAll<HTMLElement>("[data-source]")) {
      const id = node.dataset.source!;
      // offsetLeft ignores a slide that is still running
      at.set(id, node.offsetLeft);
      const from = was.current.at.get(id);
      if (still || from === node.offsetLeft) continue;
      if (from === undefined) node.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: "ease-out" });
      else node.animate([{ transform: `translateX(${from - node.offsetLeft}px)` }, { transform: "none" }], { duration: 180, easing: "cubic-bezier(0.2, 0, 0, 1)" });
    }
    was.current = { mix, at };
  });
}

function Strip({ source: s, mix, dense, open, rowRef, grip, dragging }: {
  source: Source; mix: Mix; dense: boolean; open(): void;
  rowRef(node: HTMLElement | null): void; grip: object; dragging: boolean;
}) {
  const send = s.sends[mix.id];
  const [over, setOver] = useState(false);
  const subtitle = s.kind === "mic" ? s.device.replace(/^Microphone \(\d+- |\)$/g, "").replace(/^Elgato /, "") : s.apps.length ? s.apps.slice(0, 2).map(appName).join(", ") + (s.apps.length > 2 ? " +" + (s.apps.length - 2) : "") : "";
  const drop = s.kind === "source";
  return (
    <article
      ref={rowRef}
      className="sm-strip"
      data-dragging={dragging}
      style={tint(s.color)}
      data-source={s.id}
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
      <div className="sm-head" title="Drag to move" {...grip}>
        {s.kind === "mic" ? (
          <button className="sm-micart" onClick={open} tabIndex={-1} aria-hidden>
            <MicArt look={s.mic} />
          </button>
        ) : (
          <button className="sm-tilebtn" onClick={open} tabIndex={-1} aria-hidden>
            <Tile icon={s.icon} color={s.color} />
          </button>
        )}
        <div className="sm-titles">
          <strong>
            {s.name}
            {s.isDefault ? <DefaultStar what="speaker" /> : null}
          </strong>
          {!dense && subtitle ? <small>{subtitle}</small> : null}
        </div>
        <div className="sm-tools">
          <button className="sm-gear" aria-label={s.name + " settings"} title="Settings and effects" onClick={open}>
            <Settings2 />
          </button>
          <button className="sm-gear" aria-label={`Take ${s.name} out of ${mix.name}`} title={"Take out of " + mix.name} onClick={() => void setSend(s, mix.id, { muted: true })}>
            <X />
          </button>
        </div>
      </div>
      <VFader label={s.name + " in " + mix.name} value={send.level} muted={mix.muted || s.muted} onChange={(v) => void setSend(s, mix.id, { level: v })} beside={(level) => <LinkButton source={s} level={level} />}>
        <div className="sm-peak" data-meter={s.id} aria-hidden>
          <i />
          <i />
        </div>
      </VFader>
      {s.muted ? (
        <button className="sm-unmute" title={`Turn ${s.name} back on`} onClick={() => void muteSource(s, false)}>
          <VolumeX /> Muted
        </button>
      ) : s.level !== undefined && s.level < 0.995 ? (
        <button className="sm-unmute sm-ownhint" title={`${s.name} itself is at ${Math.round(s.level * 100)}%, that counts in every mix. Click to change it`} onClick={open}>
          <Volume2 /> {Math.round(s.level * 100)}%
        </button>
      ) : null}
      <div className="sm-apps">
        {s.apps.slice(0, dense ? 2 : 4).map((p) => (
          <AppIcon key={p} path={p} size={dense ? 18 : 24} />
        ))}
        {s.apps.length > (dense ? 2 : 4) ? <span className="sm-more">+{s.apps.length - (dense ? 2 : 4)}</span> : null}
      </div>
    </article>
  );
}
