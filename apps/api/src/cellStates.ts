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
    // Its keys are the host's, but a string VALUE is what the guest's celld said
    // (deployment.version): cut to 200, never refused, or one cell blanked the
    // report of every cell on its host, every tick (2026-11-18 review).
    state: z.record(z.string().max(40), z.union([z.string().transform((v) => v.slice(0, 200)), z.number(), z.boolean()])).optional(),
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
const CELL_STATE_STALE_S = 120;

type Cell = {
  id: string; orgId: string; orgName: string | null; worker: string | null; state: string; hostId: string | null;
  internalIp: string | null; ramMb: number; cpu: number; createdAt: string; errorMessage: string | null;
  ok: boolean | null; error: string | null; celld: Record<string, any> | null; ageS: number | null;
};

// Every cell that is not deleted, in any state: sandboxes_cells_idx covers
// exactly this set (and, with an org, its leading column).
const cellRows = async (only?: { orgId: string; worker: string }) => (await db.execute(sql`
  SELECT s.id, s.org_id AS "orgId", o.name AS "orgName", s.worker, s.state, s.host_id AS "hostId",
         s.internal_ip AS "internalIp", s.ram_mb AS "ramMb", s.cpu, s.created_at AS "createdAt",
         s.error_message AS "errorMessage", c.ok, c.error, c.state AS celld,
         extract(epoch from now() - c.reported_at)::int AS "ageS"
    FROM sandboxes s
    LEFT JOIN cell_states c ON c.sandbox_id = s.id
    LEFT JOIN bauth_organization o ON o.id = s.org_id
   WHERE s.runtime = 'cell' AND s.deleted_at IS NULL
     ${only ? sql`AND s.org_id = ${only.orgId} AND s.worker IS NOT DISTINCT FROM ${only.worker || null}` : sql``}
   ORDER BY s.created_at`)) as unknown as Cell[];

const byWorker = (rows: Cell[]) => {
  const m = new Map<string, Cell[]>();
  for (const r of rows) {
    const k = `${r.orgId}/${r.worker ?? ''}`;
    m.set(k, [...(m.get(k) ?? []), r]);
  }
  return [...m.values()].map(summarizeWorker);
};

/**
 * Every Worker with a cell, worst first, one page at a time, plus fleet-wide
 * totals. q matches the Worker, org id or org name; flag is "flagged" (any)
 * or one flag's text.
 */
export async function listWorkers(p: { q?: string; flag?: string; limit?: number; offset?: number } = {}) {
  const all = byWorker(await cellRows()).sort((a, b) => b.flags.length - a.flags.length || b.running - a.running || b.cells - a.cells);
  const q = p.q?.trim().toLowerCase();
  const rows = all.filter((w) => (!q || [w.worker, w.orgId, w.orgName].some((v) => v?.toLowerCase().includes(q)))
    && (!p.flag || (p.flag === 'flagged' ? w.flags.length > 0 : w.flags.includes(p.flag))));
  const limit = Math.min(Math.max(p.limit ?? 50, 1), 500), offset = Math.max(p.offset ?? 0, 0);
  const total = (k: 'owned' | 'residents' | 'websockets') => all.reduce((s, w) => s + w[k], 0);
  const states: Record<string, number> = {};
  for (const w of all) for (const [s, n] of Object.entries(w.states)) states[s] = (states[s] ?? 0) + n;
  return {
    rows: rows.slice(offset, offset + limit), total: rows.length, total_exact: true, has_more: offset + limit < rows.length,
    totals: { workers: all.length, flagged: all.filter((w) => w.flags.length).length, cells: states,
              owned: total('owned'), residents: total('residents'), websockets: total('websockets') },
  };
}

/** One Worker: its summary, every cell, its versions, and its cells' latest host events. */
export async function workerDetail(orgId: string, worker: string) {
  const { workerVersions } = await import('./api/workers');
  const cells = await cellRows({ orgId, worker });
  if (!cells.length) return null;
  const ids = JSON.stringify(cells.map((c) => c.id));
  const [versions, events] = await Promise.all([
    worker ? workerVersions(orgId, worker).catch((e) => ({ error: String(e?.message ?? e) })) : null,
    db.execute(sql`
      SELECT ts, sandbox_id AS "sandboxId", host_id AS "hostId", kind, severity, message FROM host_events
       WHERE sandbox_id IN (SELECT jsonb_array_elements_text(${ids}::jsonb))
       ORDER BY ts DESC LIMIT 30`),
  ]);
  return { worker: summarizeWorker(cells), cells, versions, events };
}

function summarizeWorker(cells: Cell[]) {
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
  if (cells.some((c) => c.state === 'failed-start')) flags.push('cells failed to start');
  const states: Record<string, number> = {};
  for (const c of cells) states[c.state] = (states[c.state] ?? 0) + 1;
  return {
    orgId: cells[0].orgId, orgName: cells[0].orgName, worker: cells[0].worker,
    cells: cells.length, running: running.length, states, hosts, versions,
    owned: sum('owned'), ownedMin: owned.length ? Math.min(...owned) : null, ownedMax: owned.length ? Math.max(...owned) : null,
    residents: sum('residents'), websockets: sum('websockets'), shed: sum('shed'),
    handedOff: sum('handedOff'), rebalanced: sum('rebalanced'), failures: sum('handoffFailed') + sum('rebalanceFailed'),
    rssMaxPct: rssPct.length ? Math.round(Math.max(...rssPct)) : null,
    oldestReportS: running.length ? Math.max(...running.map((c) => c.ageS ?? Infinity)) : null,
    flags,
  };
}
