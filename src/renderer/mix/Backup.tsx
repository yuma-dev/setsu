import { useEffect, useRef, useState } from "react";
import { Archive, FolderOpen, Save, X } from "lucide-react";
import { call } from "./engine";
import { useDismiss } from "./parts";

const base = (path: string) => path.split(/[\\/]/).pop()!.replace(/\.(setsumix|openwave)$/i, "");

export interface Notice {
  text: string;
  /** backup of what was there before, for undo */
  before?: string;
}

// a restore becomes the engine's config and restarts it, the setup from before is kept for undo
export async function restore(path: string, label: string): Promise<Notice> {
  const reply = await call({ cmd: "backup", op: "restore", path });
  const blocked = reply.blocked ? ` ${reply.blocked} effect${reply.blocked > 1 ? "s were" : " was"} left out, the plugin is not in a VST folder.` : "";
  return { text: label + blocked, before: reply.before };
}

export default function BackupMenu({ notice }: { notice(n: Notice): void }) {
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<string | null>(null);
  const ref = useDismiss(open, () => setOpen(false));
  const ask = window.setsuMix?.backupFile;
  if (!ask) return null;
  const save = async () => {
    setOpen(false);
    const path = await ask(true);
    if (!path) return;
    await call({ cmd: "backup", op: "save", path }).then(
      () => notice({ text: `Saved ${base(path)}.` }),
      () => {},
    );
  };
  const choose = async () => {
    setOpen(false);
    setFile(await ask(false));
  };
  return (
    <span className="sm-addmenu">
      <span className="sm-seg">
        <button data-panel-anchor aria-expanded={open} aria-label="Backup" title="Backup" onClick={() => setOpen(!open)}>
          <Archive />
        </button>
      </span>
      {open ? (
        <div className="sm-panel sm-menu sm-backup" ref={ref}>
          <button onClick={() => void save()}>
            <Save /> Save a backup
          </button>
          <button onClick={() => void choose()}>
            <FolderOpen /> Restore a backup
          </button>
          <small>Mixes, sources, levels, mics and their effects, in one file.</small>
        </div>
      ) : null}
      {file ? <Confirm file={file} close={() => setFile(null)} go={() => restore(file, `Restored ${base(file)}.`).then(notice, () => {})} /> : null}
    </span>
  );
}

function Confirm({ file, go, close }: { file: string; go(): Promise<void>; close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => dialog.current?.showModal(), []);
  return (
    <dialog ref={dialog} className="sm-picker sm-small" aria-label="Restore a backup" onClose={close} onPointerDown={(e) => e.target === dialog.current && close()}>
      <div className="sm-picker-in">
        <header>
          <strong>Restore {base(file)}?</strong>
          <button className="sm-icon-btn" aria-label="Close" onClick={close}>
            <X />
          </button>
        </header>
        <p className="sm-sub">It replaces your mixes, sources, mics and effects. What you have now is saved first, so you can undo it. Your sound cuts out for about 2 seconds.</p>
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
            {busy ? "Restoring" : "Restore"}
          </button>
        </footer>
      </div>
    </dialog>
  );
}

export function NoticeBar({ notice, set }: { notice: Notice; set(n: Notice | null): void }) {
  const [busy, setBusy] = useState(false);
  const { before } = notice;
  // a plain "saved" goes away on its own, an undo waits
  useEffect(() => {
    if (before) return;
    const timer = window.setTimeout(() => set(null), 5000);
    return () => clearTimeout(timer);
  }, [notice, before, set]);
  const undo = async () => {
    setBusy(true);
    await restore(before!, "Back to what you had.").then((n) => set({ text: n.text }), () => {});
    setBusy(false);
  };
  return (
    <div className="sm-update" role="status">
      <Archive />
      <span>{notice.text}</span>
      {before ? (
        <button disabled={busy} onClick={() => void undo()}>
          Undo
        </button>
      ) : null}
      <button className="sm-icon-btn" aria-label="Close" onClick={() => set(null)}>
        <X />
      </button>
    </div>
  );
}
