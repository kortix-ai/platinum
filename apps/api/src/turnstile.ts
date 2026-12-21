// So many at once, so many waiting and for so long, and the rest turned away:
// for work that strangers can ask for and that holds something everybody shares.

/** Nothing was done: too many were waiting already, or this one waited too long. */
export class TurnstileBusy extends Error {}

export function makeTurnstile(o: { atOnce: number; waiting: number; waitMs: number }) {
  let running = 0;
  const queue = new Set<() => void>();
  const turn = () => new Promise<void>((go, no) => {
    if (queue.size >= o.waiting) return no(new TurnstileBusy('too many are waiting already'));
    const mine = () => { clearTimeout(timer); queue.delete(mine); go(); };
    const timer = setTimeout(() => { queue.delete(mine); no(new TurnstileBusy(`no turn within ${o.waitMs} ms`)); }, o.waitMs);
    queue.add(mine);
  });
  return {
    async run<T>(work: () => Promise<T>): Promise<T> {
      if (running < o.atOnce) running++;
      else await turn(); // given the place of one that finished
      try { return await work(); }
      finally { const [next] = queue; if (next) next(); else running--; }
    },
    state: () => ({ running, waiting: queue.size }),
  };
}
