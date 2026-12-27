// An app may store so many spans a day (limits.ts DAY). Taken as they come, a busy app's are all of the first hours, and
// for the rest of the day nobody sees what it does. So its day is handed out evenly: while an app is ahead of that, one
// trace in 2, 4, 8… is kept, and each of its rows says of how many it is (`one_of`). Which one is said by its id alone
// (sampling.ts); how many is the only thing that is decided here.
import type { Span } from '../apps/otlp';
import { type Allowance, APPS_A_DAY, DAY } from './limits';
import { MOST, keptTo } from './sampling';

const DAY_MS = 86_400_000;
/** Of a day's amount: what is there from the start, and what is handed out evenly on top. The rest is what being ahead of it takes. */
const HEAD_START = 0.1, EVENLY = 0.75;
/** Half as many for each such part of a day's amount that an app is ahead. */
const STEP = 0.015;
/** More are kept again only when nothing asked for so few for this long. A trace that is still coming in loses its rest
 *  when fewer are kept, and at the edge between two shares that would be every other minute: of traces that take a minute,
 *  one in five is then kept in part, and with this one in thirty (pace.test.ts aDay). */
const HOLD_MS = 30 * 60_000;

export type Left = Allowance & { by: 'app_day' | 'org_day' };

/** One trace in how many to keep, with this much left of the day. */
export function oneOf(left: Left, now: number): number {
  const day = DAY.spans[left.by === 'org_day' ? 'org' : 'app'];
  const used = 1 - Math.min(left.rows / day.rows, left.bytes / day.bytes), ahead = used - HEAD_START - EVENLY * (now % DAY_MS) / DAY_MS;
  return ahead > 0 ? Math.min(MOST, 2 ** Math.ceil(ahead / STEP)) : 1;
}

/** Leaves out the traces that are not kept, and says of how many each that is left is one. */
export function pace(left: (org: string, app: string) => Left, now: () => number = Date.now) {
  /** The apps some are left out of, and when it was last so that no more could be kept. */
  const held = new Map<string, { n: number; at: number }>();
  return (org: string, app: string, spans: Span[]): { spans: Span[]; oneOf: number } => {
    const at = now(), was = held.get(app), wanted = oneOf(left(org, app), at), n = was && wanted < was.n && at - was.at < HOLD_MS ? was.n : wanted;
    // All of them forgotten is more kept for a moment, and nothing else.
    if (held.size > APPS_A_DAY) held.clear();
    if (n === 1) held.delete(app); else if (n === wanted) held.set(app, { n, at });
    return { spans: n === 1 ? spans : spans.filter((s) => keptTo(s.traceId) >= n), oneOf: n };
  };
}
