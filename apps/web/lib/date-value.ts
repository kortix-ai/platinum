// Value plumbing for <DatePicker> (components/date-picker.tsx).
//
// This module is the picker's compatibility contract, kept React-free so it can
// be unit-tested on its own. The picker replaced native <input type="date"> and
// <input type="datetime-local"> fields whose emitted strings existing callers
// already parse, so those strings must stay byte-identical:
//
//     date-only → 'YYYY-MM-DD'
//     with time → 'YYYY-MM-DDTHH:mm'   (no seconds, no 'Z')
//
// The missing 'Z' is load-bearing. `new Date('2026-07-30T09:30')` is interpreted
// in the runtime's LOCAL zone, which is exactly what datetime-local meant and
// what the admin promotion form relies on. Appending 'Z' here would silently
// shift every promotion window by the operator's UTC offset.
//
// Local-time discipline: every 'YYYY-MM-DD' is built from getFullYear/getMonth/
// getDate, never from toISOString().slice(0, 10). The latter converts to UTC
// first, so for anyone west of UTC after ~19:00 local it reports TOMORROW — the
// classic date-picker off-by-one. See the dateStr/isoDateStr test contrast.

const p2 = (n: number) => String(n).padStart(2, '0');

/** 'YYYY-MM-DD' for a Date, read off its LOCAL calendar fields. */
export function dateStr(d: Date): string {
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

/** 'HH:mm' for a Date, local. */
export function timeStr(d: Date): string {
  return `${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

export interface DateParts {
  /** 'YYYY-MM-DD' */
  date: string;
  /** 'HH:mm', or null when the input carried no time. */
  time: string | null;
}

/**
 * Parse a picker/native value into parts.
 *
 * Deliberately lenient on input: accepts the 'T' or a space separator, tolerates
 * trailing seconds and a 'Z' (some APIs hand back full ISO timestamps), and
 * ignores anything after the minutes. Returns null — never throws — for empty or
 * unparseable input, so a junk value from a caller degrades to "no selection"
 * instead of rendering NaN or crashing the surrounding form.
 */
export function parseValue(v: string | null | undefined): DateParts | null {
  if (!v) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(String(v));
  if (!m) return null;
  const date = `${m[1]}-${m[2]}-${m[3]}`;
  if (!isRealDate(date)) return null;
  const hh = m[4] == null ? null : Number(m[4]);
  const mm = m[5] == null ? null : Number(m[5]);
  if (hh != null && (hh > 23 || (mm as number) > 59)) return { date, time: null };
  return { date, time: m[4] ? `${m[4]}:${m[5]}` : null };
}

/** Rejects 2026-02-31 and friends: a Date round-trip that moves the day. */
export function isRealDate(date: string): boolean {
  const [y, mo, d] = date.split('-').map(Number);
  if (!y || !mo || !d || mo > 12 || d > 31) return false;
  const probe = new Date(y, mo - 1, d);
  return probe.getFullYear() === y && probe.getMonth() === mo - 1 && probe.getDate() === d;
}

/** Local-midnight Date for a 'YYYY-MM-DD'. */
export function dateFromStr(date: string): Date {
  const [y, mo, d] = date.split('-').map(Number);
  return new Date(y, mo - 1, d);
}

/**
 * Shift a 'YYYY-MM-DD' by n days.
 *
 * Uses setDate on a local-midnight Date rather than millisecond arithmetic:
 * adding 86_400_000 ms across a DST spring-forward lands at 23:00 the same day,
 * which then formats as the WRONG date. setDate is calendar-aware.
 */
export function addDays(date: string, n: number): string {
  const d = dateFromStr(date);
  d.setDate(d.getDate() + n);
  return dateStr(d);
}

/**
 * Shift a 'YYYY-MM-DD' by n months, clamping the day into the target month, so
 * Jan 31 + 1 month is Feb 28/29 rather than rolling over into March.
 */
export function addMonths(date: string, n: number): string {
  const d = dateFromStr(date);
  const day = d.getDate();
  d.setDate(1);                     // avoid the rollover before changing month
  d.setMonth(d.getMonth() + n);
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, last));
  return dateStr(d);
}

// ── bounds ───────────────────────────────────────────────────────────────────
//
// min/max may arrive date-only even in withTime mode (the API-key drawer passes
// a bare 'YYYY-MM-DD'). A day is selectable when ANY instant in it is allowed,
// so day-level checks compare date parts only and the time axis is clamped
// afterwards. Both shapes are zero-padded fixed-width, so plain string
// comparison is already chronological — no Date objects needed.

export function dayBlocked(date: string, min?: DateParts | null, max?: DateParts | null): boolean {
  if (min && date < min.date) return true;
  if (max && date > max.date) return true;
  return false;
}

/** Pull an 'HH:mm' into the bound window for a given day. */
export function clampTime(
  date: string, time: string, min?: DateParts | null, max?: DateParts | null,
): string {
  let t = time;
  if (min && min.time && date === min.date && t < min.time) t = min.time;
  if (max && max.time && date === max.date && t > max.time) t = max.time;
  return t;
}

/** Nudge a date into [min, max] so the panel opens on a reachable month. */
export function clampIntoBounds(
  date: string, min?: DateParts | null, max?: DateParts | null,
): string {
  if (min && date < min.date) return min.date;
  if (max && date > max.date) return max.date;
  return date;
}

/**
 * Build the string the picker hands back — the single place the output format is
 * decided, so the native-input parity claim has exactly one implementation.
 */
export function formatValue(
  date: string,
  opts: { withTime?: boolean; time?: string | null; min?: DateParts | null; max?: DateParts | null } = {},
): string {
  if (!date) return '';
  if (!opts.withTime) return date;
  return `${date}T${clampTime(date, opts.time || '00:00', opts.min, opts.max)}`;
}

export const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];
export const MONTHS_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** Sunday-indexed, matching Date#getDay(). */
export const DOW_ABBR = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const DOW_MICRO = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

/**
 * The six-week matrix for the month containing `cursor`.
 *
 * Always 42 cells: a month that only needs five rows still renders six, so the
 * popover is the same height every month and paging never resizes it.
 */
export function monthMatrix(cursor: string, weekStartsOn: 0 | 1 = 1): string[][] {
  const first = dateFromStr(cursor.slice(0, 8) + '01');
  const lead = (first.getDay() - weekStartsOn + 7) % 7;
  const start = addDays(dateStr(first), -lead);
  const out: string[][] = [];
  for (let w = 0; w < 6; w++) {
    const row: string[] = [];
    for (let d = 0; d < 7; d++) row.push(addDays(start, w * 7 + d));
    out.push(row);
  }
  return out;
}
