// The schedule runner (flags.sandbox_schedules): see sandboxSchedules.ts for what a schedule
// is. Imported only by the reconciler; its queries use the control pool like the rest of it.

import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { dbControl } from './db/client';
import { cfgBool, K } from './config';
import { nextCronRun, parseCron } from './cronExpr';
import { isOrgTombstoned } from './orgTombstone';
import { getOrgSuspension } from './orgSuspension';
import { isOverLimit } from './spendLimits';

const BATCH = 50;
const CONCURRENCY = 8;
const LAUNCH_LEASE_S = 300;
const CHECK_LEASE_S = 60;
// A run whose process the guest has not reported for this long past its own
// deadline is given up on (the sandbox was stopped and never started again,
// or the guest lost the record), so the schedule can run again.
const LOST_GRACE_MS = 10 * 60_000;

const rows = (r: unknown) => r as any[];

// ── the guest calls, through the public routes ─────────────────────────────

export type ProcStatus =
  | { kind: 'running' }
  | { kind: 'exited'; exitCode: number; timedOut: boolean; startedAt: number | null; exitedAt: number | null }
  | { kind: 'gone'; reason: string }
  | { kind: 'unreachable'; reason: string };

export type ScheduleCalls = {
  start(orgId: string, sandboxId: string, cmd: string[], timeoutMs: number): Promise<{ ok: true; handle: string } | { ok: false; reason: string }>;
  status(orgId: string, sandboxId: string, handle: string): Promise<ProcStatus>;
  stop(orgId: string, sandboxId: string): Promise<void>;
};

async function loopback(orgId: string, path: string, init: RequestInit): Promise<Response> {
  const { sandboxesRoute } = await import('./api/sandboxes');
  const app = new Hono<any>();
  // The schedule's org, as the org's owner: the routes scope every read to it.
  app.use('*', async (c, next) => { c.set('auth', { role: 'user', orgId, orgRole: 'owner', apiKeyId: null, userId: null }); await next(); });
  app.route('/', sandboxesRoute);
  return app.request(path, init);
}

const refusal = async (res: Response) => {
  const b: any = await res.json().catch(() => ({}));
  return `${res.status} ${b?.code ?? 'error'}: ${String(b?.error ?? b?.message ?? '').slice(0, 300)}`;
};

export const loopbackCalls: ScheduleCalls = {
  async start(orgId, sandboxId, cmd, timeoutMs) {
    const res = await loopback(orgId, `/${encodeURIComponent(sandboxId)}/processes?resume=true`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cmd, timeout_ms: timeoutMs }),
    });
    if (res.status !== 201 && res.status !== 200) return { ok: false, reason: await refusal(res) };
    const b: any = await res.json().catch(() => ({}));
    return typeof b?.handle === 'string' ? { ok: true, handle: b.handle } : { ok: false, reason: 'the process start answered without a handle' };
  },
  async status(orgId, sandboxId, handle) {
    const res = await loopback(orgId, `/${encodeURIComponent(sandboxId)}/processes/${encodeURIComponent(handle)}`, { method: 'GET' });
    if (res.status === 200) {
      const p: any = await res.json().catch(() => ({}));
      if (p?.running) return { kind: 'running' };
      return {
        kind: 'exited', exitCode: Number(p?.exit_code ?? -1), timedOut: p?.timed_out === true,
        startedAt: Number.isFinite(p?.started_at) ? p.started_at : null, exitedAt: Number.isFinite(p?.exited_at) ? p.exited_at : null,
      };
    }
    const reason = await refusal(res);
    return res.status === 404 ? { kind: 'gone', reason } : { kind: 'unreachable', reason };
  },
  async stop(orgId, sandboxId) {
    await loopback(orgId, `/${encodeURIComponent(sandboxId)}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  },
};

// ── the runner ─────────────────────────────────────────────────────────────

async function each<T>(items: T[], fn: (t: T) => Promise<void>): Promise<void> {
  let i = 0;
  const worker = async () => { while (i < items.length) { const t = items[i++]; await fn(t).catch((e) => console.warn(`[schedules] ${String(e?.message ?? e)}`)); } };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
}

/** Writes a run's outcome, if the row still owns that run. True when it did and no other run of the sandbox is going. */
async function settle(row: { id: string; sandbox_id: string }, handle: string, out: { status: string; exitCode?: number | null; durationMs?: number | null; error?: string | null }): Promise<boolean> {
  const r = rows(await dbControl.execute(sql`
    WITH done AS (
      UPDATE sandbox_schedules
         -- SET reads the old row: last_run_at is this run's own start.
         SET run_handle = NULL, run_started_at = NULL, lease_until = NULL,
             last_run_at = COALESCE(run_started_at, now()), last_status = ${out.status}, last_exit_code = ${out.exitCode ?? null},
             last_duration_ms = ${out.durationMs ?? null}, last_error = ${out.error ?? null}
       WHERE id = ${row.id} AND run_handle = ${handle}
      RETURNING id)
    SELECT (SELECT count(*) FROM done)::int AS settled,
           (SELECT count(*) FROM sandbox_schedules o
             WHERE o.sandbox_id = ${row.sandbox_id} AND o.id <> ${row.id} AND o.run_handle IS NOT NULL)::int AS others`));
  return r[0]?.settled === 1 && r[0]?.others === 0;
}

async function settleRunning(calls: ScheduleCalls, now: Date): Promise<number> {
  const claimed = rows(await dbControl.execute(sql`
    UPDATE sandbox_schedules SET lease_until = now() + make_interval(secs => ${CHECK_LEASE_S})
     WHERE id IN (
       SELECT id FROM sandbox_schedules
        WHERE run_handle IS NOT NULL AND (lease_until IS NULL OR lease_until < now())
        ORDER BY run_started_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
    RETURNING id, org_id, sandbox_id, run_handle, run_started_at, run_resumed, stop_after, timeout_s`));
  let settled = 0;
  await each(claimed, async (r) => {
    const startedMs = new Date(r.run_started_at).getTime();
    const overdue = now.getTime() > startedMs + r.timeout_s * 1000 + LOST_GRACE_MS;
    const release = () => dbControl.execute(sql`UPDATE sandbox_schedules SET lease_until = NULL WHERE id = ${r.id} AND run_handle = ${r.run_handle}`);
    if (r.run_handle === 'pending') {
      // The instance that claimed this run died before the process started (its lease ran out).
      if (await settle(r, 'pending', { status: 'error', error: 'the run was claimed but its process never started' }) && r.run_resumed && r.stop_after) {
        await calls.stop(r.org_id, r.sandbox_id);
      }
      settled++;
      return;
    }
    const s = await calls.status(r.org_id, r.sandbox_id, r.run_handle);
    let out: Parameters<typeof settle>[2] | null = null;
    if (s.kind === 'exited') {
      out = {
        status: s.timedOut ? 'timed_out' : s.exitCode === 0 ? 'ok' : 'failed', exitCode: s.exitCode,
        // started_at / exited_at are Unix seconds (procmgr.go), so this is whole seconds.
        durationMs: s.startedAt != null && s.exitedAt != null ? Math.max(0, (s.exitedAt - s.startedAt) * 1000) : null,
      };
    } else if (s.kind === 'gone') {
      out = { status: 'error', error: `the process is gone: ${s.reason}` };
    } else if (overdue) {
      out = { status: 'error', error: s.kind === 'running' ? 'the process outlived its deadline' : `the sandbox stopped answering for the run: ${s.reason}` };
    }
    if (!out) { await release(); return; }
    if (await settle(r, r.run_handle, out) && r.run_resumed && r.stop_after) await calls.stop(r.org_id, r.sandbox_id);
    settled++;
  });
  return settled;
}

async function startDue(calls: ScheduleCalls, now: Date): Promise<number> {
  const launches: { id: string; org_id: string; sandbox_id: string; cmd: string[]; timeout_s: number; stop_after: boolean; resumed: boolean }[] = [];
  await dbControl.transaction(async (tx: any) => {
    const due = rows(await tx.execute(sql`
      SELECT s.id, s.org_id, s.sandbox_id, s.cron, s.cmd, s.timeout_s, s.stop_after, s.run_handle, x.state AS sandbox_state
        FROM sandbox_schedules s JOIN sandboxes x ON x.id = s.sandbox_id AND x.deleted_at IS NULL
       WHERE s.enabled AND s.deleted_at IS NULL AND s.next_run_at <= now()
         AND (s.lease_until IS NULL OR s.lease_until < now())
       ORDER BY s.next_run_at LIMIT ${BATCH} FOR UPDATE OF s SKIP LOCKED`));
    for (const d of due) {
      let next: Date | null = null;
      try { next = nextCronRun(parseCron(d.cron), now); } catch { next = null; }
      if (!next) {
        await tx.execute(sql`UPDATE sandbox_schedules SET enabled = false, last_status = 'error', last_error = 'the cron expression no longer parses' WHERE id = ${d.id}`);
        continue;
      }
      if (d.run_handle != null) {
        // The previous run is still going: this minute is skipped, not queued.
        await tx.execute(sql`UPDATE sandbox_schedules SET next_run_at = ${next.toISOString()}::timestamptz WHERE id = ${d.id}`);
        continue;
      }
      if (await isOrgTombstoned(d.org_id)) {
        await tx.execute(sql`UPDATE sandbox_schedules SET enabled = false, last_status = 'error', last_error = 'organization has been deleted' WHERE id = ${d.id}`);
        continue;
      }
      if (await getOrgSuspension(d.org_id) || isOverLimit(d.org_id)) {
        await tx.execute(sql`UPDATE sandbox_schedules SET next_run_at = ${next.toISOString()}::timestamptz WHERE id = ${d.id}`);
        continue;
      }
      const resumed = d.sandbox_state !== 'running';
      await tx.execute(sql`
        UPDATE sandbox_schedules
           SET next_run_at = ${next.toISOString()}::timestamptz, run_handle = 'pending', run_started_at = now(),
               run_resumed = ${resumed}, lease_until = now() + make_interval(secs => ${LAUNCH_LEASE_S})
         WHERE id = ${d.id}`);
      launches.push({ id: d.id, org_id: d.org_id, sandbox_id: d.sandbox_id, cmd: d.cmd, timeout_s: d.timeout_s, stop_after: d.stop_after, resumed });
    }
  });
  await each(launches, async (l) => {
    const r = await calls.start(l.org_id, l.sandbox_id, l.cmd, l.timeout_s * 1000);
    if (r.ok) {
      await dbControl.execute(sql`UPDATE sandbox_schedules SET run_handle = ${r.handle}, lease_until = NULL WHERE id = ${l.id} AND run_handle = 'pending'`);
      return;
    }
    if (await settle(l, 'pending', { status: 'error', error: r.reason }) && l.resumed && l.stop_after) await calls.stop(l.org_id, l.sandbox_id);
  });
  return launches.length;
}

/** One runner pass: settle finished runs, then start the due ones. Does nothing while the flag is off. */
export async function runSandboxSchedules(calls: ScheduleCalls = loopbackCalls, now = new Date()): Promise<{ settled: number; started: number }> {
  if (!cfgBool(K.SANDBOX_SCHEDULES)) return { settled: 0, started: 0 };
  const settled = await settleRunning(calls, now);
  const started = await startDue(calls, now);
  return { settled, started };
}
