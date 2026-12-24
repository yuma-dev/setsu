import { useEffect, useRef, useState, type ReactNode } from "react";
import { Ear, Plus, Settings, Settings2, SlidersVertical, Spline, Table2, Volume2, VolumeX } from "lucide-react";
import Icon from "./Icon";
import MixMenu from "./MixMenu";
import Pop from "./Pop";
import { MicArt } from "./mics";
import type { Mix, MixState } from "./model";
import { clamp, inert, useHand, useSize, useSpring } from "./motion";
import { setMix, tint, useLevel, useWheel } from "./parts";

export type Page = "mixer" | "overview" | "path";
export type Menu = { kind: "mix"; id: string; fresh?: boolean } | { kind: "new" } | { kind: "gear" } | { kind: "check" } | null;

const PAGES = [["mixer", "Mixer", SlidersVertical], ["overview", "Overview", Table2], ["path", "Sound path", Spline]] as const;
const GAP = 8;
const PLUS = 52;

// the same row on every page, so nothing moves when somebody goes from one to the other. each mix is its
// own volume, the picked one is the wide one and has its settings
export default function Top({ state, mix, page, menu, setMenu, onPick, onPage, onAdd, onAddStream, gear, check }: {
  state: MixState; mix?: Mix; page: Page; menu: Menu;
  setMenu(m: Menu): void; onPick(m: Mix): void; onPage(p: Page): void; onAdd(): void; onAddStream(): void;
  /** what is in the two windows on the right */
  gear: ReactNode; check: ReactNode;
}) {
  const { mixes } = state;
  const box = useRef<HTMLDivElement>(null);
  const right = useRef<HTMLDivElement>(null);
  const { w: W } = useSize(box);
  const n = mixes.length;
  // the words on the page buttons only when the mixes do not need the room, and not one by one: a
  // button that grows moves the others under the mouse
  const words = W - 376 - 16 - PLUS - (n - 1) * GAP >= 214 + (n - 1) * 128;
  const { w: R } = useSize(right, words);
  const room = W - R - 16 - PLUS - (n - 1) * GAP;
  const big = n > 1 ? clamp(room - (n - 1) * 176, Math.min(214, room * 0.5), 290) : Math.min(room, 290);
  const rest = n > 1 ? Math.min(176, (room - big) / (n - 1)) : 0;
  let x = 0;
  const at = mixes.map((m) => {
    const w = m.id === mix?.id ? big : rest;
    const from = x;
    x += w + GAP;
    return { x: from, w };
  });
  const plus = useRef<HTMLButtonElement>(null);
  useSpring(W ? { left: x } : null, (v) => plus.current && (plus.current.style.transform = `translateX(${v.left}px)`));

  const open = menu?.kind === "mix" ? mixes.findIndex((m) => m.id === menu.id) : -1;
  const stream = mixes.some((m) => m.kind === "stream");
  const toggle = (kind: "gear" | "check" | "new") => setMenu(menu?.kind === kind ? null : { kind });
  const close = () => setMenu(null);
  return (
    <header className="mx-top" ref={box}>
      <div role="tablist" aria-label="Mixes">
        {W ? mixes.map((m, i) => (
          <Pill key={m.id} mix={m} at={at[i]} on={m.id === mix?.id} open={open === i} pick={() => onPick(m)} menu={() => setMenu(open === i ? null : { kind: "mix", id: m.id })} />
        )) : null}
      </div>
      <button className="mx-newmix" ref={plus} data-panel-anchor data-tip="New mix" aria-label="New mix" onClick={() => (stream ? onAdd() : toggle("new"))}>
        <Plus />
      </button>
      <div className="mx-right" ref={right}>
        <div className="mx-views" role="tablist" aria-label="Pages">
          {PAGES.map(([id, name, Glyph]) => (
            <button key={id} role="tab" aria-selected={page === id} aria-label={name} data-tip={words ? undefined : name} onClick={() => onPage(id)}>
              <Glyph />
              {words ? name : null}
            </button>
          ))}
        </div>
        <button className="mx-cog" data-panel-anchor aria-expanded={menu?.kind === "check"} aria-label="I can't hear something" data-tip="I can't hear something" onClick={() => toggle("check")}>
          <Ear />
        </button>
        <button className="mx-cog" data-panel-anchor aria-expanded={menu?.kind === "gear"} aria-label="Settings" data-tip="Settings" onClick={() => toggle("gear")}>
          <Settings />
        </button>
      </div>
      <Pop open={open >= 0} x={open >= 0 ? at[open].x + at[open].w - 24 : 0} y={60} width={300} label={open >= 0 ? mixes[open].name : ""} color={open >= 0 ? mixes[open].color : undefined} close={close}>
        {open >= 0 ? <MixMenu key={mixes[open].id} mix={mixes[open]} state={state} fresh={menu?.kind === "mix" && !!menu.fresh} close={close} /> : null}
      </Pop>
      <Pop open={menu?.kind === "new"} x={x + 22} y={60} width={264} label="New mix" close={close}>
        <div className="mx-devs">
          <button onClick={() => (close(), onAddStream())}>
            <Icon name="radio" />
            <span>
              Stream Mix<small>What your viewers hear, pick it in OBS</small>
            </span>
          </button>
          <button onClick={() => (close(), onAdd())}>
            <Plus />
            <span>
              Another mix<small>For a second speaker or an app that records</small>
            </span>
          </button>
        </div>
      </Pop>
      <Pop open={menu?.kind === "check"} x={W - 60} y={60} width={Math.min(470, W)} label="I can't hear something" close={close}>
        {check}
      </Pop>
      <Pop open={menu?.kind === "gear"} x={W - 19} y={60} width={Math.min(360, W)} label="Settings" close={close}>
        {gear}
      </Pop>
    </header>
  );
}

function Pill({ mix: m, at, on, open, pick, menu }: { mix: Mix; at: { x: number; w: number }; on: boolean; open: boolean; pick(): void; menu(): void }) {
  const box = useRef<HTMLDivElement>(null);
  const value = useRef<HTMLSpanElement>(null);
  const acts = useRef<HTMLSpanElement>(null);
  const level = useLevel(m.level, (v) => void setMix(m, { level: v }));
  useWheel(box, level.wheel);
  // the buttons can come up right under the mouse, the second click of a double click must not mute
  const [guard, setGuard] = useState(false);
  useEffect(() => {
    if (!guard) return;
    let from: number[] | null = null;
    const move = (e: PointerEvent) => {
      from ??= [e.clientX, e.clientY];
      if (Math.hypot(e.clientX - from[0], e.clientY - from[1]) > 6) setGuard(false);
    };
    const timer = window.setTimeout(() => setGuard(false), 600);
    window.addEventListener("pointermove", move);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pointermove", move);
    };
  }, [guard]);
  const choose = () => {
    if (on) return;
    setGuard(true);
    pick();
  };
  const hand = useHand({ dir: "x", size: () => box.current!.offsetWidth, get: () => level.value, set: level.set, click: choose });
  useSpring({ left: at.x, wide: at.w, v: level.value, k: on ? 1 : 0, acts: on ? 40 : 0 }, (p) => {
    const el = box.current;
    if (!el) return;
    el.style.transform = `translateX(${p.left}px)`;
    el.style.width = Math.max(0, p.wide) + "px";
    el.style.setProperty("--v", String(clamp(p.v)));
    el.style.setProperty("--k", String(clamp(p.k)));
    acts.current!.style.width = Math.max(0, p.acts) + "px";
    value.current!.textContent = String(Math.round(clamp(p.v) * 100));
  });
  const tiny = at.w < 98;
  const silent = m.kind === "headphones" && !m.output;
  const does = m.muted ? "Turn it back on" : `Mute ${m.name}`;
  return (
    <div
      className="mx-pill"
      ref={box}
      role="tab"
      tabIndex={0}
      style={tint(m.color)}
      data-mix={m.id}
      data-off={m.muted}
      data-none={silent}
      data-tiny={tiny}
      data-small={at.w < 126 && !on}
      data-noval={at.w >= 126 && at.w < 172 && !on}
      data-guard={guard}
      aria-selected={on}
      aria-label={`${m.name}, ${Math.round(m.level * 100)}%`}
      data-tip={tiny ? m.name : undefined}
      onPointerDown={hand}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") return e.preventDefault(), choose();
        const by = { ArrowRight: 0.02, ArrowUp: 0.02, ArrowLeft: -0.02, ArrowDown: -0.02 }[e.key];
        if (by) e.preventDefault(), level.set(level.value + by);
      }}
    >
      <button className="mx-tile" data-drag tabIndex={-1} aria-label={does} data-tip={tiny ? undefined : does} onClick={() => (tiny ? choose() : void setMix(m, { muted: !m.muted }))}>
        <u>{m.muted ? <VolumeX /> : m.picture ? <MicArt look={m.picture} /> : <Icon name={m.icon} />}</u>
        <u>{m.muted ? <Volume2 /> : <VolumeX />}</u>
      </button>
      <span className="mx-nm">
        <span>{m.name}</span>
        {silent ? <small>plays nowhere</small> : null}
      </span>
      <span className="mx-val" ref={value} />
      <span className="mx-acts" ref={acts} {...inert(!on)}>
        <button data-panel-anchor aria-expanded={open} aria-label={m.name + " settings"} data-tip="Settings, where it plays" onClick={menu}>
          <Settings2 />
        </button>
      </span>
    </div>
  );
}
