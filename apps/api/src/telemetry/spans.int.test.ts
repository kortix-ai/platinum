// The table of spans, asked of a real ClickHouse the two ways it is read.
import { afterAll, beforeAll, expect } from 'bun:test';
import { SDK_BATCHES, SENT_AT } from '../apps/otlp.fixture';
import { readTraces, unpack } from '../apps/otlp';
import type { SpanRow } from './rows';
import { spanRows } from './spans';
import { type TestStore, haveStore, storeTest, testStore } from './testStore';

let store: TestStore;
const at = Date.now() - 60_000, iso = (ms: number) => new Date(ms).toISOString();
const span = (n: number, more: Partial<SpanRow> = {}): SpanRow => ({
  org_id: 'org_a', app_id: 'app_1', received: iso(at), started: iso(at + n).replace('Z', '042Z'), trace_id: Math.floor(n / 10).toString(16).padStart(32, '1'), span_id: n.toString(16).padStart(16, '0'),
  entry: n % 10 === 0, name: 'GET /', kind: 'server', duration_us: n, sandbox_id: 'sbx_1', release: 7, ...more,
});
beforeAll(async () => { if (haveStore) store = await testStore(); });
afterAll(() => store?.stop());

storeTest('keeps a span as it was written, and once however often it is sent', async () => {
  const s = span(3, { attributes: { ['__proto__']: 'x', 'http.route': '/ü/:id', 'quote"\\\n': '\u0000' }, events: JSON.stringify([{ atUs: 1, name: 'e', attributes: {} }]), error: true, message: 'no' });
  for (let i = 0; i < 3; i++) await store.insert('spans', [s]);
  const [row, ...others] = await store.rows('SELECT * EXCEPT (ingested_at) FROM app_spans FINAL WHERE org_id = \'org_a\'');
  expect(others).toEqual([]);
  expect(row).toEqual({ ...s, parent_id: '', route: '', status: 0, one_of: 1,
    received: iso(at).slice(0, 19).replace('T', ' '), started: iso(at + 3).slice(0, 23).replace('T', ' ') + '042' });
});
storeTest('a trace is found by its id without reading the app\'s other spans', async () => {
  const many = 200_000;
  await store.owner(`INSERT INTO app_spans (org_id, app_id, received, started, trace_id, span_id, entry) SELECT 'org_b', 'app_big', now() - 60, now64(6) - INTERVAL number MILLISECOND,
    lower(hex(sipHash128(intDiv(number, 10)))), lower(hex(number)), number % 10 = 0 FROM numbers(${many})`);
  const [{ id }] = await store.rows(`SELECT trace_id AS id FROM app_spans WHERE app_id = 'app_big' AND span_id = lower(hex(123456))`) as [{ id: string }];
  const plan = await store.owner(`EXPLAIN indexes = 1 SELECT count() FROM app_spans WHERE org_id = 'org_b' AND app_id = 'app_big' AND trace_id = '${id}'`);
  const [read, of] = /by_trace[\s\S]*?Granules: (\d+)\/(\d+)/.exec(plan)!.slice(1).map(Number) as [number, number];
  expect(of).toBeGreaterThanOrEqual(24);
  expect(read).toBeLessThanOrEqual(4);
  expect((await store.rows(`SELECT count() AS n FROM app_spans WHERE org_id = 'org_b' AND app_id = 'app_big' AND trace_id = '${id}'`))[0].n).toBe(10);
  // The list of requests reads only entry spans. Written out: the store does not look a bare `entry` up in the order.
  const list = await store.owner(`EXPLAIN indexes = 1 SELECT count() FROM app_spans WHERE org_id = 'org_b' AND app_id = 'app_big' AND entry = true AND started > now() - 3600`);
  const [entries, all] = /PrimaryKey[\s\S]*?Granules: (\d+)\/(\d+)/.exec(list)!.slice(1).map(Number) as [number, number];
  expect(entries).toBeLessThan(all / 4);
});
storeTest('what stock SDKs send is stored as it was read', async () => {
  const from = { orgId: 'org_c', appId: 'app_1', sandboxId: 'sbx_1', release: 3, secrets: [] };
  let sent = 0;
  for (const name of ['node', 'nodeJson', 'python', 'go'] as const) {
    const { spans } = await readTraces(await unpack(Buffer.from(SDK_BATCHES[name], 'base64')), name === 'nodeJson' ? 'json' : 'protobuf', SENT_AT);
    await store.insert('spans', await spanRows({ ...from, appId: name }, spans));
    sent += spans.length;
  }
  expect((await store.rows(`SELECT count() AS n FROM app_spans FINAL WHERE org_id = 'org_c'`))[0].n).toBe(sent);
  expect((await store.rows(`SELECT route, status, toUnixTimestamp64Micro(started) AS at FROM app_spans FINAL WHERE org_id = 'org_c' AND app_id = 'go' AND entry = true`))[0]).toMatchObject({ route: 'POST /pay', status: 502 });
});
