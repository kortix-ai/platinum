// When part of what an app printed or answered was not stored. Without it a chart shows such a time as a quiet one.
import type { AppRow } from '../../apps/state';
import { query } from '../../telemetry/store';
import { isoOf, nextDay } from './params';

const MIN = 60;
/** Times one answer lists. Past it the closest are one (left_out_by_time). */
export const MISSING_MAX = 100;
/** From the first minute in which something was left out to the end of the last. */
export type Missing = { since: string; until: string };
/** Minutes that follow each other. */
export type LeftOut = { first_s: number; last_s: number; /** The last minute over a limit of the day; 0: none. */ last_day_s: number; left_out: number };

export const leftOut = (app: AppRow, what: 'logs' | 'requests', range: { since: Date; until: Date }, signal: AbortSignal): Promise<LeftOut[]> =>
  query<LeftOut>(app.orgId, 'left_out_by_time', { app: app.id, since: new Date(Math.floor(range.since.getTime() / (MIN * 1000)) * MIN * 1000), until: range.until, signal: what, most: MISSING_MAX }, { signal });

export const missingOf = (left: LeftOut[], { since, until }: { since: Date; until: Date }): Missing[] =>
  left.map((l) => ({ since: isoOf(Math.max(l.first_s * 1000, since.getTime())), until: isoOf(Math.min((l.last_s + MIN) * 1000, until.getTime())) }));

/** The same, with how much was left out, and to the end of the day where that was over the day's limit: it goes on until then. Times that then touch are one. */
export function cappedOf(left: LeftOut[], since: number): Array<Missing & { left_out: number }> {
  const all: [from: number, to: number, left_out: number][] = [];
  for (const l of left) {
    const last = all.at(-1), from = Math.max(l.first_s * 1000, since), to = Math.max((l.last_s + MIN) * 1000, l.last_day_s ? nextDay(l.last_day_s * 1000) : 0);
    if (last && from <= last[1]) { last[1] = Math.max(last[1], to); last[2] += l.left_out; } else all.push([from, to, l.left_out]);
  }
  return all.map(([from, to, left_out]) => ({ since: isoOf(from), until: isoOf(to), left_out }));
}
