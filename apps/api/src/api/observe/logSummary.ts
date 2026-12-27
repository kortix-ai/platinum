// GET /v1/apps/:id/logs/summary: how many lines the search would find, by level and over time, and which VMs printed
// them. An address of its own, so that lines show while they are still being counted.
import { z } from 'zod';
import { liveRelease } from '../../apps/deploys';
import type { AppRow } from '../../apps/state';
import { query } from '../../telemetry/store';
import { appSecrets } from '../apps';
import { FILTERS, RANGE, againFrom, asksForSecret, filterParams, rangeOf } from './logFilters';
import { type Missing, lacking } from './missing';
import { isoOf, keptSince } from './params';
import { inTime, observe } from './read';

export const BUCKETS_MAX = 48;
const VMS_MAX = 50;
/** For everything one answer asks the store. */
const COUNT_MS = 6_000;
const HOUR_S = 3_600;
/** Seconds a bucket can last: whole parts of a day, so that it begins at a round time. */
const STEPS = [15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10_800, 14_400, 21_600, 43_200, 86_400];

export type LogSummary = {
  step_s: number;
  /** Every bucket of the time asked for, the oldest first. */
  buckets: Array<{ t: string; info: number; warn: number; error: number }>;
  /** All of the buckets together. */
  total: number;
  /** When lines were left out, the oldest first: a bucket there holds fewer than were printed, and an empty one says nothing. */
  missing: Missing[];
  /** Rows of the region were lost, last then, and nobody knows whose: any count of a time before it can be too low. Null: none were. */
  uncertain_before: string | null;
  /** The VMs these lines are of, whichever `vm` was asked for, the last to print first. */
  vms: Array<{ id: string; release: number | null; last_at: string }>;
};
type Counted = { t_s: number; info: number; warn: number; error: number };

const Summary = z.strictObject({ ...RANGE, ...FILTERS });

/** The start of each bucket, in seconds, of the finest step that needs no more than BUCKETS_MAX. */
export function bucketsOf(since: number, until: number): { step: number; starts: number[] } {
  const [from, to] = [Math.floor(since / 1000), Math.floor(until / 1000)];
  const step = STEPS.find((s) => Math.floor(to / s) - Math.floor(from / s) < BUCKETS_MAX) ?? STEPS.at(-1)!;
  const first = Math.floor(from / step);
  return { step, starts: Array.from({ length: Math.floor(to / step) - first + 1 }, (_, i) => (first + i) * step) };
}

async function summary(app: AppRow, p: z.infer<typeof Summary>, signal: AbortSignal): Promise<LogSummary> {
  const now = Date.now(), { since, until } = rangeOf(p, now), { step, starts } = bucketsOf(since, until), filters = filterParams(p);
  const time = AbortSignal.timeout(COUNT_MS), by = AbortSignal.any([signal, time]);
  const range = { app: app.id, since: new Date(since), until: new Date(until) };
  const none = asksForSecret(filters.q, appSecrets(app, await liveRelease(app)));
  // One after the other: an organization has two at a time, and the search is the other one.
  const counted = none ? [] : await inTime(time, signal, () => query<Counted>(app.orgId, 'logs_counted', { ...range, from: new Date(Math.max(keptSince('logs', now), againFrom(since))), step, piece: Math.min(step, HOUR_S), ...filters }, { signal: by }));
  const vms = none ? [] : await inTime(time, signal, () => query<{ vm: string; release_seq: number; last_ms: number }>(app.orgId, 'logs_vms', { ...range, ...filters, vm: '', limit: VMS_MAX }, { signal: by }));
  const { missing, uncertain_before } = await inTime(time, signal, () => lacking(app, 'logs', range, by));
  const at = new Map(counted.map((r) => [r.t_s, r]));
  return {
    step_s: step,
    buckets: starts.map((s) => { const r = at.get(s); return { t: isoOf(s * 1000), info: r?.info ?? 0, warn: r?.warn ?? 0, error: r?.error ?? 0 }; }),
    total: counted.reduce((n, r) => n + r.info + r.warn + r.error, 0),
    missing, uncertain_before,
    vms: vms.map((v) => ({ id: v.vm, release: v.release_seq || null, last_at: isoOf(v.last_ms) })),
  };
}

export const logsSummary = (c: any): Promise<Response> => observe(c, (app, signal) => summary(app, Summary.parse(c.req.query()), signal));
