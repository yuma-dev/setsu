import type { Catalog, Frame, StateEntry, Traits, View, ViewEntry } from "./types";
import { SIZES } from "./panels/FramePanel";

const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);

/** same screen, states aside */
export const sameScreen = (a: View, b: View) => a.route === b.route && same(a.section, b.section) && same(a.clip, b.clip) && same(a.run, b.run) && same(a.userId, b.userId);

export const entryFor = (view: View, cat: Catalog): ViewEntry | null => cat.views.find((e) => sameScreen(e.view, view)) ?? null;

export function viewLabel(view: View, cat: Catalog): string {
  const e = entryFor(view, cat);
  if (e) return e.group.startsWith("Settings") ? `Settings, ${e.label}` : e.label;
  if (view.route === "settings") return `Settings, ${view.section ?? "general"}`;
  if (view.route === "profile") return `Profile ${view.userId ?? ""}`.trim();
  if (view.clip !== undefined) return `Player, clip ${view.clip}`;
  return view.run ? `${view.route}, script` : view.route;
}

export const sizeLabel = (w: number, h: number) => SIZES.find((s) => s.w === w && s.h === h)?.label ?? `${w} x ${h}`;

export const stateLabel = (id: string, cat: Catalog) => cat.states.find((s) => s.id === id)?.label ?? id;

/** states that make sense on this view: grid states need the grid, not the player over it */
export function statesFor(view: View, cat: Catalog): StateEntry[] {
  const grid = view.route === "library" && view.clip === undefined && !view.run;
  return cat.states.filter((s) => !s.routes || s.routes.some((r) => (r === "library" ? grid : r === view.route)));
}

/** the traits that differ from a plain scenario, as short words for chips */
export function traitWords(t: Traits | undefined, cat: Catalog): string[] {
  if (!t) return [];
  const out: string[] = [];
  for (const [k, def] of Object.entries(cat.traits)) {
    const v = (t as Record<string, unknown>)[k];
    if (typeof v === "string" && v !== def.options[0].id) out.push(def.options.find((o) => o.id === v)?.label ?? v);
  }
  if (Array.isArray(t.experiments)) out.push(t.experiments.length ? `${t.experiments.length} experiment${t.experiments.length === 1 ? "" : "s"} on` : "experiments off");
  return out;
}

/** a frame title from what it shows, for frames made by the picker and the variants builder */
export function autoTitle(f: Pick<Frame, "view" | "w" | "h" | "scenario">, cat: Catalog, withSize = false): string {
  const parts = [viewLabel(f.view, cat), ...(f.view.states ?? []).map((id) => stateLabel(id, cat).toLowerCase())];
  if (withSize) parts.push(sizeLabel(f.w, f.h).toLowerCase());
  if (f.scenario !== "live") parts.push(f.scenario);
  return parts.join(", ");
}

/** the axes a set of frames varies on, for the filter bar: value key -> label and count */
export type Axis = "view" | "size" | "state" | "scenario";
export function axisKey(f: Frame, axis: Axis): string[] {
  if (axis === "view") return [JSON.stringify({ ...f.view, states: undefined })];
  if (axis === "size") return [`${f.w}x${f.h}`];
  if (axis === "scenario") return [f.scenario];
  return f.view.states?.length ? f.view.states : ["none"];
}
