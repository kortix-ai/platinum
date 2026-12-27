// GET /v1/apps/:id/requests: how many visits an app had, how many failed, and how long they waited for the first byte.
import { and, desc, eq, gte, inArray, lte } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/client';
import { appDeployments } from '../../apps/schema';
import type { AppRow } from '../../apps/state';
import { servedOnce } from '../../apps/worker';
import { bucketMs } from '../../telemetry/requests';
import { query } from '../../telemetry/store';
import { type Missing, lacking } from './missing';
import { ReleaseZ, VmZ, isoOf, keptSince, nextDay } from './params';
import { inTime, observe } from './read';

const MIN = 60;
/** Seconds back, and seconds a step: 60 to 168 of them. */
export const RANGES = { '1h': [60 * MIN, MIN], '6h': [360 * MIN, 5 * MIN], '24h': [1440 * MIN, 15 * MIN], '7d': [7 * 1440 * MIN, 60 * MIN], '30d': [30 * 1440 * MIN, 360 * MIN] } as const;
export type Range = keyof typeof RANGES;
/** For everything one answer asks the store. */
const READ_MS = 6_000;
const RELEASES_MAX = 100;

export type RequestPoint = {
  t: string; requests: number; s2: number; s3: number; s4: number; /** The app's own. */ s5: number; /** The VM did not answer, and we said so. */ no_answer: number;
  /** Of `requests`, those that found the app asleep: in no latency. */
  wakes: number;
  /** Null: nothing was measured. */
  p50_ms: number | null; p95_ms: number | null; p99_ms: number | null;
  bytes_in: number; bytes_out: number;
};
export type AppRequests = {
  from: string; to: string; step_s: number;
  /** Every step, the oldest first; the last one is still going on. */
  points: RequestPoint[];
  total: { requests: number; errors: number; p95_ms: number | null };
  /** What went live in this time, the oldest first. */
  releases: Array<{ number: number; id: string; at: string }>;
  /** When some requests were not counted, the oldest first: a step there has too few, and one of zeros says nothing. Outside of these a zero is a zero. */
  missing: Missing[];
  /** Rows of the region were lost, last then, and nobody knows whose: any count of a time before it can be too low. Null: none were. */
  uncertain_before: string | null;
  /** Requests of the app that were served and not counted. `until` is ahead of now while that goes on. */
  capped: { since: string; until: string; requests: number } | null;
};
type Step = { t_s: number; n: number; s2: number; s3: number; s4: number; s5: number; no_answer: number; wakes: number; received: number; sent: number; latency: [buckets: number[], counts: number[]] };

const Asked = z.strictObject({ range: z.enum(Object.keys(RANGES) as [Range, ...Range[]]).default('1h'), vm: VmZ.optional(), release: ReleaseZ.optional() });

/** The first step and how many: whole steps, the last of them the one that `now_s` is in. */
export function stepsOf(range: Range, now_s: number): { step: number; from: number; count: number } {
  const [span, step] = RANGES[range], count = span / step;
  return { step, from: (Math.floor(now_s / step) - count + 1) * step, count };
}

/** How long a visit in each of these buckets waited, at that part of them: never more than 9.1 % off, from 1 ms on. */
export function percentile(counts: Map<number, number>, part: number): number | null {
  const sorted = [...counts].sort((a, b) => a[0] - b[0]), all = sorted.reduce((n, [, c]) => n + c, 0);
  if (!all) return null;
  let seen = 0;
  for (const [bucket, count] of sorted) if ((seen += count) >= all * part) { const ms = bucketMs(bucket); return ms < 10 ? Math.round(ms * 10) / 10 : Math.round(ms); }
  return null;
}

async function requests(app: AppRow, p: z.infer<typeof Asked>, signal: AbortSignal): Promise<AppRequests> {
  const now = Date.now(), { step, from, count } = stepsOf(p.range, Math.floor(now / 1000)), since = Math.max(from * 1000, keptSince('metrics', now));
  const time = AbortSignal.timeout(READ_MS), by = AbortSignal.any([signal, time]), range = { app: app.id, since: new Date(since), until: new Date(now + MIN * 1000) };
  const [rows, { left, missing, uncertain_before }, releases] = await inTime(time, signal, async () => [
    await query<Step>(app.orgId, 'requests_by_time', { ...range, step, vm: p.vm ?? '', release: p.release ?? 0 }, { signal: by }),
    await lacking(app, 'requests', { since: range.since, until: new Date(now) }, step, by),
    await wentLive(app.id, since, now),
  ] as const);
  const at = new Map(rows.map((r) => [r.t_s, r])), all = new Map<number, number>();
  const points = Array.from({ length: count }, (_, i): RequestPoint => {
    const t = isoOf((from + i * step) * 1000), r = at.get(from + i * step);
    if (!r) return { t, requests: 0, s2: 0, s3: 0, s4: 0, s5: 0, no_answer: 0, wakes: 0, p50_ms: null, p95_ms: null, p99_ms: null, bytes_in: 0, bytes_out: 0 };
    const waited = new Map(r.latency[0].map((b, k) => [b, r.latency[1][k]!]));
    for (const [b, c] of waited) all.set(b, (all.get(b) ?? 0) + c);
    return {
      t, requests: r.n, s2: r.s2, s3: r.s3, s4: r.s4, s5: r.s5, no_answer: r.no_answer, wakes: r.wakes,
      p50_ms: percentile(waited, 0.5), p95_ms: percentile(waited, 0.95), p99_ms: percentile(waited, 0.99), bytes_in: r.received, bytes_out: r.sent,
    };
  });
  const lastDay = Math.max(0, ...left.map((x) => x.last_day_s)), sum = (of: (x: RequestPoint) => number) => points.reduce((n, x) => n + of(x), 0);
  return {
    from: isoOf(from * 1000), to: isoOf(now), step_s: step, points,
    total: { requests: sum((x) => x.requests), errors: sum((x) => x.s5 + x.no_answer), p95_ms: percentile(all, 0.95) },
    releases,
    missing, uncertain_before,
    // What is over a day's limit is left out until the day ends.
    capped: left.length ? { since: isoOf(Math.max(left[0]!.first_s * 1000, since)), until: isoOf(Math.max((left.at(-1)!.last_s + MIN) * 1000, lastDay ? nextDay(lastDay * 1000) : 0)), requests: left.reduce((n, x) => n + x.left_out, 0) } : null,
  };
}

async function wentLive(appId: string, since: number, now: number): Promise<AppRequests['releases']> {
  const d = appDeployments;
  const rows = await db.select({ id: d.id, seq: d.seq, status: d.status, steps: d.steps, finishedAt: d.finishedAt }).from(d)
    .where(and(eq(d.appId, appId), inArray(d.status, ['live', 'superseded']), gte(d.finishedAt, new Date(since)), lte(d.finishedAt, new Date(now)))).orderBy(desc(d.seq)).limit(RELEASES_MAX);
  return rows.filter((r) => r.status === 'live' || servedOnce(r)).map((r) => ({ number: r.seq, id: r.id, at: isoOf(r.finishedAt!.getTime()) })).reverse();
}

export const appRequests = (c: any): Promise<Response> => observe(c, (app, signal) => requests(app, Asked.parse(c.req.query()), signal));
