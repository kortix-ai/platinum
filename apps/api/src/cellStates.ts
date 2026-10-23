// What each Worker's cells say about themselves, for the admin Workers view.
//
// celld keeps its own account of a node: the objects it owns and holds in
// memory, the deployment it serves, the handoffs and rebalances it made, its
// memory pressure. It serves that on the guest's internal listener, which only
// the host can reach, so the host reads it for every cell it runs
// (host-agent cellstate.go) and posts a summary to POST
// /internal/hosts/:id/cell-state. GET /internal/admin/workers.json joins those
// with the sandbox rows and names, per Worker, what needs an operator.
import { z } from 'zod';
import { sql } from 'drizzle-orm';
import { db } from './db/client';

export const CellStateBody = z.object({
  cells: z.array(z.object({
    id: z.string().min(1).max(64),
    ok: z.boolean(),
    error: z.string().optional(),
    // The host's summary: flat scalars only (cellstate.go summarizeCelldState).
    state: z.record(z.string().max(40), z.union([z.string().max(200), z.number(), z.boolean()])).optional(),
  })).max(5000),
});

/**
 * Replace this host's rows with its report. A row is kept only for a cell the
 * control plane places on this host, so a host cannot write another host's
 * cells; a cell it no longer reports loses its row.
 */
export async function ingestCellStates(hostId: string, cells: z.infer<typeof CellStateBody>['cells']): Promise<void> {
  const rows = JSON.stringify(cells.map((c) => ({ id: c.id, ok: c.ok, error: c.error?.slice(0, 300) ?? null, state: c.state ?? null })));
  await db.transaction(async (tx) => {
    await tx.execute(sql`
      DELETE FROM cell_states c WHERE c.host_id = ${hostId}
         AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(${rows}::jsonb) AS r(id text) WHERE r.id = c.sandbox_id)`);
    await tx.execute(sql`
      INSERT INTO cell_states (sandbox_id, host_id, ok, error, state, reported_at)
      SELECT r.id, ${hostId}, r.ok, r.error, r.state, now()
        FROM jsonb_to_recordset(${rows}::jsonb) AS r(id text, ok boolean, error text, state jsonb)
        JOIN sandboxes s ON s.id = r.id AND s.host_id = ${hostId} AND s.runtime = 'cell' AND s.deleted_at IS NULL
      ON CONFLICT (sandbox_id) DO UPDATE SET host_id = excluded.host_id, ok = excluded.ok,
        error = excluded.error, state = excluded.state, reported_at = excluded.reported_at`);
  });
}

/** Older than this, a running cell's report is stale: the host reads every 30 s. */
export const CELL_STATE_STALE_S = 120;

type Cell = {
  id: string; orgId: string; orgName: string | null; worker: string | null; state: string; hostId: string | null;
  internalIp: string | null; ramMb: number; ok: boolean | null; error: string | null; celld: Record<string, any> | null; ageS: number | null;
};

/**
 * One row per Worker with a running cell, worst first. With org and worker,
 * that Worker's every cell too, whatever its state.
 */
export async function listWorkers(only?: { orgId: string; worker: string }) {
  const rows = (await db.execute(sql`
    SELECT s.id, s.org_id AS "orgId", o.name AS "orgName", s.worker, s.state, s.host_id AS "hostId",
           s.internal_ip AS "internalIp", s.ram_mb AS "ramMb", c.ok, c.error, c.state AS celld,
           extract(epoch from now() - c.reported_at)::int AS "ageS"
      FROM sandboxes s
      LEFT JOIN cell_states c ON c.sandbox_id = s.id
      LEFT JOIN bauth_organization o ON o.id = s.org_id
     WHERE s.deleted_at IS NULL AND s.runtime = 'cell'
       ${only
         ? sql`AND s.org_id = ${only.orgId} AND s.worker IS NOT DISTINCT FROM ${only.worker || null}`
         // The partial index sbx_cell_peers_idx covers exactly this set.
         : sql`AND s.state = 'running'`}
     ORDER BY s.created_at`)) as unknown as Cell[];
  const byWorker = new Map<string, Cell[]>();
  for (const r of rows) {
    const k = `${r.orgId}/${r.worker ?? ''}`;
    byWorker.set(k, [...(byWorker.get(k) ?? []), r]);
  }
  const workers = [...byWorker.values()].map(summarizeWorker).sort((a, b) => b.flags.length - a.flags.length || b.cells - a.cells);
  return only ? { workers, cells: rows } : { workers };
}

export function summarizeWorker(cells: Cell[]) {
  const running = cells.filter((c) => c.state === 'running');
  const read = running.filter((c) => c.ok && c.celld);
  const n = (c: Cell, k: string) => Number(c.celld?.[k] ?? 0);
  const owned = read.map((c) => n(c, 'owned'));
  const hosts = [...new Set(running.map((c) => c.hostId).filter(Boolean))];
  const versions = [...new Set(read.map((c) => String(c.celld!.version ?? '')).filter(Boolean))];
  const rssPct = read.map((c) => (100 * n(c, 'rssBytes')) / (Math.max(1, c.ramMb) * 2 ** 20));
  const sum = (k: string) => read.reduce((s, c) => s + n(c, k), 0);
  const flags: string[] = [];
  if (hosts.length > 1) flags.push('split across hosts');
  // Never reported (ageS null) counts as stale.
  if (running.some((c) => (c.ageS ?? Infinity) > CELL_STATE_STALE_S)) flags.push('stale report');
  if (running.some((c) => c.ok === false)) flags.push('celld unreachable');
  if (versions.length > 1 || read.some((c) => n(c, 'draining') > 0)) flags.push('version skew');
  if (owned.length > 1 && Math.max(...owned) >= 2 * Math.min(...owned) + 10) flags.push('unbalanced');
  if (read.some((c) => c.celld!.pressured === true) || rssPct.some((p) => p > 85)) flags.push('memory pressure');
  if (sum('handoffFailed') + sum('rebalanceFailed') > 0) flags.push('failed handoffs');
  if (sum('waiting') > 0) flags.push('objects waiting');
  return {
    orgId: cells[0].orgId, orgName: cells[0].orgName, worker: cells[0].worker,
    cells: cells.length, running: running.length, hosts, versions,
    owned: sum('owned'), ownedMin: owned.length ? Math.min(...owned) : null, ownedMax: owned.length ? Math.max(...owned) : null,
    residents: sum('residents'), websockets: sum('websockets'), shed: sum('shed'),
    handedOff: sum('handedOff'), rebalanced: sum('rebalanced'), failures: sum('handoffFailed') + sum('rebalanceFailed'),
    rssMaxPct: rssPct.length ? Math.round(Math.max(...rssPct)) : null,
    oldestReportS: running.length ? Math.max(...running.map((c) => c.ageS ?? Infinity)) : null,
    flags,
  };
}
