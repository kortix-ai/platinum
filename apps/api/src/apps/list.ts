// GET /v1/apps and GET /v1/apps/deployments in pages. An organization can have more than one answer holds, and a list that
// ends early without a word reads as all there is.
import { and, desc, eq, isNull, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { appDeployments, apps } from './schema';

export const APPS_PAGE_MAX = 200;
export const DEPLOYMENTS_PAGE_MAX = 100;

/** Where the next page begins: after this one. In microseconds, as it is stored: a Date would cut it to milliseconds, and lose or repeat those that were made in the same one. */
type After = { at: string; id: string };
const micros = (at: AnyColumn) => sql<string>`to_char(${at} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const older = (at: AnyColumn, id: AnyColumn, than: After | null) => (than ? sql`(${at}, ${id}) < (${than.at}::timestamptz, ${than.id})` : undefined);
/** One more than a page was read, to know whether there is a next one: what is on the page, and where that begins. */
function cut<R extends { at: string }>(rows: R[], limit: number, idOf: (row: R) => string): { page: R[]; next: string | null } {
  const page = rows.slice(0, limit), last = page.at(-1);
  return { page, next: rows.length > limit && last ? `${last.at}~${idOf(last)}` : null };
}

/** The place that a cursor of ours names, or null for one that is not. */
export function parseCursor(raw: string): After | null {
  const [, at, id] = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z)~((?:app|dpl)_[A-Za-z0-9_-]{1,64})$/.exec(raw) ?? [];
  return at && id && !Number.isNaN(Date.parse(at)) ? { at, id } : null;
}

/** One page of the live apps that `whose` selects, newest first. Previews are not among them. `next` is null on the last. */
export async function appsPage(whose: SQL | undefined, limit: number, after: After | null) {
  const rows = await db.select({ app: apps, at: micros(apps.createdAt) }).from(apps)
    .where(and(whose, isNull(apps.deletedAt), isNull(apps.previewOf), older(apps.createdAt, apps.id, after)))
    .orderBy(desc(apps.createdAt), desc(apps.id)).limit(limit + 1);
  const { page, next } = cut(rows, limit, (r) => r.app.id);
  return { rows: page.map((r) => r.app), next };
}

/** One page of the releases, with one more. */
export const deploymentsQuery = (org: string, limit: number, after: After | null) => db
  .select({ d: appDeployments, app: { id: apps.id, slug: apps.slug, name: apps.name, state: apps.state }, at: micros(appDeployments.createdAt) })
  .from(appDeployments).innerJoin(apps, eq(apps.id, appDeployments.appId))
  .where(and(eq(appDeployments.orgId, org), isNull(apps.deletedAt), isNull(apps.previewOf), older(appDeployments.createdAt, appDeployments.id, after)))
  .orderBy(desc(appDeployments.createdAt), desc(appDeployments.id)).limit(limit + 1);

/** One page of the releases of all live apps of `org`, newest first, each with its app. Those of previews are not among them. */
export async function deploymentsPage(org: string, limit: number, after: After | null) {
  const rows = await deploymentsQuery(org, limit, after);
  const { page, next } = cut(rows, limit, (r) => r.d.id);
  return { rows: page, next };
}
