import { useCallback, useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import UpdateView from "./UpdateView";
import { clearUpdateError, useUpdate } from "./update";
import AddMic from "./AddMic";
import { NoticeBar, useBackup, type Notice } from "./Backup";
import Check from "./Check";
import Flow from "./Flow";
import Gear from "./Gear";
import NoSound from "./NoSound";
import Onboarding, { TestRun } from "./onboarding/Onboarding";
import Overview from "./Overview";
import Strips from "./Strips";
import Tips from "./Tips";
import Top, { type Menu, type Page } from "./Top";
import { useSetup } from "./starter";
import { NotRunning, SetupCard, UpdateBanner, useMixStatus } from "./Setup";
import { call, clearError, useMeters, useMixStore } from "./engine";
import { PALETTE, STREAM, type MixState } from "./model";
import { setLook, setSend } from "./parts";
import "./mix.css";
import "./mixer.css";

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
  const [addingMic, setAddingMic] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  // a mic that was just added wants its page open
  const [opened, setOpened] = useState<{ id: string } | null>(null);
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

  let body;
  if (!window.setsuMix) body = <p className="sm-status">Turn on Setsu Mix in Settings, Experimental.</p>;
  else if (updating) body = <UpdateView update={update} />;
  else if (guide === "replay" && dev) body = <TestRun setup={setup} close={() => setGuide("closed")} />;
  else if (guiding) body = <Onboarding setup={setup} replay={guide === "replay"} close={() => (setGuide("closed"), reloadStatus())} />;
  else if (fresh) body = <Unfinished open={() => setGuide("setup")} />;
  else if (!installed) body = <SetupCard status={status} reload={reloadStatus} />;
  else if (!online || !state) body = <NotRunning status={status} />;
  else body = <Mixer state={state} opened={opened} onAddMic={() => setAddingMic(true)} onHelp={() => setGuide("replay")} notice={setNotice} />;

  return (
    <main ref={root} className="sm">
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
      {addingMic && state ? <AddMic state={state} added={(id) => setOpened({ id })} close={() => setAddingMic(false)} /> : null}
      {body}
      <Tips root={root} />
    </main>
  );
}

// a mic put somewhere else restarts the engine, the page comes back where it was
let last: Page = "mixer";

function Mixer({ state, opened, onAddMic, onHelp, notice }: { state: MixState; opened: { id: string } | null; onAddMic(): void; onHelp(): void; notice(n: Notice): void }) {
  const { mixes } = state;
  const [page, setPage] = useState<Page>(last);
  const [selected, select] = useState(() => remember("mix-selected"));
  const [menu, setMenu] = useState<Menu>(null);
  const [source, setSource] = useState<{ id: string; fresh?: boolean } | null>(null);
  const backup = useBackup(notice);
  const mix = mixes.find((m) => m.id === selected) ?? mixes[0];

  const choose = (id: string) => {
    select(id);
    remember("mix-selected", id);
  };
  last = page;
  const go = (to: Page) => {
    setPage(to);
    setMenu(null);
    if (to !== "mixer") setSource(null);
  };
  const open = useCallback((id: string | null, fresh?: boolean) => {
    setMenu(null);
    setSource(id ? { id, fresh } : null);
    if (id) setPage("mixer");
  }, []);
  useEffect(() => {
    if (opened) open(opened.id);
  }, [opened, open]);
  useEffect(() => {
    if (!source || menu) return;
    const key = (e: KeyboardEvent) => {
      // a field has its own escape, and a dialog on top goes first
      if (e.key !== "Escape" || document.querySelector("dialog[open]") || (e.target as Element).closest?.("input:not([type=range]), select")) return;
      setSource(null);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [source, menu]);

  async function addMix() {
    const n = mixes.length + 1;
    const reply = await call({ cmd: "devices", op: "add", kind: "mix", name: "Mix " + n });
    choose(reply.id);
    setMenu({ kind: "mix", id: reply.id, fresh: true });
    await setLook(reply.id, { color: PALETTE[n % PALETTE.length], icon: "lines" });
  }

  async function addStream() {
    await call({ cmd: "devices", op: "add", kind: "stream", name: "Stream Mix" });
    choose(STREAM);
  }

  async function addSource() {
    const n = state.sources.filter((s) => s.kind === "source").length + 1;
    const reply = await call({ cmd: "devices", op: "add", kind: "source", name: "Source " + n });
    // first, it exists whatever happens to the rest
    open(reply.id, true);
    await setLook(reply.id, { color: PALETTE[(n + 5) % PALETTE.length], icon: "lines" });
    // made while looking at this mix, so it goes in here
    if (mix) await setSend({ id: reply.id }, mix.id, { muted: false });
  }

  const close = () => setMenu(null);
  return (
    <>
      <Top
        state={state} mix={mix} page={page} menu={menu} setMenu={setMenu}
        onPick={(m) => (choose(m.id), setMenu(null))} onPage={go} onAdd={() => void addMix()} onAddStream={() => void addStream()}
        gear={<Gear state={state} close={close} onHelp={onHelp} onSave={backup ? () => (close(), void backup.save()) : undefined} onRestore={backup ? () => (close(), void backup.choose()) : undefined} />}
        check={mix ? <Check state={state} mix={mix} close={close} /> : null}
      />
      {page === "overview" ? (
        <Overview state={state} mix={mix} onSource={open} onAdd={() => void addSource()} onAddMic={onAddMic} />
      ) : page === "path" ? (
        <Flow state={state} mix={mix} onSource={(s) => open(s.id)} onMix={(m) => (choose(m.id), setMenu({ kind: "mix", id: m.id }))} />
      ) : mix ? (
        <Strips state={state} mix={mix} open={source?.id ?? null} fresh={!!source?.fresh} setOpen={open} onAdd={() => void addSource()} onAddMic={onAddMic} notice={notice} />
      ) : null}
      <NoSound state={state} />
      {backup?.question}
    </>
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
