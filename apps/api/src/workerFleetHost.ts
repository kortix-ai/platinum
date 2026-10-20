// A Worker's live cells share one host.
//
// celld sends every call on a Durable Object, KV namespace, D1 database, queue
// or workflow to the node that owns it, at the address that node advertises:
// its guest IP. Peering (peerGroups.ts) opens guest-to-guest paths on ONE
// host's bridge, and guest addresses are unique only per host, so a cell placed
// on a second host is a partition — every call whose owner sits on the first
// host fails "owner unreachable" (dev, 2026-10-20: verify/workers-parity/
// fleet.sh's third cell landed on another host and failed every KV, D1 and DO
// check). So the first cell of a Worker is placed freely and every later one
// where the others run; a full host refuses the create rather than split it.
import { sql } from 'drizzle-orm';
import { hosts, sandboxes } from './db/schema';
import { hostRunnerKindGate, ramAllocRatio } from './scheduler';

/** States in which a cell's celld runs, or is about to. A stopped cell holds no lease. */
const LIVE = ['provisioning', 'starting', 'running', 'resuming', 'restoring', 'migrating'];

/** The host the Worker's live cells run on (the one most of them do, if a split predates this), or null. */
export async function workerFleetHost(dbOrTx: any, orgId: string, worker: string, exceptSandboxId: string | null = null): Promise<string | null> {
  const rows = (await dbOrTx.execute(sql`
    SELECT host_id, count(*) AS n FROM ${sandboxes}
     WHERE org_id = ${orgId} AND worker = ${worker} AND runtime = 'cell'
       AND deleted_at IS NULL AND host_id IS NOT NULL
       AND state IN (${sql.join(LIVE.map((s) => sql`${s}`), sql`, `)})
       ${exceptSandboxId ? sql`AND id <> ${exceptSandboxId}` : sql``}
     GROUP BY host_id ORDER BY n DESC, host_id LIMIT 1
  `)) as any[];
  return (rows[0]?.host_id as string | undefined) ?? null;
}

/**
 * Where a Worker's FIRST cell should go: the live cell host with the most
 * allocatable RAM left, since every later cell joins it. Passed as a placement
 * preference, which outranks queue depth and the lottery but not eligibility —
 * a host the scheduler refuses is skipped as before. Null when there is none.
 */
export async function roomiestCellHost(dbOrTx: any): Promise<string | null> {
  const rows = (await dbOrTx.execute(sql`
    SELECT id FROM ${hosts}
     WHERE state = 'ready' AND extract(epoch from now() - last_heartbeat) < 60
       AND ${hostRunnerKindGate('cell')}
     ORDER BY ram_total_mb * ${ramAllocRatio()}::float8 - ram_allocated_mb DESC, id
     LIMIT 1
  `)) as any[];
  return (rows[0]?.id as string | undefined) ?? null;
}
