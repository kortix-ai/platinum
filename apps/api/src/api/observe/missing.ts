// When part of what an app printed or answered was not stored. Without it a chart shows such a time as a quiet one.
import type { AppRow } from '../../apps/state';
import { query } from '../../telemetry/store';
import { isoOf, nextDay } from './params';

const MIN = 60;
/** From the first minute in which something was left out to the end of the last. */
export type Missing = { since: string; until: string };
export type LeftOut = { t_s: number; first_s: number; last_s: number; /** The last minute over a limit of the day; 0: none. */ last_day_s: number; left_out: number };

export const leftOut = (app: AppRow, what: 'logs' | 'requests', range: { since: Date; until: Date }, step: number, signal: AbortSignal): Promise<LeftOut[]> =>
  query<LeftOut>(app.orgId, 'left_out_by_time', { app: app.id, since: new Date(Math.floor(range.since.getTime() / (MIN * 1000)) * MIN * 1000), until: range.until, signal: what, step }, { signal });

type Span = [from: number, to: number, left_out: number];
/** Times that touch or overlap are one. The earliest first, as they come. */
function joined(spans: Span[]): Span[] {
  const all: Span[] = [];
  for (const [from, to, n] of spans) {
    const last = all.at(-1);
    if (last && from <= last[1]) { last[1] = Math.max(last[1], to); last[2] += n; } else all.push([from, to, n]);
  }
  return all;
}

/** One interval for steps that follow each other; at most one a step. */
export const missingOf = (steps: LeftOut[], { since, until }: { since: Date; until: Date }): Missing[] =>
  joined(steps.map((s) => [Math.max(s.first_s * 1000, since.getTime()), Math.min((s.last_s + MIN) * 1000, until.getTime()), 0]))
    .map(([from, to]) => ({ since: isoOf(from), until: isoOf(to) }));

/** The same, with how much was left out, and to the end of the day where that was over the day's limit: it goes on until then. */
export const cappedOf = (steps: LeftOut[], since: number): Array<Missing & { left_out: number }> =>
  joined(steps.map((s) => [Math.max(s.first_s * 1000, since), Math.max((s.last_s + MIN) * 1000, s.last_day_s ? nextDay(s.last_day_s * 1000) : 0), s.left_out]))
    .map(([from, to, left_out]) => ({ since: isoOf(from), until: isoOf(to), left_out }));
