import { useState } from "react";
import { Bookmark, Code2, Redo2, Undo2 } from "lucide-react";
import type { Journal } from "../types";
import { timeAgo } from "../fields";

// every edit the studio wrote to the source, undoable one by one; checkpoints keep whole sets
export default function JournalPanel({ journal, onNote }: { journal: Journal; onNote(t: string): void }) {
  const [name, setName] = useState("");
  const err = (e: unknown) => onNote(String((e as Error).message).replace(/^Error invoking remote method '[^']+': (Error: )?/, ""));

  return (
    <div className="insp journal">
      <section>
        <h4>Checkpoints</h4>
        <div className="row-add">
          <input placeholder="name, e.g. before rail cleanup" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void window.studio.checkpoint(name).then(() => setName(""))} />
          <button onClick={() => void window.studio.checkpoint(name).then(() => setName(""))}>
            <Bookmark size={12} /> Save
          </button>
        </div>
        {journal.checkpoints.map((c) => (
          <div key={c.id} className="cp">
            <span className="cp-name">{c.name}</span>
            <span className="cp-meta">
              {Object.keys(c.files).length} files, {timeAgo(c.at)}
            </span>
            <button className="ghost small" onClick={() => void window.studio.restore(c.id).catch(err)}>
              Restore
            </button>
          </div>
        ))}
        <p className="hint">A checkpoint keeps every file the studio edited as it is now. Nothing is committed or stashed.</p>
      </section>
      <section>
        <h4>Edits</h4>
        {journal.entries.map((e) => (
          <div key={e.id} className={`jr${e.undone ? " is-undone" : ""}`}>
            <div className="jr-sum">{e.summary}</div>
            <div className="jr-meta">
              <button className="link" onClick={() => void window.studio.openSource(e.file, e.line)}>
                <Code2 size={10} /> {e.file.replace(/^src\/renderer\//, "")}
                {e.line ? `:${e.line}` : ""}
              </button>
              <span>{e.by}</span>
              <span>{timeAgo(e.at)}</span>
              <button className="icon tiny" title={e.undone ? "Redo" : "Undo"} onClick={() => void window.studio.undo(e.id).catch(err)}>
                {e.undone ? <Redo2 size={11} /> : <Undo2 size={11} />}
              </button>
            </div>
          </div>
        ))}
        {!journal.entries.length && <p className="hint">Nothing written yet. Style, token and text edits land here.</p>}
      </section>
    </div>
  );
}
