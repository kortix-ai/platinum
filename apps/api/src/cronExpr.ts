// Five-field cron expressions for sandbox schedules, evaluated in UTC.
//
//   minute hour day-of-month month day-of-week
//
// Each field takes `*`, a number, a range `a-b`, a step `*/n` or `a-b/n`, and
// comma lists of those. Months and weekdays also take three-letter names
// (JAN, MON); weekday 0 and 7 are both Sunday. As in Vixie cron, when both
// day fields are restricted a day matches if EITHER matches. The @hourly,
// @daily (@midnight), @weekly, @monthly and @yearly (@annually) aliases are
// accepted. Seconds, `L`, `W`, `#` and `?` are not.

export class CronError extends Error {}

export interface Cron {
  minute: ReadonlySet<number>;
  hour: ReadonlySet<number>;
  dom: ReadonlySet<number>;
  month: ReadonlySet<number>;
  dow: ReadonlySet<number>;
  domStar: boolean;
  dowStar: boolean;
}

const ALIASES: Record<string, string> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
};
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

function value(token: string, name: string, lo: number, hi: number, names?: string[], namesFrom = 0): number {
  const up = token.toUpperCase();
  if (names) {
    const i = names.indexOf(up);
    if (i >= 0) return i + namesFrom;
  }
  if (!/^\d{1,2}$/.test(token)) throw new CronError(`${name}: '${token}' is not a number`);
  const n = Number(token);
  if (n < lo || n > hi) throw new CronError(`${name}: ${n} is outside ${lo}-${hi}`);
  return n;
}

function field(text: string, name: string, lo: number, hi: number, names?: string[], namesFrom = 0): { set: Set<number>; star: boolean } {
  const set = new Set<number>();
  let star = false;
  for (const part of text.split(',')) {
    if (part === '') throw new CronError(`${name}: empty list item`);
    const [range, stepText, extra] = part.split('/');
    if (extra !== undefined) throw new CronError(`${name}: '${part}' has two steps`);
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d{1,2}$/.test(stepText) || Number(stepText) < 1) throw new CronError(`${name}: step '${stepText}' must be a number from 1`);
      step = Number(stepText);
    }
    let a: number;
    let b: number;
    if (range === '*') {
      a = lo; b = hi;
      if (stepText === undefined) star = true;
    } else if (range.includes('-')) {
      const [x, y, more] = range.split('-');
      if (more !== undefined || !x || !y) throw new CronError(`${name}: '${range}' is not a range`);
      a = value(x, name, lo, hi, names, namesFrom);
      b = value(y, name, lo, hi, names, namesFrom);
      if (a > b) throw new CronError(`${name}: range ${range} runs backwards`);
    } else {
      a = value(range, name, lo, hi, names, namesFrom);
      b = stepText === undefined ? a : hi;
    }
    for (let v = a; v <= b; v += step) set.add(v);
  }
  return { set, star };
}

/** Parses a five-field expression or an alias; throws CronError with the reason. */
export function parseCron(expr: string): Cron {
  if (typeof expr !== 'string') throw new CronError('cron must be a string');
  const text = expr.trim();
  if (text.length > 200) throw new CronError('cron is longer than 200 characters');
  const expanded = ALIASES[text.toLowerCase()] ?? text;
  if (expanded.startsWith('@')) throw new CronError(`unknown alias '${text}'`);
  const parts = expanded.split(/\s+/);
  if (parts.length !== 5) throw new CronError(`cron needs 5 fields (minute hour day-of-month month day-of-week), got ${parts.length}`);
  const minute = field(parts[0], 'minute', 0, 59);
  const hour = field(parts[1], 'hour', 0, 23);
  const dom = field(parts[2], 'day-of-month', 1, 31);
  const month = field(parts[3], 'month', 1, 12, MONTHS, 1);
  const dowRaw = field(parts[4], 'day-of-week', 0, 7, DAYS, 0);
  const dow = new Set([...dowRaw.set].map((d) => (d === 7 ? 0 : d)));
  const cron: Cron = { minute: minute.set, hour: hour.set, dom: dom.set, month: month.set, dow, domStar: dom.star, dowStar: dowRaw.star };
  if (!nextCronRun(cron, new Date(Date.UTC(2000, 0, 1)))) throw new CronError(`'${text}' never matches a date`);
  return cron;
}

function dayMatches(c: Cron, d: Date): boolean {
  const domOk = c.dom.has(d.getUTCDate());
  const dowOk = c.dow.has(d.getUTCDay());
  if (c.domStar && c.dowStar) return true;
  if (c.domStar) return dowOk;
  if (c.dowStar) return domOk;
  return domOk || dowOk;
}

/** The first minute strictly after `after` that matches, in UTC; null if none within 8 years (an impossible date). */
export function nextCronRun(c: Cron, after: Date): Date | null {
  const t = new Date(after.getTime());
  t.setUTCSeconds(0, 0);
  t.setUTCMinutes(t.getUTCMinutes() + 1);
  const limit = after.getTime() + 8 * 366 * 86_400_000;
  while (t.getTime() <= limit) {
    if (!c.month.has(t.getUTCMonth() + 1)) {
      t.setUTCMonth(t.getUTCMonth() + 1, 1);
      t.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (!dayMatches(c, t)) {
      t.setUTCDate(t.getUTCDate() + 1);
      t.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (!c.hour.has(t.getUTCHours())) {
      t.setUTCHours(t.getUTCHours() + 1, 0, 0, 0);
      continue;
    }
    if (!c.minute.has(t.getUTCMinutes())) {
      t.setUTCMinutes(t.getUTCMinutes() + 1, 0, 0);
      continue;
    }
    return t;
  }
  return null;
}
