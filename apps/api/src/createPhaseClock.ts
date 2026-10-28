// Phase timings for one cold create (POST /v1/sandboxes), logged as a single
// `[create-timing]` line.
//
// WHY. The public status page's "Create" is host_commands.finished_at -
// created_at, and created_at is now() -- the BEGIN of the spawn transaction --
// while the command only becomes claimable at its COMMIT. So the whole spawn
// transaction is counted as the command waiting for a host. Prod 2026-10-28,
// 6 h: create pickup (picked_at - created_at) p50 0.41 s / p90 1.65 s, against
// 0.05 s for start and stop, whose transactions are a single enqueue; the
// request itself took p50 583 ms. Nothing recorded which part of that is
// round trips, the per-org lock, schedule()'s host-row FOR UPDATE, or the
// writes, so this records it, per create, for the cost of a few clock reads.
//
// Each mark charges the time since the previous mark to its own name. A phase
// marked more than once (the transaction is retried on a vsock-cid collision,
// the admission loop once on a deferred capacity recompute) is summed and
// shown with its count, e.g. `slot_begin=41x2`.

export type PhaseClock = {
  mark(name: string): void;
  line(): string;
};

export function createPhaseClock(now: () => number = () => performance.now()): PhaseClock {
  const t0 = now();
  let last = t0;
  const order: string[] = [];
  const ms = new Map<string, number>();
  const count = new Map<string, number>();
  return {
    mark(name) {
      const t = now();
      if (!ms.has(name)) order.push(name);
      ms.set(name, (ms.get(name) ?? 0) + (t - last));
      count.set(name, (count.get(name) ?? 0) + 1);
      last = t;
    },
    line() {
      const parts = order.map((n) => {
        const k = count.get(n) ?? 1;
        return `${n}=${Math.round(ms.get(n)!)}${k > 1 ? `x${k}` : ''}`;
      });
      return [`total=${Math.round(last - t0)}`, ...parts].join(' ');
    },
  };
}
