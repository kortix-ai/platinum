// Dev tools fake data for an app's traces, made from the same fake log (devtools-observe.ts), so the lines of a request
// carry its trace. LOCAL ONLY. The bodies follow the API's contract for /v1/apps/:id/traces and /traces/:trace.

import { chance, KEPT, linesOf, MockReply, type Observed } from './devtools-observe';

const iso = (t: number) => new Date(t).toISOString();
type Req = { id: string; span: string; t: number; name: string; route: string; status: number; ms: number; error: boolean; vm: string; release: number; partial: boolean; incomplete: boolean };

/** Sends no traces, and cannot yet. */
const SILENT = 'pricing';

/** An app over its daily limit was so busy before that one trace in four was kept, and none since. */
const BUSY = 55 * 60_000, OVER = 25 * 60_000;

/** The requests of a time, oldest first. Every ninth or so runs one query for each row, which the log does not say. */
function* requests(o: Observed, from: number, to: number, now: number): Generator<Req> {
  if (o.slug === SILENT) return;
  for (const vm of o.vms) {
    for (const l of linesOf(o, vm, Math.max(from, now - KEPT), to, now)) {
      const [, method, path, status, took] = /^([A-Z]+) (\S+) (\d{3}) (\d+)ms$/.exec(l.text) ?? [];
      const busy = o.saved === 'capped' && l.t > now - BUSY;
      if (!l.trace || !path || (busy && (l.t > now - OVER || chance(l.t + 3) > 0.25))) continue;
      const route = `${method} ${path.replace(/\/\d+$/, '/:id')}`, many = status === '200' && route === 'GET /v1/projects' && chance(l.t) < 0.5, ms = many ? 1400 + Math.floor(chance(l.t + 1) * 1500) : Number(took);
      const partial = now - l.t < 15_000;
      yield { id: l.trace, span: `${l.trace.slice(0, 13)}00${partial ? 1 : 0}`, t: l.t - Number(took), name: route, route, status: Number(status), ms, error: status >= '500', vm: l.vm, release: l.release, partial, incomplete: busy && chance(l.t * 31) < 0.2 };
    }
  }
}

/** What a request did. Without a database to be slow, the time goes to a pool that is full or to a query for each row. */
function stepsOf(r: Req): any[] {
  const steps: any[] = [], failed = r.error, many = !failed && r.ms > 1000, id = (n: number) => `${r.id.slice(0, 13)}${n.toString(16).padStart(3, '0')}`;
  const add = (parent: number | null, name: string, kind: string, at: number, ms: number, attributes: any, more: any = {}) =>
    steps.push({ id: id(steps.length), parent: parent == null ? null : id(parent), name, kind, start_ms: r.t + at, ms, error: false, message: null, attributes, events: [], entry: false, vm: r.vm, release: r.release, ...more }) - 1;
  const [method] = r.name.split(' '), db = { 'db.system.name': 'postgresql', 'server.address': 'db.internal' };
  add(null, r.name, 'server', 0, r.ms, { 'http.request.method': method, 'http.route': r.route.split(' ')[1], 'http.response.status_code': r.status }, { error: failed, entry: true });
  add(0, 'verify session', 'internal', 0.6, 2.1, {});
  if (failed) {
    const handler = add(0, 'load data', 'internal', 3, r.ms - 6, {}, { error: true });
    const why = 'no connection free after 2000ms';
    add(handler, 'pool.acquire', 'internal', 3.4, 2000.3, { 'db.client.connection.pool.size': 20, 'db.client.connection.pool.used': 20 }, { error: true, message: why,
      events: [{ at_ms: r.t + 2003.6, name: 'exception', attributes: { 'exception.type': 'PoolTimeoutError', 'exception.message': why, 'exception.stacktrace': `PoolTimeoutError: ${why}\n    at Pool.acquire (src/db/pool.ts:84)\n    at ${r.route.split(' ')[1]} (src/server.ts:41)` } }] });
  } else {
    const list = add(0, 'load data', 'internal', 3, r.ms - 5, {});
    add(list, 'SELECT projects', 'client', 3.4, many ? 11 : r.ms * 0.55, { ...db, 'db.query.text': 'SELECT * FROM projects WHERE org_id = $1 ORDER BY created_at DESC LIMIT 50' });
    if (many) {
      const n = 38 + Math.floor(chance(r.t + 2) * 12), each = (r.ms - 30) / n;
      for (let k = 0, at = 16; k < n; k++, at += each) add(list, 'SELECT session_members', 'client', at, each * (0.7 + chance(r.t + k) * 0.28), { ...db, 'db.query.text': 'SELECT count(*) FROM session_members WHERE project_id = $1' });
    }
  }
  if (!failed) add(0, 'render JSON', 'internal', r.ms - 1.8, 1.2, {});
  return r.partial ? steps.slice(1, 3) : r.incomplete ? steps.slice(0, -1) : steps;
}
const shown = (r: Req) => ({ ...r, t: iso(r.t), spans: stepsOf(r).length, ...(r.partial ? { name: null, route: null, status: null, ms: null } : {}) });
const down = () => new MockReply(503, { error: 'telemetry is not available right now', code: 'telemetry_unavailable' });

/** Each trace has one request, so the step it is asked for by changes nothing. */
export function mockTrace(o: Observed, id: string, now: number): any {
  if (o.saved === 'down') return down();
  for (const r of requests(o, 0, now, now)) if (r.id === id) return { id, partial: r.partial, incomplete: r.incomplete, truncated: false, spans: stepsOf(r) };
  return new MockReply(404, { error: 'this trace is not kept', code: 'trace_not_found' });
}

export function mockTraces(o: Observed, q: URLSearchParams, now: number): any {
  if (o.saved === 'down') return down();
  const cursor = q.get('cursor'), limit = Number(q.get('limit') ?? 25);
  const [since, until, skip] = cursor ? JSON.parse(atob(cursor)) as [number, number, number] : [Date.parse(q.get('since')!), Date.parse(q.get('until') ?? iso(now)), 0];
  const all = [...requests(o, since, until, now)], min = Number(q.get('min_ms')) || 0;
  // As the API does: the slowest are without the partial ones, whose time is not known.
  const slow = q.get('sort') === 'slow', found = all.filter((r) => (!r.partial || !(slow || min || q.get('route'))) && (!min || r.ms >= min) && (q.get('errors') !== 'true' || r.error) && (!q.get('vm') || r.vm === q.get('vm')) && (!q.get('route') || r.route === q.get('route')))
    .sort((a, b) => (slow ? b.ms - a.ms : b.t - a.t));
  return {
    traces: found.slice(skip, skip + limit).map(shown), older: found.length > skip + limit ? btoa(JSON.stringify([since, until, skip + limit])) : null, kept_since: iso(now - KEPT),
    capped: o.saved === 'capped' && !cursor ? [{ since: iso(now - OVER), until: iso(now + 3_600_000) }] : [], sampled: o.saved === 'capped' && !cursor ? [{ since: iso(now - BUSY), until: iso(now - OVER), one_of: 4 }] : [], routes: [...new Set(all.map((r) => r.route))].sort().slice(0, 100),
    sends: o.slug !== SILENT,
  };
}
