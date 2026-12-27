// The Observability page's pure logic: what it asks the API and how it reads the answers. No React, no fetch, so every
// rule here is tested directly (test/app-observe.test.ts). The page is app/dashboard/_apps/observe-*.tsx.
//
// What it reads was kept by a store some installations do not have. me.features.appsTelemetry says whether this one
// does; a control plane that is older than the page can still answer 404 while a release rolls out.

import { errText, logLines, wasLive, type App, type Deployment } from './apps';

/* ── time ─────────────────────────────────────────────────────────────────── */

export const RANGES = { '1h': 3_600_000, '6h': 21_600_000, '24h': 86_400_000, '7d': 604_800_000, '30d': 2_592_000_000 } as const;
export type Range = keyof typeof RANGES;
/** A stretch of time picked on the page, in ms. */
export type Span = [from: number, to: number];

const clock = (t: number, seconds: boolean) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}) });
const day = (t: number) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
/** A moment, with its day when it is not of the last 20 hours. */
export const fmtAt = (t: number, now: number, seconds = false): string => (now - t > 20 * 3_600_000 ? `${day(t)} ` : '') + clock(t, seconds);
export function fmtSpan([a, b]: Span, now: number): string {
  const seconds = b - a < 180_000;
  return `${fmtAt(a, now, seconds)} to ${day(a) === day(b) ? '' : `${day(b)} `}${clock(b, seconds)}`;
}

export function fmtBytes(n: number): string {
  const i = n < 1000 ? 0 : Math.min(4, Math.floor(Math.log10(n) / 3)), v = n / 1000 ** i;
  return `${v < 99.5 ? +v.toFixed(1) : Math.round(v)} ${['B', 'KB', 'MB', 'GB', 'TB'][i]}`;
}

/** Milliseconds, as a person says them. */
export const fmtMs = (v: number): string => (v < 999.5 ? `${Math.round(v)} ms` : `${+(v / 1000).toFixed(v < 10_000 ? 1 : 0)} s`);
/** The top of a chart's axis: the next round number, `least` at the lowest. */
export function axisTop(v: number, least: number): number {
  const n = Math.max(v, least), p = 10 ** Math.floor(Math.log10(n));
  return [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].map((k) => k * p).find((k) => k >= n) ?? n;
}

/* ── requests: GET /v1/apps/:id/requests ──────────────────────────────────── */

/** One step. `errors` are the app's 5xx and the visits its VM did not answer. What woke the app is in no latency. */
export type Visit = { t: number; requests: number; errors: number; wakes: number; p50: number | null; p95: number | null; p99: number | null; in: number; out: number; /** how many there were is not known: many were not counted, or some where it has none */ short: boolean };
export type Visits = {
  from: number; to: number; step: number; points: Visit[];
  total: { requests: number; errors: number; p95: number | null };
  releases: Array<{ number: number; t: number }>;
  /** When visits were not counted: no line is drawn there. */
  missing: Span[];
  /** Some were lost, last then, and nobody knows whose: a count of an earlier time can be too low. */
  unsure: number | null;
  /** Visits there was no room to count; `until` is null while that goes on. */
  capped: Array<Stretch & { requests: number }>;
};
export const requestsPath = (app: string, range: Range, vm: string): string => `/v1/apps/${encodeURIComponent(app)}/requests?${new URLSearchParams({ range, ...(vm ? { vm } : {}) })}`;
export function visits(raw: any): Visits {
  const n = (v: unknown) => Number(v) || 0, took = (v: unknown) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v)), list = (v: unknown): any[] => (Array.isArray(v) ? v : []);
  const missing = spans(raw?.missing), step = n(raw?.step_s) * 1000;
  // A minute without counts is nothing in a step of hours that has others, and everything in one of minutes.
  const short = (t: number, requests: number) => { const lost = missing.reduce((sum, [a, b]) => sum + Math.max(0, Math.min(b, t + step) - Math.max(a, t)), 0); return lost > (requests ? step / 20 : 0); };
  const points = list(raw?.points).map((p) => ({ t: ms(p.t) ?? 0, requests: n(p.requests), errors: n(p.s5) + n(p.no_answer), wakes: n(p.wakes), p50: took(p.p50_ms), p95: took(p.p95_ms), p99: took(p.p99_ms), in: n(p.bytes_in), out: n(p.bytes_out) }))
    .filter((p) => p.t).map((p) => ({ ...p, short: short(p.t, p.requests) })).sort((a, b) => a.t - b.t);
  const to = ms(raw?.to) ?? 0;
  return {
    points, from: ms(raw?.from) ?? 0, to, step, missing, unsure: ms(raw?.uncertain_before),
    total: { requests: n(raw?.total?.requests), errors: n(raw?.total?.errors), p95: took(raw?.total?.p95_ms) },
    releases: list(raw?.releases).flatMap((r) => { const t = ms(r.at); return t == null ? [] : [{ number: n(r.number), t }]; }),
    capped: stretches(raw?.capped, to, (c) => ({ requests: n(c.requests) })),
  };
}

/* ── saved log lines: GET /v1/apps/:id/logs/search ────────────────────────── */

export type LogLine = { id: string; t: number; level: 'error' | 'warn' | 'info'; platform: boolean; text: string; /** Bytes missing at its end: it was too long to keep whole. */ cut: number; vm: string; release: number | null; trace: string | null };
/** What to look for. `level` is the least one: `warn` shows errors too. */
export type LogFilter = { q: string; level: '' | 'warn' | 'error'; vm: string; trace: string; /** a release's number, where the page is of one */ release?: number };
export const NO_FILTER: LogFilter = { q: '', level: '', vm: '', trace: '' };
export const filtered = (f: LogFilter): boolean => !!(f.q.trim() || f.level || f.vm || f.trace);

export type LogPage = {
  lines: LogLine[];   // newest first
  /** Where to go on, further back; null: that is all there is in the range. */
  older: string | null;
  /** How far back it looked, for a search that stopped before the range did. */
  searchedTo: number | null;
  keptSince: number | null;
  /** When the daily limit was passed and only some lines were kept, the oldest first. `until` is null while that goes on. */
  capped: Array<Stretch & { bytes: number }>;
  /** Where to ask for what comes in after this. An older API has none. */
  tail: string | null;
  /** The oldest line's time, once lines before it were dropped from the page: reading back goes on from there. */
  cutAt?: number;
  /** Where the range it was asked for began: following on for hours moves it no further. */
  from?: number;
};

/** The times in an answer's `missing`: something of them was not stored. */
const spans = (v: unknown): Span[] => (Array.isArray(v) ? v : []).flatMap((x) => { const a = ms(x?.since), b = ms(x?.until); return a == null || b == null ? [] : [[a, b] as Span]; });
const touches = (all: Span[], from: number, to: number) => all.some(([a, b]) => a < to && b > from);
const ms = (v: unknown): number | null => { const t = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isNaN(t) ? null : t; };

export const logLine = (l: any): LogLine => ({
  id: String(l.id), t: ms(l.t) ?? 0, level: l.level === 'error' || l.level === 'warn' ? l.level : 'info', platform: l.source === 'platform', text: logLines(String(l.text ?? '')).join('\n'), cut: Number(l.cut) || 0,
  vm: l.vm || '', release: typeof l.release === 'number' ? l.release : null, trace: l.trace || null,
});
/** A time over a daily limit; `until` is null while it goes on. */
export type Stretch = { since: number; until: number | null };
/** An API says one, or a list of them; `of` reads what each left out. */
export const stretches = <T>(raw: any, now: number, of: (c: any) => T): Array<Stretch & T> => [raw ?? []].flat().flatMap((c: any) => {
  const since = ms(c?.since), until = ms(c?.until);
  return since == null ? [] : [{ since, until: until != null && until < now ? until : null, ...of(c) }];
});
/** When that was, in words: three times at most. */
export const cappedAt = (all: Stretch[], now: number): string =>
  all.slice(0, 3).map((c) => (c.until == null ? `since ${fmtAt(c.since, now)}` : `from ${fmtSpan([c.since, c.until], now)}`)).join(', ') + (all.length > 3 ? ` and ${all.length - 3} more` : '');
export function logPage(raw: any): LogPage {
  return {
    lines: (Array.isArray(raw?.lines) ? raw.lines : []).map(logLine), older: raw?.older || null, searchedTo: ms(raw?.searched_to), keptSince: ms(raw?.kept_since),
    capped: stretches(raw?.capped, Date.now(), (c) => ({ bytes: Number(c.bytes) || 0 })),
    tail: raw?.tail || null,
  };
}
const DAY = 86_400_000;
/** What tells a row from the others: a line that was read again after more than a day is there twice, with one id. */
export const rowOf = (l: LogLine): string => `${l.id} ${l.t}`;
/** Whether these have a line. Followed, it can have come with a time a little off from the one the search gives it. */
export const holds = (lines: LogLine[]) => {
  const times = new Map<string, number[]>();
  const add = (l: LogLine) => { const at = times.get(l.id); if (at) at.push(l.t); else times.set(l.id, [l.t]); };
  lines.forEach(add);
  return { add, has: (l: LogLine): boolean => !!times.get(l.id)?.some((t) => Math.abs(t - l.t) <= DAY) };
};
/** The next page back, under what is shown. A line that came twice all the same is shown once; only a first page says
 *  what was left out. */
export function withOlder(shown: LogPage, next: LogPage): LogPage {
  const have = holds(shown.lines);
  return { ...next, capped: shown.capped, tail: shown.tail, from: shown.from, lines: latest([...shown.lines, ...next.lines.filter((l) => !have.has(l))]) };
}

/** Lines the page holds at most while it follows an app. */
export const LIVE_MAX = 2000;
/** What came in since, from the oldest on: a question goes over the last seconds of the one before again. While it is
 *  followed the same id is the same line, whatever its time. */
export const newLines = (raw: any, shown: LogLine[]): LogLine[] => {
  const have = new Set(shown.map((l) => l.id));
  return (Array.isArray(raw?.lines) ? raw.lines : []).map(logLine).filter((l: LogLine) => !have.has(l.id)).reverse();
};
const latest = (lines: LogLine[]) => lines.sort((a, b) => b.t - a.t);
/** The lines that wait to be shown, with those that came in since. `over`: there are more than the page holds, and the
 *  oldest of them went. */
export function withWaiting(waiting: LogLine[], more: LogLine[], max = LIVE_MAX): { fresh: LogLine[]; over: boolean } {
  const all = latest([...more, ...waiting]);
  return { fresh: all.slice(0, max), over: all.length > max };
}
/** The new lines on top, a late one where its time is. Past `max` the oldest go, to be read again from `cutAt` back
 *  while that is in the range, or from where the search stopped if that is later. */
export function withNewer(shown: LogPage, fresh: LogLine[], max = LIVE_MAX): LogPage {
  // One that waited can have come with an older page since.
  const have = holds(shown.lines), lines = latest([...fresh.filter((l) => !have.has(l)), ...shown.lines]);
  if (lines.length <= max) return { ...shown, lines };
  const cutAt = lines[max - 1].t;
  return { ...shown, lines: lines.slice(0, max), ...(shown.older && shown.searchedTo != null && shown.searchedTo > cutAt ? { cutAt: undefined } : cutAt > (shown.from ?? 0) ? { cutAt } : { cutAt: undefined, older: null }) };
}

/** The page after its time was read again (`next`, the newest lines of it). What came in waits, and reading back goes on
 *  below `next`: further down nobody knows what came late, also where the page was at its end. `over`: more came in than
 *  one answer holds, on top of what was shown. The page starts anew, for those between would seem not to be there. */
export function withAgain(shown: LogPage, waiting: LogLine[], next: LogPage): { page: LogPage; fresh: LogLine[]; over: boolean } {
  const all = [...waiting, ...shown.lines], have = holds(all), last = next.lines.at(-1);
  if (next.older && last && !have.has(last) && all.some((l) => l.t < last.t)) return { page: { ...next, tail: shown.tail, from: shown.from }, fresh: [], over: true };
  return { page: { ...next, tail: shown.tail, from: shown.from, lines: shown.lines }, ...withWaiting(waiting, next.lines.filter((l) => !have.has(l))) };
}

/** The search's address. A `cursor` holds its own range, so what is shown does not slide while someone reads back; a
 *  `tail` asks for what came in since. */
export function searchPath(app: string, f: LogFilter, at: During & { limit?: number } | { cursor: string; limit?: number } | { tail: string; limit?: number }): string {
  const p = new URLSearchParams();
  if ('cursor' in at) p.set('cursor', at.cursor);
  else if ('tail' in at) p.set('tail', at.tail);
  else setTime(p, at);
  setFilter(p, f);
  p.set('limit', String(at.limit ?? 200));
  return `/v1/apps/${encodeURIComponent(app)}/logs/search?${p}`;
}
type During = { span: Span | null; range: Range; now: number };
function setTime(p: URLSearchParams, { span, range, now }: During) {
  p.set('since', new Date(span ? span[0] : now - RANGES[range]).toISOString());
  if (span) p.set('until', new Date(span[1]).toISOString());
}
function setFilter(p: URLSearchParams, f: LogFilter) {
  const q = f.q.trim().slice(0, 256);
  if (q) p.set('q', q);
  if (f.level) p.set('level', f.level === 'warn' ? 'warn,error' : 'error');
  if (f.vm) p.set('vm', f.vm);
  if (f.trace) p.set('trace', f.trace);
  if (f.release) p.set('release', String(f.release));
}

/* ── how many lines, and when: GET /v1/apps/:id/logs/summary ──────────────── */

export type LogBar = { t: number; info: number; warn: number; error: number; /** lines of this time were left out: there were more, or some where it has none */ part: boolean };
export type LogCounts = { step: number; /** why nothing was counted; null: it was */ none: string | null; /** some were lost, last then, and nobody knows whose: a count of an earlier time can be too low */ unsure: number | null; /** the time that was counted */ during: Span; bars: LogBar[]; vms: Array<{ id: string; release: number | null }> };
/** Counted over every level, so that picking one changes no bar and asks for nothing. `to` null: up to now. */
export function countsPath(app: string, f: LogFilter, from: number, to: number | null): string {
  const p = new URLSearchParams({ since: new Date(from).toISOString(), ...(to != null && { until: new Date(to).toISOString() }) });
  setFilter(p, { ...f, level: '' });
  return `/v1/apps/${encodeURIComponent(app)}/logs/summary?${p}`;
}
/** The bars as the API has them: one for every step of the time it counted, which begins no earlier than what is kept. */
export function logCounts(raw: any, during: Span): LogCounts {
  const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);
  const step = (Number(raw?.step_s) || 0) * 1000, missing = spans(raw?.missing);
  return {
    step, during, none: raw?.not_counted || null, unsure: raw?.not_counted ? null : ms(raw?.uncertain_before),
    bars: list(raw?.buckets).flatMap((b) => { const t = ms(b.t); return t == null ? [] : [{ t, info: Number(b.info) || 0, warn: Number(b.warn) || 0, error: Number(b.error) || 0, part: touches(missing, t, t + step) }]; }),
    vms: list(raw?.vms).map((v) => ({ id: String(v.id), release: typeof v.release === 'number' ? v.release : null })),
  };
}
/** What a bar counted: its step, but for what is before or after the time asked for. */
export function barSpan({ step, during }: LogCounts, { t }: LogBar): Span {
  const from = Math.max(t, during[0]), end = t + step - 1, to = Math.min(end, during[1]);
  // The API's clock can be ahead of this one.
  return [from, to > from ? to : end];
}
export const mayBeLow = (unsure: number, now: number): string => `Counts before ${fmtAt(unsure, now)} may be too low`;
/** The lines of a bar, or of all, that a level shows. */
export const linesIn = (bars: LogBar[], level: LogFilter['level']): number =>
  bars.reduce((n, b) => n + b.error + (level === 'error' ? 0 : b.warn) + (level ? 0 : b.info), 0);

/** The shortest range that goes back to `since`. */
export const rangeBackTo = (since: number | null, now: number): Range =>
  since == null ? '30d' : (Object.keys(RANGES) as Range[]).find((r) => RANGES[r] >= now - since) ?? '30d';

/** The time a release's VMs can have printed in: from its start until it failed, or a while after another took its place.
 *  Of more than 30 days the last 30: no question may be longer. Null: it runs, or when it ended is not known. */
export function ranDuring(app: Pick<App, 'deployments'>, d: Deployment): Span | null {
  const next = (app.deployments ?? []).filter((x) => x.seq > d.seq && wasLive(x)).sort((a, b) => a.seq - b.seq)[0];
  const from = ms(d.started_at ?? d.createdAt), end = d.status === 'failed' || d.status === 'cancelled' ? ms(d.finished_at) : next ? ms(next.finished_at) : null;
  return from == null || end == null ? null : [Math.max(from, end + 600_000 - RANGES['30d']), end + 600_000];
}

/** The lines as text, oldest first, to keep in a file. */
export const logText = (lines: LogLine[]): string =>
  [...lines].reverse().map((l) => [new Date(l.t).toISOString(), l.level.toUpperCase().padEnd(5), l.vm || '-', l.text, l.trace && `trace=${l.trace}`].filter(Boolean).join(' ') + '\n').join('');

/* ── a VM's name ──────────────────────────────────────────────────────────── */

/** The end of a VM's id: ids made close together begin alike. */
export const vmName = (id: string): string => id.replace(/^sbx_/, '').slice(-6);
export const vmRuns = (app: Pick<App, 'vms'>, id: string): boolean => !!app.vms?.some((v) => v.id === id);

/* ── reading ──────────────────────────────────────────────────────────────── */

/**
 * `off`: this control plane has no saved logs. A 404 is asked again, for an older one says it too while a release rolls
 * out; a 501 is not. `down`: the store, or the way to it, does not answer. `broad`: too much for one question.
 * `again`: when to ask next, in ms; null: only when someone asks.
 */
export type Problem = { kind: 'off' | 'down' | 'busy' | 'broad' | 'failed'; again: number | null; says: string };
export function problemOf(e: any): Problem {
  const wait = Number(e?.retryAfter) > 0 ? Math.min(60, Number(e.retryAfter)) * 1000 : 5000;
  if (e?.status === 404) return { kind: 'off', again: 15_000, says: 'Not available right now. Trying again…' };
  if (e?.status === 501) return { kind: 'off', again: null, says: 'Not available here.' };
  if (e?.status === 429) return { kind: 'busy', again: wait, says: 'Too many searches at once. Trying again…' };
  if (e?.status === 400 && e?.body?.code === 'too_broad') return { kind: 'broad', again: null, says: 'That is too much to search at once. Pick a shorter time.' };
  if (!e?.status || e.status === 503) return { kind: 'down', again: wait, says: 'Not available right now. Trying again…' };
  return { kind: 'failed', again: null, says: errText(e) };
}

/** How long to wait after so many failures in a row: twice as long each time, a minute at most. */
export const nextIn = ({ again }: Problem, failures: number): number | null => again && Math.min(60_000, again * 2 ** (failures - 1));

/** Reads of saved data that run at once: as many as the API lets an organization have. The others wait their turn here. */
export const AT_ONCE = 2;
/** After this long a read is given up. The API ends its own sooner, so only one that hangs gets here. */
const READ_MS = 10_000;
/** Whose turn comes first, before all others. */
const FIRST = ['/logs/search', '/requests'];
let running = 0;
const waiting: Array<{ rank: number; go: () => void }> = [];
function letIn() {
  while (running < AT_ONCE && waiting.length) {
    const rank = Math.min(...waiting.map((w) => w.rank)), [next] = waiting.splice(waiting.findIndex((w) => w.rank === rank), 1);
    running++;
    next.go();
  }
}
/** What `p` comes to, unless `signal` ends the wait for it first. */
const unless = <T>(signal: AbortSignal, p: Promise<T>) => new Promise<T>((go, no) => {
  const leave = () => no(signal.reason);
  signal.addEventListener('abort', leave, { once: true });
  p.then(go, no).finally(() => signal.removeEventListener('abort', leave));
});
async function inTurn<T>(path: string, read: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  await new Promise<void>((go, no) => {
    const at = FIRST.findIndex((p) => path.includes(p)), mine = { rank: at < 0 ? FIRST.length : at, go: () => { signal?.removeEventListener('abort', leave); go(); } };
    const leave = () => { waiting.splice(waiting.indexOf(mine), 1); no(signal!.reason); };
    waiting.push(mine);
    signal?.addEventListener('abort', leave, { once: true });
    // What a page asks for at the same time is all here before the first of it goes.
    queueMicrotask(letIn);
  });
  // Nobody can tell when the API stops a read it was sent. So it is not cancelled: whoever asked goes, and it keeps its
  // place until it ends.
  const time = AbortSignal.timeout(READ_MS), sent = unless(time, (async () => read(time))()), free = () => { running--; letIn(); };
  sent.then(free, free);
  return signal ? unless(signal, sent) : sent;
}
const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((go, no) => {
  const t = setTimeout(go, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); no(signal.reason); }, { once: true });
});
/** How often a busy API is asked before that is told. */
const BUSY_TRIES = 10;
/** One read of saved data, in its turn. Busy, the API answers someone else of the organization and is soon free: it is
 *  asked again after the time it names, and nobody is told. Down, it is asked `tries` times in all. `signal` ends the
 *  wait for it, in the queue too: an answer that comes later is thrown away. */
export async function readSaved(api: any, path: string, signal?: AbortSignal, tries = 1): Promise<any> {
  for (let busy = 0, down = 0; ;) {
    try { return await inTurn(path, (time) => api.get(path, { quiet: true, signal: time }), signal); } catch (e) {
      const { kind, again } = problemOf(e), more = kind === 'busy' ? ++busy < BUSY_TRIES : kind === 'down' && ++down < tries;
      if (signal?.aborted || again == null || !more) throw e;
      // Two pages that were refused together do not ask together again.
      await pause(kind === 'busy' ? again * (1 + Math.random() / 2) : again, signal);
    }
  }
}

/** What a download holds at most. */
export const DOWNLOAD = { lines: 10_000, bytes: 20_000_000 };
/** The newest lines, page by page, until that is all of them or `most` is reached: `cut` says which limit it was. */
export async function readBack(ask: (cursor: string | null, limit: number) => Promise<LogPage>, most = DOWNLOAD): Promise<{ lines: LogLine[]; cut: keyof typeof DOWNLOAD | null }> {
  const lines: LogLine[] = [], have = holds([]), size = new TextEncoder();
  for (let bytes = 0, cursor: string | null = null; ;) {
    const page: LogPage = await ask(cursor, Math.min(1000, most.lines - lines.length));
    for (const l of page.lines) {
      if (have.has(l)) continue;
      if (lines.length >= most.lines) return { lines, cut: 'lines' };
      bytes += size.encode(logText([l])).length;
      if (bytes > most.bytes) return { lines, cut: 'bytes' };
      have.add(l); lines.push(l);
    }
    if (!page.older) return { lines, cut: null };
    if (lines.length >= most.lines) return { lines, cut: 'lines' };
    cursor = page.older;
  }
}
