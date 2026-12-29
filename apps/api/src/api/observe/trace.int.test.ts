// One trace of an app, through the real route, a real Postgres and a real
// store that the test fills itself.
// Run: PT_INT_TELEMETRY_URL=… bun test src/api/observe/trace.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { encrypt } from '../../secrets';
import type { SpanRow } from '../../telemetry/rows';
import { keptTo, sampledOut } from '../../telemetry/sampling';
import { haveStore } from '../../telemetry/testStore';
import { DB_READY, intPg } from '../../test/integration';
import { Observed } from './fixture';
import { ANSWER_MAX, type Trace } from './trace';
import type { TraceList } from './traces';

setDefaultTimeout(60_000);
const READY = DB_READY && haveStore;
const storeTest = test.skipIf(!READY);
const pg = intPg(4);
const on = new Observed(pg);
beforeAll(async () => { if (READY) await on.up(); });
afterAll(async () => { if (READY) await on.down(); await pg.end(); });

const DAY = 86_400_000, ID = 'ab'.repeat(16), T = Date.now() - 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const span = (app: string, id: string, x: Partial<SpanRow> = {}): SpanRow => ({
  org_id: on.orgs[0]!, app_id: app, received: iso(T + 5000), started: iso(T), trace_id: ID, span_id: id, entry: false, name: `span ${id}`, kind: 'client', duration_us: 1500, sandbox_id: 'sbx_01A', release: 4, ...x,
});
const put = (rows: SpanRow[]) => on.store.insert('spans', rows);
const read = async (app: string, id = ID, org?: string, params = {}): Promise<Trace> => {
  const r = await on.get(`${app}/traces/${id}`, params, org);
  if (r.status !== 200) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};

storeTest('every span once, in the order they began, under the one that called it', async () => {
  const app = await on.app();
  const rows = [
    span(app, 'c', { started: `${iso(T + 1).slice(0, -1)}250Z`, parent_id: 'b', error: true, message: 'no\nsuch row', attributes: { 'db.query.text': 'SELECT 1\n  FROM x' }, events: JSON.stringify([{ atUs: (T + 1) * 1000 + 300, name: 'exception', attributes: { 'exception.type': 'E' } }]) }),
    span(app, 'a', { entry: true, kind: 'server', name: 'GET /', parent_id: 'theirs' }), span(app, 'b', { started: iso(T + 1), parent_id: 'a', sandbox_id: 'sbx_01B' }),
  ];
  await put(rows); await put(rows.map((r) => ({ ...r, received: iso(Date.now()) })));
  const t = await read(app, ID.toUpperCase());
  expect(t).toMatchObject({ id: ID, partial: false, truncated: false });
  // The visitor's own span is in their browser: nothing here called the request.
  expect(t.spans.map((s) => [s.id, s.parent, s.entry])).toEqual([['a', null, true], ['b', 'a', false], ['c', 'b', false]]);
  expect(t.spans[1]).toEqual({ id: 'b', parent: 'a', name: 'span b', kind: 'client', start_ms: T + 1, ms: 1.5, error: false, message: null, attributes: {}, events: [], entry: false, vm: 'sbx_01B', release: 4 });
  expect(t.spans[2]).toMatchObject({ start_ms: T + 1.25, message: 'no\nsuch row', attributes: { 'db.query.text': 'SELECT 1\n  FROM x' }, events: [{ at_ms: T + 1.3, name: 'exception', attributes: { 'exception.type': 'E' } }] });
});

storeTest('while its request has not come it is partial, and what called its first steps is not here', async () => {
  const app = await on.app();
  await put([span(app, 'b', { parent_id: 'a' }), span(app, 'c', { parent_id: 'b', started: iso(T + 1) })]);
  expect(await read(app)).toMatchObject({ partial: true, spans: [{ id: 'b', parent: null }, { id: 'c', parent: 'b' }] });
  await put([span(app, 'a', { entry: true, started: iso(T - 5) })]);
  expect(await read(app)).toMatchObject({ partial: false, spans: [{ id: 'a' }, { id: 'b', parent: 'a' }, { id: 'c' }] });
});

storeTest('one that is too large gives its first part, and says so', async () => {
  const many = await on.app(), long = await on.app(), one = await on.app();
  await put(Array.from({ length: 2500 }, (_, i) => span(many, String(i).padStart(5, '0'), { entry: i === 0 })));
  const m = await read(many);
  expect([m.spans.length, m.truncated, m.partial, m.spans.at(-1)!.id]).toEqual([2000, true, false, '01999']);
  await put(Array.from({ length: 900 }, (_, i) => span(long, String(i).padStart(5, '0'), { attributes: { a: `"\n${'x'.repeat(1000)}` } })));
  const l = await read(long);
  expect(l.truncated).toBe(true);
  expect(l.spans.length).toBeGreaterThan(300);
  expect(JSON.stringify(l).length).toBeLessThan(ANSWER_MAX * 1.2);
  await put([span(one, 'a', { attributes: { a: 'x'.repeat(ANSWER_MAX) } }), span(one, 'b', { started: iso(T + 1) })]);
  expect(await read(one)).toMatchObject({ truncated: true, spans: [{ id: 'a' }] });
});

storeTest('whether its request came is asked of all of it, not of what fits; the list says the same', async () => {
  const app = await on.app(), at = (n: number) => n.toString(16).padStart(16, '0');
  // The request came after more steps than an answer holds, with a clock behind theirs; and three days after them.
  await put(Array.from({ length: 2100 }, (_, i) => span(app, at(i), { parent_id: 'theirs', received: iso(T - 3 * DAY + 5000), started: iso(T - 3 * DAY + i) })));
  const shared = async () => { const t = await read(app), r: TraceList = (await on.get(`${app}/traces`, { since: iso(T - 4 * DAY) })).body; return [t.partial, t.truncated, t.spans.length, r.traces.map((x) => [x.partial, x.error, x.spans])]; };
  expect(await shared()).toEqual([true, true, 2000, [[true, false, 2100]]]);
  // A step that answered 500 failed, in both.
  await put([span(app, at(5000), { entry: true, status: 500 })]);
  expect(await shared()).toEqual([false, true, 2000, [[false, true, 2101]]]);
  expect((await read(app, ID, undefined, { span: at(5000) })).spans.at(-1)).toMatchObject({ entry: true, error: true });
});

storeTest('it says when some of it can have been left out', async () => {
  const app = await on.app(), t = Math.floor(T / 60_000) * 60_000 - 600_000, ofAll = (n: number) => { for (let i = 1; ; i++) { const x = i.toString(16).padStart(32, '0'); if (keptTo(x) === n) return x; } };
  const loose = ofAll(2), strict = ofAll(4);
  await put([loose, strict].map((trace_id) => span(app, 'a', { trace_id, entry: true, started: iso(t), received: iso(t + 1000) })));
  const both = async () => [(await read(app, loose)).incomplete, (await read(app, strict)).incomplete];
  expect(await both()).toEqual([false, false]);
  await on.store.insert('usage', [{ org_id: on.orgs[0]!, app_id: app, minute: iso(t), signal: 'spans', reason: sampledOut(4), rows: 9, bytes: 0, writer: 'w', flush: 1, row: 0 }]);
  expect(await both()).toEqual([true, false]);
});

storeTest('opened at one of its requests, it holds that one and what came after it, however much there is', async () => {
  const many = await on.app(), long = await on.app(), at = (n: number) => n.toString(16).padStart(16, '0'), opened = (app: string, n: number) => read(app, ID, undefined, { span: at(n).toUpperCase() });
  await put(Array.from({ length: 3000 }, (_, i) => span(many, at(i), { entry: i % 1000 === 0 })));
  const numbers = (t: Trace) => t.spans.map((s) => Number.parseInt(s.id, 16));
  for (const [n, want] of [[0, [[0, 1999]]], [1000, [[1000, 2999]]], [2000, [[0, 999], [2000, 2999]]], [2999, [[0, 1998], [2999, 2999]]]] as [number, [number, number][]][]) {
    const t = await opened(many, n);
    expect([n, numbers(t), t.truncated]).toEqual([n, want.flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a + i)), true]);
  }
  // By size: the one asked for stays, even where it alone is too much.
  await put(Array.from({ length: 3 }, (_, i) => span(long, at(i), { attributes: { a: 'x'.repeat(ANSWER_MAX) } })));
  expect(numbers(await opened(long, 1))).toEqual([1]);
  // One that is not in the trace changes nothing.
  expect(numbers(await opened(long, 9))).toEqual([0]);
  for (const s of ['x', '', 'ab', `${at(1)}0`]) expect([s, (await on.get(`${many}/traces/${ID}`, { span: s })).status]).toEqual([s, 400]);
});

storeTest('the same trace id in another organization, or in another app of it, stays hidden', async () => {
  const [mine, theirs] = on.orgs as [string, string], app = await on.app(), sibling = await on.app(), other = await on.app(theirs);
  await put([span(app, 'a', { name: 'mine' }), span(sibling, 'b', { name: 'the next app' }), span(other, 'c', { org_id: theirs, name: 'theirs' }), span(app, 'd', { org_id: theirs, name: 'forged' })]);
  expect((await read(app)).spans.map((s) => s.name)).toEqual(['mine']);
  expect((await read(other, ID, theirs)).spans.map((s) => s.name)).toEqual(['theirs']);
  expect((await on.get(`${app}/traces/${ID}`, {}, theirs)).status).toBe(404);
  expect((await on.get(`${other}/traces/${ID}`, {}, mine)).status).toBe(404);
});

storeTest('one that is not there, or not kept any more, is 404 with a code of its own; what is no id is 400', async () => {
  const app = await on.app(), kept = Math.floor(Date.now() / DAY) * DAY - 7 * DAY;
  await on.store.owner(`SYSTEM STOP TTL MERGES ${on.store.database}.app_spans`);
  await put([span(app, 'a', { received: iso(kept - 1000), started: iso(kept - 2000) })]);
  expect(await on.get(`${app}/traces/${ID}`)).toMatchObject({ status: 404, body: { code: 'trace_not_found' } });
  for (const id of ['x', 'ab'.repeat(15), `${ID}0`, `${ID.slice(1)}g`]) expect([id, (await on.get(`${app}/traces/${id}`)).status]).toEqual([id, 400]);
  expect((await on.get(`${app}/traces/${ID}`, { depth: 1 })).status).toBe(400);
});

storeTest('a secret the app was given since is not shown, in any part of a span', async () => {
  const s = 'hunter2-hunter2', app = await on.app(undefined, { KEY: { secret: encrypt(s) } }), row = { name: `n ${s}`, message: `m\n${s}`, attributes: { [`k ${s}`]: `v ${s}`, plain: 'a\nb' }, events: JSON.stringify([{ atUs: T * 1000, name: s, attributes: { [s]: s } }]) };
  await put([span(app, 'a', row)]);
  const t = await read(app);
  expect(JSON.stringify(t)).not.toContain('hunter2');
  expect(t.spans[0]).toMatchObject({ name: 'n [REDACTED]', message: 'm [REDACTED]', attributes: { 'k [REDACTED]': 'v [REDACTED]', plain: 'a\nb' } });
  const broken = await on.app(undefined, { KEY: { secret: { n: 'AAAA', c: 'AAAA' } } });
  await put([span(broken, 'a', row)]);
  expect((await read(broken)).spans[0]).toMatchObject({ ms: 1.5, message: null, attributes: {}, events: [] });
});
