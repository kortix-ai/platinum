// Cron schedules of one sandbox (flags.sandbox_schedules, docs/sandboxes.md#schedules).
//
// At each due minute the runner starts the sandbox if it is stopped, runs the
// schedule's command as a managed process with the schedule's deadline, and,
// once that process exits, stops the sandbox again if the run was what started
// it. Nothing is held open while the command runs: the process handle is kept
// on the row and a later pass reads its exit, so a run survives a control-plane
// restart and can last up to 24 hours (the managed-process ceiling).
//
// Every guest call goes through the public sandbox routes in-process
// (POST /:id/processes?resume=true, GET /:id/processes/:handle, POST /:id/stop)
// under the schedule's own org, so a scheduled run passes exactly the gates a
// caller's would: credits, the org pool, max_cost_usd, capacity.
//
// Two control-plane instances share the table: rows are claimed with
// FOR UPDATE SKIP LOCKED and held by lease_until while one instance calls the
// guest, and every write after a call names the handle it saw, so a run is
// started once and settled once.

import { ulid } from 'ulid';
import { sql } from 'drizzle-orm';
// The route-side half: create, list, delete and the public shape, on the request pool.
// The runner (sandboxScheduleRunner.ts) is its own module, imported only by the
// reconciler, so that a test mocking ./db/client for the routes never loads it.
import { db } from './db/client';

export const SCHEDULES_PER_SANDBOX = 10;

export type ScheduleRow = {
  id: string; org_id: string; sandbox_id: string; cron: string; cmd: string[];
  timeout_s: number; stop_after: boolean; enabled: boolean; next_run_at: string | Date;
  run_handle: string | null; run_started_at: string | Date | null; run_resumed: boolean;
  last_run_at: string | Date | null; last_status: string | null; last_exit_code: number | null;
  last_duration_ms: number | null; last_error: string | null; created_at: string | Date;
};

const iso = (v: string | Date | null) => (v == null ? null : new Date(v).toISOString());

export function publicSchedule(r: ScheduleRow) {
  return {
    id: r.id,
    sandbox_id: r.sandbox_id,
    cron: r.cron,
    cmd: r.cmd,
    timeout_s: r.timeout_s,
    stop_after: r.stop_after,
    next_run_at: iso(r.next_run_at),
    running: r.run_handle != null,
    last_run: r.last_run_at == null ? null : {
      at: iso(r.last_run_at),
      status: r.last_status,
      exit_code: r.last_exit_code,
      duration_ms: r.last_duration_ms,
      error: r.last_error,
    },
    created_at: iso(r.created_at),
  };
}

const rows = (r: unknown) => r as any[];

/** Inserts a schedule unless the sandbox already has SCHEDULES_PER_SANDBOX; null when it has. */
export async function createSchedule(a: {
  orgId: string; sandboxId: string; cron: string; cmd: string[]; timeoutS: number; stopAfter: boolean;
  nextRunAt: Date; createdBy: string | null;
}): Promise<ScheduleRow | null> {
  const id = `sch_${ulid()}`;
  const r = rows(await db.execute(sql`
    INSERT INTO sandbox_schedules (id, org_id, sandbox_id, cron, cmd, timeout_s, stop_after, next_run_at, created_by)
    SELECT ${id}, ${a.orgId}, ${a.sandboxId}, ${a.cron}, ${JSON.stringify(a.cmd)}::jsonb, ${a.timeoutS}, ${a.stopAfter},
           ${a.nextRunAt.toISOString()}::timestamptz, ${a.createdBy}
     WHERE (SELECT count(*) FROM sandbox_schedules WHERE sandbox_id = ${a.sandboxId} AND deleted_at IS NULL) < ${SCHEDULES_PER_SANDBOX}
    RETURNING *`));
  return r[0] ?? null;
}

export async function listSchedules(sandboxId: string): Promise<ScheduleRow[]> {
  return rows(await db.execute(sql`
    SELECT * FROM sandbox_schedules WHERE sandbox_id = ${sandboxId} AND deleted_at IS NULL ORDER BY created_at, id`));
}

/** Soft-deletes one schedule of the sandbox; false if there is none. A run in progress keeps running and is still
 *  settled, so stop_after still stops the sandbox it started. */
export async function deleteSchedule(sandboxId: string, scheduleId: string): Promise<boolean> {
  const r = rows(await db.execute(sql`
    -- DESTROY(user-delete-schedule): the owner ends one schedule; the sandbox is untouched.
    UPDATE sandbox_schedules SET deleted_at = now(), enabled = false
     WHERE id = ${scheduleId} AND sandbox_id = ${sandboxId} AND deleted_at IS NULL RETURNING id`));
  return r.length > 0;
}
