// Dev tools fake data for an app's traces, made from the same fake log (devtools-observe.ts), so the lines of a request
// carry its trace. LOCAL ONLY. The bodies follow the API's contract for /v1/apps/:id/traces.

import { chance, KEPT, linesOf, MockReply, type Observed } from './devtools-observe';

const iso = (t: number) => new Date(t).toISOString();
type Req = { id: string; span: string; t: number; name: string; route: string; status: number; ms: number; error: boolean; spans: number; vm: string; release: number; partial: boolean; incomplete: boolean };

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
      yield { id: l.trace, span: `${l.trace.slice(0, 13)}00${partial ? 1 : 0}`, t: l.t - Number(took), name: route, route, status: Number(status), ms, error: status >= '500', spans: many ? 43 : 5, vm: l.vm, release: l.release, partial, incomplete: busy && chance(l.t * 31) < 0.2 };
    }
  }
}

const shown = (r: Req) => ({ ...r, t: iso(r.t), ...(r.partial ? { name: null, route: null, status: null, ms: null, spans: 2 } : {}) });

export function mockTraces(o: Observed, q: URLSearchParams, now: number): any {
  if (o.saved === 'down') return new MockReply(503, { error: 'telemetry is not available right now', code: 'telemetry_unavailable' });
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
