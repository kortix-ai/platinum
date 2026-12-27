// The logic of an app's traced requests: what the page asks the API and how it reads the answers. No React, no fetch
// (test/app-traces.test.tsx). The page is app/dashboard/_apps/trace-*.tsx; time, reading and failures are appObserve.ts's.

import { cappedAt, RANGES, stretches, type Range, type Span, type Stretch } from './appObserve';

/* ── the list: GET /v1/apps/:id/traces ────────────────────────────────────── */

export type Trace = {
  /** One trace can hold two requests of the app: it called itself. */
  key: string;
  id: string; /** The step this row is: the request itself, or of a partial one the first that arrived. */ span: string; t: number; title: string; status: number | null; ms: number | null; error: boolean; spans: number; vm: string; release: number | null;
  /** Its first step has not arrived, and may never. */
  partial: boolean;
  /** Some of the app's steps were left out while it came in, and some of them can have been its own. */
  incomplete: boolean;
};
/** What is said of an incomplete one, in the list and when it is open. */
export const INCOMPLETE = 'Some of its steps may be missing';
export type TraceFilter = { show: 'all' | 'slow' | 'errors'; route: string; sort: 'slow' | 'new'; /** Picked for the whole page, not here. */ vm: string };
export const ANY_TRACE: TraceFilter = { show: 'all', route: '', sort: 'slow', vm: '' };
export const tracesFiltered = (f: TraceFilter): boolean => f.show !== 'all' || !!f.route;
/** A request that took this long is a slow one. */
export const SLOW_MS = 1000;
/** A trace this young may still be on its way: its steps come in batches. */
export const ARRIVING = 120_000;
/** What a list of requests was asked for. */
export type TracesQuery = { filter: TraceFilter; range: Range; span: Span | null };

export type TracePage = {
  traces: Trace[];
  /** Where to go on; null: that is all there is in the range. */
  older: string | null;
  keptSince: number | null;
  /** When the daily limit was used up and what came after it was left out, one for each such day, the oldest first. `until` is null while that goes on. */
  capped: Stretch[];
  /** When the app was so busy that only one trace in `oneOf` was kept, but whole. That is on purpose, and no error. */
  sampled: Array<Stretch & { oneOf: number }>;
  routes: string[];
  /** What the app runs now was told where to send traces. */
  sends: boolean;
};

const at = (v: unknown): number | null => { const t = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isNaN(t) ? null : t; };
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** What a request is called. Some SDKs name it only `GET`; its route then says more: `GET /users/:id`. */
export const traceTitle = (name: unknown, route: unknown): string => {
  const n = typeof name === 'string' ? name : '', r = typeof route === 'string' ? route : '';
  return r.startsWith(n) ? r : n;
};
export function trace(r: any): Trace {
  const id = String(r.id);
  return {
    key: `${id} ${r.span || r.t}`, id, span: r.span || '', t: at(r.t) ?? 0, title: traceTitle(r.name, r.route), status: num(r.status) || null, ms: num(r.ms), error: r.error === true, spans: num(r.spans) ?? 0, vm: r.vm || '', release: num(r.release) || null,
    partial: r.partial === true, incomplete: r.incomplete === true,
  };
}
/** Null: not an answer about traces, so there are none to speak of here. */
export function tracePage(raw: any): TracePage | null {
  if (!Array.isArray(raw?.traces)) return null;
  return {
    traces: raw.traces.map(trace), older: raw.older || null, keptSince: at(raw.kept_since),
    capped: stretches(raw.capped, Date.now(), () => ({})), sampled: stretches(raw.sampled, Date.now(), (s) => ({ oneOf: Math.round(Number(s.one_of)) || 0 })).filter((s) => s.oneOf > 1),
    routes: Array.isArray(raw.routes) ? raw.routes.filter((x: unknown) => typeof x === 'string' && x) : [],
    sends: raw.sends === true,
  };
}
/** `1 in 4 traces kept from 10:05 to 11:40, 1 in 8 since 14:00`: three times at most. */
export const sampledAt = (all: TracePage['sampled'], now: number): string =>
  all.slice(0, 3).map((s, i) => `1 in ${s.oneOf.toLocaleString()}${i ? '' : ' traces kept'} ${cappedAt([s], now)}`).join(', ') + (all.length > 3 ? ` and ${all.length - 3} more` : '');
/** The next page under what is shown. Only the first says what was left out, and which routes there are. */
export function withMoreTraces(shown: TracePage, next: TracePage | null): TracePage {
  if (!next) return { ...shown, older: null };
  const have = new Set(shown.traces.map((t) => t.key));
  return { ...shown, older: next.older, traces: [...shown.traces, ...next.traces.filter((t) => !have.has(t.key))] };
}

/** Its address. A `cursor` holds its own range, so what is shown does not slide while someone goes on. */
export function tracesPath(app: string, f: TraceFilter, during: { span: Span | null; range: Range; now: number } | { cursor: string }): string {
  const p = new URLSearchParams();
  if ('cursor' in during) p.set('cursor', during.cursor);
  else {
    p.set('since', new Date(during.span ? during.span[0] : during.now - RANGES[during.range]).toISOString());
    if (during.span) p.set('until', new Date(during.span[1]).toISOString());
  }
  if (f.show === 'slow') p.set('min_ms', String(SLOW_MS));
  if (f.show === 'errors') p.set('errors', 'true');
  if (f.route) p.set('route', f.route);
  if (f.vm) p.set('vm', f.vm);
  p.set('sort', f.sort);
  p.set('limit', '50');
  return `/v1/apps/${encodeURIComponent(app)}/traces?${p}`;
}

/** How long something took: `0.4 ms`, `38 ms`, `2.31 s`, `3 min 5 s`. */
export function fmtTook(ms: number): string {
  if (ms < 999.5) return `${ms < 9.95 ? Number(ms.toFixed(1)) : Math.round(ms)} ms`;
  const s = Math.round(ms / 1000);
  return ms < 59_995 ? `${(ms / 1000).toFixed(ms < 9995 ? 2 : 1)} s` : `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`;
}
