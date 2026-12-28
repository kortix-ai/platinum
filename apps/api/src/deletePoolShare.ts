// THE DELETES OF ORGS WITH THE SETTING TAKE AT MOST HALF OF THE REQUEST POOL (flags.delete_pool_share, per org).
//
// The board's burst creates 100 sandboxes, runs a command in each as it comes up, and deletes it. On a control plane
// that serves the creates and hears their hosts (us-east's NYC node), the deletes of the creates answered first meet
// the reports of the ones still coming up, on one request pool: each delete is a transaction of several statements
// holding a connection, and a report's one-trip transaction (api/hosts.ts completeRunningInOneTrip) waits for one
// behind them.
//
// So the deletes of the orgs with the setting, together, hold at most half of this process's request pool
// (requestPoolMax) with their transactions at once; the next one waits here, in order, for one of them to end, never
// in the pool's own queue ahead of a report. Nothing is reserved and nothing is added: no new connection, no change to
// the pool's size; the other half stays free for whatever asks first (the reports, the creates' gates and spawn
// transactions, other orgs). An org without the setting is not counted and never waits here, and neither is a delete
// sent from outside a request (the TTL sweep, pool retirement): those run on the background lane, not this pool.
//
// A delete that waits here longer than the request pool's own connect deadline (db/client.ts connect_timeout, 5 s)
// fails as a stalled pool does (53300, a 503 with Retry-After): a stall must not hold a line of deletes with no answer.
import { requestScope } from './db/backgroundStatements';
import { PoolStalledError } from './db/acquireDeadline';
import { requestPoolMax } from './db/poolSize';

/** At most this many deletes (of orgs with the setting) hold a request connection at once in this process. */
export function deletePoolShareCap(): number {
  return Math.max(1, Math.floor(requestPoolMax() / 2));
}
/** How long a delete waits here at most: the request pool's connect deadline. */
export const DELETE_SLOT_WAIT_MS = 5_000;

type Waiter = { resolve: () => void; timer: ReturnType<typeof setTimeout> | null };
let held = 0;
const waiting: Waiter[] = [];
/** For /metrics and tests: deletes that waited for a slot, the milliseconds they waited in all, and those that gave up. */
export const deletePoolShareStats = { waited: 0, waitedMs: 0, timedOut: 0 };
export const deletePoolShareNow = () => ({ held, waiting: waiting.length, cap: deletePoolShareCap() });

/**
 * A slot for one delete's transaction: resolves with its release once fewer than the cap hold one (at once when this
 * is not a request's delete). Rejects with a PoolStalledError after DELETE_SLOT_WAIT_MS in line.
 */
export async function acquireDeleteSlot(): Promise<() => void> {
  if (requestScope.getStore() !== true) return () => {};
  if (held >= deletePoolShareCap() || waiting.length) {
    const t0 = performance.now();
    await new Promise<void>((resolve, reject) => {
      const w: Waiter = { resolve, timer: null };
      w.timer = setTimeout(() => {
        const i = waiting.indexOf(w);
        if (i < 0) return;                    // handed a slot meanwhile
        waiting.splice(i, 1);
        deletePoolShareStats.timedOut++;
        reject(new PoolStalledError(DELETE_SLOT_WAIT_MS));
      }, DELETE_SLOT_WAIT_MS);
      (w.timer as any).unref?.();
      waiting.push(w);
    });
    deletePoolShareStats.waited++;
    deletePoolShareStats.waitedMs += performance.now() - t0;
  } else held++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = waiting.shift();
    if (next) { if (next.timer) clearTimeout(next.timer); next.resolve(); }   // the slot goes straight to the next in line
    else held--;
  };
}

/** Run `fn` holding a slot when `gated` (the slot given back when it settles), else as it is. */
export async function withDeleteSlot<T>(gated: boolean, fn: () => Promise<T>): Promise<T> {
  if (!gated) return fn();
  const release = await acquireDeleteSlot();
  try { return await fn(); } finally { release(); }
}

// THE HOST'S REPORT OF THOSE DELETES. A host reports each delete it ran (POST /internal/hosts/:id/commands/complete),
// and that report gives the sandbox's room back to its host: an UPDATE of the host's row, one at a time per host, inside
// its transaction. Prod us-east 2026-12-28, the board's c100 through NYC: of NYC's request connections busy during the
// burst, 37% were such reports waiting for their host's row (pg_stat_activity every 25 ms, runs/np1.activity.jsonl),
// 27% the deletes' own transactions. So a delete this process sent for an org with the setting is noted here, and its
// report, when it reaches this process, holds one of the same slots with its transaction. A hint, never an authority:
// a report with no note (another process sent it, or it is a duplicate) takes no slot.
const GATED_DELETE_TTL_MS = 10 * 60_000;
const GATED_DELETE_MAX = 50_000;
const gatedDeletes = new Map<string, number>();
/** A delete of `sandboxId` this process sent for an org with the setting. */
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
  for (const w of waiting) if (w.timer) clearTimeout(w.timer);
  held = 0; waiting.length = 0;
  deletePoolShareStats.waited = 0; deletePoolShareStats.waitedMs = 0; deletePoolShareStats.timedOut = 0;
}
