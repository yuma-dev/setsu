import { useEffect, useRef, useState } from "react";
import { ArrowUpToLine, ClipboardCopy, EyeOff, Maximize, MessageSquare, MessageSquarePlus, Minus, Plus, Sparkles, Type, X } from "lucide-react";
import type { Comment, Frame, Page, PickInfo } from "./types";
import { SIZES } from "./panels/FramePanel";

type Box = { x: number; y: number; w: number; h: number };

// the bar that follows the picked element on the canvas
export function ElementBar({ box, info, more, onParent, onComment, onAsk, onEditText, onCopy, onMask, onClose }: { box: Box; info: PickInfo; more: number; onParent(): void; onComment(): void; onAsk(): void; onEditText(): void; onCopy(): void; onMask(): void; onClose(): void }) {
  const above = box.y > 44;
  const name = info.components[0] ?? info.tag;
  return (
    <div className="el-bar" style={{ left: Math.max(4, box.x), top: above ? box.y - 36 : box.y + box.h + 6 }} onPointerDown={(e) => e.stopPropagation()}>
      <span className="el-bar-name" title={info.path}>
        {name}
        <small>{info.classes[0] ? `.${info.classes[0]}` : info.tag}</small>
        {more > 0 && <em title="picked with shift, edits and comments cover all of them">+{more}</em>}
      </span>
      <button title="Parent" disabled={!info.hasParent} onClick={onParent}>
        <ArrowUpToLine size={13} />
      </button>
      {info.text != null && (
        <button title="Edit text in place" onClick={onEditText}>
          <Type size={13} />
        </button>
      )}
      <button title="Mask this in every frame (privacy)" onClick={onMask}>
        <EyeOff size={13} />
      </button>
      <button title="Copy as file:line pointers for an agent (ctrl shift C)" onClick={onCopy}>
        <ClipboardCopy size={13} />
      </button>
      <button title="Comment (C)" onClick={onComment}>
        <MessageSquarePlus size={13} />
      </button>
      <button className="accent" title="Ask an agent" onClick={onAsk}>
        <Sparkles size={13} /> Ask
      </button>
      <button title="Deselect (esc)" onClick={onClose}>
        <X size={13} />
      </button>
    </div>
  );
}

export function Composer({ box, kind, info, onKind, onSend, onCancel }: { box: Box; kind: Comment["kind"]; info: PickInfo; onKind(k: Comment["kind"]): void; onSend(text: string): void; onCancel(): void }) {
  const [text, setText] = useState("");
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => ref.current?.focus(), [kind]);
  const left = Math.max(8, Math.min(box.x + box.w + 10, window.innerWidth - 420));
  return (
    <div className={`composer is-${kind}`} style={{ left, top: Math.max(48, box.y) }} onPointerDown={(e) => e.stopPropagation()}>
      <div className="seg small">
        <button className={kind === "comment" ? "on" : ""} onClick={() => onKind("comment")}>
          <MessageSquare size={12} /> Comment
        </button>
        <button className={kind === "prompt" ? "on" : ""} onClick={() => onKind("prompt")}>
          <Sparkles size={12} /> Ask agent
        </button>
      </div>
      <div className="composer-target">
        {info.components[0] ? `${info.components[0]}, ` : ""}
        {info.tag}
        {info.classes[0] ? `.${info.classes[0]}` : ""}
      </div>
      <textarea
        ref={ref}
        rows={3}
        value={text}
        placeholder={kind === "prompt" ? "What should change? e.g. keep the tag list from overlapping the stats when the window is short" : "Note for later"}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && text.trim()) onSend(text.trim());
          else if (e.key === "Escape") onCancel();
          e.stopPropagation();
        }}
      />
      <div className="composer-foot">
        <span className="hint">{kind === "prompt" ? "copied as a prompt, and open for agents over mcp" : "pinned on the canvas"}</span>
        <button className="ghost" onClick={onCancel}>
          Cancel
        </button>
        <button className="accent" disabled={!text.trim()} onClick={() => onSend(text.trim())}>
          {kind === "prompt" ? "Ask" : "Pin"} <kbd>ctrl enter</kbd>
        </button>
      </div>
    </div>
  );
}

export function Pin({ x, y, n, comment, focused, onClick }: { x: number; y: number; n: number; comment: Comment; focused: boolean; onClick(): void }) {
  return (
    <button className={`pin is-${comment.kind}${comment.status === "resolved" ? " is-resolved" : ""}${focused ? " is-focus" : ""}`} style={{ left: x, top: y }} onPointerDown={(e) => e.stopPropagation()} onClick={onClick} title={comment.text}>
      {comment.kind === "prompt" ? <Sparkles size={11} /> : n}
    </button>
  );
}

export interface MenuState {
  x: number;
  y: number;
  frameId: string;
}

export function FrameMenu({ menu, frame, pages, live, onClose, act }: { menu: MenuState; frame: Frame; pages: Page[]; live: boolean; onClose(): void; act(a: string, arg?: unknown): void }) {
  const [sub, setSub] = useState<"size" | "page" | null>(null);
  useEffect(() => {
    const close = () => onClose();
    window.addEventListener("pointerdown", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("blur", close);
    };
  }, [onClose]);
  const item = (label: string, a: string, arg?: unknown, disabled = false, kbd?: string) => (
    <button
      disabled={disabled}
      onClick={() => {
        act(a, arg);
        onClose();
      }}
    >
      {label}
      {kbd && <kbd>{kbd}</kbd>}
    </button>
  );
  return (
    <div className="menu" style={{ left: Math.min(menu.x, window.innerWidth - 230), top: Math.min(menu.y, window.innerHeight - 380) }} onPointerDown={(e) => e.stopPropagation()}>
      <div className="menu-head">{frame.title}</div>
      {live ? item("Sleep", "sleep") : item("Wake", "wake", undefined, false, "enter")}
      {item("Fit to screen", "fit", undefined, false, "shift 1")}
      {item("Duplicate", "duplicate", undefined, false, "ctrl D")}
      {item("Make variants...", "variants")}
      {item("Capture", "capture", undefined, !live)}
      {item("Re-apply view", "navigate", undefined, !live)}
      {item("Devtools", "devtools", undefined, !live)}
      <button className={sub === "size" ? "on" : ""} onClick={() => setSub(sub === "size" ? null : "size")}>
        Size <span className="menu-more">{frame.w} x {frame.h}</span>
      </button>
      {sub === "size" &&
        SIZES.map((s) => (
          <button key={s.label} className="menu-sub" onClick={() => (act("size", s), onClose())}>
            {s.label}
            <span className="menu-more">
              {s.w} x {s.h}
            </span>
          </button>
        ))}
      <button className={sub === "page" ? "on" : ""} onClick={() => setSub(sub === "page" ? null : "page")}>
        Move to page
      </button>
      {sub === "page" &&
        pages
          .filter((p) => p.id !== frame.page)
          .map((p) => (
            <button key={p.id} className="menu-sub" onClick={() => (act("page", p.id), onClose())}>
              {p.title}
            </button>
          ))}
      <div className="menu-sep" />
      {item("Remove", "remove", undefined, false, "del")}
    </div>
  );
}

export function ZoomBar({ zoom, onZoom, onFit, onReset }: { zoom: number; onZoom(f: number): void; onFit(): void; onReset(): void }) {
  return (
    <div className="zoombar" onPointerDown={(e) => e.stopPropagation()}>
      <button className="icon" title="Zoom out (-)" onClick={() => onZoom(1 / 1.25)}>
        <Minus size={13} />
      </button>
      <button className="zoombar-pct" title="Actual size (shift 2)" onClick={onReset}>
        {Math.round(zoom * 100)}%
      </button>
      <button className="icon" title="Zoom in (+)" onClick={() => onZoom(1.25)}>
        <Plus size={13} />
      </button>
      <button className="icon" title="Fit page (shift 0)" onClick={onFit}>
        <Maximize size={13} />
      </button>
    </div>
  );
}
