// Which VMs serve an app now, for whoever has to know without the app's lock
// (apps/vms.ts, WHO DECIDES).
import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { headBytes } from './log';
import { appRuntime, appVms, apps, type AppHealth } from './schema';
import { byRows, type AppRow } from './state';

/** Most of what a check saw, in bytes, that an answer of the API holds. */
const DETAIL_MAX = 500;
/** `detail`: why it is unhealthy, as the monitor keeps it: without the release's secrets (log.ts storable). Null for one that is not. */
export type ServingVm = { id: string; state: string; health: AppHealth; detail: string | null };

/**
 * Whether sandbox `id` serves app `a` for its live release, as both are when
 * this is asked: the one its row names, or, of several, one whose own row says
 * so (apps/vms.ts, WHO DECIDES). To join on, or as a condition of a write.
 */
export const servesApp = (id: SQL | typeof sandboxes.id): SQL => sql`(CASE WHEN EXISTS (SELECT 1 FROM ${appRuntime} WHERE ${appRuntime.appId} = ${apps.id} AND ${byRows()})
    THEN EXISTS (SELECT 1 FROM ${appVms} WHERE ${appVms.appId} = ${apps.id} AND ${appVms.sandboxId} = ${id} AND ${appVms.state} = 'serving' AND ${appVms.deploymentId} = ${apps.currentDeploymentId})
    ELSE ${apps.currentSandboxId} = ${id} END)`;

/**
 * The VMs that serve an app now, the oldest first; none for an app that has nothing live, or a static site. `a`: what is
 * live is taken from it, so whoever is to act on them gives the app as it is where apps are written, and not a region's copy.
 */
export async function servingVms(a: Pick<AppRow, 'id' | 'currentDeploymentId' | 'currentSandboxId'>): Promise<ServingVm[]> {
  const current = sql`${a.currentSandboxId}::text`, own = byRows(sql`${a.currentDeploymentId ?? ''}`);
  const rows = await db.select({ id: sql<string | null>`CASE WHEN ${own} THEN ${appVms.sandboxId} ELSE ${current} END`, health: sql<AppHealth | null>`CASE WHEN ${own} THEN ${appVms.health} ELSE ${appRuntime.health} END`,
    detail: sql<string | null>`CASE WHEN ${own} THEN ${appVms.detail} ELSE ${appRuntime.detail} END`, state: sandboxes.state, deletedAt: sandboxes.deletedAt })
    .from(apps).leftJoin(appRuntime, eq(appRuntime.appId, apps.id))
    .leftJoin(appVms, and(own, eq(appVms.appId, apps.id), eq(appVms.deploymentId, a.currentDeploymentId ?? ''), eq(appVms.state, 'serving')))
    .leftJoin(sandboxes, eq(sandboxes.id, sql`CASE WHEN ${own} THEN ${appVms.sandboxId} ELSE ${current} END`))
    .where(and(eq(apps.id, a.id), isNull(apps.deletedAt))).orderBy(appVms.createdAt, appVms.id);
  return rows.flatMap((r) => (r.id ? [{ id: r.id, state: !r.state || r.deletedAt ? 'gone' : r.state, health: r.health ?? 'unknown', detail: r.health === 'unhealthy' && r.detail ? headBytes(r.detail, DETAIL_MAX) : null }] : []));
}

/** The state of each VM that serves each of these apps. One read for all of them. */
export async function vmStates(of: Pick<AppRow, 'id'>[]): Promise<Map<string, string[]>> {
  if (!of.length) return new Map();
  const ids = of.map((a) => a.id);
  const rows = await db.select({ appId: apps.id, state: sandboxes.state }).from(apps).leftJoin(appRuntime, eq(appRuntime.appId, apps.id))
    .leftJoin(appVms, and(byRows(), eq(appVms.appId, apps.id), eq(appVms.deploymentId, apps.currentDeploymentId), eq(appVms.state, 'serving')))
    .innerJoin(sandboxes, and(eq(sandboxes.id, sql`CASE WHEN ${byRows()} THEN ${appVms.sandboxId} ELSE ${apps.currentSandboxId} END`), isNull(sandboxes.deletedAt))).where(inArray(apps.id, ids));
  return new Map(ids.map((id) => [id, rows.filter((r) => r.appId === id).map((r) => r.state)]));
}
