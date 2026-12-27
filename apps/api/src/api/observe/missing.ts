// When part of what an app printed or answered was not stored. Without it a chart shows such a time as a quiet one.
import type { AppRow } from '../../apps/state';
import { query, storedUntil } from '../../telemetry/store';
import { isoOf, nextDay } from './params';

const MIN = 60;
/** Counters are handed over every 15 s and stored seconds later. A store no further behind than this is not behind. */
const BEHIND_MS = 90_000;
/** For how far the store is, which is known within milliseconds or not at all. */
const MARKS_MS = 1_000;
type Range = { since: Date; until: Date };
/** From the first minute in which something was left out to the end of the last. */
export type Missing = { since: string; until: string };
export type LeftOut = { t_s: number; first_s: number; last_s: number; /** The last minute over a limit of the day; 0: none. */ last_day_s: number; left_out: number };

const leftOut = (app: AppRow, what: 'logs' | 'requests', range: Range, step: number, signal: AbortSignal): Promise<LeftOut[]> =>
  query<LeftOut>(app.orgId, 'left_out_by_time', { app: app.id, since: new Date(Math.floor(range.since.getTime() / (MIN * 1000)) * MIN * 1000), until: range.until, signal: what, step }, { signal });

type Span = [from: number, to: number, left_out: number];
/** Times that touch or overlap are one, the earliest first. */
function joined(spans: Span[]): Span[] {
  const all: Span[] = [];
  for (const [from, to, n] of spans.sort((a, b) => a[0] - b[0])) {
    const last = all.at(-1);
    if (last && from <= last[1]) { last[1] = Math.max(last[1], to); last[2] += n; } else all.push([from, to, n]);
  }
  return all;
}

/** One interval for steps that follow each other, at most one a step, and one from where the store ends. */
function missingOf(steps: LeftOut[], { since, until }: Range, stored: Date): Missing[] {
  const spans = steps.map((s): Span => [Math.max(s.first_s * 1000, since.getTime()), Math.min((s.last_s + MIN) * 1000, until.getTime()), 0]);
  if (until.getTime() - stored.getTime() > BEHIND_MS) spans.push([Math.max(stored.getTime(), since.getTime()), until.getTime(), 0]);
  return joined(spans).map(([from, to]) => ({ since: isoOf(from), until: isoOf(to) }));
}

/** The same, with how much was left out, and to the end of the day where that was over the day's limit: it goes on until then. */
export const cappedOf = (steps: LeftOut[], since: number): Array<Missing & { left_out: number }> =>
  joined(steps.map((s) => [Math.max(s.first_s * 1000, since), Math.max((s.last_s + MIN) * 1000, s.last_day_s ? nextDay(s.last_day_s * 1000) : 0), s.left_out]))
    .map(([from, to, left_out]) => ({ since: isoOf(from), until: isoOf(to), left_out }));

/**
 * What the counts of a time lack. `missing`: what was left out by app and minute, and what is not stored yet.
 * `uncertain_before`: rows of the whole region were lost, last at that moment, and nobody can say whose or of when, so
 * any count of a time before it can be too low; the end of the time asked for when nobody says how far the store is.
 */
export async function lacking(app: AppRow, what: 'logs' | 'requests', range: Range, step: number, signal: AbortSignal): Promise<{ left: LeftOut[]; missing: Missing[]; uncertain_before: string | null }> {
  const [left, stored] = await Promise.all([leftOut(app, what, range, step, signal), Promise.race([storedUntil(what), Bun.sleep(MARKS_MS).then(() => null)])]);
  const lost = stored ? stored.lost_at?.getTime() ?? 0 : Infinity;
  return { left, missing: missingOf(left, range, stored?.until ?? range.until), uncertain_before: lost > range.since.getTime() ? isoOf(Math.min(lost, range.until.getTime())) : null };
}
