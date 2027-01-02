// When a cron job is due, by the clock on the wall of its time zone. cronExpr.ts reads the expression and knows UTC only.
//
// Twice a year a zone's clock jumps, and a job must neither be lost nor run twice for it:
//   - a time that the jump leaves out (02:30 on the night the clock goes from 02:00 to 03:00) is due right after it, once,
//     however many of the job's times were left out;
//   - a time that comes twice is due the first time only;
//   - a job of every hour goes by hours that pass, not by the clock's name for them: it is due in both of two equal hours,
//     and not for one that never was.
import { CronError, nextCronRun, parseCron, type Cron } from '../cronExpr';

const MINUTE = 60_000, DAY = 86_400_000;

const clocks = new Map<string, Intl.DateTimeFormat>();
function clockOf(zone: string): Intl.DateTimeFormat {
  let f = clocks.get(zone);
  if (!f) {
    try { f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }); }
    catch { throw new CronError(`'${zone}' is not a time zone; use a name like Europe/Berlin, or UTC`); }
    // There are a few hundred names, in any mix of capitals.
    if (clocks.size >= 1000) clocks.clear();
    clocks.set(zone, f);
  }
  return f;
}

/** What the wall clock shows at `t`, as the UTC time that reads the same. */
function wallAt(zone: string, t: number): number {
  const p: Record<string, number> = {};
  for (const { type, value } of clockOf(zone).formatToParts(t)) p[type] = Number(value);
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
}
/** How far the wall clock is ahead of UTC at `t`. */
const ahead = (zone: string, t: number): number => wallAt(zone, t) - Math.floor(t / 1000) * 1000;

/** The first minute after `from` at which the clock is no longer as far ahead as it was then. It has jumped by `to`. */
function jumpBetween(zone: string, from: number, to: number): number {
  const was = ahead(zone, from);
  let lo = Math.floor(from / MINUTE), hi = Math.ceil(to / MINUTE);
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (ahead(zone, mid * MINUTE) === was) lo = mid; else hi = mid;
  }
  return hi * MINUTE;
}

/** The first time the wall clock shows `wall`; the end of the jump, when one leaves it out. */
function firstAt(zone: string, wall: number): number {
  const before = wall - ahead(zone, wall - DAY), after = wall - ahead(zone, wall + DAY);
  const shown = [before, after].filter((t) => wallAt(zone, t) === wall);
  return shown.length ? Math.min(...shown) : jumpBetween(zone, Math.min(before, after), Math.max(before, after));
}

const nextWall = (c: Cron, wall: number): number | null => nextCronRun(c, new Date(wall))?.getTime() ?? null;

/** The first time strictly after `after` that the job is due in `zone`; null if there is none within 8 years. */
export function nextDue(c: Cron, zone: string, after: Date): Date | null {
  let from = after.getTime();
  if (c.hour.size < 24) {
    let wall: number | null = wallAt(zone, from);
    // One whose first time has gone by is the second of two, or was left out by a jump that is over.
    while ((wall = nextWall(c, wall)) !== null) {
      const t = firstAt(zone, wall);
      if (t > after.getTime()) return new Date(t);
    }
    return null;
  }
  for (;;) {
    const off = ahead(zone, from), wall = nextWall(c, from + off);
    if (wall === null) return null;
    const t = wall - off;
    if (ahead(zone, t) === off) return new Date(t);
    // The clock jumps on the way there. Go on from the jump, the minute it ends at included.
    from = jumpBetween(zone, from, t);
    const off2 = ahead(zone, from), first = nextWall(c, from + off2 - MINUTE);
    if (first === from + off2) return new Date(from);
  }
}

/** The same for an expression as it is stored. Throws CronError with what is wrong with either. */
export function nextCronTime(schedule: string, zone: string, after: Date): Date | null {
  const c = parseCron(schedule);
  clockOf(zone);
  return nextDue(c, zone, after);
}

/** The least time there can be between two times of an expression: within a day, or from the last of one to the first of the next. */
export function leastGap(schedule: string): number {
  const c = parseCron(schedule), at = [...c.hour].flatMap((h) => [...c.minute].map((m) => h * 60 + m)).sort((a, b) => a - b);
  return Math.min(...at.map((t, i) => (at[i + 1] ?? at[0]! + 24 * 60) - t)) * MINUTE;
}
