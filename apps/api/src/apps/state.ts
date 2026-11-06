// apps.state and app_deployments.status: the state sets, their transitions,
// and the guarded writers. rollout.ts and its reaper write these columns only
// through here.
//
//   deployment:  building ──▶ booting ──▶ live ──▶ superseded
//                    └──────────┴──▶ failed
//   app:         created | running | failed ──deploy──▶ deploying
//                deploying ──flip──▶ running     (current_* = the new release)
//                deploying ──settle──▶ running | failed  (the deploy failed or was abandoned)
//                any ──delete──▶ stopped + deleted_at   (api/apps.ts; terminal)
//
// `healthy` and `degraded` are declared in the schema comments and never
// written. Every move is conditional on the from-state (and, for an app, on
// not being deleted), so a delete during a rollout stays deleted and a late
// writer cannot walk a row backwards.
//
// apps is GLOBAL and app_deployments REGIONAL (db/ownership.ts): app writes go
// through dbGlobal, deployment writes through db.
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { apps, appDeployments } from './schema';

export const APP_STATES = ['created', 'deploying', 'running', 'degraded', 'stopped', 'failed'] as const;
export const DEPLOYMENT_STATES = ['building', 'booting', 'healthy', 'live', 'superseded', 'failed'] as const;
export type DeploymentState = (typeof DEPLOYMENT_STATES)[number];

/** A deployment in one of these is a rollout some process is still driving. */
export const IN_FLIGHT_DEPLOYMENT_STATES: readonly DeploymentState[] = ['building', 'booting'];

/** to-state -> the states it may be entered from. superseded admits booting:
 *  a later deploy's flip can land between an earlier one's flip and its own
 *  booting -> live write. */
export const DEPLOYMENT_TRANSITIONS: Readonly<Record<'booting' | 'live' | 'superseded' | 'failed', readonly DeploymentState[]>> = {
  booting: ['building'],
  live: ['booting'],
  superseded: ['booting', 'live'],
  failed: ['building', 'booting'],
};

/** Move deployment `id` to `to` if it is in an allowed from-state. True when it moved. */
export async function moveDeployment(
  id: string,
  to: keyof typeof DEPLOYMENT_TRANSITIONS,
  patch: Partial<typeof appDeployments.$inferInsert> = {},
): Promise<boolean> {
  const rows = await db.update(appDeployments).set({ ...patch, status: to }).where(and(
    eq(appDeployments.id, id),
    inArray(appDeployments.status, DEPLOYMENT_TRANSITIONS[to] as DeploymentState[]),
  )).returning({ id: appDeployments.id });
  return rows.length > 0;
}

/** Start a rollout: the app goes 'deploying' unless it was deleted. */
export async function markAppDeploying(appId: string): Promise<boolean> {
  const rows = await dbGlobal.update(apps).set({ state: 'deploying', updatedAt: new Date() })
    .where(and(eq(apps.id, appId), sql`${apps.deletedAt} IS NULL`)).returning({ id: apps.id });
  return rows.length > 0;
}

export type FlipResult =
  | { ok: true; oldSandboxId: string | null; oldDeploymentId: string | null }
  | { ok: false; reason: 'deleted' };

/**
 * The FLIP: point the app at the new release and hand back the one it replaced,
 * read under the row lock. Two concurrent deploys used to retire the VM each
 * had captured at its START, so the second flip retired nothing and the first
 * deploy's VM leaked; read here, each flip gets the release it actually
 * replaced. A deleted app is refused, so a delete during a rollout stays put.
 */
export async function flipApp(appId: string, deploymentId: string, sandboxId: string): Promise<FlipResult> {
  return dbGlobal.transaction(async (tx) => {
    const [cur] = await tx.execute(sql`
      SELECT current_sandbox_id, current_deployment_id, deleted_at FROM apps WHERE id = ${appId} FOR UPDATE`) as any[];
    if (!cur || cur.deleted_at) return { ok: false as const, reason: 'deleted' as const };
    await tx.update(apps).set({
      currentDeploymentId: deploymentId, currentSandboxId: sandboxId,
      state: 'running', updatedAt: new Date(),
    }).where(eq(apps.id, appId));
    return { ok: true as const, oldSandboxId: cur.current_sandbox_id ?? null, oldDeploymentId: cur.current_deployment_id ?? null };
  });
}

/**
 * A rollout ended without a flip (failed, or abandoned): the app leaves
 * 'deploying' for 'running' if a previous release still serves, else 'failed'.
 * Only from 'deploying', never on a deleted app, and not while another of its
 * deployments is still in flight in this region.
 */
export async function settleApp(appId: string): Promise<boolean> {
  const [busy] = await db.select({ id: appDeployments.id }).from(appDeployments).where(and(
    eq(appDeployments.appId, appId),
    inArray(appDeployments.status, IN_FLIGHT_DEPLOYMENT_STATES as DeploymentState[]),
  )).limit(1);
  if (busy) return false;
  const rows = await dbGlobal.execute(sql`
    UPDATE apps SET state = CASE WHEN current_sandbox_id IS NOT NULL THEN 'running' ELSE 'failed' END,
                    updated_at = now()
     WHERE id = ${appId} AND state = 'deploying' AND deleted_at IS NULL
     RETURNING id`) as any[];
  return rows.length > 0;
}
