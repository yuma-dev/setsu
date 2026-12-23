import type { Stage } from "./World";

// a cursor that shows what can be done. it does the real thing to the real controls, so what the user
// sees is what they get when they take over

export interface Guide {
  wait(ms: number): Promise<void>;
  /** grabs a fader and moves it, 0 to 1 */
  slide(input: string, from: number, to: number, set: (v: number) => void): Promise<void>;
  click(what: string, act: () => void): Promise<void>;
  /** takes a thing over to another one. half = only shows it and lets go */
  carry(id: string, to: string, half: boolean, drop: () => void): Promise<void>;
}

const ease = (p: number) => (p < 0.5 ? 4 * p * p * p : 1 - (-2 * p + 2) ** 3 / 2);

export function play(stage: Stage, signal: AbortSignal, script: (g: Guide) => Promise<void>) {
  let [x, y] = [stage.box.clientWidth * 0.62, stage.box.clientHeight * 0.98];
  let held = "";
  const stop = () => {
    if (held) stage.free(held);
    held = "";
    stage.hide();
  };
  // right away, the next pointer move is already the user's
  signal.addEventListener("abort", stop, { once: true });

  const run = (ms: number, frame: (p: number) => void) =>
    new Promise<void>((done, stopped) => {
      const start = performance.now();
      const tick = (now: number) => {
        if (signal.aborted) return stopped(new Error("taken over"));
        const p = Math.max(0, Math.min(1, (now - start) / ms));
        frame(p);
        if (p < 1) requestAnimationFrame(tick);
        else done();
      };
      requestAnimationFrame(tick);
    });
  const spot = (selector: string, level?: number): [number, number] => {
    const at = stage.box.querySelector(selector)?.getBoundingClientRect();
    if (!at) return [x, y];
    const box = stage.box.getBoundingClientRect();
    return [at.left - box.left + at.width / 2, at.top - box.top + (level === undefined ? at.height / 2 : 7 + (at.height - 14) * (1 - level))];
  };
  const go = async (to: () => [number, number], ms: number, down: boolean, also?: () => void) => {
    const [fx, fy] = [x, y];
    await run(ms, (p) => {
      const [tx, ty] = to();
      [x, y] = [fx + (tx - fx) * ease(p), fy + (ty - fy) * ease(p)];
      stage.hand(x, y, down);
      also?.();
    });
  };

  return script({
    wait: (ms) => run(ms, () => {}),
    async slide(input, from, to, set) {
      await go(() => spot(input, from), 620, false);
      await run(140, () => stage.hand(x, y, true));
      let last = -1;
      await run(900, (p) => {
        const v = Math.round((from + (to - from) * ease(p)) * 100) / 100;
        [x, y] = spot(input, v);
        stage.hand(x, y, true);
        if (v !== last) set((last = v));
      });
      stage.hand(x, y, false);
    },
    async click(what, act) {
      await go(() => spot(what), 700, false);
      await run(130, () => stage.hand(x, y, true));
      act();
      stage.hand(x, y, false);
    },
    async carry(id, to, half, drop) {
      const there = () => spot(`[data-thing="${to}"]`);
      await go(() => spot(`[data-thing="${id}"]`), 700, false);
      await run(220, () => stage.hand(x, y, true));
      held = id;
      let far = 0;
      const [ox, oy] = there();
      await go(there, 1000, true, () => {
        far = Math.hypot(x - ox, y - oy);
        stage.hold(id, x, y, far < 60 ? to : null);
      });
      await run(half ? 500 : 180, () => stage.hold(id, x, y, to));
      held = "";
      if (!half) drop();
      stage.free(id);
      stage.hand(x, y, false);
      await run(500, () => {});
      stage.hide();
    },
  })
    .catch((e: Error) => {
      if (!signal.aborted) throw e;
    })
    .finally(stop);
}
