// Runners: a debug shell into a live runner VM. A runner VM is an ordinary
// sandbox of the org, so the shell is the sandbox terminal
// (/v1/sandboxes/:id/terminal, server.ts) with every rule that route has:
// who may open one (sessions and keys with sandboxes:write, never a host
// credential, a sandbox-scoped key only on its own sandbox), the org check,
// and the per-sandbox cap. This module only answers which sandbox a runner VM
// is and whether a shell can open on it now (for an org owner or admin only:
// a VM running a job holds its tokens and secrets), and keeps a VM after a
// failed job when the repository asks for it (a debug hold).
//
// A hold: when a job fails (conclusion failure or timed_out) on a repository
// with debug_hold_minutes > 0, the controller keeps its VM until the job's
// end plus that many minutes (runner_vms.hold_until, held_at) instead of
// reaping it at once. Releasing it sets hold_until to now; the next pass
// reaps it.

import { and, eq, gt, inArray } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import type { AuthCtx } from '../auth';
import { terminalScopeAllowed } from '../scopes';
import { apiOriginForRegion, publicRegionForDatacenter } from '../regions';
import { runnerVms } from './schema';
import { LIVE_STATES, isPendingId } from './vm';
import { RunnerError, canManageRunners } from './service';

/** The longest a repository may hold a failed job's VM. */
export const MAX_HOLD_MINUTES = 60;
/** Conclusions a hold applies to. */
const HELD_CONCLUSIONS = new Set(['failure', 'timed_out']);

/** Until when a finished job's VM is kept, or null when it is not. Pure: the controller's reap asks this first. */
export function holdUntil(job: { conclusion: string | null; completedAt: Date | null }, holdMinutes: number): Date | null {
  if (!job.conclusion || !HELD_CONCLUSIONS.has(job.conclusion) || !job.completedAt) return null;
  const m = Math.min(Math.max(0, Math.floor(holdMinutes)), MAX_HOLD_MINUTES);
  return m > 0 ? new Date(job.completedAt.getTime() + m * 60_000) : null;
}

/** Whether a hold still keeps the VM at `now`. Pure. */
export const held = (vm: { holdUntil: Date | null }, now: number) => vm.holdUntil !== null && vm.holdUntil.getTime() > now;

/** Bounds a hold length a member sets: whole minutes in [0, MAX_HOLD_MINUTES]. */
export function holdMinutesProblem(v: unknown): string | null {
  return Number.isInteger(v) && (v as number) >= 0 && (v as number) <= MAX_HOLD_MINUTES ? null : `debug_hold_minutes is a whole number from 0 to ${MAX_HOLD_MINUTES}`;
}

const notFound = () => new RunnerError(404, 'not_found', 'runner VM not found');

/**
 * The sandbox to open a shell on for the org's runner VM `sandboxId`: 404
 * for anything not the org's live runner VM, 403 for a credential the
 * terminal refuses or a caller who is not an owner or admin, 409 while its
 * sandbox is not running.
 */
export async function shellTarget(auth: AuthCtx, sandboxId: string) {
  if (!terminalScopeAllowed(auth)) throw new RunnerError(403, 'insufficient_scope', 'a shell requires sandboxes:write');
  // A live VM may be running a job: its GitHub token, OIDC request token and
  // the environment's secrets are in that job's processes.
  if (!canManageRunners(auth)) throw new RunnerError(403, 'forbidden', 'only an org owner or admin can open a shell on a runner VM');
  if (isPendingId(sandboxId)) throw notFound();
  const [row] = await db.select({ vm: runnerVms, state: sandboxes.state, region: sandboxes.region, deletedAt: sandboxes.deletedAt, sbxOrg: sandboxes.orgId })
    .from(runnerVms).leftJoin(sandboxes, eq(sandboxes.id, runnerVms.sandboxId))
    .where(and(eq(runnerVms.sandboxId, sandboxId), eq(runnerVms.orgId, auth.orgId), inArray(runnerVms.state, LIVE_STATES))).limit(1);
  if (!row || row.sbxOrg !== auth.orgId || row.deletedAt) throw notFound();
  if (row.state !== 'running') throw new RunnerError(409, 'not_running', `the runner VM is ${row.state ?? 'gone'}: a shell opens on a running VM`);
  return {
    sandbox_id: row.vm.sandboxId, api_url: apiOriginForRegion(publicRegionForDatacenter(row.region ?? null)),
    runner_name: row.vm.runnerName, repo: row.vm.repo, label: row.vm.label, job_id: row.vm.jobId, state: row.vm.state,
    hold_until: row.vm.holdUntil?.toISOString() ?? null,
    terminal_path: `/v1/sandboxes/${row.vm.sandboxId}/terminal`,
  };
}

/** End the org's hold on a runner VM now: the next pass reaps it. False when no hold is keeping it. */
export async function releaseHold(auth: AuthCtx, sandboxId: string): Promise<boolean> {
  if (!terminalScopeAllowed(auth)) throw new RunnerError(403, 'insufficient_scope', 'releasing a hold requires sandboxes:write');
  if (!canManageRunners(auth)) throw new RunnerError(403, 'forbidden', 'only an org owner or admin can release a runner VM hold');
  const rows = await db.update(runnerVms).set({ holdUntil: new Date() })
    .where(and(eq(runnerVms.sandboxId, sandboxId), eq(runnerVms.orgId, auth.orgId), inArray(runnerVms.state, LIVE_STATES), gt(runnerVms.holdUntil, new Date())))
    .returning({ id: runnerVms.sandboxId });
  return rows.length > 0;
}
