// A cell that cannot pair is on bucket acks, and nothing says so.
//
// Cross-VM peering is why this runtime exists. Two cells of one org on one host
// hold FLEET acks: a durable write is on a second machine's disk before it
// returns, ~4 ms, and it survives losing either microVM — measured, 200/200.
// A cell with no reachable peer falls back to BUCKET acks: every durable write
// pays the provider's ~90 ms commit and survives nothing but the bucket.
//
// That degradation is silent by construction. The sandbox is `running`, its
// health check passes (invm-agent answers the vsock ping regardless of what
// celld is doing), storage works, and requests are served. The only difference
// is a durability property that stopped holding, and the only trace is a WARN
// in a guest log nobody is reading — the RUNBOOK calls it "the quiet one".
//
// The control plane cannot see the ack tier. It CAN see the condition that
// forces it: an org with exactly ONE running cell on a host has nothing to pair
// with. peerGroups.ts already computes this and discards it — buildPeerGroups
// drops any group with fewer than two members, and those dropped groups are
// precisely the unpaired cells. This watches what that function throws away.
//
// Deliberately NOT an error. One cell is a legitimate thing to run, and a pair
// mid-provision is momentarily one. It is a warning that a durability property
// the tenant may believe they have is not currently holding, and the fix is
// theirs (run a second cell in the same org) rather than an operator's.
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { captureMessage } from './observability';

/**
 * How long a cell may sit unpaired before it is worth saying so.
 *
 * A pair does not come up together: the second sandbox is scheduled, boots,
 * and celld forms its ensemble — measured on dev at roughly a minute end to
 * end, and the ensemble itself re-forms across an epoch or two after that.
 * Ten minutes is far outside that and still inside "somebody would want to
 * know this shift".
 */
export const CELL_UNPAIRED_AFTER_MS = 10 * 60_000;

/** One alert per (host, org, Worker) per hour while it stays unpaired. */
export const CELL_UNPAIRED_SUPPRESSION_MS = 60 * 60_000;

const CHECK_INTERVAL_MS = 5 * 60_000;

/** `${hostId}:${orgId}:${worker}` -> when we last escalated. Cleared when it pairs. */
const escalated = new Map<string, number>();
let started = false;

export type UnpairedCellRow = {
  hostId: string;
  orgId: string;
  worker: string | null;
  sandboxId: string;
  startedAt: Date | null;
};

export const unpairedKey = (r: { hostId: string; orgId: string; worker?: string | null }) => `${r.hostId}:${r.orgId}:${r.worker ?? ''}`;

/**
 * Decide which unpaired cells to escalate for, and record it. Pure apart from
 * the module's suppression map, so the policy is testable without a database.
 *
 * Anything NOT in `unpaired` has paired (or gone away), so its suppression is
 * dropped here rather than expiring on a timer — an org that pairs, loses the
 * peer, and is alone again deserves the second alert rather than silence.
 */
export function escalateUnpairedCells(
  unpaired: ReadonlyArray<UnpairedCellRow>,
  now = Date.now(),
): UnpairedCellRow[] {
  const live = new Set(unpaired.map(unpairedKey));
  for (const k of [...escalated.keys()]) if (!live.has(k)) escalated.delete(k);

  const out: UnpairedCellRow[] = [];
  for (const row of unpaired) {
    const k = unpairedKey(row);
    const last = escalated.get(k);
    if (last !== undefined && now - last < CELL_UNPAIRED_SUPPRESSION_MS) continue;
    escalated.set(k, now);
    out.push(row);
  }
  return out;
}

export function __resetCellPairingWatchForTests(): void { escalated.clear(); }

/**
 * Workers with exactly one running cell on a host, running long enough that a
 * partner would have arrived.
 *
 * The predicate mirrors peerGroups.ts exactly — same runtime, same state, same
 * deleted_at, same (host, org, Worker) grouping — because the whole point is to report what
 * that query DROPS. If the two ever disagree, this reports on a population the
 * allowlist does not serve.
 */
export async function checkUnpairedCells(now = new Date()): Promise<UnpairedCellRow[]> {
  // `now` drives the SUPPRESSION clock below; the window itself is computed in
  // SQL so no JS Date is ever bound as a parameter.
  const rows = (await db.execute(sql`
    SELECT host_id, org_id, worker, min(id) AS sandbox_id, min(started_at) AS started_at
      FROM sandboxes
     WHERE deleted_at IS NULL
       AND state = 'running'
       AND runtime = 'cell'
       AND host_id IS NOT NULL
       AND org_id IS NOT NULL
       AND started_at IS NOT NULL
       AND started_at < NOW() - (${CELL_UNPAIRED_AFTER_MS / 1000} || ' seconds')::INTERVAL
     GROUP BY host_id, org_id, worker
    HAVING count(*) = 1
     LIMIT 200
  `)) as any[];

  const unpaired: UnpairedCellRow[] = rows.map((r) => ({
    hostId: r.host_id as string,
    orgId: r.org_id as string,
    worker: (r.worker ?? null) as string | null,
    sandboxId: r.sandbox_id as string,
    startedAt: r.started_at ? new Date(r.started_at) : null,
  }));

  for (const row of escalateUnpairedCells(unpaired, now.getTime())) {
    captureMessage(
      `cell ${row.sandboxId} has no peer on host ${row.hostId} — durable writes are on BUCKET acks ` +
      `(~90 ms, surviving only the bucket) instead of fleet acks (~4 ms, surviving a lost microVM). ` +
      `A second cell of ${row.worker ? `Worker ${row.worker}` : `org ${row.orgId}'s root fleet`} restores it (it is placed on this host).`,
      'warning',
    );
  }
  return unpaired;
}

export function startCellPairingWatch(isLeader: () => boolean): void {
  if (started) return;
  started = true;
  const tick = () => {
    if (!isLeader()) {
      // A follower keeps no suppression state, so a promotion starts from a
      // clean slate rather than inheriting a stale silence.
      escalated.clear();
      return;
    }
    checkUnpairedCells().catch((e) => {
      // Never take the control plane down, and never be silent: "no pairing
      // alerts" must not be indistinguishable from "the checker has thrown for
      // a week".
      console.warn('[cell-pairing-watch] check failed:', e);
    });
  };
  setInterval(tick, CHECK_INTERVAL_MS).unref?.();
}
