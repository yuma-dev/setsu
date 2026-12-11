import { useState } from "react";
import { Check, ClipboardCopy, Crosshair, MessageSquare, RotateCcw, Sparkles, Trash2 } from "lucide-react";
import type { Comment, Frame } from "../types";
import { timeAgo } from "../fields";

export default function CommentsPanel({ comments, frames, focusId, onGo }: { comments: Comment[]; frames: Frame[]; focusId: string | null; onGo(c: Comment): void }) {
  const [show, setShow] = useState<"open" | "resolved">("open");
  const list = comments.filter((c) => c.status === show).sort((a, b) => b.createdAt - a.createdAt);
  const title = (id: string) => frames.find((f) => f.id === id)?.title ?? id;
  const counts = { open: comments.filter((c) => c.status === "open").length, resolved: comments.filter((c) => c.status === "resolved").length };

  return (
    <div className="insp comments">
      <div className="seg small">
        <button className={show === "open" ? "on" : ""} onClick={() => setShow("open")}>
          Open {counts.open || ""}
        </button>
        <button className={show === "resolved" ? "on" : ""} onClick={() => setShow("resolved")}>
          Resolved {counts.resolved || ""}
        </button>
      </div>
      {list.map((c) => (
        <article key={c.id} className={`cmt${c.id === focusId ? " is-focus" : ""} is-${c.kind}`}>
          <header>
            {c.kind === "prompt" ? <Sparkles size={12} /> : <MessageSquare size={12} />}
            <span className="cmt-where">
              {title(c.frameId)}
              {c.element?.components?.[0] ? `, ${c.element.components[0]}` : ""}
            </span>
            <span className="cmt-time">{timeAgo(c.createdAt)}</span>
          </header>
          <p className="cmt-text">{c.text}</p>
          {c.crop && <img className="cmt-crop" src={`studio://comment/${c.id}.png`} alt="" />}
          {c.replies.map((r, i) => (
            <p key={i} className={`cmt-reply by-${r.by}`}>
              <b>{r.by}</b> {r.text}
            </p>
          ))}
          <footer>
            <button className="icon small" title="Show it on the canvas" onClick={() => onGo(c)}>
              <Crosshair size={12} />
            </button>
            <button className="icon small" title="Copy as a prompt for an agent" onClick={() => void window.studio.copyComment(c.id)}>
              <ClipboardCopy size={12} />
            </button>
            {c.status === "open" ? (
              <button className="icon small" title="Resolve" onClick={() => void window.studio.updateComment(c.id, { status: "resolved" })}>
                <Check size={12} />
              </button>
            ) : (
              <button className="icon small" title="Reopen" onClick={() => void window.studio.updateComment(c.id, { status: "open" })}>
                <RotateCcw size={12} />
              </button>
            )}
            <button className="icon small danger" title="Delete" onClick={() => void window.studio.removeComment(c.id)}>
              <Trash2 size={12} />
            </button>
          </footer>
        </article>
      ))}
      {!list.length && (
        <div className="empty">
          <p>{show === "open" ? "No open comments." : "Nothing resolved yet."}</p>
          <p className="hint">Press C and click anything in a frame to pin a comment, or select an element and ask an agent. Agents see open ones through the setsu-studio mcp (list_requests).</p>
        </div>
      )}
    </div>
  );
}
