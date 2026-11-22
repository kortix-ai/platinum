// GEO progress in the admin panel (Admin → GEO): is Platinum the answer AI engines and Google give a developer who asks
// where to run agent code, week by week.
//
// The numbers are measured outside Platinum, by the platinum-geo agent in the Kortix Company project (Company repo
// platinum-geo/: the 26-question panel asked daily on chatgpt.com and Google's AI Overview and weekly on Claude and
// Perplexity, Search Console, Google's URL Inspection, its own spend). `pgeo weekly --push` sends one document per ISO
// week; this file validates and stores them, one row per week in geo_weekly (a global table), and reads them back for
// the panel. A push upserts: the week in progress is pushed again every day and the finished week once more on Monday.
//
// Two ways in, one write path (upsertGeoWeeks):
//   POST /v1/geo/weekly             Bearer PT_GEO_INGEST_TOKEN: the agent. A token that only writes these rows, so the
//                                   agent never holds an admin credential. Unset (or shorter than 32) = the route is off.
//   PUT/DELETE /internal/admin/geo  a platform admin: correct or remove a week.

import { createHash, timingSafeEqual } from 'node:crypto';
import { desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { db as Db } from './db/client';
import { dbGlobal } from './db/global';
import { geoWeekly } from './db/schema';

export const GEO_WEEK_RE = /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** A year of weeks: the panel's trend and the most any read returns. */
export const GEO_READ_WEEKS = 52;
/** One push carries at most this many weeks (the agent sends 6). */
export const GEO_PUSH_MAX_WEEKS = 60;
/** The largest push body the ingest reads; a real 6-week push is about 40 KB. */
export const GEO_PUSH_MAX_BYTES = 512 * 1024;
export const GEO_TOKEN_MIN_LENGTH = 32;

const count = z.number().int().nonnegative();
const amount = z.number().finite().nonnegative();
const text = (max: number) => z.string().max(max);
const list = <T extends z.ZodTypeAny>(item: T, max: number) => z.array(item).max(max);

const engineSchema = z.object({ answers: count, named: count, cited: count, named_rate: z.number().min(0).max(1).nullable().optional() })
  .refine((e) => e.named <= e.answers && e.cited <= e.answers, 'named and cited are counts of answers');

export const geoWeekSchema = z.object({
  week: z.string().regex(GEO_WEEK_RE),
  from: z.string().regex(DAY_RE),
  to: z.string().regex(DAY_RE),
  /** false while the week is still running: its numbers will change. */
  complete: z.boolean(),
  panel_size: z.number().int().positive().max(500),
  ai: z.object({
    engines: z.record(text(40), engineSchema).refine((r) => Object.keys(r).length <= 20, 'at most 20 engines'),
    named_questions: list(text(500), 500),
    rivals: list(z.tuple([text(80), count]), 50),
    answers: count,
    named: count,
  }),
  search: z.object({
    impressions: count, clicks: count, nonbrand_impressions: count, nonbrand_clicks: count,
    queries: z.record(text(300), amount).refine((r) => Object.keys(r).length <= 200, 'at most 200 queries'),
    clusters: z.record(text(80), z.object({ impressions: count, clicks: count, position: z.number().finite().nullable() }))
      .refine((r) => Object.keys(r).length <= 100, 'at most 100 clusters'),
  }),
  pages: z.object({
    live: count,
    indexed: count,
    not_indexed: list(z.object({ slug: text(200), state: text(200), days_live: z.number().int() }), 500),
    shipped: list(z.object({ slug: text(200), lever: text(80).nullable(), status: text(40).nullable(),
      pr: text(300).regex(/^https:\/\/github\.com\//, 'a GitHub URL').nullable() }), 500),
    went_live: list(text(200), 500),
    judged: list(z.object({ slug: text(200), verdict: text(200).nullable() }), 500),
  }).refine((p) => p.indexed <= p.live, 'indexed pages are live pages'),
  spend_usd: amount,
  needs_person: list(text(500), 50).default([]),
  month_usd: amount.nullable().optional(),
  cap_usd: amount.nullable().optional(),
}).refine((w) => w.from <= w.to, 'from is on or before to');

export type GeoWeek = z.infer<typeof geoWeekSchema>;

export const geoPushSchema = z.object({ weeks: z.array(geoWeekSchema).min(1).max(GEO_PUSH_MAX_WEEKS) })
  .refine((p) => new Set(p.weeks.map((w) => w.week)).size === p.weeks.length, 'each week once');

/** The ISO week a YYYY-MM-DD Monday starts, or null: `from` must be that week's Monday. */
export function isoWeekOf(day: string): string | null {
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.getUTCDay() !== 1) return null;
  const thursday = new Date(d.getTime() + 3 * 86_400_000);
  const year = thursday.getUTCFullYear();
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const week1Monday = new Date(jan4.getTime() - ((jan4.getUTCDay() + 6) % 7) * 86_400_000);
  const n = Math.round((d.getTime() - week1Monday.getTime()) / (7 * 86_400_000)) + 1;
  return `${year}-W${String(n).padStart(2, '0')}`;
}

/** A push, parsed: its weeks, or the first problem in words. A week whose `from` is not its own Monday is refused. */
export function parseGeoPush(body: unknown): { ok: true; weeks: GeoWeek[] } | { ok: false; error: string } {
  const r = geoPushSchema.safeParse(body);
  if (!r.success) {
    const i = r.error.issues[0];
    return { ok: false, error: `${i?.path.join('.') || 'body'}: ${i?.message ?? 'invalid'}` };
  }
  for (const w of r.data.weeks) {
    if (isoWeekOf(w.from) !== w.week) return { ok: false, error: `weeks: ${w.week} does not start on ${w.from}` };
  }
  return { ok: true, weeks: r.data.weeks };
}

/** The bearer token matches PT_GEO_INGEST_TOKEN, compared in constant time. An unset or short token matches nothing. */
export function geoIngestAuthorized(header: string | undefined, token: string | undefined): boolean {
  const want = (token ?? '').trim();
  if (want.length < GEO_TOKEN_MIN_LENGTH) return false;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
  if (!m) return false;
  // Equal-length digests, so the comparison takes the same time whatever the caller sent.
  const a = createHash('sha256').update(m[1]).digest();
  const b = createHash('sha256').update(want).digest();
  return timingSafeEqual(a, b);
}

export function geoIngestEnabled(token: string | undefined): boolean {
  return (token ?? '').trim().length >= GEO_TOKEN_MIN_LENGTH;
}

type DbLike = Pick<typeof Db, 'insert' | 'select' | 'delete'>;

/**
 * Insert or replace each week's row. The row holds the document as pushed; `starts_on` orders the panel. geo_weekly is a
 * global table (db/ownership.ts), so every write goes to the global database: `dbGlobal` unless a test passes its own.
 */
export async function upsertGeoWeeks(weeks: GeoWeek[], source: string, globalDb: DbLike = dbGlobal): Promise<number> {
  if (!weeks.length) return 0;
  const now = new Date();
  await globalDb.insert(geoWeekly)
    .values(weeks.map((w) => ({ week: w.week, startsOn: w.from, complete: w.complete, data: w, source, updatedAt: now })))
    .onConflictDoUpdate({
      target: geoWeekly.week,
      set: { startsOn: sql`excluded.starts_on`, complete: sql`excluded.complete`, data: sql`excluded.data`, source: sql`excluded.source`, updatedAt: now },
    });
  return weeks.length;
}

export async function deleteGeoWeek(week: string, globalDb: DbLike = dbGlobal): Promise<boolean> {
  const rows = await globalDb.delete(geoWeekly).where(eq(geoWeekly.week, week)).returning({ week: geoWeekly.week });
  return rows.length > 0;
}

export type GeoReport = {
  /** Oldest first, at most GEO_READ_WEEKS. */
  weeks: (GeoWeek & { updated_at: string; source: string })[];
  /** When the newest push landed, or null before the first. */
  updated_at: string | null;
};

/** The panel's read: the newest GEO_READ_WEEKS weeks, oldest first. */
export async function readGeo(db: DbLike): Promise<GeoReport> {
  const rows = await db.select().from(geoWeekly).orderBy(desc(geoWeekly.startsOn)).limit(GEO_READ_WEEKS);
  const weeks = rows.reverse().map((r) => ({ ...(r.data as GeoWeek), updated_at: r.updatedAt.toISOString(), source: r.source }));
  const newest = rows.reduce<Date | null>((m, r) => (!m || r.updatedAt > m ? r.updatedAt : m), null);
  return { weeks, updated_at: newest ? newest.toISOString() : null };
}
