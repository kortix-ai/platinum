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

/* ── one trace: GET /v1/apps/:id/traces/:trace ────────────────────────────── */

/** `span` is the row's: where a trace has more steps than one answer holds, that one is not left out. */
export const tracePath = (app: string, trace: string, span = ''): string => `/v1/apps/${encodeURIComponent(app)}/traces/${encodeURIComponent(trace)}${span && `?span=${encodeURIComponent(span)}`}`;

export type SpanEvent = { ms: number; name: string; attributes: [string, string][] };
/** One step of a request. Times are ms after the first step began. */
export type SpanStep = {
  id: string; parent: string | null; name: string; kind: string; from: number; ms: number; error: boolean; message: string;
  /** What it ran: the query or the address, when the SDK gave it. */
  what: string;
  attributes: [string, string][]; events: SpanEvent[]; entry: boolean; vm: string; release: number | null;
};
export type WholeTrace = { id: string; partial: boolean; /** Some of its steps may never have been kept. */ incomplete: boolean; /** They were, but there are more than one answer holds. */ truncated: boolean; t: number; ms: number; spans: SpanStep[] };

const WHAT = ['db.query.text', 'db.statement', 'url.full', 'http.url', 'url.path', 'http.target', 'messaging.destination.name', 'rpc.method'];
const pairs = (o: any): [string, string][] => (o && typeof o === 'object' ? Object.entries(o).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v) ?? '']) : []);
/** Null: not a trace. */
export function wholeTrace(raw: any): WholeTrace | null {
  if (!Array.isArray(raw?.spans) || !raw.spans.length) return null;
  const t = raw.spans.reduce((n: number, s: any) => Math.min(n, num(s.start_ms) ?? n), Infinity), t0 = t === Infinity ? 0 : t;
  const spans: SpanStep[] = raw.spans.map((s: any) => {
    const attributes = pairs(s.attributes), has = new Map(attributes), start = num(s.start_ms) ?? t0;
    return {
      id: String(s.id), parent: s.parent || null, name: s.name || 'unnamed', kind: s.kind || '', from: start - t0, ms: Math.max(0, num(s.ms) ?? 0), error: s.error === true, message: s.message || '',
      what: WHAT.map((k) => has.get(k)).find(Boolean) ?? '', attributes,
      events: (Array.isArray(s.events) ? s.events : []).map((e: any) => ({ ms: (num(e.at_ms) ?? start) - t0, name: String(e.name ?? ''), attributes: pairs(e.attributes) })),
      entry: s.entry === true, vm: s.vm || '', release: num(s.release) || null,
    };
  }).sort((a: SpanStep, b: SpanStep) => a.from - b.from || b.ms - a.ms);
  return { id: String(raw.id), partial: raw.partial === true, incomplete: raw.incomplete === true, truncated: raw.truncated === true, t: t0, ms: spans.reduce((n, s) => Math.max(n, s.from + s.ms), 0), spans };
}

/** A row of the steps: one step, or a step that ran again and again, folded into one. */
export type StepRow = { key: string; depth: number; step: SpanStep; again: SpanStep[] | null };
/** As many as this, side by side and the same but for their numbers, are one row. A request always has its own. */
const FOLD = 3;
const sameAs = (s: SpanStep) => s.entry ? s.id : `${s.name}\n${s.what.replace(/'[^']*'/g, '?').replace(/\b[\da-f]{8,}(?:-[\da-f]+)*\b|\d+/gi, '?')}`;

function childrenOf(spans: SpanStep[]) {
  const ids = new Set(spans.map((s) => s.id)), under = new Map<string, SpanStep[]>(), roots: SpanStep[] = [];
  for (const s of spans) {
    if (!s.parent || s.parent === s.id || !ids.has(s.parent)) roots.push(s);
    else if (under.has(s.parent)) under.get(s.parent)!.push(s); else under.set(s.parent, [s]);
  }
  return { under, roots };
}
/** The steps as they are shown: each under the one that began it. One whose parent has not arrived stands on its own. */
export function stepRows(spans: SpanStep[], open: ReadonlySet<string>): StepRow[] {
  const { under, roots } = childrenOf(spans), rows: StepRow[] = [], seen = new Set<string>();
  // The last is the next: a function that calls itself would run out of stack in a long chain.
  const todo: Array<Omit<StepRow, 'key'>> = [];
  const put = (steps: SpanStep[], depth: number) => { for (const step of [...steps].reverse()) todo.push({ depth, step, again: null }); };
  const fold = (steps: SpanStep[], depth: number) => {
    const groups = new Map<string, SpanStep[]>();
    for (const s of steps) { const k = sameAs(s); if (groups.has(k)) groups.get(k)!.push(s); else groups.set(k, [s]); }
    for (const step of [...steps].reverse()) {
      const same = groups.get(sameAs(step))!;
      if (same.length < FOLD) todo.push({ depth, step, again: null }); else if (same[0] === step) todo.push({ depth, step, again: same });
    }
  };
  put(spans, 0);   // steps that name each other as their parent hang from nothing: shown all the same
  fold(roots, 0);
  for (let next; (next = todo.pop());) {
    const { step: { id }, depth, again } = next, key = again ? `${id}×` : id;
    if (seen.has(id)) continue;
    rows.push({ key, ...next });
    if (!again) { seen.add(id); fold(under.get(id) ?? [], depth + 1); }
    else if (open.has(key)) put(again, depth + 1);
    else { const hidden = new Set(again); for (const s of hidden) { seen.add(s.id); for (const c of under.get(s.id) ?? []) hidden.add(c); } }
  }
  return rows;
}

/** The time at least one of them ran, inside `within`. */
export function covered(steps: SpanStep[], within: SpanStep | null = null): number {
  let sum = 0, end = within ? within.from : -Infinity;
  const last = within ? within.from + within.ms : Infinity;
  for (const s of [...steps].sort((a, b) => a.from - b.from)) {
    const from = Math.max(s.from, end), to = Math.min(s.from + s.ms, last);
    if (to > from) { sum += to - from; end = to; }
  }
  return sum;
}
/** The request a row of the list stands for: its step, or the request that step is part of. A trace can hold more than
 *  one: an app that calls itself. Null: not here, or not known which. An older API names no step: then the only one is it. */
export function entryOf(t: WholeTrace, span: string): SpanStep | null {
  const by = new Map(t.spans.map((s) => [s.id, s])), seen = new Set<string>();
  for (let s = by.get(span); s && !seen.has(s.id); s = by.get(s.parent ?? '')) { if (s.entry) return s; seen.add(s.id); }
  const entries = t.spans.filter((s) => s.entry);
  return !span && !t.truncated && entries.length === 1 ? entries[0] : null;
}
/** Each began once the one before was over, but for the rounding of a time to the µs. */
const inTurn = (steps: SpanStep[]) => [...steps].sort((a, b) => a.from - b.from).every((s, i, all) => !i || s.from >= all[i - 1].from + all[i - 1].ms - 0.001);

/** The row, with what its request says once that has arrived. */
export function arrived(row: Trace, t: WholeTrace, entry: SpanStep | null): Trace {
  if (!row.partial || !entry) return row;
  const has = new Map(entry.attributes), of = (...keys: string[]) => keys.map((k) => has.get(k)).find(Boolean) ?? '';
  return {
    ...row, title: traceTitle(entry.name, [of('http.request.method', 'http.method'), of('http.route')].filter(Boolean).join(' ')), t: Math.floor(t.t + entry.from), ms: entry.ms,
    status: Number(of('http.response.status_code', 'http.status_code')) || null, error: entry.error, vm: entry.vm, release: entry.release, partial: t.partial, incomplete: t.incomplete,
  };
}

/** What to look at first in a request: the step of it that failed, the one that ran again and again, or the one most of
 *  its time went to. Null: nothing stands out, or not all of it is here. */
export function whereItWent(t: WholeTrace, entry: SpanStep | null): { name: string; says: string } | null {
  if (!entry || t.partial || t.incomplete || t.truncated) return null;
  const { under } = childrenOf(t.spans);
  if (entry.error) {
    // The deepest one: those above it failed because it did.
    let s = entry;
    for (const seen = new Set([s.id]); ;) { const next = (under.get(s.id) ?? []).find((c) => c.error && !seen.has(c.id)); if (!next) break; seen.add(next.id); s = next; }
    const why = s.message || s.events.find((e) => e.name === 'exception')?.attributes.find(([k]) => k === 'exception.message')?.[1] || '';
    return { name: s === entry ? '' : s.name, says: `${s === entry ? 'It failed' : 'failed'}${why ? `: ${why}` : '.'}` };
  }
  if (entry.ms <= 0) return null;
  // Its own steps, on its VM: another one's clock can be off. The step that called over there has that time.
  const its = new Set([entry]);
  for (const s of its) for (const c of under.get(s.id) ?? []) if (c.vm === entry.vm) its.add(c);
  its.delete(entry);
  const steps = [...its], request = fmtTook(entry.ms);
  const many = stepRows(steps, new Set()).filter((r) => r.again && r.again.length >= 5).map((r) => ({ r, ms: covered(r.again!, entry) })).sort((a, b) => b.ms - a.ms)[0];
  if (many && many.ms >= entry.ms * 0.3) {
    const all = many.r.again!;
    return { name: many.r.step.name, says: `ran ${all.length} times${inTurn(all) ? ', one after another' : ''}: ${fmtTook(many.ms)} of ${request}.` };
  }
  const own = steps.map((s) => ({ s, ms: covered([s], entry) - covered((under.get(s.id) ?? []).filter((c) => its.has(c)), s) })).sort((a, b) => b.ms - a.ms)[0];
  if (!own || own.ms < entry.ms * 0.5) return null;
  const [took, during, alone] = [own.s.ms, covered([own.s], entry), own.ms].map(fmtTook);
  return { name: own.s.name, says: during !== took ? `took ${took}, ${during} of it in the request’s ${request}.` : `took ${took} of ${request}${alone === took ? '' : `, ${alone} of it outside its own steps`}.` };
}
