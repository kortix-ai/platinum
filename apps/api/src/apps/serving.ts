// Which VMs serve an app now, for whoever has to know without the app's lock
// (apps/vms.ts, WHO DECIDES).
import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { appRuntime, appVms, apps } from './schema';
import { byRows, type AppRow } from './state';

/**
 * Whether sandbox `id` serves app `a` for its live release, as both are when
 * this is asked: the one its row names, or, of several, one whose own row says
 * so (apps/vms.ts, WHO DECIDES). To join on, or as a condition of a write.
 */
export const servesApp = (id: SQL | typeof sandboxes.id): SQL => sql`(CASE WHEN EXISTS (SELECT 1 FROM ${appRuntime} WHERE ${appRuntime.appId} = ${apps.id} AND ${byRows()})
    THEN EXISTS (SELECT 1 FROM ${appVms} WHERE ${appVms.appId} = ${apps.id} AND ${appVms.sandboxId} = ${id} AND ${appVms.state} = 'serving' AND ${appVms.deploymentId} = ${apps.currentDeploymentId})
    ELSE ${apps.currentSandboxId} = ${id} END)`;

/** The state of each VM that serves each of these apps. One read for all of them. */
export async function vmStates(of: Pick<AppRow, 'id'>[]): Promise<Map<string, string[]>> {
  if (!of.length) return new Map();
  const ids = of.map((a) => a.id);
  const rows = await db.select({ appId: apps.id, state: sandboxes.state }).from(apps).leftJoin(appRuntime, eq(appRuntime.appId, apps.id))
    .leftJoin(appVms, and(byRows(), eq(appVms.appId, apps.id), eq(appVms.deploymentId, apps.currentDeploymentId), eq(appVms.state, 'serving')))
    .innerJoin(sandboxes, and(eq(sandboxes.id, sql`CASE WHEN ${byRows()} THEN ${appVms.sandboxId} ELSE ${apps.currentSandboxId} END`), isNull(sandboxes.deletedAt))).where(inArray(apps.id, ids));
  return new Map(ids.map((id) => [id, rows.filter((r) => r.appId === id).map((r) => r.state)]));
}
