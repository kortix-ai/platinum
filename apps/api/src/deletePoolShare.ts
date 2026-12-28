// AN ORG'S DELETES TAKE AT MOST HALF OF THE REQUEST POOL (flags.delete_pool_share, per org).
//
// The board's burst creates 100 sandboxes, runs a command in each as it comes up, and deletes it. On a control plane
// that serves the creates and hears their hosts (us-east's NYC node), the deletes of the creates answered first meet
// the reports of the ones still coming up, on one request pool: each delete is a nine-statement transaction holding a
// connection, and a report's one-trip transaction (api/hosts.ts completeRunningInOneTrip) waits for one behind them.
// scripts/cp-burst.ts (one process, 7 ms to the database, request pool 16, each answered create deleted at once), by
// caller: a report's transaction waited p50 26-32 ms, p90 51-52 ms for a connection, three times its own 10 ms, and
// when it asked, 9.5 of the 16 connections were running a delete.
//
// So an org with the setting holds at most half of this process's request pool (requestPoolMax) with its deletes'
// transactions at once; the next one of its deletes waits here, in order, for one of them to end, never in the pool's
// own queue ahead of a report. Nothing is reserved and nothing is added: no new connection, no change to the pool's
// size; the other half stays free for whatever asks first (the reports, the creates' gates and spawn transactions,
// other orgs). An org without the setting is not counted and never waits here.
import { requestPoolMax } from './db/poolSize';

/** At most this many of one process's deletes (of orgs with the setting) hold a request connection at once. */
export function deletePoolShareCap(): number {
  return Math.max(1, Math.floor(requestPoolMax() / 2));
}

let held = 0;
const waiting: Array<() => void> = [];
/** For /metrics and tests: deletes holding a slot, waiting for one, and how many waited at all and for how long. */
export const deletePoolShareStats = { waited: 0, waitedMs: 0 };
export const deletePoolShareNow = () => ({ held, waiting: waiting.length, cap: deletePoolShareCap() });

/** A slot for one delete's transaction: resolves with its release once fewer than the cap hold one. */
export async function acquireDeleteSlot(): Promise<() => void> {
  if (held >= deletePoolShareCap() || waiting.length) {
    const t0 = performance.now();
    await new Promise<void>((resolve) => waiting.push(resolve));
    deletePoolShareStats.waited++;
    deletePoolShareStats.waitedMs += performance.now() - t0;
  } else held++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = waiting.shift();
    if (next) next();      // the slot goes straight to the next delete in line
    else held--;
  };
}

/** Test seam. */
export function __resetDeletePoolShare(): void { held = 0; waiting.length = 0; deletePoolShareStats.waited = 0; deletePoolShareStats.waitedMs = 0; }
