import type { Place, Stage } from "./World";

// shows what to do next without doing it: a see-through copy goes there, drops in and is gone, then
// again. the real thing never moves on its own, that read as the pc pulling it back

export interface Guide {
  /** a copy of a thing goes where the thing would end up */
  carry(id: string, to: Place): Promise<void>;
  /** a copy of the fader's handle goes to a level, 0 to 1 */
  slide(input: string, to: number): Promise<void>;
  tap(what: string): Promise<void>;
}

const ease = (p: number) => (p < 0.5 ? 4 * p * p * p : 1 - (-2 * p + 2) ** 3 / 2);
const SEEN = 0.6;

/** over and over until the signal. still = one picture of where it ends up */
export function play(stage: Stage, signal: AbortSignal, wait: number, still: boolean, script: (g: Guide) => Promise<void>) {
  const stop = () => stage.ghost(null);
  signal.addEventListener("abort", stop, { once: true });

  const run = (ms: number, frame: (p: number) => void) =>
    new Promise<void>((done, stopped) => {
      const start = performance.now();
      const tick = (now: number) => {
        if (signal.aborted) return stopped(new Error("taken over"));
        const p = still ? 1 : Math.max(0, Math.min(1, (now - start) / ms));
        frame(p);
        if (p < 1) requestAnimationFrame(tick);
        else done();
      };
      requestAnimationFrame(tick);
    });
  const forever = () => new Promise<void>((_, stopped) => signal.addEventListener("abort", () => stopped(new Error("taken over")), { once: true }));
  const spot = (el: Element | null): [number, number] => {
    const box = stage.box.getBoundingClientRect();
    const at = el?.getBoundingClientRect() ?? box;
    return [at.left - box.left + at.width / 2, at.top - box.top + at.height / 2];
  };
  const thing = (id: string) => stage.box.querySelector(`[data-thing="${id}"]`);

  // comes up where it is, travels, lands a bit smaller, fades
  const trip = async (from: () => [number, number], to: () => [number, number], bow: number, near?: string) => {
    const at = (p: number): [number, number] => {
      const [[ax, ay], [bx, by], e] = [from(), to(), ease(p)];
      return [ax + (bx - ax) * e, ay + (by - ay) * e - Math.sin(e * Math.PI) * bow];
    };
    if (!still) {
      await run(260, (p) => stage.float(...at(0), SEEN * p, 1 + 0.06 * p, []));
      await run(1150, (p) => {
        const trail = bow ? Array.from({ length: 25 }, (_, i) => at((p * i) / 24)) : [];
        stage.float(...at(p), SEEN, 1.06, trail);
        if (near && p > 0.72) stage.hint(near);
      });
    }
    await run(200, (p) => stage.float(...to(), SEEN, 1.06 - 0.14 * p, []));
    if (still) return forever();
    await run(420, () => {});
    stage.hint(null);
    await run(520, (p) => stage.float(...to(), SEEN * (1 - p), 0.92 - 0.1 * p, []));
  };

  const guide: Guide = {
    async carry(id, to) {
      const real = thing(id);
      if (!real) return;
      stage.ghost(real);
      await trip(() => spot(real), () => stage.point(to), 46, to.at?.[0]);
    },
    async slide(input, to) {
      const el = stage.box.querySelector<HTMLInputElement>(input);
      if (!el) return;
      const level = (v: number): [number, number] => {
        const [box, at] = [stage.box.getBoundingClientRect(), el.getBoundingClientRect()];
        return [at.left - box.left + at.width / 2, at.top - box.top + 7 + (at.height - 14) * (1 - v)];
      };
      stage.ghost("handle");
      await trip(() => level(el.valueAsNumber / 100), () => level(to), 0);
    },
    async tap(what) {
      const el = stage.box.querySelector(what);
      if (!el) return;
      stage.ghost("tap");
      const [x, y] = spot(el);
      await trip(() => [x + 40, y + 60], () => [x, y], 0);
    },
  };
  return (async () => {
    await run(wait, () => {});
    for (;;) {
      await script(guide);
      await run(1100, () => {});
    }
  })()
    .catch((e: Error) => {
      if (!signal.aborted) throw e;
    })
    .finally(stop);
}
