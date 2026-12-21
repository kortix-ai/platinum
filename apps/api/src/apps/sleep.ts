// Scale to zero: which VM may sleep, and who may wake it.
//
// An app's sleep policy lives on its VM (auto_stop_minutes, auto_resume), and
// the VM outlives what allowed it: its app can be stopped, deleted, moved to
// another VM or lose Apps. So the policy is set from the app as it is at that
// moment, and a visit's wake asks the app again.
import { and, eq } from 'drizzle-orm';
import { appsEnabled } from '../config';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { apps } from './schema';
import type { Platform } from './platform';
import type { AppRow, DeploymentRow } from './state';

/** Minutes the app's VM may idle before it sleeps; 0 = always on. */
export const sleepMinutesOf = (a: Pick<AppRow, 'sleepAfterMinutes'>): number =>
  a.sleepAfterMinutes && a.sleepAfterMinutes > 0 ? a.sleepAfterMinutes : 0;

/** The app is up, and this is the VM it is up on. */
const servesFrom = (a: AppRow | undefined, sandboxId: string): a is AppRow =>
  !!a && !a.deletedAt && !a.stoppedAt && a.currentSandboxId === sandboxId && appsEnabled(a.orgId);

/**
 * Whether a visitor's request may wake this sandbox, as far as the app it runs
 * is concerned. `appId` is its metadata.app_id, which anyone may set on a
 * sandbox of their own: one that names no app of its organization is not an
 * app's VM, and its own auto_resume decides.
 */
export async function visitMayWake(s: { id: string; orgId: string; appId: string }): Promise<boolean> {
  const [a] = await db.select().from(apps).where(and(eq(apps.id, s.appId), eq(apps.orgId, s.orgId))).limit(1);
  return !a || (servesFrom(a, s.id) && sleepMinutesOf(a) > 0);
}

/**
 * Set the app's sleep policy, as it is now, on its VM. False = not set: the app
 * no longer serves from it, or the VM could not be changed, which the next
 * health pass puts right.
 *
 * A Stop writes stopped_at before it turns auto_resume off. So one that lands
 * while the policy is being set is seen by the second read, and undone here;
 * one that lands after that read turns auto_resume off after us.
 */
export async function applySleepPolicy(on: Pick<Platform, 'syncSleepPolicy' | 'neverWakeOnVisit'>, d: DeploymentRow, sandboxId: string): Promise<boolean> {
  const read = async () => (await dbGlobal.select().from(apps).where(eq(apps.id, d.appId)).limit(1))[0];
  const app = await read();
  if (!servesFrom(app, sandboxId)) return false;
  try {
    const r = await on.syncSleepPolicy(d, sandboxId, sleepMinutesOf(app));
    if (r.status >= 400) throw new Error(r.body?.error ?? `request refused (${r.status})`);
  } catch (e: any) {
    console.warn(`[apps] ${d.appId}: sleep policy not set on ${sandboxId}: ${e?.message ?? e}`);
    return false;
  }
  if (servesFrom(await read(), sandboxId)) return true;
  await on.neverWakeOnVisit(d, sandboxId);
  return false;
}
