// GET /v1/apps/:id/logs/search: what an app printed, as the store keeps it, over
// all its VMs, gone ones included. Newest first, a page at a time; or, with
// ?tail=, what came in since, oldest first.
import { z } from 'zod';
import { NOT_SHOWN } from '../../apps/log';
import { redact } from '../../apps/redact';
import { liveRelease } from '../../apps/deploys';
import type { AppRow } from '../../apps/state';
import { TooBroad, TooMany, query } from '../../telemetry/store';
import { appSecrets } from '../apps';
import { type Live, type Place, AHEAD_MS, BEHIND_MS, LiveZ, begin, fromNow, next, sealLive } from './live';
import { FILTERS, RANGE, SPAN_MAX, againFrom, asksForSecret, filterParams, rangeOf } from './logFilters';
import { cursorZ, isoOf, keptSince, nextDay, sealCursor } from './params';
import { inTime, late, observe } from './read';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
/** How far back the first look goes. While there are not enough lines each next one goes four times as far, up to a day. */
const SPAN = 15 * MIN;
const SPAN_MIN = 1_000;
/** For everything one answer asks the store. */
export const LOOK_MS = { max: 4_000 };
/** The most lines one query returns. At 16 KiB a line that is just under the 2 MiB the store may answer; JSON can make them longer, and then fewer are asked for. */
const CHUNK = 120;
/** The most bytes of lines in one answer, as JSON: taking the secrets out of them holds up everyone else here. */
export const ANSWER_MAX = 512 * 1024;
/** A live view leaves out what was read longer ago than this: it is no news. */
const NEWS_MS = 15 * MIN;

export type LogLine = {
  /** The same for one line however often it is asked for, or was read. */
  id: string;
  /** When it was read from the VM. */
  t: string;
  level: 'info' | 'warn' | 'error';
  /** Printed by the app, or said by the platform about it. */
  source: 'app' | 'platform';
  text: string;
  /** Null: said of the app, not of one VM. */
  vm: string | null;
  /** Null: not known. */
  release: number | null;
  trace: string | null;
  /** Bytes left out at the end of a line that was too long to keep. */
  cut: number;
};
/** One time without a gap, as in every list of what was left out. */
export type Capped = { since: string; until: string; bytes: number };
export type LogSearch = {
  lines: LogLine[];
  /** Goes on where this answer stopped. Null: that is all. */
  older: string | null;
  /** How far back this answer looked. */
  searched_to: string;
  /** Send it back as `tail` for what comes in from now on. Null for a time that has an end. */
  tail: string | null;
  kept_since: string;
  /** Log text of the range asked for that was left out, over a daily limit: `until` is still ahead while that goes on. */
  capped: Capped[];
};

export type LogTail = {
  lines: LogLine[];
  tail: string;
  /** There are others already: ask again at once. */
  more: boolean;
  /** It was so far behind that lines before these were left out, or can have been. */
  skipped: boolean;
};

type Row = { id: string; at_ms: number; arrived_ms: number; vm: string; vm_boot: string; place: string; event: string; release_seq: number; said_by: 'app' | 'platform'; tone: string; trace: string; body: string; cut: number };

const Ms = z.number().int().min(0).max(8.64e15);
const Older = z.strictObject({ s: Ms, u: Ms, p: z.tuple([Ms, z.string().max(128), z.string().max(128), z.string().regex(/^\d{1,20}$/), z.string().max(256)]) })
  // A search ends when it was asked for, looks back no further than one may, and has got to a time in between.
  .refine(({ s, u, p: [at] }) => s <= u && u - s <= SPAN_MAX && u <= Date.now() + AHEAD_MS && at >= s && at <= u + 1);

const limit = z.string().regex(/^\d{1,4}$/).transform(Number).pipe(z.number().int().min(1).max(1000)).default(200);
const Search = z.strictObject({
  ...RANGE, ...FILTERS, limit,
  cursor: cursorZ(Older).optional(),
});
const Follow = z.strictObject({ ...FILTERS, limit, tail: LiveZ });
/** Before every line of this millisecond. */
const before = (ms: number): Place => [ms, '', '', '0', ''];
const placeOf = (r: Row): Place => [r.at_ms, r.vm, r.vm_boot, r.place, r.event];

/** Without the lines of which a copy was read, or stored, before: those are the same line again. A copy from before `kept` is none: nothing shows it. */
async function firsts(app: AppRow, rows: Row[], kept: number, signal: AbortSignal, by: 'at_ms' | 'arrived_ms'): Promise<Row[]> {
  if (!rows.length) return rows;
  const times = rows.map((r) => r.at_ms), places = rows.map((r) => BigInt(r.place));
  const least = (of: bigint[]) => of.reduce((a, b) => (b < a ? b : a)), most = (of: bigint[]) => of.reduce((a, b) => (b > a ? b : a));
  const seen = await query<{ id: string; copies: { at_ms: number; arrived_ms: number }[] }>(app.orgId, 'logs_copies', {
    app: app.id, from: new Date(Math.max(kept, againFrom(Math.min(...times)))), until: new Date(Math.max(...times) + (by === 'arrived_ms' ? NEWS_MS : 0)), ids: rows.map((r) => r.id), pos_min: String(least(places)), pos_max: String(most(places)),
  }, { signal });
  const copies = new Map(seen.map((s) => [s.id, s.copies]));
  return rows.filter((r) => !copies.get(r.id)?.some((c) => c[by] < r[by] && c.at_ms >= againFrom(r.at_ms)));
}

/**
 * Lines as they are shown. Secrets were taken out before they were stored; those
 * the app has now are taken out again, as one can have become secret since.
 */
function shown(rows: Row[], secrets: string[] | null, q: string): LogLine[] {
  const texts = secrets ? redactLines(rows.map((r) => r.body), secrets) : rows.map((r) => (r.said_by === 'app' ? NOT_SHOWN.trim() : r.body));
  const want = q.toLowerCase();
  return rows.flatMap((r, i) => {
    const text = texts[i]!;
    // Found by what is not shown: to return it would say what was hidden.
    if (want && text !== r.body && !text.toLowerCase().includes(want) && r.trace !== want && r.vm !== q) return [];
    return [{
      id: r.id, t: isoOf(r.at_ms), level: r.tone === 'warn' || r.tone === 'error' ? r.tone : 'info', source: r.said_by, text,
      vm: r.vm || null, release: r.release_seq || null, trace: r.trace || null, cut: r.cut,
    }];
  });
}
/** Each line without its secrets, all in one pass: a pass costs the same for one line as for a thousand. */
export function redactLines(lines: string[], secrets: string[]): string[] {
  // Of a secret of several lines, those of its lines that redact() would look for alone.
  const single = secrets.flatMap((s) => (/[\r\n]/.test(s.trim()) ? s.split(/[\r\n]+/).filter((l) => l.trim().length >= 6) : [s]));
  const out = redact(lines.join('\n'), single).split('\n');
  return out.length === lines.length ? out : lines.map((l) => redact(l, single));
}

async function cappedIn(app: AppRow, { since, until }: { since: number; until: number }, signal: AbortSignal): Promise<Capped[]> {
  const days = await query<{ first_s: number; left_out: number }>(app.orgId, 'logs_capped', { app: app.id, since: new Date(since - (since % MIN)), until: new Date(until) }, { signal });
  const all: [from: number, to: number, bytes: number][] = [];
  for (const d of days) {
    // What is over a day's limit is left out until the day ends.
    const from = Math.max(d.first_s * 1000, since), to = nextDay(d.first_s * 1000), last = all.at(-1);
    if (last && from <= last[1]) { last[1] = to; last[2] += d.left_out; } else all.push([from, to, d.left_out]);
  }
  return all.map(([from, to, bytes]) => ({ since: isoOf(from), until: isoOf(to), bytes }));
}

async function search(app: AppRow, p: z.infer<typeof Search>, signal: AbortSignal): Promise<LogSearch> {
  const now = Date.now(), kept = keptSince('logs', now);
  const { since, until } = p.cursor ? { since: Math.max(p.cursor.s, kept), until: p.cursor.u } : rangeOf(p, now);
  const secrets = appSecrets(app, await liveRelease(app)), filters = filterParams(p);
  const lines: LogLine[] = [], have = new Set<string>(), read: Row[] = [];
  // Everything asked for is after `at` or in `lines`.
  let at: Place = p.cursor?.p ?? before(until + 1), taken = 0, bytes = 0, full = false;
  const all = () => at[0] < since || (at[0] === since && at.join() === before(since).join());
  const time = AbortSignal.timeout(LOOK_MS.max), by = AbortSignal.any([signal, time]);
  const capped = p.cursor ? [] : await inTime(time, signal, () => cappedIn(app, { since, until }, by));
  let looked = false, span = SPAN, spanMax = DAY, page = CHUNK;
  if (!asksForSecret(filters.q, secrets)) while (!full && !all()) {
    const from = Math.max(since, at[0] - span), limit = Math.min(page, p.limit - lines.length);
    let rows: Row[], news: Row[];
    try {
      rows = await query<Row>(app.orgId, 'logs_before', { app: app.id, from: new Date(from), at: new Date(at[0]), at_vm: at[1], at_boot: at[2], at_pos: at[3], at_event: at[4], limit, ...filters }, { signal: by });
      news = await firsts(app, rows, kept, by, 'at_ms');
    } catch (e) {
      // Too much for one question: ask for fewer lines, or for those of a shorter time.
      if (e instanceof TooBroad && !time.aborted && (e.answer ? page > 1 : span > SPAN_MIN)) {
        if (e.answer) page = Math.ceil(page / 2); else span = spanMax = Math.max(SPAN_MIN, span / 4);
        continue;
      }
      if (looked && (time.aborted || e instanceof TooBroad || e instanceof TooMany)) break;
      throw late(e, time, signal);
    }
    looked = true;
    read.push(...rows);
    // As many of them as may be masked in one answer, and one at least.
    let n = 0;
    for (; n < news.length; n++) {
      const size = encoded(news[n]!.body);
      if (taken && taken + size > ANSWER_MAX) break;
      taken += size;
    }
    let cut = n < news.length;
    // A line that was stored twice as it is comes once. One read again after a day has its id too, and another time.
    const key = (id: string, t: string) => `${id} ${t}`, places = new Map(news.map((r) => [key(r.id, isoOf(r.at_ms)), r]));
    for (const l of shown(news.slice(0, n), secrets, filters.q)) {
      if (have.has(key(l.id, l.t))) continue;
      // Masking can make a line longer.
      const size = encoded(l);
      if (lines.length && bytes + size > ANSWER_MAX) { n = 0; cut = true; break; }
      lines.push(l); have.add(key(l.id, l.t)); bytes += size;
      at = placeOf(places.get(key(l.id, l.t))!);
    }
    if (cut) { if (n) at = placeOf(news[n - 1]!); break; }
    // Fewer than there is room for: that was all of this time.
    if (rows.length === limit) at = placeOf(rows.at(-1)!);
    else { at = before(from); span = Math.min(span * 4, spanMax); }
    full = lines.length >= p.limit;
    if (time.aborted) break;
  }
  else at = before(since);
  return {
    lines, older: all() ? null : sealCursor({ s: since, u: until, p: at } satisfies z.infer<typeof Older>),
    tail: p.cursor || p.until !== undefined ? null : sealLive(begin(read, at, now)),
    searched_to: isoOf(Math.max(since, Math.min(at[0], until))), kept_since: isoOf(kept),
    capped,
  };
}

/** The lines still to come of a live view, as they arrived, up to `max` and what one answer may mask. `news`: those that are no copy. */
async function arrived(app: AppRow, v: Live, max: number, filters: ReturnType<typeof filterParams>, now: number, time: AbortSignal, signal: AbortSignal): Promise<{ read: Row[]; news: Set<string>; more: boolean }> {
  const read: Row[] = [], news = new Set<string>(), by = AbortSignal.any([signal, time]), older = v.older ?? { at: 0, p: before(0) };
  for (let from = v.from, bytes = 0, page = CHUNK; ;) {
    const limit = Math.min(page, max - read.length);
    let rows: Row[], first: Set<Row>;
    try {
      rows = await query<Row>(app.orgId, 'logs_after', {
        app: app.id, since: new Date(now - NEWS_MS), until: new Date(now + AHEAD_MS), after: new Date(from[0]), after_ts: new Date(from[1]), after_vm: from[2], after_boot: from[3], after_pos: from[4], after_event: from[5],
        seen: v.seen.map(([, id]) => String(id)), older_at: new Date(older.at), older_ts: new Date(older.p[0]), older_vm: older.p[1], older_boot: older.p[2], older_pos: older.p[3], older_event: older.p[4], limit, ...filters,
      }, { signal: by });
      first = new Set(await firsts(app, rows, keptSince('logs', now), by, 'arrived_ms'));
    } catch (e) {
      if (e instanceof TooBroad && e.answer && page > 1 && !time.aborted) { page = Math.ceil(page / 2); continue; }
      if (read.length && (time.aborted || e instanceof TooBroad || e instanceof TooMany)) return { read, news, more: true };
      throw late(e, time, signal);
    }
    for (const r of rows) {
      const size = encoded(r.body);
      if (read.length && bytes + size > ANSWER_MAX) return { read, news, more: true };
      read.push(r); bytes += size;
      if (first.has(r)) news.add(r.id);
    }
    if (rows.length < limit) return { read, news, more: false };
    if (read.length >= max) return { read, news, more: true };
    const last = rows.at(-1)!;
    from = [last.arrived_ms, last.at_ms, last.vm, last.vm_boot, last.place, last.event];
  }
}

async function follow(app: AppRow, p: z.infer<typeof Follow>, signal: AbortSignal): Promise<LogTail> {
  const now = Date.now(), secrets = appSecrets(app, await liveRelease(app)), filters = filterParams(p);
  if (asksForSecret(filters.q, secrets)) return { lines: [], tail: sealLive(next(p.tail, [], false, now)), more: false, skipped: false };
  const time = AbortSignal.timeout(LOOK_MS.max);
  // Away for longer than a live view goes back: lines from before that can be missing, and nobody looks whether any are.
  let from = p.tail, skipped = from.from[0] < now - NEWS_MS, { read, news, more } = await arrived(app, from, p.limit, filters, now, time, signal);
  if (more && read.at(-1)!.arrived_ms < now - BEHIND_MS) {
    from = fromNow(now); skipped = true;
    ({ read, news, more } = await arrived(app, from, p.limit, filters, now, time, signal));
  }
  const lines: LogLine[] = [];
  let bytes = 0;
  for (const l of shown(read.filter((r) => news.has(r.id)), secrets, filters.q)) {
    if (!news.delete(l.id)) continue; // twice in one answer
    // Masking can make a line longer.
    const size = encoded(l);
    if (lines.length && bytes + size > ANSWER_MAX) { read = read.slice(0, read.findIndex((r) => r.id === l.id)); more = true; break; }
    lines.push(l); bytes += size;
  }
  return { lines, tail: sealLive(next(from, read, more, now)), more, skipped };
}

const encoded = (v: unknown): number => Buffer.byteLength(JSON.stringify(v)) + 1;

export async function logsSearch(c: any): Promise<Response> {
  return observe<LogSearch | LogTail>(c, (app, signal) => {
    const p = c.req.query();
    return 'tail' in p ? follow(app, Follow.parse(p), signal) : search(app, Search.parse(p), signal);
  });
}
