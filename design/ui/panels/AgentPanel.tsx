import { useEffect, useRef, useState } from "react";
import { ExternalLink, Film, Image, Plug, Plus, RefreshCw, Send, Sparkles, Square, X } from "lucide-react";
import type { AgentItem, AgentThread, Frame, T3Status } from "../types";
import type { MotionContext } from "../Motion";
import { timeAgo } from "../fields";

const BUSY = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const errText = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
const ago = (iso?: string) => (iso ? timeAgo(Date.parse(iso)) : "");

// replies are markdown. bold and inline code carry most of it, the rest reads fine as text
const inline = (text: string) =>
  text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/).map((part, i) =>
    part.startsWith("`") && part.endsWith("`") && part.length > 1 ? <code key={i}>{part.slice(1, -1)}</code> : part.startsWith("**") && part.endsWith("**") && part.length > 4 ? <b key={i}>{part.slice(2, -2)}</b> : part,
  );

// threads of this repo's T3 project. a message can be about the selected frame, the agent gets its
// id (it can capture it over the setsu-studio mcp) and, when asked, its last still
// pages whose frames are animations we make, the hyperframes skills are on by default there
const MOTION_PAGES = new Set(["mockups", "promos", "brand"]);

export default function AgentPanel({ frame, context, onClearContext, threadId, onThread, onNote }: { frame: Frame | null; context: MotionContext | null; onClearContext(): void; threadId: string | null; onThread(id: string | null): void; onNote(t: string): void }) {
  const [status, setStatus] = useState<T3Status | null>(null);
  const [threads, setThreads] = useState<AgentThread[]>([]);
  const [items, setItems] = useState<AgentItem[]>([]);
  const [thread, setThread] = useState<AgentThread | null>(null);
  const [text, setText] = useState("");
  const [link, setLink] = useState("");
  const [about, setAbout] = useState(true);
  const [shot, setShot] = useState(true);
  const [sending, setSending] = useState(false);
  const [skillList, setSkillList] = useState<string[]>([]);
  const [skills, setSkills] = useState<boolean | null>(null);
  const skillsOn = skills ?? Boolean(context || (frame?.file && MOTION_PAGES.has(frame.page)));
  const [err, setErr] = useState<string | null>(null);
  const log = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    void window.studio.t3("status").then(setStatus);
    void window.studio.agent("skills").then(setSkillList, () => setSkillList([]));
  }, []);

  const loadThreads = () =>
    window.studio
      .agent("threads")
      .then((t) => {
        setThreads(t);
        setErr(null);
      })
      .catch((e) => setErr(errText(e)));

  useEffect(() => {
    if (!status?.connected) return;
    void loadThreads();
    const t = setInterval(() => void loadThreads(), 15000);
    return () => clearInterval(t);
  }, [status?.connected]);

  // a busy run is read every 2 s so the reply shows up as it is written, an idle one every 10 s
  const busy = BUSY.has(thread?.status ?? "");
  useEffect(() => {
    if (!status?.connected || !threadId) {
      setItems([]);
      setThread(null);
      return;
    }
    let live = true;
    const read = () =>
      window.studio
        .agent("read", { threadId })
        .then((r) => {
          if (!live) return;
          setItems(r.items);
          setThread(r.thread);
        })
        .catch((e) => live && setErr(errText(e)));
    void read();
    const t = setInterval(read, busy ? 2000 : 10000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [status?.connected, threadId, busy]);

  useEffect(() => {
    if (stick.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [items]);

  const connect = async () => {
    setErr(null);
    setStatus((s) => (s ? { ...s, connecting: true } : s));
    try {
      setStatus(await window.studio.t3("connect"));
    } catch (e) {
      setErr(errText(e));
      setStatus(await window.studio.t3("status"));
    }
  };

  const send = async () => {
    if (!text.trim() || sending) return;
    setSending(true);
    setErr(null);
    try {
      const r = await window.studio.agent("send", { threadId, text, frameId: about && frame ? frame.id : null, shot: about && shot, extra: context?.text ?? null, skills: skillsOn && skillList.length > 0 });
      setText("");
      onClearContext();
      stick.current = true;
      if (r.threadId && r.threadId !== threadId) onThread(r.threadId);
      setThread((t) => (t ? { ...t, status: "running" } : { id: r.threadId, status: "running" }));
      void loadThreads();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setSending(false);
    }
  };

  if (!status) return <div className="insp agent" />;

  if (!status.connected)
    return (
      <div className="insp agent">
        <section>
          <h4>T3 Code</h4>
          <p className="hint">The studio talks to T3 Code threads in this repo's project. It signs in once, T3 asks you to approve it and what the studio's agent may do.</p>
          <button className="accent" disabled={status.connecting} onClick={() => void connect()}>
            <Plug size={12} /> {status.connecting ? "Waiting for the approval in T3" : "Connect to T3 Code"}
          </button>
          {!status.paired && (
            <>
              <p className="hint">Pair the studio first, or the approval opens in your browser and needs T3 Connect. In T3: Settings, Sharing and access, Create link, then paste the link here.</p>
              <div className="row-add">
                <input placeholder="http://.../pair#token=..." value={link} onChange={(e) => setLink(e.target.value)} />
                <button
                  disabled={!link.trim()}
                  onClick={() =>
                    void window.studio
                      .t3("pair", { link })
                      .then((s) => {
                        setStatus(s);
                        setLink("");
                      })
                      .catch((e) => setErr(errText(e)))
                  }
                >
                  Pair
                </button>
              </div>
            </>
          )}
          {err && <p className="hint error">{err}</p>}
        </section>
      </div>
    );

  return (
    <div className="insp agent">
      <section className="agent-head">
        <select value={threadId ?? ""} onChange={(e) => onThread(e.target.value || null)}>
          <option value="">New thread</option>
          {threads.map((t) => (
            <option key={t.id} value={t.id}>
              {BUSY.has(t.status ?? "") ? "* " : ""}
              {t.title || t.id.slice(0, 8)}
            </option>
          ))}
        </select>
        <button className="icon small" title="New thread" onClick={() => onThread(null)}>
          <Plus size={12} />
        </button>
        <button className="icon small" title="Reload threads" onClick={() => void loadThreads()}>
          <RefreshCw size={12} />
        </button>
        {thread?.link && (
          <button className="icon small" title="Open it in T3 Code" onClick={() => void window.studio.agent("open", { link: thread.link! })}>
            <ExternalLink size={12} />
          </button>
        )}
      </section>
      {thread && (
        <div className="agent-meta">
          <span className={`agent-dot is-${thread.status}`} />
          {thread.status}
          {thread.updatedAt ? `, ${ago(thread.updatedAt)}` : ""}
          {busy && (
            <button className="link" onClick={() => void window.studio.agent("interrupt", { threadId: thread.id }).catch((e) => onNote(errText(e)))}>
              <Square size={10} /> stop
            </button>
          )}
        </div>
      )}
      <div
        className="agent-log"
        ref={log}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {items.map((m) => (
          <div key={m.id} className={`agent-msg by-${m.by}`}>
            {m.by === "agent" ? inline(m.text) : m.text}
            {m.cut && <span className="hint"> (cut, open it in T3 for the rest)</span>}
          </div>
        ))}
        {!threadId && <p className="hint pad">A new thread starts in this repo's T3 project with your first message. Comments sent with "Ask agent" go to the thread picked here.</p>}
        {threadId && !items.length && <p className="hint pad">Nothing in this thread yet.</p>}
      </div>
      <section className="agent-compose">
        <textarea
          placeholder={threadId ? "Message the thread" : "What should the agent do?"}
          value={text}
          rows={3}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void send();
          }}
        />
        {context && (
          <div className="agent-about">
            <span className="agent-ctx">
              <Film size={11} /> {context.label}
            </span>
            <button className="icon tiny" title="Leave it out" onClick={onClearContext}>
              <X size={10} />
            </button>
          </div>
        )}
        {skillList.length > 0 && (
          <div className="agent-about">
            <label title={`Point the agent at ${skillList.join(", ")} for this message. On by default for mockups, promos and brand frames`}>
              <input type="checkbox" checked={skillsOn} onChange={(e) => setSkills(e.target.checked)} /> <Sparkles size={11} /> hyperframes skills
            </label>
          </div>
        )}
        {frame && (
          <div className="agent-about">
            <label>
              <input type="checkbox" checked={about} onChange={(e) => setAbout(e.target.checked)} /> about {frame.title}
            </label>
            {about && (
              <label title="Attach the frame's last still">
                <input type="checkbox" checked={shot} onChange={(e) => setShot(e.target.checked)} /> <Image size={11} /> still
              </label>
            )}
          </div>
        )}
        <button className="accent" disabled={!text.trim() || sending} onClick={() => void send()}>
          <Send size={12} /> {sending ? "Sending" : threadId ? "Send" : "Start thread"}
        </button>
        {err && <p className="hint error">{err}</p>}
      </section>
    </div>
  );
}
