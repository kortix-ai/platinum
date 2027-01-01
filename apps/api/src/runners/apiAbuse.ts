// Runners: the guard's pass over API runner VMs (apiRunners.ts: sandboxes
// with metadata runner=api, which have no runner_vms row). The same checks
// abuse.ts makes on a GitHub runner VM, run from its guardPass:
//
//   job time  an API runner VM that has lived past its org's job time limit
//             (config.ts runnerJobLimitMs, 6 h by default) is deleted. A
//             paying org's VM created with a longer ttl_seconds is held to
//             that instead (plus a grace for the TTL sweep, which deletes it
//             first); a restricted org's never outlives the job limit.
//   mining    its heartbeat's CPU, memory and disk sampled into the same
//             detector (detector.ts); a flag is answered as abuseResponse.ts
//             respond answers one (a restricted org's VM deleted and the org
//             suspended; a paying org's left for an operator).
//
// A suspended org's API runner VMs are deleted by abuseResponse.ts
// stopSuspendedOrgs, and mining-pool egress by its onEgressSample.

import { sql } from '../db/client';
import { runnerJobLimitMs } from '../config';
import { evaluateCpu, prune, type Point } from './detector';
import { flagOnce, respond, restrictedOrg } from './abuseResponse';
import { apiAbuseVm, deleteApiRunner } from './apiRunners';

const MIB = 1024 * 1024;
/** How long past its own TTL a paying org's VM is left to the TTL sweep before the guard deletes it. */
export const TTL_GRACE_MS = 5 * 60_000;

type Row = {
  id: string; org_id: string; state: string; cpu: number | null; created_at: string | Date; expires_at: string | Date | null;
  cpu_pct: string | null; res_at: string | null; mem_bytes: string | null; disk_total: string | null; disk_avail: string | null;
};

const history = new Map<string, Point[]>();
/** Tests: forget every sample. */
export const resetApiGuard = () => history.clear();

const numOrNull = (v: unknown) => (v == null || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);

/** The longest this API runner VM may live, in ms from its create. */
export function apiRunnerLifetimeMs(orgId: string, createdAt: number, expiresAt: number | null): number {
  const limit = runnerJobLimitMs(orgId);
  if (expiresAt === null || restrictedOrg(orgId)) return limit;
  return Math.max(limit, expiresAt - createdAt + TTL_GRACE_MS);
}

/**
 * Every live API runner VM, with its last heartbeat's samples. The WHERE is
 * sandboxes_live_api_runner_idx's predicate, with the runner key and value as
 * SQL literals, so only those rows are read. Prod 2026-12-07: the statement
 * with metadata->>$1 = $2, and expires_at read through to_jsonb of the whole
 * row (which detoasts every column), fetched all ~80k live rows and their
 * TOASTed metadata, 29 s every 30 s. Exported with its client as an argument
 * so the tests plan this exact statement.
 */
export const liveApiRunnerRows = (q: typeof sql) => q<Row[]>`
    SELECT s.id, s.org_id, s.state, s.cpu, s.created_at, s.expires_at,
           s.metadata->'res'->>'cpuPct' AS cpu_pct, s.metadata->'res'->>'at' AS res_at,
           s.metadata->'res'->>'memCurrentBytes' AS mem_bytes,
           s.metadata->'vmDisk'->>'totalBytes' AS disk_total, s.metadata->'vmDisk'->>'availBytes' AS disk_avail
      FROM sandboxes s
     WHERE s.deleted_at IS NULL AND s.state NOT IN ('deleted', 'failed-start') AND (s.metadata->>'runner') = 'api'
       AND NOT EXISTS (SELECT 1 FROM runner_vms v WHERE v.sandbox_id = s.id)`;

/** One pass over every live API runner VM. Returns the sandboxes it deleted and flagged. */
export async function apiGuardPass(now = Date.now()): Promise<{ stopped: string[]; flagged: string[] }> {
  const rows = await liveApiRunnerRows(sql);

  const stopped: string[] = [], flagged: string[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    seen.add(r.id);
    const vm = apiAbuseVm(r.id, r.org_id, r.cpu);
    const created = new Date(r.created_at).getTime();
    const expires = r.expires_at == null ? NaN : new Date(r.expires_at).getTime();
    const lifetime = apiRunnerLifetimeMs(r.org_id, created, Number.isFinite(expires) ? expires : null);
    if (now - created > lifetime) {
      const why = `exceeded the job time limit (${Math.round(lifetime / 60_000)} min)`;
      await flagOnce(vm, 'job_time', `${why}: ran ${Math.round((now - created) / 60_000)} min`);
      if (await deleteApiRunner(r.org_id, r.id, why)) stopped.push(r.id);
      history.delete(r.id);
      continue;
    }
    if (r.state !== 'running') continue;
    const cpu = numOrNull(r.cpu_pct), t = r.res_at ? Date.parse(r.res_at) : NaN;
    if (cpu === null || !Number.isFinite(t)) continue;
    const pts = history.get(r.id) ?? [];
    if (pts.length && pts[pts.length - 1]!.t >= t) continue;   // the same heartbeat as last time
    const mem = numOrNull(r.mem_bytes), total = numOrNull(r.disk_total), avail = numOrNull(r.disk_avail);
    pts.push({ t, cpu, memMb: mem === null ? null : mem / MIB, diskMb: total === null || avail === null ? null : (total - avail) / MIB });
    const kept = prune(pts);
    history.set(r.id, kept);
    const v = evaluateCpu(kept);
    if (v.mining && await flagOnce(vm, 'cpu', v.why)) {
      flagged.push(r.id);
      console.warn(`[runners] abuse flag: api runner ${r.id} (${r.org_id}) looks like mining: ${v.why}`);
      if (await respond(vm, 'cpu', v.why) === 'stopped') { stopped.push(r.id); history.delete(r.id); }
    }
  }
  for (const id of history.keys()) if (!seen.has(id)) history.delete(id);
  return { stopped, flagged };
}
