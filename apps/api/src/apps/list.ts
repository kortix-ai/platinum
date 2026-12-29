// GET /v1/apps in pages. An organization can have more apps than one answer holds, and a list that ends early without a
// word reads as all of them.
import { and, desc, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { apps } from './schema';

export const APPS_PAGE_MAX = 200;

/** Where the next page begins: after this app. In microseconds, as it is stored: a Date would cut it to milliseconds, and lose or repeat the apps that were made in the same one. */
type After = { at: string; id: string };
const AT = sql<string>`to_char(${apps.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** The place that a cursor of ours names, or null for one that is not. */
export function parseCursor(raw: string): After | null {
  const [, at, id] = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z)~(app_[A-Za-z0-9_-]{1,64})$/.exec(raw) ?? [];
  return at && id && !Number.isNaN(Date.parse(at)) ? { at, id } : null;
}

/** One page of the live apps that `whose` selects, newest first. Previews are not among them. `next` is null on the last. */
export async function appsPage(whose: SQL | undefined, limit: number, after: After | null) {
  const rows = await db.select({ app: apps, at: AT }).from(apps)
    .where(and(whose, isNull(apps.deletedAt), isNull(apps.previewOf), after ? sql`(${apps.createdAt}, ${apps.id}) < (${after.at}::timestamptz, ${after.id})` : undefined))
    .orderBy(desc(apps.createdAt), desc(apps.id)).limit(limit + 1);
  const page = rows.slice(0, limit), last = page.at(-1);
  return { rows: page.map((r) => r.app), next: rows.length > limit && last ? `${last.at}~${last.app.id}` : null };
}
