// The Observability page's pure logic: what it asks the API and how it reads the answers. No React, no fetch, so every
// rule here is tested directly (test/app-observe.test.ts). The page is app/dashboard/_apps/observe-*.tsx.
//
// What it reads was kept by a store some installations do not have. me.features.appsTelemetry says whether this one
// does; a control plane that is older than the page can still answer 404 while a release rolls out.

import { errText, logLines, type App } from './apps';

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
  return `${fmtAt(a, now, seconds)} to ${day(a) === day(b) ? clock(b, seconds) : fmtAt(b, now, seconds)}`;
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
export type Visit = { t: number; requests: number; errors: number; wakes: number; p50: number | null; p95: number | null; p99: number | null; in: number; out: number; /** many of them were not counted: `requests`, `in` and `out` say too little */ short: boolean };
export type Visits = {
  from: number; to: number; step: number; points: Visit[];
  total: { requests: number; errors: number; p95: number | null };
  releases: Array<{ number: number; t: number }>;
  /** When visits were not counted: no line is drawn there. */
  missing: Span[];
  /** Visits there was no room to count; `until` is null while that goes on. */
  capped: { since: number; until: number | null; requests: number } | null;
};
export const requestsPath = (app: string, range: Range, vm: string): string => `/v1/apps/${encodeURIComponent(app)}/requests?${new URLSearchParams({ range, ...(vm ? { vm } : {}) })}`;
export function visits(raw: any): Visits {
  const n = (v: unknown) => Number(v) || 0, took = (v: unknown) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v)), list = (v: unknown): any[] => (Array.isArray(v) ? v : []);
  const missing = spans(raw?.missing), step = n(raw?.step_s) * 1000;
  // A minute without counts is nothing in a step of hours, and everything in one of minutes.
  const short = (t: number) => missing.reduce((sum, [a, b]) => sum + Math.max(0, Math.min(b, t + step) - Math.max(a, t)), 0) > step / 20;
  const points = list(raw?.points).map((p) => ({ t: ms(p.t) ?? 0, requests: n(p.requests), errors: n(p.s5) + n(p.no_answer), wakes: n(p.wakes), p50: took(p.p50_ms), p95: took(p.p95_ms), p99: took(p.p99_ms), in: n(p.bytes_in), out: n(p.bytes_out) }))
    .filter((p) => p.t).map((p) => ({ ...p, short: short(p.t) })).sort((a, b) => a.t - b.t);
  const since = ms(raw?.capped?.since), until = ms(raw?.capped?.until), to = ms(raw?.to) ?? 0;
  return {
    points, from: ms(raw?.from) ?? 0, to, step, missing,
    total: { requests: n(raw?.total?.requests), errors: n(raw?.total?.errors), p95: took(raw?.total?.p95_ms) },
    releases: list(raw?.releases).flatMap((r) => { const t = ms(r.at); return t == null ? [] : [{ number: n(r.number), t }]; }),
    capped: since == null ? null : { since, until: until != null && until < to ? until : null, requests: n(raw.capped.requests) },
  };
}

/* ── saved log lines: GET /v1/apps/:id/logs/search ────────────────────────── */

export type LogLine = { id: string; t: number; level: 'error' | 'warn' | 'info'; platform: boolean; text: string; /** Bytes missing at its end: it was too long to keep whole. */ cut: number; vm: string; release: number | null; trace: string | null };
/** What to look for. `level` is the least one: `warn` shows errors too. */
export type LogFilter = { q: string; level: '' | 'warn' | 'error'; vm: string; trace: string };
export const NO_FILTER: LogFilter = { q: '', level: '', vm: '', trace: '' };
export const filtered = (f: LogFilter): boolean => !!(f.q.trim() || f.level || f.vm || f.trace);

export type LogPage = {
  lines: LogLine[];   // newest first
  /** Where to go on, further back; null: that is all there is in the range. */
  older: string | null;
  /** How far back it looked, for a search that stopped before the range did. */
  searchedTo: number | null;
  keptSince: number | null;
  /** Over the daily limit only some lines are kept, from `since` on. `until` is null while that goes on. */
  capped: { since: number; until: number | null; bytes: number } | null;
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
export function logPage(raw: any): LogPage {
  const since = ms(raw?.capped?.since), until = ms(raw?.capped?.until);
  return {
    lines: (Array.isArray(raw?.lines) ? raw.lines : []).map(logLine), older: raw?.older || null, searchedTo: ms(raw?.searched_to), keptSince: ms(raw?.kept_since),
    capped: since == null ? null : { since, until: until != null && until < Date.now() ? until : null, bytes: Number(raw.capped.bytes) || 0 },
    tail: raw?.tail || null,
  };
}
/** The next page back, under what is shown. A line that came twice all the same is shown once; only a first page says
 *  what was left out. */
export function withOlder(shown: LogPage, next: LogPage): LogPage {
  const have = new Set(shown.lines.map((l) => l.id));
  return { ...next, capped: shown.capped, tail: shown.tail, from: shown.from, lines: [...shown.lines, ...next.lines.filter((l) => !have.has(l.id))] };
}

/** Lines the page holds at most while it follows an app. */
export const LIVE_MAX = 2000;
/** What came in since, from the oldest on: a question goes over the last seconds of the one before again. */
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
 *  while that is in the range. */
export function withNewer(shown: LogPage, fresh: LogLine[], max = LIVE_MAX): LogPage {
  const lines = latest([...fresh, ...shown.lines]);
  if (lines.length <= max) return { ...shown, lines };
  const cutAt = lines[max - 1].t;
  return { ...shown, lines: lines.slice(0, max), ...(cutAt > (shown.from ?? 0) ? { cutAt } : { cutAt: undefined, older: null }) };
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
}

/* ── how many lines, and when: GET /v1/apps/:id/logs/summary ──────────────── */

export type LogBar = { t: number; info: number; warn: number; error: number; /** lines of this time were left out: there were more, or some where it has none */ part: boolean };
export type LogCounts = { step: number; bars: LogBar[]; vms: Array<{ id: string; release: number | null }> };
/** Counted over every level, so that picking one changes no bar and asks for nothing. */
export function countsPath(app: string, f: LogFilter, during: During): string {
  const p = new URLSearchParams();
  setTime(p, during);
  setFilter(p, { ...f, level: '' });
  return `/v1/apps/${encodeURIComponent(app)}/logs/summary?${p}`;
}
/** The bars as the API has them: one for every step of the time it counted, which begins no earlier than what is kept. */
export function logCounts(raw: any): LogCounts {
  const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);
  const step = (Number(raw?.step_s) || 0) * 1000, missing = spans(raw?.missing);
  return {
    step,
    bars: list(raw?.buckets).flatMap((b) => { const t = ms(b.t); return t == null ? [] : [{ t, info: Number(b.info) || 0, warn: Number(b.warn) || 0, error: Number(b.error) || 0, part: touches(missing, t, t + step) }]; }),
    vms: list(raw?.vms).map((v) => ({ id: String(v.id), release: typeof v.release === 'number' ? v.release : null })),
  };
}
/** The lines of a bar, or of all, that a level shows. */
export const linesIn = (bars: LogBar[], level: LogFilter['level']): number =>
  bars.reduce((n, b) => n + b.error + (level === 'error' ? 0 : b.warn) + (level ? 0 : b.info), 0);

/** The shortest range that goes back to `since`. */
export const rangeBackTo = (since: number | null, now: number): Range =>
  since == null ? '30d' : (Object.keys(RANGES) as Range[]).find((r) => RANGES[r] >= now - since) ?? '30d';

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

/** Reads of saved data that run at once: as many as the API lets an organization have. The others wait their turn here. */
export const AT_ONCE = 2;
let running = 0;
const waiting: Array<() => void> = [];
async function inTurn<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (running < AT_ONCE) running++;
  // Who is let in takes over the place of the one that is done.
  else await new Promise<void>((go, no) => {
    const enter = () => { signal?.removeEventListener('abort', leave); go(); };
    const leave = () => { waiting.splice(waiting.indexOf(enter), 1); no(signal!.reason); };
    waiting.push(enter);
    signal?.addEventListener('abort', leave, { once: true });
  });
  try { return await read(); } finally { const next = waiting.shift(); if (next) next(); else running--; }
}
const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((go, no) => {
  const t = setTimeout(go, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); no(signal.reason); }, { once: true });
});
/** One read of saved data, in its turn. An API that is busy or down is asked again after the time it names, `tries`
 *  times in all; `signal` ends the read, the waiting too. */
export async function readSaved(api: any, path: string, signal?: AbortSignal, tries = 1): Promise<any> {
  for (let n = 1; ; n++) {
    try { return await inTurn(() => api.get(path, { quiet: true, signal }), signal); } catch (e) {
      const { kind, again } = problemOf(e);
      if (signal?.aborted || n >= tries || again == null || (kind !== 'busy' && kind !== 'down')) throw e;
      await pause(again, signal);
    }
  }
}

/** What a download holds at most. */
export const DOWNLOAD = { lines: 10_000, bytes: 20_000_000 };
/** The newest lines, page by page, until that is all of them or `most` is reached: `cut` says which limit it was. */
export async function readBack(ask: (cursor: string | null, limit: number) => Promise<LogPage>, most = DOWNLOAD): Promise<{ lines: LogLine[]; cut: keyof typeof DOWNLOAD | null }> {
  const lines: LogLine[] = [], have = new Set<string>(), size = new TextEncoder();
  for (let bytes = 0, cursor: string | null = null; ;) {
    const page: LogPage = await ask(cursor, Math.min(1000, most.lines - lines.length));
    for (const l of page.lines) {
      if (have.has(l.id)) continue;
      if (lines.length >= most.lines) return { lines, cut: 'lines' };
      bytes += size.encode(logText([l])).length;
      if (bytes > most.bytes) return { lines, cut: 'bytes' };
      have.add(l.id); lines.push(l);
    }
    if (!page.older) return { lines, cut: null };
    if (lines.length >= most.lines) return { lines, cut: 'lines' };
    cursor = page.older;
  }
}
