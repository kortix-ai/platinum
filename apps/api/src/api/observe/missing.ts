// When part of what an app printed or answered was not stored. Without it a chart shows such a time as a quiet one.
import type { AppRow } from '../../apps/state';
import { query } from '../../telemetry/store';
import { isoOf } from './params';

const MIN = 60;
/** From the first minute in which something was left out to the end of the last. */
export type Missing = { since: string; until: string };
export type LeftOut = { t_s: number; first_s: number; last_s: number; /** The last minute over a limit of the day; 0: none. */ last_day_s: number; left_out: number };

export const leftOut = (app: AppRow, what: 'logs' | 'requests', range: { since: Date; until: Date }, step: number, signal: AbortSignal): Promise<LeftOut[]> =>
  query<LeftOut>(app.orgId, 'left_out_by_time', { app: app.id, since: new Date(Math.floor(range.since.getTime() / (MIN * 1000)) * MIN * 1000), until: range.until, signal: what, step }, { signal });

/** One interval for steps that follow each other; at most one a step. */
export function missingOf(steps: LeftOut[], { since, until }: { since: Date; until: Date }): Missing[] {
  const all: [from: number, to: number][] = [];
  for (const s of steps) {
    const last = all.at(-1), from = Math.max(s.first_s * 1000, since.getTime()), to = Math.min((s.last_s + MIN) * 1000, until.getTime());
    if (last && from <= last[1]) last[1] = to; else all.push([from, to]);
  }
  return all.map(([from, to]) => ({ since: isoOf(from), until: isoOf(to) }));
}
