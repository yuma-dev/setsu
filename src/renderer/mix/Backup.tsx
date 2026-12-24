import { useEffect, useRef, useState, type ReactNode } from "react";
import { Archive, FolderOpen, Save, X } from "lucide-react";
import { call, refresh } from "./engine";
import type { Source } from "./model";

const base = (path: string) => path.split(/[\\/]/).pop()!.replace(/\.(setsumix|setsumic|openwave)$/i, "");

export interface Notice {
  text: string;
  undo?(): Promise<Notice>;
}

// a restore becomes the engine's config and restarts it, the setup from before is kept for undo
async function restore(path: string, label: string): Promise<Notice> {
  const reply = await call({ cmd: "backup", op: "restore", path });
  const blocked = reply.blocked ? ` ${reply.blocked} effect${reply.blocked > 1 ? "s were" : " was"} left out, the plugin is not in a VST folder.` : "";
  return { text: label + blocked, undo: async () => ({ text: (await restore(reply.before, "Back to what you had.")).text }) };
}

/** both rows of the settings menu, and the question before a restore */
export function useBackup(notice: (n: Notice) => void) {
  const [file, setFile] = useState<string | null>(null);
  const ask = window.setsuMix?.backupFile;
  if (!ask) return null;
  return {
    async save() {
      const path = await ask(true);
      if (!path) return;
      await call({ cmd: "backup", op: "save", path }).then(
        () => notice({ text: `Saved ${base(path)}.` }),
        () => {},
      );
    },
    async choose() {
      setFile(await ask(false));
    },
    question: file ? (
      <Confirm title={`Restore ${base(file)}?`} action="Restore" busyText="Restoring" close={() => setFile(null)} go={() => restore(file, `Restored ${base(file)}.`).then(notice, () => {})}>
        It replaces your mixes, sources, mics and effects. What you have now is saved first, so you can undo it. Your sound cuts out for about 2 seconds.
      </Confirm>
    ) : null,
  };
}

interface MicFile {
  path: string;
  /** saved from this mic. from another one only the effects are taken */
  same: boolean;
  device: string;
  missing: string[];
}

// the same for one mic, on its page
export function MicBackup({ source: s, notice }: { source: Source; notice(n: Notice): void }) {
  const [file, setFile] = useState<MicFile | null>(null);
  const ask = window.setsuMix?.backupFile;
  if (!ask) return null;
  const send = (op: string, path: string) => call({ cmd: "mic_file", op, path, strip: s.strip });
  const save = async () => {
    const path = await ask(true, s.name);
    if (path) await send("save", path).then(() => notice({ text: `Saved ${base(path)}.` }), () => {});
  };
  const choose = async () => {
    const path = await ask(false, s.name);
    if (path) await send("read", path).then((r) => setFile({ path, ...r }), () => {});
  };
  const load = async (path: string, text: string): Promise<Notice> => {
    const reply = await send("load", path);
    await refresh();
    const blocked = reply.blocked ? ` ${reply.blocked} effect${reply.blocked > 1 ? "s were" : " was"} left out, the plugin is not in a VST folder.` : "";
    return { text: text + blocked, undo: async () => ({ text: (await load(reply.before, "Back to what you had.")).text }) };
  };
  return (
    <>
      <div className="mx-do">
        <button onClick={() => void save()}>
          <Save /> Save this mic to a file
        </button>
        <button onClick={() => void choose()}>
          <FolderOpen /> Load mic settings
        </button>
      </div>
      {file ? (
        <Confirm title={`Load ${base(file.path)}?`} action="Load" busyText="Loading" close={() => setFile(null)} go={() => load(file.path, file.same ? `Loaded ${base(file.path)}.` : `Loaded the effects from ${base(file.path)}.`).then(notice, () => {})}>
          {file.same
            ? `The effects, gain, volumes, name and picture of ${s.name} go back to what is in the file. You can undo it.`
            : `This was saved from another mic${file.device ? `, ${file.device}` : ""}. Only its effects are used, they replace the ones on ${s.name}. Gain, volumes, name and picture stay as they are. You can undo it.`}
          {file.missing.length ? ` Not installed on this PC: ${file.missing.join(", ")}.` : ""}
        </Confirm>
      ) : null}
    </>
  );
}

function Confirm({ title, action, busyText, children, go, close }: { title: string; action: string; busyText: string; children: ReactNode; go(): Promise<void>; close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => dialog.current?.showModal(), []);
  return (
    <dialog ref={dialog} className="sm-picker sm-small" aria-label={title} onClose={close} onPointerDown={(e) => e.target === dialog.current && close()}>
      <div className="sm-picker-in">
        <header>
          <strong>{title}</strong>
          <button className="sm-icon-btn" aria-label="Close" onClick={close}>
            <X />
          </button>
        </header>
        <p className="sm-sub">{children}</p>
        <footer className="sm-ask">
          <button onClick={close}>Cancel</button>
          <button
            className="sm-apply"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              await go();
              close();
            }}
          >
            {busy ? busyText : action}
          </button>
        </footer>
      </div>
    </dialog>
  );
}

export function NoticeBar({ notice, set }: { notice: Notice; set(n: Notice | null): void }) {
  const [busy, setBusy] = useState(false);
  const { undo } = notice;
  // a plain "saved" goes away on its own, an undo waits
  useEffect(() => {
    if (undo) return;
    const timer = window.setTimeout(() => set(null), 5000);
    return () => clearTimeout(timer);
  }, [notice, undo, set]);
  const back = async () => {
    setBusy(true);
    await undo!().then(set, () => {});
    setBusy(false);
  };
  return (
    <div className="sm-update" role="status">
      <Archive />
      <span>{notice.text}</span>
      {undo ? (
        <button disabled={busy} onClick={() => void back()}>
          Undo
        </button>
      ) : null}
      <button className="sm-icon-btn" aria-label="Close" onClick={() => set(null)}>
        <X />
      </button>
    </div>
  );
}
