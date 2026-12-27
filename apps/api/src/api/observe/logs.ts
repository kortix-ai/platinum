// GET /v1/apps/:id/logs/search: what an app printed, as the store keeps it, over
// all its VMs, gone ones included. Newest first, a page at a time; or, with
// ?tail=, what came in since, oldest first.
import { z } from 'zod';
import { NOT_SHOWN } from '../../apps/log';
import { MARK, redact } from '../../apps/redact';
import { liveRelease } from '../../apps/deploys';
import type { AppRow } from '../../apps/state';
import { TelemetryUnavailable, TooBroad, TooMany, query } from '../../telemetry/store';
import { appSecrets } from '../apps';
import { type Live, type Place, AHEAD_MS, BEHIND_MS, LiveZ, begin, fromNow, next, past, sealLive } from './live';
import { ReleaseZ, VmZ, cursorZ, isoOf, keptSince, nextDay, observe, sealCursor } from './read';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
/** How far back the first look goes. While there are not enough lines each next one goes four times as far, up to a day. */
const SPAN = 15 * MIN;
const SPAN_MIN = 1_000;
/** For everything one answer asks the store. */
export const LOOK_MS = { max: 4_000 };
const SPAN_MAX = 31 * DAY;
/** The most lines one query returns. At 16 KiB a line that is just under the 2 MiB the store may answer; JSON can make them longer, and then fewer are asked for. */
const CHUNK = 120;
/** The most bytes of lines in one answer, as JSON: taking the secrets out of them holds up everyone else here. */
export const ANSWER_MAX = 512 * 1024;
/**
 * How far back a copy of a line makes it the same line again, read by another reader: 24 hours, from the start of the
 * hour, so that counting (logs_counted) can go by whole hours. Read again later than that, it is one more line.
 */
const againFrom = (ms: number): number => ms - (ms % HOUR) - DAY;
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

/** The filters, which every route over the same lines takes. */
export const FILTERS = {
  q: z.string().max(256).regex(/^[^\0]*$/, 'no NUL characters').optional(),
  level: z.string().transform((s) => s.split(',')).pipe(z.array(z.enum(['info', 'warn', 'error'])).min(1).max(3)).optional(),
  vm: VmZ.optional(),
  release: ReleaseZ.optional(),
  trace: z.string().regex(/^[0-9a-f]{32}$/i, 'a trace is 32 hex digits').transform((s) => s.toLowerCase()).optional(),
};
const TimeZ = z.iso.datetime({ offset: true }).transform((s) => Date.parse(s));
export const RANGE = { since: TimeZ.optional(), until: TimeZ.optional() };
const limit = z.string().regex(/^\d{1,4}$/).transform(Number).pipe(z.number().int().min(1).max(1000)).default(200);
const Search = z.strictObject({
  ...RANGE, ...FILTERS, limit,
  cursor: cursorZ(Older).optional(),
});
const Follow = z.strictObject({ ...FILTERS, limit, tail: LiveZ });
type Filters = { q?: string; level?: ('info' | 'warn' | 'error')[]; vm?: string; release?: number; trace?: string };
/** A line that names no level reads as info, and so does one for debugging: each line has one of the three. */
const LEVELS = { info: ['unknown', 'debug', 'info'], warn: ['warn'], error: ['error'] };
export const filterParams = (f: Filters) => ({ q: f.q ?? '', vm: f.vm ?? '', release: f.release ?? 0, trace: f.trace ?? '', levels: (f.level ?? []).flatMap((l) => LEVELS[l]) });

/** The range asked for: the last hour unless it says, and nothing from before what is kept. */
export function rangeOf(p: { since?: number; until?: number }, now: number): { since: number; until: number } {
  const until = Math.min(p.until ?? now, now), since = p.since ?? until - HOUR;
  if (since >= until) throw new z.ZodRealError([{ code: 'custom', path: ['since'], message: 'must be before `until`, and in the past', input: since }]);
  if (until - since > SPAN_MAX) throw new z.ZodRealError([{ code: 'custom', path: ['since'], message: 'at most 31 days before `until`', input: since }]);
  return { since: Math.max(since, keptSince('logs', now)), until };
}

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
  return rows.filter((r) => !copies.get(r.id)?.some((c) => (c[by] < r[by] || (c[by] === r[by] && c.at_ms < r.at_ms)) && c.at_ms >= againFrom(r.at_ms)));
}

/**
 * Lines as they are shown. Secrets were taken out before they were stored; those the app has now are taken out again, as
 * one can have become secret since. Null: found by what is not shown, so to return it would say what was hidden.
 */
function shown(rows: Row[], secrets: string[] | null, q: string): (LogLine | null)[] {
  const texts = secrets ? redactLines(rows.map((r) => r.body), secrets) : rows.map((r) => (r.said_by === 'app' ? NOT_SHOWN.trim() : r.body));
  const want = q.toLowerCase();
  return rows.map((r, i) => {
    const text = texts[i]!;
    // Not by the words that stand for it either.
    const left = !secrets && r.said_by === 'app' ? '' : text.replaceAll(MARK, '\0');
    if (want && text !== r.body && !left.toLowerCase().includes(want) && r.trace !== want && r.vm !== q) return null;
    return {
      id: r.id, t: isoOf(r.at_ms), level: r.tone === 'warn' || r.tone === 'error' ? r.tone : 'info', source: r.said_by, text,
      vm: r.vm || null, release: r.release_seq || null, trace: r.trace || null, cut: r.cut,
    };
  });
}
/** What one answer still has room for. */
type Room = { lines: number; bytes: number };
/**
 * Rows as they are shown, up to the first line there is no room for; an answer of one line can be of any size. One that is
 * not shown takes no room and stops nothing: neither how many lines come nor where the next page begins may tell of it.
 * Masked in parts, as a part holds up everyone else here.
 */
async function take(rows: Row[], secrets: string[] | null, q: string, room: Room): Promise<(LogLine | null)[]> {
  const out: (LogLine | null)[] = [], sizes = rows.map((r) => encoded(r.body)), fits = (size: number) => room.lines > 0 && (room.bytes === ANSWER_MAX || size <= room.bytes);
  while (out.length < rows.length) {
    const from = out.length;
    // Without a text each of them is shown, and need not be masked to know that it does not fit.
    let n = from, most = q ? ANSWER_MAX : room.bytes;
    while (n < rows.length && (n === from ? q || fits(sizes[n]!) : sizes[n]! <= most)) most -= sizes[n++]!;
    if (n === from) break;
    if (from) await Bun.sleep(0);
    for (const [i, l] of shown(rows.slice(from, n), secrets, q).entries()) {
      if (l) {
        // Masking can make a line longer.
        const size = Math.max(encoded(l), sizes[from + i]!);
        if (!fits(size)) return out;
        room.lines--; room.bytes -= size;
      }
      out.push(l);
    }
  }
  return out;
}
/** Each line without its secrets, all in one pass: a pass costs the same for one line as for a thousand. */
export function redactLines(lines: string[], secrets: string[]): string[] {
  // Of a secret of several lines, those of its lines that redact() would look for alone.
  const single = secrets.flatMap((s) => (/[\r\n]/.test(s.trim()) ? s.split(/[\r\n]+/).filter((l) => l.trim().length >= 6) : [s]));
  const out = redact(lines.join('\n'), single).split('\n');
  return out.length === lines.length ? out : lines.map((l) => redact(l, single));
}

/** Asked for in place of a text that holds a whole secret of the app's: that does not reach the store, and is answered like any other that no line holds. */
const NO_LINE = crypto.randomUUID();
export const holdsSecret = (q: string, secrets: string[] | null): boolean => !!secrets?.some((s) => s.trim().length >= 4 && q.includes(s.trim()));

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

/** Out of time, and not because whoever asked has left: to them that is a store that is too slow. */
const late = (e: unknown, time: AbortSignal, signal: AbortSignal): unknown => (time.aborted && !signal.aborted ? new TelemetryUnavailable() : e);
async function inTime<T>(time: AbortSignal, signal: AbortSignal, ask: () => Promise<T>): Promise<T> {
  try { return await ask(); } catch (e) { throw late(e, time, signal); }
}

async function search(app: AppRow, p: z.infer<typeof Search>, signal: AbortSignal): Promise<LogSearch> {
  const now = Date.now(), kept = keptSince('logs', now);
  const { since, until } = p.cursor ? { since: Math.max(p.cursor.s, kept), until: p.cursor.u } : rangeOf(p, now);
  const secrets = appSecrets(app, await liveRelease(app)), filters = filterParams(p);
  if (holdsSecret(filters.q, secrets)) filters.q = NO_LINE;
  const lines: LogLine[] = [], have = new Set<string>(), read: Row[] = [], room: Room = { lines: p.limit, bytes: ANSWER_MAX };
  // Everything asked for is after `at`, or in `lines`, or not shown. `open`: the last such place that does not tell of what is not shown.
  let at: Place = p.cursor?.p ?? before(until + 1), open: Place | null = null;
  const all = () => at[0] < since || (at[0] === since && at.join() === before(since).join());
  const time = AbortSignal.timeout(LOOK_MS.max), by = AbortSignal.any([signal, time]);
  const capped = p.cursor ? [] : await inTime(time, signal, () => cappedIn(app, { since, until }, by));
  let looked = false, span = SPAN, spanMax = DAY, page = CHUNK, from = Math.max(since, at[0] - span);
  while (!all() && (room.lines || filters.q)) {
    const limit = filters.q ? page : Math.min(page, room.lines);
    let rows: Row[], news: Row[];
    try {
      rows = await query<Row>(app.orgId, 'logs_before', { app: app.id, from: new Date(from), at: new Date(at[0]), at_vm: at[1], at_boot: at[2], at_pos: at[3], at_event: at[4], limit, ...filters }, { signal: by });
      news = await firsts(app, rows, kept, by, 'at_ms');
    } catch (e) {
      // Too much for one question: ask for fewer lines, or for those of a shorter time.
      if (e instanceof TooBroad && !time.aborted && (e.answer ? page > 1 : span > SPAN_MIN)) {
        if (e.answer) page = Math.ceil(page / 2); else { span = spanMax = Math.max(SPAN_MIN, span / 4); from = Math.max(since, at[0] - span); }
        continue;
      }
      if (looked && (time.aborted || e instanceof TooBroad || e instanceof TooMany)) break;
      throw late(e, time, signal);
    }
    looked = true;
    // A line that was stored twice as it is comes once. One read again after a day has its id too, and another time.
    const key = (r: Row) => `${r.id} ${r.at_ms}`, fresh = [...new Map(news.filter((r) => !have.has(key(r))).map((r) => [key(r), r])).values()];
    const got = await take(fresh, secrets, filters.q, room);
    for (const [i, l] of got.entries()) if (l) { lines.push(l); have.add(key(fresh[i]!)); open = placeOf(fresh[i]!); }
    read.push(...(filters.q ? fresh.filter((_, i) => got[i]) : rows));
    if (got.length < fresh.length) break;
    if (rows.length === limit) at = placeOf(rows.at(-1)!);
    else {
      // Fewer than it could be: that was all of this time.
      at = open = before(from); span = Math.min(span * 4, spanMax); from = Math.max(since, at[0] - span);
      if (!room.lines) break;
    }
    if (time.aborted) break;
  }
  // Out of time before there was such a place: it goes on from where it got to.
  const to = open ?? at;
  return {
    lines, older: all() ? null : sealCursor({ s: since, u: until, p: to } satisfies z.infer<typeof Older>),
    tail: p.cursor || p.until !== undefined ? null : sealLive(begin(read, to, now)),
    searched_to: isoOf(Math.max(since, Math.min(to[0], until))), kept_since: isoOf(kept),
    capped,
  };
}

type Come = {
  lines: LogLine[];
  /** What a view need not ask for again. With a text those that are shown, as the cursor could tell of the others. */
  read: Row[];
  /** The last one looked at. */
  last?: Row;
  more: boolean;
};
/** The lines still to come of a live view, as they arrived, up to `max` and what one answer has room for. */
async function arrived(app: AppRow, v: Live, max: number, secrets: string[] | null, filters: ReturnType<typeof filterParams>, now: number, time: AbortSignal, signal: AbortSignal): Promise<Come> {
  const out: Come = { lines: [], read: [], more: false }, have = new Set<string>(), room: Room = { lines: max, bytes: ANSWER_MAX }, by = AbortSignal.any([signal, time]), older = v.older ?? { at: 0, p: before(0) };
  for (let from = v.from, page = CHUNK; ;) {
    const limit = filters.q ? page : Math.min(page, max - out.read.length);
    let rows: Row[], fresh: Row[];
    try {
      rows = await query<Row>(app.orgId, 'logs_after', {
        app: app.id, since: new Date(now - NEWS_MS), until: new Date(now + AHEAD_MS), after: new Date(from[0]), after_ts: new Date(from[1]), after_vm: from[2], after_boot: from[3], after_pos: from[4], after_event: from[5],
        seen: v.seen.map(([, id]) => String(id)), older_at: new Date(older.at), older_ts: new Date(older.p[0]), older_vm: older.p[1], older_boot: older.p[2], older_pos: older.p[3], older_event: older.p[4], limit, ...filters,
      }, { signal: by });
      // Each once, though it was stored twice.
      fresh = (await firsts(app, rows, keptSince('logs', now), by, 'arrived_ms')).filter((r) => !have.has(r.id) && have.add(r.id));
    } catch (e) {
      if (e instanceof TooBroad && e.answer && page > 1 && !time.aborted) { page = Math.ceil(page / 2); continue; }
      if (out.last && (time.aborted || e instanceof TooBroad || e instanceof TooMany)) return { ...out, more: true };
      throw late(e, time, signal);
    }
    const got = await take(fresh, secrets, filters.q, room), cut = fresh[got.length];
    out.lines.push(...got.filter((l) => l !== null));
    out.read.push(...(filters.q ? fresh.filter((_, i) => got[i]) : cut ? rows.slice(0, rows.indexOf(cut)) : rows));
    out.last = rows.at(-1) ?? out.last;
    if (cut) return { ...out, more: true };
    if (rows.length < limit) return out;
    if (!filters.q && out.read.length >= max) return { ...out, more: true };
    const last = rows.at(-1)!;
    from = [last.arrived_ms, last.at_ms, last.vm, last.vm_boot, last.place, last.event];
  }
}

async function follow(app: AppRow, p: z.infer<typeof Follow>, signal: AbortSignal): Promise<LogTail> {
  const now = Date.now(), secrets = appSecrets(app, await liveRelease(app)), filters = filterParams(p), time = AbortSignal.timeout(LOOK_MS.max);
  if (holdsSecret(filters.q, secrets)) filters.q = NO_LINE;
  // Away for longer than a live view goes back: lines from before that can be missing, and nobody looks whether any are.
  let from = p.tail, skipped = from.from[0] < now - NEWS_MS, come = await arrived(app, from, p.limit, secrets, filters, now, time, signal);
  if (come.more && (come.read.at(-1) ?? come.last!).arrived_ms < now - BEHIND_MS) {
    from = fromNow(now); skipped = true;
    come = await arrived(app, from, p.limit, secrets, filters, now, time, signal);
  }
  const { lines, read, last, more } = come;
  return { lines, tail: sealLive(more && !read.length ? past(from, last!) : next(from, read, more, now)), more, skipped };
}

const encoded = (v: unknown): number => Buffer.byteLength(JSON.stringify(v)) + 1;

export async function logsSearch(c: any): Promise<Response> {
  return observe<LogSearch | LogTail>(c, (app, signal) => {
    const p = c.req.query();
    return 'tail' in p ? follow(app, Follow.parse(p), signal) : search(app, Search.parse(p), signal);
  });
}
