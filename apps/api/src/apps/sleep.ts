// Scale to zero: may a visitor's request wake this app's VM now?
//
// The app's row is the only answer. Its VM's own auto_resume stays off, and
// decides nothing should it be on: what is not proven from the row here is
// refused. The VM only carries when to fall asleep (auto_stop_minutes).
import { and, eq, gt, isNull, sql, type SQL } from 'drizzle-orm';
import { appsEnabled } from '../config';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { sandboxes } from '../db/schema';
import { transitionSandboxState } from '../sandboxState';
import { appDeployments, apps } from './schema';
import type { AppRow } from './state';

/** Minutes the app's VM may idle before it sleeps; 0 = always on. */
export const sleepMinutesOf = (a: Pick<AppRow, 'sleepAfterMinutes'>): number =>
  a.sleepAfterMinutes && a.sleepAfterMinutes > 0 ? a.sleepAfterMinutes : 0;

type Vm = { id: string; orgId: string; metadata: unknown };

/**
 * The app this sandbox was booted for, or null: a deployment names it as its
 * VM, which only a deploy writes. metadata.app_id is the caller's own to set, so
 * it only says where to look, and a sandbox without one costs no query.
 */
export async function appOfVm(s: Vm): Promise<string | null> {
  const appId = (s.metadata as { app_id?: unknown } | null)?.app_id;
  if (typeof appId !== 'string') return null;
  const [d] = await db.select({ id: appDeployments.id }).from(appDeployments)
    .where(and(eq(appDeployments.appId, appId), eq(appDeployments.sandboxId, s.id), eq(appDeployments.orgId, s.orgId))).limit(1);
  return d ? appId : null;
}

/**
 * Leave to wake one app's VM for a visit. The start is claimed under claim(),
 * stamped with VISIT_CLAIM, and published only while stands() and claim() hold
 * and the claim is still there. A Stop writes the app first and then takes a
 * stamped claim back (takeBackVisit): so either it finds the claim, or the
 * claim came later and is not published.
 */
export type AppWake = {
  /** As a condition of the statement that claims, or publishes, the start. */
  claim(): SQL;
  /** Read where apps are written: a region's own copy of the row may be behind. */
  stands(): Promise<boolean>;
};

/** What a visit may do to this sandbox: wake it with leave, 'refused', or null: no app's VM, its own auto_resume decides. */
export async function appWake(s: Vm): Promise<AppWake | 'refused' | null> {
  const appId = await appOfVm(s);
  if (!appId) return null;
  const mayWake = and(
    eq(apps.id, appId), eq(apps.currentSandboxId, s.id),
    isNull(apps.deletedAt), isNull(apps.stoppedAt), gt(apps.sleepAfterMinutes, 0),
  )!;
  const wake: AppWake = {
    claim: () => (appsEnabled(s.orgId) ? sql`EXISTS (SELECT 1 FROM ${apps} WHERE ${mayWake})` : sql`false`),
    stands: async () => appsEnabled(s.orgId) && (await dbGlobal.select({ id: apps.id }).from(apps).where(mayWake).limit(1)).length === 1,
  };
  return await wake.stands() ? wake : 'refused';
}

const claimToken = sql`extract(epoch from ${sandboxes.lifecycleClaimedAt})::text`;
/**
 * What a visit's claim adds to the metadata it writes: the claim's own token, so
 * the stamp means nothing once the start is published or claimed by anyone else.
 */
export const VISIT_CLAIM = sql`jsonb_build_object('app_wake', extract(epoch from now())::text)`;

/** Take back a visit's claim whose start is not published yet. After this it cannot be. */
export async function takeBackVisit(sandboxId: string): Promise<void> {
  const [claimed] = await db.select({ token: sql<string>`${claimToken}` }).from(sandboxes)
    .where(and(eq(sandboxes.id, sandboxId), eq(sandboxes.state, 'starting'), sql`${sandboxes.metadata}->>'app_wake' = ${claimToken}`)).limit(1);
  if (claimed) await transitionSandboxState(db, sandboxId, { from: 'starting', to: 'stopped', claimToken: claimed.token });
}
