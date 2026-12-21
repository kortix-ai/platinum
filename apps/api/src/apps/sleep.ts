// Scale to zero: may a visitor's request wake this app's VM now?
//
// The app's row is the only answer. Its VM's own auto_resume stays off, so
// nothing that copies, forgets or races a setting can let a visit wake it: what
// is not proven from the row here is refused, as for any sandbox with
// auto_resume off. The VM only carries when to fall asleep (auto_stop_minutes).
import { and, eq, gt, isNull, sql, type SQL } from 'drizzle-orm';
import { appsEnabled } from '../config';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { apps } from './schema';
import type { AppRow } from './state';

/** Minutes the app's VM may idle before it sleeps; 0 = always on. */
export const sleepMinutesOf = (a: Pick<AppRow, 'sleepAfterMinutes'>): number =>
  a.sleepAfterMinutes && a.sleepAfterMinutes > 0 ? a.sleepAfterMinutes : 0;

/** Leave to wake one app's VM for a visit, asked again as the wake goes on. */
export type AppWake = {
  /** The same leave as a condition of the statement that claims the start. */
  claim(): SQL;
  /**
   * After the claim committed. A Stop writes the app first and then looks at
   * the VM: either this read sees the Stop, or the Stop sees the VM starting.
   * Read where apps are written: a region's own copy of the row may be behind.
   */
  stands(): Promise<boolean>;
};

/**
 * Leave to wake this sandbox, or null. metadata.app_id is the caller's own to
 * set, so it only says which row to ask: the row must name this sandbox as the
 * one its app is up on, which only a deploy writes.
 */
export async function appWake(s: { id: string; orgId: string; metadata: unknown }): Promise<AppWake | null> {
  const appId = (s.metadata as { app_id?: unknown } | null)?.app_id;
  if (typeof appId !== 'string') return null;
  const mayWake = and(
    eq(apps.id, appId), eq(apps.orgId, s.orgId), eq(apps.currentSandboxId, s.id),
    isNull(apps.deletedAt), isNull(apps.stoppedAt), gt(apps.sleepAfterMinutes, 0),
  )!;
  const ask = async (from: typeof db) => appsEnabled(s.orgId) && (await from.select({ id: apps.id }).from(apps).where(mayWake).limit(1)).length === 1;
  if (!await ask(db)) return null;
  return {
    claim: () => (appsEnabled(s.orgId) ? sql`EXISTS (SELECT 1 FROM ${apps} WHERE ${mayWake})` : sql`false`),
    stands: () => ask(dbGlobal as typeof db),
  };
}
