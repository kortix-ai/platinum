// Dev tools fake data for the Observability page: what the store would have kept of a mock app (devtools-apps.ts).
// LOCAL ONLY, like the rest. Every line and number is computed from its time, so a read answers the same twice, and
// nothing is kept here. The bodies follow the API's contract for /v1/apps/:id/logs.

/** A mock answer with a status of its own (devtools.tsx turns it into the response). */
export class MockReply { constructor(readonly status: number, readonly body: any) {} }

export type Observed = {
  slug: string; port: number; unhealthy: boolean; asleepSince: number | null;
  /** The two ways a read can go wrong: the organization is over its limit, or the store does not answer. */
  saved?: 'capped' | 'down';
  /** It has secrets, so a search by text is not counted. */
  secrets: boolean;
  vms: Array<{ id: string; release: number; from: number; to: number | null }>;
  releases: Array<{ number: number; id: string; at: number }>;
};
type Line = { id: string; t: number; level: string; source: 'app' | 'platform'; text: string; vm: string; release: number; trace: string | null };

const S = 1000, MIN = 60 * S, HOUR = 60 * MIN, DAY = 24 * HOUR;
export const KEPT = 7 * DAY;
const EVERY = 12 * S;
const iso = (t: number) => new Date(t).toISOString();
/** 0 to 1, the same for the same number. */
export const chance = (n: number) => { let x = Math.imul(n ^ (n >>> 15), 2246822519); x = Math.imul(x ^ (x >>> 13), 3266489917); return ((x ^ (x >>> 16)) >>> 0) / 2 ** 32; };
const hex = (n: number, len: number) => Array.from({ length: Math.ceil(len / 8) }, (_, i) => Math.floor(chance(n + i * 7919) * 2 ** 32).toString(16).padStart(8, '0')).join('').slice(0, len);
/** An app that is well has a bad quarter of an hour now and then; the last one began 40 minutes ago. */
const bad = (o: Observed, t: number, now: number) => o.unhealthy || (t > now - 40 * MIN && t < now - 24 * MIN) || (t > now - 52 * HOUR && t < now - 51.6 * HOUR);

const ROUTES = ['GET /', 'GET /v1/projects', 'POST /v1/orders', 'GET /v1/orders/81', 'GET /changelog', 'PATCH /v1/projects/12'];
export function* linesOf(o: Observed, vm: Observed['vms'][number], from: number, to: number, now: number): Generator<Line> {
  const end = Math.min(to, vm.to ?? o.asleepSince ?? now), seed = [...vm.id].reduce((n, c) => Math.imul(n, 31) + c.charCodeAt(0), 7);
  const line = (t: number, k: number, level: string, text: string, more: Partial<Line> = {}): Line => ({ id: `${vm.id}.${t}.${k}`, t, level, source: 'app', text, vm: vm.id, release: vm.release, trace: null, ...more });
  const first: Line[] = [line(vm.from, 0, 'info', `VM started for release #${vm.release}`, { source: 'platform' }), line(vm.from + 1400, 0, 'info', `Listening on http://0.0.0.0:${o.port}`), line(vm.from + 1900, 0, 'info', `Release #${vm.release} is live`, { source: 'platform' })];
  for (const l of first) if (l.t >= from && l.t < end) yield l;
  for (let k = Math.max(1, Math.ceil((from - vm.from) / EVERY)); ; k++) {
    const t = vm.from + k * EVERY + Math.floor(chance(seed + k) * 9 * S);
    if (vm.from + k * EVERY >= end) return;
    if (t < from || t >= end || t < vm.from + 2 * S) continue;
    const r = chance(seed + k * 13), route = ROUTES[Math.floor(chance(seed + k * 17) * ROUTES.length)], trace = r < 0.5 ? hex(seed + k, 32) : null, took = 8 + Math.floor(r * 90);
    if (bad(o, t, now) && r < 0.4) {
      yield line(t, 1, 'warn', 'db pool busy: 20/20 connections in use', { trace });
      yield line(t + 2003, 2, 'error', `PoolTimeoutError: no connection free after 2000ms\n    at Pool.acquire (src/db/pool.ts:84)\n    at ${route.split(' ')[1]} (src/server.ts:41)`, { trace });
      yield line(t + 2009, 3, 'error', `${route} 503 ${2000 + took}ms`, { trace });
    } else if (r > 0.985) yield line(t, 1, 'warn', 'webhook retry 1/3: timeout after 5000ms');
    else if (r > 0.9) yield line(t, 1, 'info', `cache refreshed: ${40 + took} projects`);
    else yield line(t, 1, 'info', `${route} 200 ${took}ms`, { trace });
  }
}

function* matching(o: Observed, q: URLSearchParams, from: number, to: number, now: number): Generator<Line> {
  const text = (q.get('q') ?? '').toLowerCase(), levels = q.get('level')?.split(','), release = Number(q.get('release')) || null;
  const over = o.saved === 'capped' ? now - 25 * MIN : Infinity;   // from here on one line in ten is kept
  for (const vm of o.vms) {
    if ((q.get('vm') && q.get('vm') !== vm.id) || (release && release !== vm.release)) continue;
    for (const l of linesOf(o, vm, Math.max(from, now - KEPT), to, now)) {
      if (l.t > over && chance(l.t) > 0.1) continue;
      if ((!levels || levels.includes(l.level)) && (!q.get('trace') || q.get('trace') === l.trace) && (!text || `${l.text} ${l.vm} ${l.trace ?? ''}`.toLowerCase().includes(text))) yield l;
    }
  }
}
export const down = () => new MockReply(503, { error: 'telemetry is not available right now', code: 'telemetry_unavailable' });
const shown = (l: Line) => ({ ...l, t: iso(l.t), cut: 0 });

/** An app over its daily limit has been so for this long. */
const CAPPED = 25 * MIN;
const leftOut = (o: Observed, now: number) => (o.saved === 'capped' ? [{ since: iso(now - CAPPED), until: iso(now) }] : []);

/** Seconds a bucket can last. */
const STEPS = [15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10_800, 14_400, 21_600, 43_200, 86_400];
export function logSummary(o: Observed, q: URLSearchParams, now: number): any {
  if (o.saved === 'down') return down();
  const until = Math.min(now, Date.parse(q.get('until') ?? iso(now))), since = Math.max(Date.parse(q.get('since')!), Math.floor(now / DAY - 7) * DAY);
  const first = (step: number) => Math.floor(since / step) * step, step = STEPS.map((s) => s * S).find((s) => (until - first(s)) / s < 48)!;
  const buckets = new Map<number, any>(), vms = new Map<string, any>();
  for (let t = first(step); t <= until; t += step) buckets.set(t, { t: iso(t), info: 0, warn: 0, error: 0 });
  let total = 0;
  const none = o.secrets && q.get('q') ? 'A search by text is not counted for an app that has secrets, as the count could tell what was taken out of its lines.' : null;
  const of = new URLSearchParams(q); if (none) of.delete('q');
  for (const l of matching(o, of, since, until, now)) {
    if (o.saved === 'capped' && l.t > now - CAPPED) continue;
    buckets.get(Math.floor(l.t / step) * step)[l.level]++; total++;
    vms.set(l.vm, { id: l.vm, release: l.release, last_at: iso(l.t) });
  }
  return { step_s: step / S, not_counted: none, buckets: none ? [] : [...buckets.values()], total: none ? null : total, missing: leftOut(o, now), vms: [...vms.values()].slice(-50) };
}

export const STEP: Record<string, [span: number, step: number]> = { '1h': [HOUR, MIN], '6h': [6 * HOUR, 5 * MIN], '24h': [DAY, 15 * MIN], '7d': [7 * DAY, HOUR], '30d': [30 * DAY, 6 * HOUR] };
/** The visits its proxy counted: a day has its busy hours, a bad quarter of an hour is slow and fails, and an app that sleeps has none. */
export function requestCounts(o: Observed, q: URLSearchParams, now: number): any {
  if (o.saved === 'down') return down();
  const [span, step] = STEP[q.get('range') ?? '1h'], to = now, from = Math.ceil((now - span) / step) * step, vm = o.vms.find((v) => v.id === q.get('vm'));
  const born = Math.min(...o.releases.map((r) => r.at)), points: any[] = [], total = { requests: 0, errors: 0, p95_ms: null as number | null };
  let slow = 0;
  for (let t = from; t < to; t += step) {
    const up = vm ? t >= vm.from && t < (vm.to ?? Infinity) : t + step > born, n = Math.floor(t / step), part = Math.min(1, (to - t) / step);
    const busy = 1 + 0.6 * Math.sin((t / DAY) * 2 * Math.PI - 2) + 0.25 * (chance(n) - 0.5), awake = t < (o.asleepSince ?? Infinity) && !(o.saved === 'capped' && t > now - CAPPED);
    const requests = up && awake ? Math.round((busy * part * 42 * step) / MIN / (vm ? o.vms.filter((v) => !v.to).length || 1 : 1)) : 0;
    const worst = Array.from({ length: 5 }, (_, i) => bad(o, t + (i * step) / 5, now)).filter(Boolean).length / 5, failed = Math.round(requests * worst * 0.07), no = Math.round(failed * 0.2);
    const p95 = requests ? Math.round(160 + 60 * chance(n * 3) + 2100 * worst) : null;
    points.push({ t: iso(t), requests, s2: requests - failed, s3: 0, s4: 0, s5: failed - no, no_answer: no, wakes: 0, p50_ms: p95 && Math.round(34 + 12 * chance(n * 5) + 60 * worst), p95_ms: p95, p99_ms: p95 && Math.round(p95 * (1.6 + 0.8 * chance(n * 7))), bytes_in: requests * 640, bytes_out: requests * Math.round(5200 + 2600 * chance(n * 11)) });
    total.requests += requests; total.errors += failed; slow += requests * (p95 ?? 0);
  }
  if (total.requests) total.p95_ms = Math.round(slow / total.requests);
  return { from: iso(from), to: iso(to), step_s: step / S, points, total, releases: o.releases.filter((r) => r.at > from).map((r) => ({ ...r, at: iso(r.at) })), missing: leftOut(o, now), capped: o.saved === 'capped' ? [{ since: iso(now - CAPPED), until: iso(Math.ceil(now / DAY) * DAY), requests: 4210 }] : [] };
}

/** It looks back a day at a time, so a search for something rare stops on the way, as the real one does. */
export function savedLogs(o: Observed, q: URLSearchParams, now: number): any {
  if (o.saved === 'down') return down();
  if (q.get('tail')) {
    const at = Number(q.get('tail')), skipped = at < now - 30 * S;
    return { lines: skipped ? [] : [...matching(o, q, at - 10 * S, now, now)].sort((a, b) => a.t - b.t).map(shown), tail: String(now), more: false, skipped };
  }
  const limit = Number(q.get('limit') ?? 200), cursor = q.get('cursor');
  const [since, until, last] = cursor ? JSON.parse(atob(cursor)) as [number, number, string | null] : [Date.parse(q.get('since') ?? iso(now - HOUR)), Date.parse(q.get('until') ?? iso(now + S)), null];
  const start = Math.max(since, now - KEPT), look = Math.max(start, until - DAY);
  let found = [...matching(o, q, look, last ? until + 1 : until, now)].sort((a, b) => b.t - a.t || (a.id < b.id ? 1 : -1));
  if (last) found = found.slice(found.findIndex((l) => l.id === last) + 1);
  const lines = found.slice(0, limit), end = lines[lines.length - 1], full = found.length > limit;
  return {
    lines: lines.map(shown), older: full ? btoa(JSON.stringify([since, end.t, end.id])) : look > start ? btoa(JSON.stringify([since, look, null])) : null,
    searched_to: iso(full ? end.t : look), tail: cursor || q.get('until') ? null : String(now), kept_since: iso(now - KEPT),
    capped: o.saved === 'capped' ? [{ since: iso(now - CAPPED), until: iso(Math.ceil(now / DAY) * DAY), bytes: 3_412_000_000 }] : [],
  };
}
