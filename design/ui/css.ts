import type { CssTarget, PickInfo, Rule } from "./types";

const slash = (p: string) => p.replace(/\\/g, "/");

/** a rule the studio can edit: it sits in a .css file under src/renderer as written */
export const writable = (r: Rule) => Boolean(r.file && /\/src\/renderer\/.+\.css$/i.test(slash(r.file)));

export function shortFile(file: string | null | undefined): string {
  if (!file) return "";
  const p = slash(file);
  const i = p.toLowerCase().indexOf("/src/renderer/");
  return i >= 0 ? p.slice(i + 14) : p.split("/").slice(-2).join("/");
}

export function repoRel(file: string): string {
  const p = slash(file);
  const i = p.toLowerCase().indexOf("/src/renderer/");
  return i >= 0 ? p.slice(i + 1) : p;
}

const lastCompound = (sel: string) => sel.trim().split(/\s*[\s>+~]\s*/).pop() ?? "";

/** the rule aimed at the element itself (its class in the last compound), base state, no media */
export function directRule(info: PickInfo, r: Rule): boolean {
  const last = lastCompound(r.hit);
  if (/:(hover|focus|active|focus-visible|focus-within)\b/.test(last)) return false;
  return info.classes.some((c) => new RegExp(`\\.${c.replace(/[^\w-]/g, "\\$&")}(?![\\w-])`).test(last)) || (info.id ? last.includes(`#${info.id}`) : false);
}

export function defaultTarget(info: PickInfo): CssTarget | null {
  const w = info.rules.filter(writable);
  if (!w.length) return null;
  const direct = w.filter((r) => directRule(info, r));
  const pool = direct.length ? direct : w;
  const pick = [...pool].sort((a, b) => Number(Boolean(a.media)) - Number(Boolean(b.media)) || a.spec - b.spec || b.order - a.order)[0];
  return { file: pick.file!, selector: pick.selector, media: pick.media };
}

export const sameTarget = (a: CssTarget | null, b: CssTarget | null) => Boolean(a && b && a.file === b.file && a.selector === b.selector && (a.media ?? null) === (b.media ?? null));

const SHORTHANDS: Record<string, string[]> = {
  padding: ["padding-top", "padding-right", "padding-bottom", "padding-left"],
  margin: ["margin-top", "margin-right", "margin-bottom", "margin-left"],
  background: ["background-color", "background-image"],
  border: ["border-width", "border-style", "border-color"],
  flex: ["flex-grow", "flex-shrink", "flex-basis"],
  gap: ["row-gap", "column-gap"],
  inset: ["top", "right", "bottom", "left"],
};

const related = (prop: string) => {
  const out = new Set([prop, ...(SHORTHANDS[prop] ?? [])]);
  for (const [short, longs] of Object.entries(SHORTHANDS)) if (longs.includes(prop)) out.add(short);
  return out;
};

/** a rule that wins over the target for this property, so an edit to the target would not show */
export function overriddenBy(info: PickInfo, target: CssTarget | null, prop: string): Rule | null {
  if (!target) return null;
  const idx = info.rules.findIndex((r) => r.file === target.file && r.selector === target.selector && (r.media ?? null) === (target.media ?? null));
  if (idx < 0) return null;
  const names = related(prop);
  const mine = info.rules[idx].decls.find((d) => names.has(d.name));
  for (let i = 0; i < idx; i++) {
    const r = info.rules[i];
    const d = r.decls.find((x) => names.has(x.name));
    if (d && !(mine?.important && !d.important)) return r;
  }
  if (info.inline && [...names].some((n) => new RegExp(`(^|;)\\s*${n}\\s*:`).test(info.inline!))) return { selector: "inline style", hit: "", spec: 1e6, order: 0, media: null, file: null, decls: [] };
  return null;
}

/** "8px 8px 8px 8px" style values collapsed the way people write them */
export function fourSides(v: [string, string, string, string]): string {
  const [t, r, b, l] = v;
  if (t === r && r === b && b === l) return t;
  if (t === b && r === l) return `${t} ${r}`;
  if (r === l) return `${t} ${r} ${b}`;
  return `${t} ${r} ${b} ${l}`;
}

export function splitSides(v: string): [string, string, string, string] | null {
  const parts = v.trim().split(/\s+(?![^(]*\))/);
  if (!parts[0]) return null;
  const [t, r = t, b = t, l = r] = parts;
  return [t, r, b, l];
}
