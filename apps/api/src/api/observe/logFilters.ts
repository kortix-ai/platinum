// Which of an app's saved lines a request asks for: the same for every route over them.
import { z } from 'zod';
import { ReleaseZ, VmZ, keptSince } from './params';

const HOUR = 3_600_000;
/** The longest time one search looks through. */
export const SPAN_MAX = 31 * 24 * HOUR;
/**
 * How far back a copy of a line makes it the same line again, read by another reader: 24 hours, from the start of the
 * hour, so that counting (logs_counted) can go by whole hours. Read again later than that, it is one more line.
 */
export const againFrom = (ms: number): number => ms - (ms % HOUR) - 24 * HOUR;

/** The filters, which every route over the same lines takes. */
export const FILTERS = {
  q: z.string().max(256).regex(/^[^\0]*$/, 'no NUL characters').optional(),
  level: z.string().transform((s) => s.split(',')).pipe(z.array(z.enum(['info', 'warn', 'error'])).min(1).max(3)).optional(),
  vm: VmZ.optional(),
  release: ReleaseZ.optional(),
  trace: z.string().regex(/^[0-9a-f]{32}$/i, 'a trace is 32 hex digits').transform((s) => s.toLowerCase()).optional(),
};
const TimeZ = z.iso.datetime({ offset: true }).transform((s) => Date.parse(s));
export const RANGE = { since: TimeZ.optional(), until: TimeZ.optional() };
type Filters = { q?: string; level?: ('info' | 'warn' | 'error')[]; vm?: string; release?: number; trace?: string };
/** A line that names no level reads as info, and so does one for debugging: each line has one of the three. */
const LEVELS = { info: ['unknown', 'debug', 'info'], warn: ['warn'], error: ['error'] };
export const filterParams = (f: Filters) => ({ q: f.q ?? '', vm: f.vm ?? '', release: f.release ?? 0, trace: f.trace ?? '', levels: (f.level ?? []).flatMap((l) => LEVELS[l]) });

/** The range asked for: the last hour unless it says, and nothing from before what is kept. */
export function rangeOf(p: { since?: number; until?: number }, now: number): { since: number; until: number } {
  const until = Math.min(p.until ?? now, now), since = p.since ?? until - HOUR;
  if (since >= until) throw new z.ZodRealError([{ code: 'custom', path: ['since'], message: 'must be before `until`, and in the past', input: since }]);
  if (until - since > SPAN_MAX) throw new z.ZodRealError([{ code: 'custom', path: ['since'], message: 'at most 31 days before `until`', input: since }]);
  return { since: Math.max(since, keptSince('logs', now)), until };
}

/** A text that holds a whole secret of the app's finds nothing, and does not reach the store. A part of one is asked for like any text: shown() drops what it finds only there. */
export const asksForSecret = (q: string, secrets: string[] | null): boolean => !!secrets?.some((s) => s.trim().length >= 4 && q.includes(s.trim()));
