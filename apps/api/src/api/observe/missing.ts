// When part of what an app printed or answered was not stored. Without it a chart shows such a time as a quiet one.
import type { AppRow } from '../../apps/state';
import { LINGER_MS, MARK_KEPT_MS, MARK_MS, TELL_MS } from '../../telemetry/limits';
import { FLUSH_MS } from '../../telemetry/requests';
import { query, storedUntil } from '../../telemetry/store';
import { isoOf, nextDay } from './params';

const MIN = 60;
/**
 * A store no further behind than this is not behind. What is left out of any app, over a limit of the day or by sampling,
 * holds all of the region back to the start of its minute until it is told. The longest that takes, one after the other:
 * the minute, until its counters are handed over, until it is told, on the disk of the box, until the next mark, and until
 * the mark is asked for again here. The rest is for the store itself.
 */
const BEHIND_MS = MIN * 1000 + FLUSH_MS + TELL_MS + LINGER_MS + MARK_MS + MARK_KEPT_MS + 9_000;
/** For how far the store is, which is known within milliseconds or not at all. */
const MARKS_MS = 1_000;
type Range = { since: Date; until: Date };
/** Times one answer lists. Past it the closest are one (left_out_by_time). */
const MISSING_MAX = 100;
/** From the first minute in which something was left out to the end of the last. */
export type Missing = { since: string; until: string };
/** Minutes that follow each other. */
export type LeftOut = { first_s: number; last_s: number; /** The last minute over a limit of the day; 0: none. */ last_day_s: number; left_out: number };

/** One fewer than an answer lists: the last can be what is not stored yet. */
const leftOut = (app: AppRow, what: 'logs' | 'requests', range: Range, signal: AbortSignal): Promise<LeftOut[]> =>
  query<LeftOut>(app.orgId, 'left_out_by_time', { app: app.id, since: new Date(Math.floor(range.since.getTime() / (MIN * 1000)) * MIN * 1000), until: range.until, signal: what, most: MISSING_MAX - 1 }, { signal });

/** Beside what was left out, what comes after the store ends: one time with whatever is left out of that. */
function missingOf(left: LeftOut[], { since, until }: Range, stored: Date): Missing[] {
  const times = left.map((l): [from: number, to: number] => [Math.max(l.first_s * 1000, since.getTime()), Math.min((l.last_s + MIN) * 1000, until.getTime())]);
  if (until.getTime() - stored.getTime() > BEHIND_MS) {
    let from = Math.max(stored.getTime(), since.getTime());
    while (times.length && times.at(-1)![1] >= from) from = Math.min(from, times.pop()![0]);
    times.push([from, until.getTime()]);
  }
  return times.map(([from, to]) => ({ since: isoOf(from), until: isoOf(to) }));
}

/** The same, with how much was left out, and to the end of the day where that was over the day's limit: it goes on until then. Times that then touch are one. */
export function cappedOf(left: LeftOut[], since: number): Array<Missing & { left_out: number }> {
  const all: [from: number, to: number, left_out: number][] = [];
  for (const l of left) {
    const last = all.at(-1), from = Math.max(l.first_s * 1000, since), to = Math.max((l.last_s + MIN) * 1000, l.last_day_s ? nextDay(l.last_day_s * 1000) : 0);
    if (last && from <= last[1]) { last[1] = Math.max(last[1], to); last[2] += l.left_out; } else all.push([from, to, l.left_out]);
  }
  return all.map(([from, to, left_out]) => ({ since: isoOf(from), until: isoOf(to), left_out }));
}

/**
 * What the counts of a time lack. `missing`: what was left out by app and minute, and what is not stored yet.
 * `uncertain_before`: rows of the whole region were lost, last at that moment, and nobody can say whose or of when, so
 * any count of a time before it can be too low; the end of the time asked for when nobody says how far the store is.
 */
export async function lacking(app: AppRow, what: 'logs' | 'requests', range: Range, signal: AbortSignal): Promise<{ left: LeftOut[]; missing: Missing[]; uncertain_before: string | null }> {
  const [left, stored] = await Promise.all([leftOut(app, what, range, signal), Promise.race([storedUntil(what), Bun.sleep(MARKS_MS).then(() => null)])]);
  const lost = stored ? stored.lost_at?.getTime() ?? 0 : Infinity;
  return { left, missing: missingOf(left, range, stored?.until ?? range.until), uncertain_before: lost > range.since.getTime() ? isoOf(Math.min(lost, range.until.getTime())) : null };
}
