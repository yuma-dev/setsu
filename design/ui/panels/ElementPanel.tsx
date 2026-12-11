import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowDownToLine, ArrowUpToLine, Code2, Copy, MessageSquarePlus, Plus, Sparkles, Type, X } from "lucide-react";
import type { CssTarget, PickInfo, Token } from "../types";
import { defaultTarget, overriddenBy, repoRel, sameTarget, shortFile, splitSides, fourSides, writable } from "../css";
import { Row, Scrub, Swatch, ValueInput, isColor } from "../fields";

interface Props {
  frameId: string;
  frameTitle: string;
  info: PickInfo;
  /** picked with shift */
  more: PickInfo[];
  target: CssTarget | null;
  tokens: Token[];
  onTarget(t: CssTarget | null): void;
  /** writes: how many journal entries the edit made, so one undo takes them all back */
  onCommitted(writes?: number): void;
  onNote(text: string): void;
  onComment(kind: "comment" | "prompt"): void;
  onClose(): void;
}

type Decls = { name: string; value: string }[];

const DISPLAY = ["block", "flex", "inline-flex", "grid", "inline-block", "inline", "contents", "none"];
const ALIGN = ["stretch", "flex-start", "center", "flex-end", "baseline", "start", "end"];
const JUSTIFY = ["flex-start", "center", "flex-end", "space-between", "space-around", "space-evenly", "start", "end"];
const WEIGHTS = ["300", "400", "500", "600", "700", "800", "900"];

const SECTIONS: { title: string; props: { name: string; label: string; options?: string[]; scrub?: boolean; when?: (c: Record<string, string>) => boolean }[] }[] = [
  {
    title: "Layout",
    props: [
      { name: "display", label: "Display", options: DISPLAY },
      { name: "flex-direction", label: "Direction", options: ["row", "column", "row-reverse", "column-reverse"], when: (c) => /flex/.test(c.display) },
      { name: "align-items", label: "Align", options: ALIGN, when: (c) => /flex|grid/.test(c.display) },
      { name: "justify-content", label: "Justify", options: JUSTIFY, when: (c) => /flex|grid/.test(c.display) },
      { name: "gap", label: "Gap", scrub: true, when: (c) => /flex|grid/.test(c.display) },
      { name: "flex", label: "Flex", options: ["1", "none", "auto", "0 0 auto", "1 1 0%"] },
      { name: "width", label: "W", scrub: true },
      { name: "height", label: "H", scrub: true },
      { name: "min-height", label: "Min H", scrub: true },
      { name: "max-width", label: "Max W", scrub: true },
      { name: "overflow", label: "Overflow", options: ["visible", "hidden", "auto", "clip", "scroll"] },
    ],
  },
  {
    title: "Type",
    props: [
      { name: "font-size", label: "Size", scrub: true },
      { name: "font-weight", label: "Weight", options: WEIGHTS },
      { name: "line-height", label: "Line", scrub: true },
      { name: "letter-spacing", label: "Tracking", scrub: true },
      { name: "color", label: "Color" },
      { name: "text-align", label: "Align", options: ["left", "center", "right", "justify"] },
      { name: "text-transform", label: "Case", options: ["none", "uppercase", "lowercase", "capitalize"] },
    ],
  },
  {
    title: "Fill and border",
    props: [
      { name: "background", label: "Fill" },
      { name: "border-radius", label: "Radius", scrub: true },
      { name: "border", label: "Border" },
      { name: "box-shadow", label: "Shadow" },
      { name: "opacity", label: "Opacity", scrub: true },
    ],
  },
  {
    title: "Position",
    props: [
      { name: "position", label: "Position", options: ["static", "relative", "absolute", "fixed", "sticky"] },
      { name: "z-index", label: "Z", scrub: true },
    ],
  },
];

// what the computed style says for a property, for placeholders
function computedFor(info: PickInfo, name: string): string {
  const c = info.computed;
  if (name === "background") return c["background-image"] && c["background-image"] !== "none" ? c["background-image"] : c["background-color"];
  if (name === "border") return `${c["border-top-width"]} ${c["border-top-style"]} ${c["border-top-color"]}`;
  if (name === "overflow") return c["overflow-x"] === c["overflow-y"] ? c["overflow-x"] : `${c["overflow-x"]} ${c["overflow-y"]}`;
  if (name === "flex") return `${c["flex-grow"]} ${c["flex-shrink"]} ${c["flex-basis"]}`;
  return c[name] ?? "";
}

export default function ElementPanel({ frameId, frameTitle, info, more, target, tokens, onTarget, onCommitted, onNote, onComment, onClose }: Props) {
  const [decls, setDecls] = useState<Decls | null>(null);
  const [ruleLine, setRuleLine] = useState<number | null>(null);
  const [adding, setAdding] = useState<{ name: string; value: string } | null>(null);
  const [text, setText] = useState(info.text ?? "");
  useEffect(() => setText(info.text ?? ""), [info.text]);

  const load = useCallback(async () => {
    if (!target) {
      setDecls(null);
      return;
    }
    const r = await window.studio.cssRead(target).catch(() => null);
    setDecls(r ? r.decls : null);
    setRuleLine(r ? r.line : null);
  }, [target]);
  useEffect(() => {
    void load();
  }, [load, info]);

  const declared = useCallback((name: string) => decls?.filter((d) => d.name === name).pop()?.value ?? "", [decls]);
  const preview = (props: Record<string, string>) => void window.studio.pick(frameId, "preview", props);
  const commit = async (prop: string, value: string) => {
    if (!target) return onNote("no css rule to write to: pick one above or add a rule");
    try {
      let writes = 0;
      for (const t of targets) {
        const r = await window.studio.cssSet({ ...t, prop, value });
        if (!("unchanged" in r)) writes++;
      }
      await load();
      if (writes) onCommitted(writes);
    } catch (error) {
      void window.studio.pick(frameId, "clearPreview");
      onNote(String((error as Error).message || error).replace(/^Error invoking remote method '[^']+': (Error: )?/, ""));
    }
  };

  // the picked rule when the other elements match it too, otherwise each one's own rule
  const { targets, ruleless } = useMemo(() => {
    const list: CssTarget[] = target ? [target] : [];
    let none = 0;
    for (const o of more) {
      const shared = target && o.rules.some((r) => r.file && sameTarget(target, { file: r.file, selector: r.selector, media: r.media }));
      const t = shared ? target : defaultTarget(o);
      if (!t) none++;
      else if (!list.some((x) => sameTarget(x, t))) list.push(t);
    }
    return { targets: list, ruleless: none };
  }, [target, more]);

  const tokenNames = useMemo(() => tokens.map((t) => `var(${t.name})`), [tokens]);
  const colorTokens = useMemo(() => tokens.filter((t) => isColor(t.value)).map((t) => `var(${t.name})`), [tokens]);
  const resolveVar = (v: string) => {
    const m = /^var\((--[\w-]+)/.exec(v.trim());
    return m ? tokens.find((t) => t.name === m[1])?.value : undefined;
  };

  const writableRules = info.rules.filter(writable);
  const otherRules = info.rules.filter((r) => !writable(r));
  const firstClass = info.classes.find((c) => /^[a-z][\w-]*$/i.test(c) && !/^(flex|grid|block|hidden|p[xytrbl]?-|m[xytrbl]?-|w-|h-|text-|bg-|gap-|items-|justify-|rounded)/.test(c));
  const sourceRoot = info.source ? info.source.file.replace(/\\/g, "/").replace(/\/src\/renderer\/.*$/i, "/src/renderer/") : null;
  const newRuleFile = writableRules[0]?.file ?? (sourceRoot ? `${sourceRoot}styles.css` : null);

  const field = (p: (typeof SECTIONS)[number]["props"][number]) => {
    const value = declared(p.name);
    const placeholder = computedFor(info, p.name);
    const over = overriddenBy(info, target, p.name);
    const hint = over ? `${over.selector} wins here` : null;
    const color = p.name === "color" || p.name === "background";
    const label = p.scrub ? <Scrub label={p.label} value={value} placeholder={placeholder} onPreview={(v) => preview({ [p.name]: v })} onCommit={(v) => void commit(p.name, v)} /> : p.label;
    return (
      <Row key={p.name} label={label} hint={hint}>
        {color && <Swatch value={value || placeholder} resolved={resolveVar(value)} onPick={(hex) => void commit(p.name, hex)} />}
        <ValueInput value={value} placeholder={placeholder} warn={hint} list={color ? colorTokens : p.options ?? (p.scrub ? undefined : tokenNames)} onPreview={(v) => preview({ [p.name]: v })} onCommit={(v) => void commit(p.name, v)} />
      </Row>
    );
  };

  const sides = (kind: "padding" | "margin") => {
    const computed: [string, string, string, string] = [info.computed[`${kind}-top`], info.computed[`${kind}-right`], info.computed[`${kind}-bottom`], info.computed[`${kind}-left`]];
    const own = splitSides(declared(kind));
    const cur = (own ?? computed) as [string, string, string, string];
    const set = (i: number, v: string) => {
      const next = [...cur] as [string, string, string, string];
      next[i] = v || "0";
      return fourSides(next);
    };
    const over = overriddenBy(info, target, kind);
    return (
      <div className={`sides sides-${kind}`} title={over ? `${over.selector} wins here` : undefined}>
        <span className="sides-label">{kind}</span>
        {(["top", "right", "bottom", "left"] as const).map((side, i) => (
          <span key={side} className={`sides-${side}`}>
            <ValueInput value={own ? own[i] : ""} placeholder={computed[i]} onPreview={(v) => preview({ [kind]: set(i, v) })} onCommit={(v) => void commit(kind, set(i, v))} />
          </span>
        ))}
      </div>
    );
  };

  const rest = (decls ?? []).filter((d) => !SECTIONS.some((s) => s.props.some((p) => p.name === d.name)) && !["padding", "margin"].includes(d.name));
  const targetKey = target ? `${target.file}|${target.selector}|${target.media ?? ""}` : "";

  return (
    <div className="insp el">
      <div className="el-head">
        <div className="el-crumbs">
          <span className="el-frame">{frameTitle}</span>
          {info.components
            .slice(0, 3)
            .reverse()
            .map((c) => (
              <span key={c} className="el-comp">
                {c}
              </span>
            ))}
        </div>
        <button className="icon small" title="Deselect (esc)" onClick={onClose}>
          <X size={13} />
        </button>
      </div>
      {more.length > 0 && (
        <div className="multi">
          {more.length + 1} elements picked. Edits go to {targets.length === 1 ? "one rule they share" : `${targets.length} rules`}
          {ruleless ? `, ${ruleless} with no css rule ${ruleless === 1 ? "is" : "are"} skipped` : ""}. Shift click in the frame to add or drop one.
        </div>
      )}
      <div className="el-tag">
        <b>{info.tag}</b>
        {info.id && <span className="el-id">#{info.id}</span>}
        {info.classes.slice(0, 6).map((c) => (
          <span key={c} className="el-class">
            .{c}
          </span>
        ))}
      </div>
      <div className="el-meta">
        <span>
          {Math.round(info.rect.w)} x {Math.round(info.rect.h)}
        </span>
        {info.source && (
          <button className="link" title="Open the jsx in your editor" onClick={() => void window.studio.openSource(info.source!.file, info.source!.line)}>
            <Code2 size={11} /> {shortFile(info.source.file)}:{info.source.line}
          </button>
        )}
      </div>
      <div className="el-actions">
        <button title="Select parent" disabled={!info.hasParent} onClick={() => void window.studio.pick(frameId, "parent")}>
          <ArrowUpToLine size={13} /> Parent
        </button>
        <button title="Select first child" disabled={!info.children} onClick={() => void window.studio.pick(frameId, "child")}>
          <ArrowDownToLine size={13} /> Child
        </button>
        <button title="Pin a comment here" onClick={() => onComment("comment")}>
          <MessageSquarePlus size={13} /> Comment
        </button>
        <button className="accent" title="Ask an agent about this element" onClick={() => onComment("prompt")}>
          <Sparkles size={13} /> Ask
        </button>
      </div>

      {info.text != null && (
        <section>
          <h4>
            <Type size={12} /> Text
          </h4>
          <textarea
            className="el-text"
            value={text}
            rows={Math.min(4, Math.max(1, Math.ceil(text.length / 34)))}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                (e.target as HTMLTextAreaElement).blur();
              }
            }}
            onBlur={async () => {
              const after = text.trim();
              if (!info.text || after === info.text) return;
              try {
                await window.studio.textSet({ before: info.text, after, file: info.source?.file });
                onCommitted();
              } catch (error) {
                setText(info.text);
                onNote(String((error as Error).message).replace(/^Error invoking remote method '[^']+': (Error: )?/, ""));
              }
            }}
          />
          <p className="hint">Writes the jsx literal. Double click text in a frame to edit it in place.</p>
        </section>
      )}

      <section>
        <h4>Rule</h4>
        <select
          className="rule-pick"
          value={targetKey}
          onChange={(e) => {
            const r = writableRules.find((x) => `${x.file}|${x.selector}|${x.media ?? ""}` === e.target.value);
            onTarget(r ? { file: r.file!, selector: r.selector, media: r.media } : null);
          }}
        >
          {!target && <option value="">no rule picked</option>}
          {writableRules.map((r) => {
            const k = `${r.file}|${r.selector}|${r.media ?? ""}`;
            return (
              <option key={k} value={k}>
                {r.selector}
                {r.media ? `  @${r.media}` : ""}  ({shortFile(r.file)})
              </option>
            );
          })}
        </select>
        {target && (
          <button className="link" onClick={() => void window.studio.openSource(repoRel(target.file), ruleLine)}>
            <Code2 size={11} /> {shortFile(target.file)}
            {ruleLine ? `:${ruleLine}` : ""}
          </button>
        )}
        {!writableRules.length && <p className="hint">Only utility classes or inline styles here, nothing written in a css file.</p>}
        {firstClass && newRuleFile && !writableRules.some((r) => r.selector === `.${firstClass}`) && (
          <button
            className="ghost"
            onClick={async () => {
              try {
                await window.studio.cssAddRule({ file: newRuleFile, selector: `.${firstClass}`, decls: {} });
                onTarget({ file: newRuleFile, selector: `.${firstClass}`, media: null });
                onCommitted();
              } catch (error) {
                onNote(String((error as Error).message));
              }
            }}
          >
            <Plus size={12} /> New rule .{firstClass} in {shortFile(newRuleFile)}
          </button>
        )}
      </section>

      {target && (
        <>
          {SECTIONS.map((s) => (
            <section key={s.title}>
              <h4>{s.title}</h4>
              {s.props.filter((p) => !p.when || p.when(info.computed)).map(field)}
              {s.title === "Layout" && (
                <div className="sides-wrap">
                  {sides("margin")}
                  {sides("padding")}
                </div>
              )}
            </section>
          ))}

          <section>
            <h4>
              In this rule
              <button className="icon small" title="Add a declaration" onClick={() => setAdding({ name: "", value: "" })}>
                <Plus size={12} />
              </button>
            </h4>
            {rest.map((d) => (
              <Row key={d.name} label={<span className="mono">{d.name}</span>}>
                {isColor(d.value) && <Swatch value={d.value} resolved={resolveVar(d.value)} onPick={(hex) => void commit(d.name, hex)} />}
                <ValueInput value={d.value} onPreview={(v) => preview({ [d.name]: v })} onCommit={(v) => void commit(d.name, v)} />
              </Row>
            ))}
            {!rest.length && !adding && <p className="hint">Nothing else declared.</p>}
            {adding && (
              <div className="prow add">
                <input autoFocus placeholder="property" value={adding.name} onChange={(e) => setAdding({ ...adding, name: e.target.value })} />
                <input
                  placeholder="value"
                  value={adding.value}
                  onChange={(e) => setAdding({ ...adding, value: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && adding.name.trim() && adding.value.trim()) {
                      void commit(adding.name.trim(), adding.value.trim());
                      setAdding(null);
                    } else if (e.key === "Escape") setAdding(null);
                  }}
                />
              </div>
            )}
          </section>
        </>
      )}

      <section className="rules-all">
        <h4>Matched rules</h4>
        {info.rules.map((r, i) => (
          <div key={`${r.selector}-${i}`} className={`rule-row${sameTarget(target, r.file ? { file: r.file, selector: r.selector, media: r.media } : null) ? " is-target" : ""}${writable(r) ? "" : " is-generated"}`}>
            <div className="rule-sel">
              {r.selector}
              {r.media && <span className="rule-media">@{r.media}</span>}
            </div>
            <div className="rule-file">{writable(r) ? shortFile(r.file) : "generated"}</div>
            <div className="rule-decls">
              {r.decls.slice(0, 8).map((d) => (
                <span key={d.name}>
                  {d.name}: {d.value}
                </span>
              ))}
              {r.decls.length > 8 && <span>+{r.decls.length - 8} more</span>}
            </div>
          </div>
        ))}
        {!info.rules.length && <p className="hint">No css rules match.</p>}
        {otherRules.length > 0 && <p className="hint">Generated rules come from tailwind classes in the jsx, change those in the source.</p>}
      </section>

      <section className="actions">
        <button onClick={() => void navigator.clipboard.writeText(info.path)}>
          <Copy size={13} /> Copy selector
        </button>
      </section>
    </div>
  );
}
