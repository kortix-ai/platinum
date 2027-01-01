// The list of an app's requests with traces, through the real route, a real
// Postgres and a real store that the test fills itself.
// Run: PT_INT_TELEMETRY_URL=… bun test src/api/observe/traces.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { encrypt } from '../../secrets';
import type { SpanRow } from '../../telemetry/rows';
import { keptTo, sampledOut } from '../../telemetry/sampling';
import { haveStore } from '../../telemetry/testStore';
import { DB_READY, intPg } from '../../test/integration';
import { Observed } from './fixture';
import type { TraceList, TraceRow } from './traces';

setDefaultTimeout(60_000);
const READY = DB_READY && haveStore;
const storeTest = test.skipIf(!READY);
const pg = intPg(4);
const on = new Observed(pg);
beforeAll(async () => { if (READY) await on.up(); });
afterAll(async () => { if (READY) await on.down(); await pg.end(); });

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const id = (n: number) => n.toString(16).padStart(32, '0'), sid = (n: number) => n.toString(16).padStart(16, '0');
const iso = (ms: number) => new Date(ms).toISOString();
/** The span a request is, as the writer of spans stores it. */
const request = (app: string, n: number, ms: number, x: Partial<SpanRow> = {}): SpanRow => ({
  org_id: on.orgs[0]!, app_id: app, received: iso(Math.min(Date.now(), ms + 5000)), started: iso(ms), trace_id: id(n), span_id: sid(n * 100), entry: true, name: 'GET /users/:id', kind: 'server',
  route: 'GET /users/:id', status: 200, duration_us: 1000, sandbox_id: 'sbx_01A', release: 1, ...x,
});
const step = (app: string, n: number, k: number, ms: number, x: Partial<SpanRow> = {}): SpanRow =>
  request(app, n, ms, { span_id: sid(n * 100 + k), parent_id: sid(n * 100), entry: false, name: 'SELECT users', kind: 'client', route: '', status: 0, ...x });
const put = (rows: SpanRow[]) => on.store.insert('spans', rows);
const list = async (app: string, params: Record<string, string | number> = {}, org?: string): Promise<TraceList> => {
  const r = await on.get(`${app}/traces`, params, org);
  if (r.status !== 200) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};
async function all(app: string, params: Record<string, string | number> = {}): Promise<TraceRow[]> {
  const rows: TraceRow[] = [];
  for (let pages = 1, cursor = ''; ; pages++) {
    const r = await list(app, { ...params, ...(cursor ? { cursor } : {}) });
    rows.push(...r.traces);
    if (!r.older) return rows;
    if (pages > 200) throw new Error('it never ends');
    cursor = r.older;
  }
}
const ids = (rows: TraceRow[]) => rows.map((r) => Number.parseInt(r.id, 16));

storeTest('newest first, each with what it was and how many spans it has', async () => {
  const app = await on.app(), t = Date.now() - 5 * MIN;
  await put([request(app, 1, t), step(app, 1, 1, t + 1), step(app, 1, 2, t + 2), request(app, 2, t + 1000, { started: `${iso(t + 1000).slice(0, -1)}042Z`, name: 'GET', route: '', status: 503, duration_us: 1500, sandbox_id: 'sbx_01B', release: 2 })]);
  const r = await list(app);
  expect(r.traces).toEqual([
    { id: id(2), t: `${iso(t + 1000).slice(0, -1)}042Z`, span: sid(200), name: 'GET', route: null, status: 503, ms: 1.5, error: true, spans: 1, vm: 'sbx_01B', release: 2, partial: false, incomplete: false },
    { id: id(1), t: `${iso(t).slice(0, -1)}000Z`, span: sid(100), name: 'GET /users/:id', route: 'GET /users/:id', status: 200, ms: 1, error: false, spans: 3, vm: 'sbx_01A', release: 1, partial: false, incomplete: false },
  ]);
  expect(r.sampled).toEqual([]);
  expect([r.older, r.capped, r.routes, r.sends, r.kept_since]).toEqual([null, [], ['GET /users/:id'], false, iso(Math.floor(Date.now() / DAY) * DAY - 7 * DAY)]);
});

storeTest('a request that is still going on, or whose VM ended first, is there as partial until it comes', async () => {
  const app = await on.app(), t = Date.now() - 5 * MIN;
  await put([step(app, 1, 1, t, { sandbox_id: 'sbx_01B', release: 3 }), step(app, 1, 2, t + 5, { error: true }), request(app, 2, t - 1000),
    // A timer's trace, and a connection an SDK tells of on its own: nobody asked the app for either.
    step(app, 3, 1, t, { parent_id: '' }), step(app, 3, 2, t + 1, { parent_id: sid(301) })]);
  const r = await list(app);
  expect(ids(r.traces)).toEqual([1, 2]);
  expect(r.traces[0]).toEqual({ id: id(1), t: `${iso(t).slice(0, -1)}000Z`, span: sid(101), name: null, route: null, status: null, ms: null, error: true, spans: 2, vm: 'sbx_01B', release: 3, partial: true, incomplete: false });
  // Not where only requests with a known route or time can be.
  for (const p of [{ route: 'GET /users/:id' }, { min_ms: 1 }, { sort: 'slow' }] as Record<string, string | number>[]) expect([p, ids((await list(app, p)).traces)]).toEqual([p, [2]]);
  expect(ids((await list(app, { errors: 'true' })).traces)).toEqual([1]);
  expect(ids((await list(app, { vm: 'sbx_01B' })).traces)).toEqual([1]);
  // It comes, having begun before its steps, and before the time asked for: still no partial one.
  await put([request(app, 1, t - 2 * HOUR)]);
  expect(ids((await list(app)).traces)).toEqual([2]);
  expect(await all(app, { since: iso(t - 3 * HOUR) })).toMatchObject([{ partial: false }, { partial: false, spans: 3 }]);
});

storeTest('whether a trace is of a request is asked of all of it that is kept, not of its spans in the time asked for', async () => {
  const app = await on.app(), t = Date.now() - 5 * MIN, early = t - 3 * HOUR;
  await put([
    // A timer that began hours ago, and what it does still.
    step(app, 1, 1, early, { parent_id: '', sandbox_id: 'sbx_01B' }), step(app, 1, 2, t, { parent_id: sid(101), error: true }),
    // A step of a request that is still to come, before one of its own that says it has no parent.
    step(app, 2, 1, early), step(app, 2, 2, t, { parent_id: '' }),
  ]);
  const seen = async (p: Record<string, string | number>) => (await list(app, p)).traces.map((r) => [Number.parseInt(r.id, 16), r.span, r.partial]);
  for (const p of [{}, { errors: 'true' }, { vm: 'sbx_01A' }] as Record<string, string>[]) expect([p, await seen(p)]).toEqual([p, p.errors ? [] : [[2, sid(202), true]]]);
  expect(await seen({ since: iso(early - HOUR) })).toEqual([[2, sid(201), true]]);
});

storeTest('paging gives every request once, in either order, whatever the page and however many are alike', async () => {
  const app = await on.app(), t = Date.now() - 50 * MIN, rows: SpanRow[] = [];
  // 300 requests in 10 microseconds, with 5 durations between them, 20 of them partial.
  for (let i = 1; i <= 300; i++) {
    const started = `${iso(t + (i % 3) * MIN).slice(0, -1)}${String(i % 10).padStart(3, '0')}Z`;
    rows.push(i <= 20 ? step(app, i, 1, t, { started }) : request(app, i, t, { started, duration_us: (i % 5) * 1000 }));
  }
  await put(rows); await put(rows.slice(0, 200));
  for (const limit of [7, 100]) {
    const news = await all(app, { limit });
    expect([limit, news.length, new Set(news.map((r) => r.id)).size]).toEqual([limit, 300, 300]);
    expect(news.map((r) => r.t)).toEqual(news.map((r) => r.t).sort().reverse());
    const slow = await all(app, { limit, sort: 'slow' });
    expect([limit, slow.length, new Set(slow.map((r) => r.id)).size]).toEqual([limit, 280, 280]);
    expect(slow.map((r) => r.ms!)).toEqual(slow.map((r) => r.ms!).sort((a, b) => b - a));
  }
});

storeTest('two requests of one trace are two, and a span sent again on the next day is one', async () => {
  const app = await on.app(), t = Math.floor(Date.now() / DAY) * DAY - 1000;
  const a = request(app, 1, t), b = request(app, 1, t, { span_id: sid(777), started: `${iso(t).slice(0, -1)}001Z` });
  await put([{ ...a, received: iso(t + 500) }, b]);
  await put([{ ...a, received: iso(t + 2000) }]);
  const rows = await all(app, { since: iso(t - HOUR), until: iso(t + 1000), limit: 1 });
  expect(rows.map((r) => [r.id, r.spans])).toEqual([[id(1), 2], [id(1), 2]]);
  expect(new Set(rows.map((r) => r.t)).size).toBe(2);
  expect(rows.map((r) => r.span)).toEqual([sid(777), sid(100)]);
  expect((await all(app, { since: iso(t - HOUR), sort: 'slow' })).length).toBe(2);
});

storeTest('the filters', async () => {
  const app = await on.app(), t = Date.now() - 10 * MIN;
  await put([
    request(app, 1, t), request(app, 2, t + 1, { duration_us: 2_500_000 }), request(app, 3, t + 2, { error: true, status: 0 }), request(app, 4, t + 3, { status: 500 }), request(app, 5, t + 4, { status: 404 }),
    request(app, 6, t + 5, { route: 'POST /pay', sandbox_id: 'sbx_01B', release: 2 }), request(app, 7, t - 2 * HOUR),
  ]);
  const found = async (p: Record<string, string | number>) => ids((await list(app, p)).traces).sort((a, b) => a - b);
  expect(await found({})).toEqual([1, 2, 3, 4, 5, 6]);
  expect(await found({ min_ms: 2500 })).toEqual([2]);
  expect(await found({ min_ms: 2501 })).toEqual([]);
  expect(await found({ errors: 'true' })).toEqual([3, 4]);
  expect(await found({ route: 'POST /pay' })).toEqual([6]);
  expect(await found({ vm: 'sbx_01B' })).toEqual([6]);
  expect(await found({ release: 2 })).toEqual([6]);
  expect(await found({ since: iso(t - 3 * HOUR) })).toEqual([1, 2, 3, 4, 5, 6, 7]);
  expect(await found({ since: iso(t - 3 * HOUR), until: iso(t - HOUR) })).toEqual([7]);
  expect(ids((await list(app, { sort: 'slow', limit: 1 })).traces)).toEqual([2]);
  expect((await list(app)).routes).toEqual(['GET /users/:id', 'POST /pay']);
});

storeTest('a parameter that is wrong or not known is refused, and so is a cursor it did not give', async () => {
  const app = await on.app(), bad = { min_msec: 1, min_ms: -1, errors: 'yes', vm: 'x', release: 0, sort: 'old', limit: 101, cursor: 'x', since: 'yesterday', route: '' };
  for (const [k, v] of Object.entries(bad)) expect([k, (await on.get(`${app}/traces`, { [k]: v })).status]).toEqual([k, 400]);
  for (const p of [[1, 2, 'a', 'b', 'c'], [1, -2, 'a', 'b'], ['1', 2, 'a', 'b'], [1, 2, 'a'.repeat(99), 'b']]) {
    expect((await on.get(`${app}/traces`, { cursor: Buffer.from(JSON.stringify({ s: 1, u: 2, o: 'new', p })).toString('base64url') })).status).toBe(400);
  }
});

storeTest('a page asks the store two questions, one after the other, and a cursor cannot ask for the future', async () => {
  const app = await on.app(), bare = await on.app(), t = Date.now() - MIN;
  await put([request(app, 1, t), request(app, 2, t + 1)]);
  let asked: URLSearchParams[] = [], now = 0, most = 0, older = '';
  const count = async (p: URLSearchParams) => { asked.push(p); most = Math.max(most, ++now); await Bun.sleep(30); now--; };
  await on.through(count, async () => {
    for (const [of, params, n] of [[bare, {}, 2], [app, { limit: 1 }, 2], [app, 'older', 2]] as const) {
      asked = [];
      const r = await list(of, params === 'older' ? { cursor: older } : params);
      older = r.older ?? older;
      expect([of, params, asked.length]).toEqual([of, params, n]);
    }
    const far = Buffer.from(JSON.stringify({ s: 0, u: Date.now() + 9 * DAY, o: 'new', p: [1, (Date.now() + 9 * DAY) * 1000, '', ''] })).toString('base64url');
    asked = [];
    expect(ids((await list(app, { cursor: far })).traces)).toEqual([2, 1]);
    const [since, until] = ['since', 'until'].map((k) => Number(asked[0]!.get(`param_${k}`)) * 1000);
    expect([since! >= Math.floor(Date.now() / DAY) * DAY - 7 * DAY, until! <= Date.now()]).toEqual([true, true]);
  });
  expect(most).toBe(1);
});

storeTest('it says whether what is live was told to send its traces here', async () => {
  const app = await on.app(), told = `${app}_told`.replace('app_', 'dpl_'), not = `${app}_not`.replace('app_', 'dpl_');
  for (const [i, [d, config]] of ([[told, { traces_to: 'https://api.example.test/v1/otlp/v1/traces' }], [not, {}]] as const).entries()) {
    await pg`INSERT INTO app_deployments (id, app_id, org_id, seq, source, status, config) VALUES (${d}, ${app}, ${on.orgs[0]!}, ${i + 1}, ${pg.json({ kind: 'image', image: 'web:1' })}, 'superseded', ${pg.json(config)})`;
    await pg`UPDATE apps SET current_deployment_id = ${d} WHERE id = ${app}`;
    expect([i, (await list(app)).sends]).toEqual([i, d === told]);
  }
});

storeTest('another organization sees nothing of it: not by the app, a cursor, or the same trace id in its own', async () => {
  const theirs = on.orgs[1]!, app = await on.app(), other = await on.app(theirs), t = Date.now() - MIN;
  await put([request(app, 1, t), request(app, 2, t + 1), step(app, 1, 1, t)]);
  expect((await on.get(`${app}/traces`, {}, theirs)).status).toBe(404);
  const { older } = await list(app, { limit: 1 });
  expect((await list(other, { cursor: older! }, theirs)).traces).toEqual([]);
  await put([{ ...request(other, 1, t), org_id: theirs }, { ...request(app, 9, t), org_id: theirs }]);
  expect((await list(other, {}, theirs)).traces).toMatchObject([{ id: id(1), spans: 1 }]);
  expect(ids((await list(app)).traces)).toEqual([2, 1]);
});

storeTest('a secret the app was given since is not shown and cannot be asked for', async () => {
  const app = await on.app(undefined, { KEY: { secret: encrypt('hunter2-hunter2') } }), t = Date.now() - MIN;
  await put([request(app, 1, t, { name: 'GET /k/hunter2-hunter2', route: 'GET /k/hunter2-hunter2' }), request(app, 2, t - 1, { name: 'two\nlines' })]);
  const r = await list(app);
  expect(r.traces.map((x) => [x.name, x.route])).toEqual([['GET /k/[REDACTED]', 'GET /k/[REDACTED]'], ['two lines', 'GET /users/:id']]);
  expect(r.routes).toEqual(['GET /users/:id']);
  expect((await list(app, { route: 'GET /k/hunter2-hunter2' })).traces).toEqual([]);
  // Nor does it answer that sooner than any other route it has no request of.
  const asked: string[][] = [];
  for (const route of ['GET /k/hunter2-hunter2', 'GET /none']) { asked.push([]); await on.through((q) => { asked.at(-1)!.push(q.has('param_ids') ? 'beside' : 'list'); }, async () => { await list(app, { route }); }); }
  expect(asked).toEqual([['list', 'beside'], ['list', 'beside']]);
  // One that cannot be read: nothing of what the app wrote.
  const broken = await on.app(undefined, { KEY: { secret: { n: 'AAAA', c: 'AAAA' } } });
  await put([request(broken, 1, t)]);
  const hidden = await list(broken);
  expect(JSON.stringify(hidden)).not.toContain('users');
  expect(hidden.traces).toMatchObject([{ status: 200, ms: 1 }]);
});

storeTest('while a busy app keeps one trace in so many it says when and how many, and which traces may have lost a part', async () => {
  const app = await on.app(), now = Math.floor(Date.now() / MIN) * MIN;
  const out = (ago: number, reason: string, rows: number) => ({ org_id: on.orgs[0]!, app_id: app, minute: iso(now - ago * MIN), signal: 'spans' as const, reason, rows, bytes: 0, writer: 'w', flush: ago, row: reason.length });
  // 40 to 31 minutes ago one in 4; then one in 2 for a quarter of the spans, and in 4 for the others.
  await on.store.insert('usage', [...Array.from({ length: 10 }, (_, i) => out(31 + i, sampledOut(4), 300)), out(10, sampledOut(2), 100), out(10, sampledOut(4), 900)]);
  const at = (ago: number) => iso(now - ago * MIN);
  const r = await list(app);
  expect(r.sampled).toEqual([{ since: at(40), until: at(30), one_of: 4 }, { since: at(10), until: at(9), one_of: 4 }]);
  // It is neither a limit nor a loss.
  expect(r.capped).toEqual([]);
  // Over a longer time those are one, and not a hundred small ones.
  expect((await list(app, { since: iso(now - 6 * DAY) })).sampled).toEqual([{ since: at(40), until: at(9), one_of: 4 }]);
  expect((await list(app, { until: at(20) })).sampled.length).toBe(1);

  const of = (n: number) => { for (let i = 1; ; i++) if (keptTo(id(i)) === n) return i; }, two = of(2), four = of(4);
  const t = now - 32 * MIN;
  await put([request(app, two, t, { received: iso(t + 1000) }), request(app, four, t, { received: iso(t + 1000) })]);
  const lost = async () => Object.fromEntries((await list(app)).traces.map((x) => [Number.parseInt(x.id, 16), x.incomplete]));
  // One in 4 was kept as they came, and this one is not among those: something of it can be missing.
  expect(await lost()).toEqual({ [two]: true, [four]: false });
  // Before and after that nothing was left out.
  for (const ago of [50, 25]) {
    const other = await on.app(), s = now - ago * MIN;
    await on.store.insert('usage', [{ ...out(31, sampledOut(4), 300), app_id: other }]);
    await put([request(other, two, s, { received: iso(s + 1000) })]);
    expect([ago, (await list(other)).traces[0]!.incomplete]).toEqual([ago, false]);
  }
  // Over its day anything can be missing.
  await on.store.insert('usage', [out(32, 'app_day', 5)]);
  expect(await lost()).toEqual({ [two]: true, [four]: true });
});

storeTest('one rule for a failed request, and one time for what belongs to a trace', async () => {
  const app = await on.app(), t = Date.now() - 5 * MIN, old = Date.now() - 3 * DAY;
  // A step that answered 500 without calling it an error; and a request whose steps are of two and three days before it.
  await put([step(app, 1, 1, t, { status: 500 }), request(app, 2, t), step(app, 2, 1, old), step(app, 2, 2, old + DAY)]);
  const rows = (await list(app)).traces;
  expect(rows.map((r) => [Number.parseInt(r.id, 16), r.error, r.spans])).toEqual([[2, false, 3], [1, true, 1]]);
  expect(ids((await list(app, { errors: 'true' })).traces)).toEqual([1]);
  // The request of these came two days after them, so they are not one that goes on still.
  expect(ids((await list(app, { since: iso(old - MIN), until: iso(old + MIN) })).traces)).toEqual([]);
});

storeTest('of two first steps in the same microsecond, it is the same one everywhere', async () => {
  const app = await on.app(), midnight = Math.floor(Date.now() / DAY) * DAY, t = midnight - MIN, days = [iso(midnight - 1000), iso(midnight + 1000)];
  // They came on two days, so the store does not keep them beside each other.
  for (const [n, [one, two]] of [[1, days], [2, days.toReversed()]] as [number, [string, string]][]) {
    await put([step(app, n, 2, t, { received: two, sandbox_id: 'sbx_01B', release: 2, parent_id: '' })]); await put([step(app, n, 1, t, { received: one })]);
  }
  const rows = (await list(app, { since: iso(t - MIN), until: iso(t + MIN) })).traces;
  expect(rows).toMatchObject([2, 1].map((n) => ({ id: id(n), span: sid(n * 100 + 1), vm: 'sbx_01A', release: 1, partial: true })));
});

storeTest('nothing from before what is kept, and it says when the day was used up', async () => {
  const app = await on.app(), kept = Math.floor(Date.now() / DAY) * DAY - 7 * DAY, minute = `${iso(Date.now() - 10 * MIN).slice(0, 16)}:00Z`;
  await on.store.owner(`SYSTEM STOP TTL MERGES ${on.store.database}.app_spans`);
  await put([request(app, 1, kept - 20 * MIN, { received: iso(kept - 1000) }), request(app, 2, kept + 1000), request(app, 3, kept - 20 * MIN, { received: iso(kept + 1000) })]);
  expect(ids(await all(app, { since: iso(Date.now() - 20 * DAY) }))).toEqual([2]);
  const full = (at: string) => ({ org_id: on.orgs[0]!, app_id: app, minute: at, signal: 'spans' as const, reason: 'app_day', rows: 5, bytes: 5, writer: 'w', flush: 1, row: 0 });
  const until = (at: string) => iso((Math.floor(Date.parse(at) / DAY) + 1) * DAY), before = `${iso(Date.parse(minute) - 3 * DAY).slice(0, 16)}:00Z`;
  await on.store.insert('usage', [full(minute), full(before)]);
  const today = { since: `${minute.slice(0, 16)}:00.000Z`, until: until(minute) };
  expect((await list(app)).capped).toEqual([today]);
  // Each day of its own: between them everything was kept.
  expect((await list(app, { since: iso(Date.now() - 5 * DAY) })).capped).toEqual([{ since: `${before.slice(0, 16)}:00.000Z`, until: until(before) }, today]);
  expect((await list(app, { until: iso(Date.now() - 30 * MIN) })).capped).toEqual([]);
});

storeTest('no store: 404 telemetry_off; one that is down: 503 and when to ask again', async () => {
  const app = await on.app(), url = process.env.PT_TELEMETRY_READ_URL;
  try {
    delete process.env.PT_TELEMETRY_READ_URL;
    expect(await on.get(`${app}/traces`)).toMatchObject({ status: 404, body: { code: 'telemetry_off' } });
    process.env.PT_TELEMETRY_READ_URL = 'http://u:p@127.0.0.1:1/x';
    const r = await on.get(`${app}/traces`);
    expect([r.status, r.body.code, r.headers.get('retry-after')]).toEqual([503, 'telemetry_unavailable', '5']);
  } finally { process.env.PT_TELEMETRY_READ_URL = url; }
});
