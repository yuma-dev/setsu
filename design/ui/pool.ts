import { useCallback, useEffect, useRef, useState } from "react";
import type { Doc, Frame } from "./types";

// a few running copies of the app, moved between the frames of their scenario. a frame going live
// takes a guest that is already up and switches its view (a few ms, host assignGuest) instead of
// booting one (seconds). frames without a guest show their capture, and a free guest walks the
// frames whose capture is old to refresh them, so a page of 20 settings frames costs one boot.

// same number as MAX_GUESTS in host/main.cjs, which keeps their partitions
export const MAX_GUESTS = 6;
// guests loading at the same time; more only split vite and the cpu between them
const BOOT_PARALLEL = 2;
// a guest that never reports ready is given up on after this
const READY_TIMEOUT_MS = 15000;
// a 1:1 re-layout needs a couple of frames before the capture shows it
const FULL_CAPTURE_WAIT_MS = 250;
// a parked guest is hidden and drops its hover. the host puts the pointer back on the zoom change,
// and a hover card opens a while after that
const STATE_CAPTURE_WAIT_MS = 900;
const CAPTURE_TIMEOUT_MS = 6000;
// guests refreshing captures at once, and how often an idle one looks for work
const SWEEPERS = 2;
const SWEEP_POLL_MS = 300;
// a frame whose capture failed is left alone this long
const RETRY_AFTER_MS = 8000;

export interface Slot {
  /** slot0.., names its partition */
  key: string;
  scenario: string;
  frameId: string | null;
  partition: string | null;
  wcId: number | null;
  /** the view it was created for, its first url */
  bootView: Frame["view"];
  booted: boolean;
  busy: boolean;
  /** a sweep worker is using it, the other worker keeps off */
  held: boolean;
  usedAt: number;
}

export type Reason = "focus" | "woken" | "sweep";

interface Opts {
  doc: Doc | null;
  /** frames to refresh, most wanted first */
  stale: string[];
  /** nothing moving on the canvas, the sweep may run */
  idle: boolean;
  /** a frame of the current page: its scenario gets a guest up front, so the first zoom in is a switch */
  warm: Frame | null;
}

export function usePool({ doc, stale, idle, warm }: Opts) {
  const slots = useRef<Slot[]>([]);
  const ready = useRef(new Set<string>());
  const full = useRef(new Set<string>());
  const pinned = useRef<string[]>([]);
  const wanted = useRef<string[]>([]);
  const waiters = useRef(new Map<string, ((ok: boolean) => void)[]>());
  const docRef = useRef(doc);
  docRef.current = doc;
  const [, setTick] = useState(0);
  const bump = useCallback(() => setTick((t) => t + 1), []);

  const frameOf = (id: string | null) => (id ? (docRef.current?.frames.find((f) => f.id === id) ?? null) : null);
  const slotOf = (id: string) => slots.current.find((s) => s.frameId === id) ?? null;

  const wantedList = () => {
    const list = [...pinned.current, ...wanted.current.filter((id) => !pinned.current.includes(id))];
    return list.slice(0, MAX_GUESTS);
  };

  const settle = (id: string, ok: boolean) => {
    const list = waiters.current.get(id);
    waiters.current.delete(id);
    list?.forEach((r) => r(ok));
  };

  const waitReady = (id: string) =>
    new Promise<boolean>((resolve) => {
      if (ready.current.has(id)) return resolve(true);
      const list = waiters.current.get(id) ?? [];
      list.push(resolve);
      waiters.current.set(id, list);
      window.setTimeout(() => resolve(false), READY_TIMEOUT_MS);
    });

  const moveTo = (slot: Slot, id: string) => {
    if (slot.frameId) {
      ready.current.delete(slot.frameId);
      settle(slot.frameId, false);
    }
    slot.frameId = id;
    slot.usedAt = Date.now();
    ready.current.delete(id);
    if (slot.wcId !== null) void window.studio.assign(slot.wcId, id).catch(() => {});
    bump();
  };

  const create = (f: Frame) => {
    const used = new Set(slots.current.map((s) => s.key));
    let i = 0;
    while (used.has(`slot${i}`)) i++;
    const slot: Slot = { key: `slot${i}`, scenario: f.scenario, frameId: f.id, partition: null, wcId: null, bootView: f.view, booted: false, busy: false, held: false, usedAt: Date.now() };
    slots.current = [...slots.current, slot];
    void window.studio.partition(f.scenario, slot.key).then((p) => {
      slot.partition = p;
      bump();
    });
    bump();
    return slot;
  };

  const destroy = (slot: Slot) => {
    if (slot.frameId) {
      ready.current.delete(slot.frameId);
      settle(slot.frameId, false);
    }
    slots.current = slots.current.filter((s) => s !== slot);
    bump();
  };

  const booting = () => slots.current.filter((s) => !s.booted).length;

  // a slot nobody wants right now, of this scenario: a parked one first, then the one used longest ago
  const freeSlot = (scenario: string, want: Set<string>) =>
    slots.current
      .filter((s) => s.scenario === scenario && !s.busy && !s.held && !(s.frameId && want.has(s.frameId)))
      .sort((a, b) => Number(Boolean(a.frameId)) - Number(Boolean(b.frameId)) || Number(b.booted) - Number(a.booted) || a.usedAt - b.usedAt)[0];

  const reconcile = useCallback(() => {
    const list = wantedList();
    const want = new Set(list);
    for (const id of list) {
      const has = slotOf(id);
      if (has) {
        has.usedAt = Date.now();
        continue;
      }
      const f = frameOf(id);
      if (!f) continue;
      const free = freeSlot(f.scenario, want);
      if (free) {
        moveTo(free, id);
        continue;
      }
      if (booting() >= BOOT_PARALLEL) continue;
      if (slots.current.length >= MAX_GUESTS) {
        // another scenario's guest makes room
        const victim = slots.current.filter((s) => !s.busy && !(s.frameId && want.has(s.frameId))).sort((a, b) => a.usedAt - b.usedAt)[0];
        if (!victim) continue;
        destroy(victim);
      }
      create(f);
    }
  }, []);

  // a frame woken by hand keeps its guest while it is in view
  const want = useCallback(
    (ids: string[], visible: Set<string>) => {
      wanted.current = ids;
      pinned.current = pinned.current.filter((id) => visible.has(id));
      reconcile();
    },
    [reconcile],
  );

  const wake = useCallback(
    (id: string) => {
      pinned.current = [id, ...pinned.current.filter((x) => x !== id)].slice(0, MAX_GUESTS);
      reconcile();
    },
    [reconcile],
  );

  // full size: the guest goes to zoom 1 at frame size for a moment, the frame shows its old capture
  const captureFrame = useCallback(
    async (id: string) => {
      const slot = slotOf(id);
      if (!slot || !ready.current.has(id) || slot.busy) return null;
      slot.busy = true;
      full.current.add(id);
      bump();
      try {
        await window.studio.setZoom(id, 1);
        await new Promise((r) => window.setTimeout(r, frameOf(id)?.view.states?.length ? STATE_CAPTURE_WAIT_MS : FULL_CAPTURE_WAIT_MS));
        if (slot.frameId !== id) return null;
        // capturePage never settles for a guest chromium is not drawing
        return await Promise.race([window.studio.capture(id), new Promise<null>((r) => window.setTimeout(() => r(null), CAPTURE_TIMEOUT_MS))]);
      } catch {
        return null;
      } finally {
        // GuestView takes the zoom back down behind a picture of the guest
        full.current.delete(id);
        slot.busy = false;
        bump();
      }
    },
    [bump],
  );

  // the guest stays up and parked, the frame shows its capture
  const sleep = useCallback(
    async (ids: string[]) => {
      pinned.current = pinned.current.filter((x) => !ids.includes(x));
      wanted.current = wanted.current.filter((x) => !ids.includes(x));
      for (const id of ids) {
        const slot = slotOf(id);
        if (!slot) continue;
        ready.current.delete(id);
        slot.frameId = null;
        if (slot.wcId !== null) void window.studio.release(slot.wcId).catch(() => {});
      }
      bump();
      reconcile();
    },
    [bump, reconcile],
  );

  const attached = useCallback(
    (key: string, wcId: number) => {
      const slot = slots.current.find((s) => s.key === key);
      if (!slot) return;
      slot.wcId = wcId;
      if (slot.frameId) void window.studio.frameAttached(slot.frameId, wcId);
    },
    [],
  );

  useEffect(
    () =>
      window.studio.onFrameReady(({ frameId, wcId }) => {
        const slot = slots.current.find((s) => s.wcId === wcId) ?? slots.current.find((s) => s.wcId === null && s.frameId === frameId);
        if (!slot) return;
        slot.booted = true;
        if (frameId && slot.frameId === frameId) {
          ready.current.add(frameId);
          settle(frameId, true);
        }
        bump();
        reconcile();
      }),
    [bump, reconcile],
  );

  // a frame or scenario that is gone takes its guests with it
  useEffect(() => {
    if (!doc) return;
    const ids = new Set(doc.frames.map((f) => f.id));
    const scenarioOf = new Map(doc.frames.map((f) => [f.id, f.scenario]));
    let moved = false;
    for (const s of [...slots.current]) {
      if (!doc.scenarios.includes(s.scenario)) destroy(s);
      else if (s.frameId && ids.has(s.frameId) && scenarioOf.get(s.frameId) !== s.scenario) {
        // the frame moved to another scenario, a guest of that one takes over
        ready.current.delete(s.frameId);
        settle(s.frameId, false);
        s.frameId = null;
        if (s.wcId !== null) void window.studio.release(s.wcId).catch(() => {});
        moved = true;
        bump();
      } else if (s.frameId && !ids.has(s.frameId)) {
        ready.current.delete(s.frameId);
        s.frameId = null;
        if (s.wcId !== null) void window.studio.release(s.wcId).catch(() => {});
        bump();
      }
    }
    if (moved) reconcile();
  }, [doc]);

  // the sweep: frames whose capture is missing or older than the last source edit get one, live
  // ones in place, the rest through a free guest of their scenario that switches to each in turn.
  // SWEEPERS workers, each on its own guest, reading the latest list every round
  const staleRef = useRef(stale);
  staleRef.current = stale;
  const idleRef = useRef(idle);
  idleRef.current = idle;
  useEffect(() => {
    let alive = true;
    const claimed = new Set<string>();
    const failedAt = new Map<string, number>();
    const pause = (ms: number) => new Promise((r) => window.setTimeout(r, ms));
    const worker = async () => {
      while (alive) {
        const id = idleRef.current ? staleRef.current.find((x) => !claimed.has(x) && Date.now() - (failedAt.get(x) ?? 0) > RETRY_AFTER_MS) : undefined;
        const f = frameOf(id ?? null);
        if (!id || !f) {
          await pause(SWEEP_POLL_MS);
          continue;
        }
        claimed.add(id);
        let slot = slotOf(id);
        try {
          if (!slot) {
            const free = freeSlot(f.scenario, new Set(wantedList()));
            if (free) {
              free.held = true;
              moveTo(free, id);
              slot = free;
            } else if (slots.current.length < MAX_GUESTS && booting() < BOOT_PARALLEL) {
              slot = create(f);
              slot.held = true;
            } else {
              slot = null;
              await pause(SWEEP_POLL_MS);
              continue;
            }
          }
          const ok = (await waitReady(id)) && (await captureFrame(id));
          if (!ok) failedAt.set(id, Date.now());
        } finally {
          claimed.delete(id);
          if (slot) slot.held = false;
        }
      }
    };
    for (let i = 0; i < SWEEPERS; i++) void worker();
    return () => {
      alive = false;
    };
  }, [captureFrame]);

  useEffect(() => {
    if (!idle || !warm || slots.current.some((s) => s.scenario === warm.scenario)) return;
    if (slots.current.length >= MAX_GUESTS || booting() >= BOOT_PARALLEL) return;
    create(warm);
  }, [idle, warm]);

  // rebuilt every render, the refs change under it
  const pinnedSet = new Set(pinned.current);
  const wantSet = new Set(wantedList());
  const live = new Map<string, Reason>();
  for (const s of slots.current) if (s.frameId) live.set(s.frameId, pinnedSet.has(s.frameId) ? "woken" : wantSet.has(s.frameId) ? "focus" : "sweep");

  // for evaluate_in_studio when the pool misbehaves
  (window as unknown as { __pool: unknown }).__pool = { slots: slots.current, ready: [...ready.current], pinned: pinned.current, wanted: wanted.current, stale, idle };

  return {
    slots: slots.current,
    live,
    ready: ready.current,
    full: full.current,
    want,
    wake,
    sleep,
    captureFrame,
    attached,
  };
}
