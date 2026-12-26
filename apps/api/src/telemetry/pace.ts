// An app may store so many spans a day (limits.ts DAY). Taken as they come, a busy app's are all of the first hours, and
// for the rest of the day nobody sees what it does. So its day is handed out evenly: while an app is ahead of that, one
// trace in 2, 4, 8… is kept, always a whole one, and each of its rows says of how many it is (`one_of`).
import type { Span } from '../apps/otlp';
import { type Allowance, DAY } from './limits';

const DAY_MS = 86_400_000;
/** Of a day's amount: what is there from the start, and what is handed out evenly on top. The rest is what being ahead of it takes. */
const HEAD_START = 0.1, EVENLY = 0.75;
/** Half as many for each such part of a day's amount that an app is ahead, down to one in 128. */
const STEP = 0.015, STEPS = 7;
/** Traces whose share was decided, so that all batches of one are kept or none: the last so many, up to twice that. */
const REMEMBERED = 10_000;

export type Left = Allowance & { by: 'app_day' | 'org_day' };

/** One trace in how many to keep, with this much left of the day. */
export function oneOf(left: Left, now: number): number {
  const day = DAY.spans[left.by === 'org_day' ? 'org' : 'app'];
  const used = 1 - Math.min(left.rows / day.rows, left.bytes / day.bytes), ahead = used - HEAD_START - EVENLY * (now % DAY_MS) / DAY_MS;
  return ahead > 0 ? 2 ** Math.min(STEPS, Math.ceil(ahead / STEP)) : 1;
}

/** Leaves out the traces that are not kept. `of`: one in how many each span that is left stands for. */
export function pace(left: (org: string, app: string) => Left, now: () => number = Date.now) {
  let decided = new Map<string, number>(), before = new Map<string, number>();
  return (org: string, app: string, spans: Span[]): { spans: Span[]; of: number[] } => {
    const share = oneOf(left(org, app), now()), kept: Span[] = [], of: number[] = [];
    for (const s of spans) {
      const key = `${app}\t${s.traceId}`;
      let n = decided.get(key);
      if (n === undefined) {
        if (decided.size >= REMEMBERED) { before = decided; decided = new Map(); }
        decided.set(key, n = before.get(key) ?? share);
      }
      // The end of an id is random in every SDK; what is kept of 4 is kept of 2 too.
      if (parseInt(s.traceId.slice(-8), 16) % n === 0) { kept.push(s); of.push(n); }
    }
    return { spans: kept, of };
  };
}
