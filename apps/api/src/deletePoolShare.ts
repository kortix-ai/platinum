// THE DELETES OF ORGS WITH THE SETTING TAKE AT MOST HALF OF THE REQUEST POOL (flags.delete_pool_share, per org).
//
// The board's burst creates 100 sandboxes, runs a command in each as it comes up, and deletes it. On a control plane
// that serves the creates and hears their hosts (us-east's NYC node), the deletes of the creates answered first meet
// the reports of the ones still coming up, on one request pool. Prod us-east 2026-12-28, the board's c100 through NYC,
// NYC's request sessions sampled every 25 ms (pg_stat_activity, runs/np1-np2.activity.jsonl): of the busy ones, the
// hosts' reports of deletes waiting for their host's row (each gives the sandbox's room back with an UPDATE of that row,
// one at a time per host) 37% and 43%, the deletes' own transactions 27% and 24%, the creates' gates and spawns 4-5%,
// the creates' reports 0-1%. A create's report (api/hosts.ts completeRunningInOneTrip) waits for a connection behind
// them.
//
// So two slots: a DELETE's transaction, and the host's report of a delete this process sent, each for an org with the
// setting, may hold at most a quarter of this process's request pool (requestPoolMax) each, half together; the next one
// waits here, in order, for one of its kind to end, never in the pool's own queue ahead of a create's report. Two lines,
// not one: a user's delete never waits behind reports that hold their slot while they wait for their host's row.
// Nothing is reserved and nothing is added: no new connection, no change to the pool's size. An org without the setting
// is not counted and never waits here, and neither is a delete sent from outside a request (the TTL sweep, pool
// retirement): those run on the background lane, not this pool.
//
// One that waits here longer than the request pool's own connect deadline (db/client.ts connect_timeout, 5 s) fails as
// a stalled pool does (53300, a 503 with Retry-After; a host retries its report at once, without a slot).
import { requestScope } from './db/backgroundStatements';
import { PoolStalledError } from './db/acquireDeadline';
import { requestPoolMax } from './db/poolSize';

/** How long one waits here at most: the request pool's connect deadline. */
export const DELETE_SLOT_WAIT_MS = 5_000;
/** At most this many of one kind (deletes, or their reports) hold a request connection at once in this process. */
export function deletePoolShareCap(): number {
  return Math.max(1, Math.floor(requestPoolMax() / 4));
}

type Waiter = { resolve: () => void; timer: ReturnType<typeof setTimeout> | null };
export type SlotKind = 'delete' | 'report';
const lines: Record<SlotKind, { held: number; waiting: Waiter[] }> = { delete: { held: 0, waiting: [] }, report: { held: 0, waiting: [] } };
/** For /metrics and tests, per kind: how many waited for a slot, the milliseconds they waited in all, and those that gave up. */
export const deletePoolShareStats: Record<SlotKind, { waited: number; waitedMs: number; timedOut: number }> = {
  delete: { waited: 0, waitedMs: 0, timedOut: 0 }, report: { waited: 0, waitedMs: 0, timedOut: 0 },
};
export const deletePoolShareNow = (kind: SlotKind = 'delete') => ({ held: lines[kind].held, waiting: lines[kind].waiting.length, cap: deletePoolShareCap() });

/**
 * A slot of `kind`: resolves with its release once fewer than the cap of that kind hold one (at once when this is not
 * a request's). Rejects with a PoolStalledError after DELETE_SLOT_WAIT_MS in line.
 */
export async function acquireDeleteSlot(kind: SlotKind = 'delete'): Promise<() => void> {
  if (requestScope.getStore() !== true) return () => {};
  const line = lines[kind];
  const stats = deletePoolShareStats[kind];
  if (line.held >= deletePoolShareCap() || line.waiting.length) {
    const t0 = performance.now();
    await new Promise<void>((resolve, reject) => {
      const w: Waiter = { resolve, timer: null };
      w.timer = setTimeout(() => {
        const i = line.waiting.indexOf(w);
        if (i < 0) return;                    // handed a slot meanwhile
        line.waiting.splice(i, 1);
        stats.timedOut++;
        reject(new PoolStalledError(DELETE_SLOT_WAIT_MS));
      }, DELETE_SLOT_WAIT_MS);
      (w.timer as any).unref?.();
      line.waiting.push(w);
    });
    stats.waited++;
    stats.waitedMs += performance.now() - t0;
  } else line.held++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = line.waiting.shift();
    if (next) { if (next.timer) clearTimeout(next.timer); next.resolve(); }   // the slot goes straight to the next in line
    else line.held = Math.max(0, line.held - 1);
  };
}

/** Run `fn` holding a slot of `kind` when `gated` (given back when it settles), else as it is. */
export async function withDeleteSlot<T>(gated: boolean, fn: () => Promise<T>, kind: SlotKind = 'delete'): Promise<T> {
  if (!gated) return fn();
  const release = await acquireDeleteSlot(kind);
  try { return await fn(); } finally { release(); }
}

// THE HOST'S REPORT OF THOSE DELETES (the 'report' slot). A delete this process committed for an org with the setting
// is noted here, once its row is known to have a host to report it; its report, when it reaches this process, holds a
// report slot with its transaction. A hint, never an authority: a report with no note (another process sent it, a
// duplicate) takes no slot. Bounded: GATED_DELETE_MAX, the oldest going first.
const GATED_DELETE_TTL_MS = 10 * 60_000;
const GATED_DELETE_MAX = 50_000;
const gatedDeletes = new Map<string, number>();
/** A delete of `sandboxId` this process committed for an org with the setting. */
export function noteGatedDelete(sandboxId: string, now = Date.now()): void {
  gatedDeletes.delete(sandboxId);
  gatedDeletes.set(sandboxId, now);
  while (gatedDeletes.size > GATED_DELETE_MAX) {
    const oldest = gatedDeletes.keys().next().value;
    if (oldest === undefined) break;
    gatedDeletes.delete(oldest);
  }
}
/** Whether the report of `sandboxId`'s delete holds a slot: once, for a delete noted here within its TTL. */
export function takeGatedDelete(sandboxId: string, now = Date.now()): boolean {
  const at = gatedDeletes.get(sandboxId);
  if (at === undefined) return false;
  gatedDeletes.delete(sandboxId);
  return now - at <= GATED_DELETE_TTL_MS;
}

/** Test seam. */
export function __resetDeletePoolShare(): void {
  gatedDeletes.clear();
  for (const k of ['delete', 'report'] as const) {
    for (const w of lines[k].waiting) if (w.timer) clearTimeout(w.timer);
    lines[k].held = 0; lines[k].waiting.length = 0;
    deletePoolShareStats[k].waited = 0; deletePoolShareStats[k].waitedMs = 0; deletePoolShareStats[k].timedOut = 0;
  }
}
