// The two walls of store.ts one at a time: with either gone, every named question still answers of one org only.
// isolation.int.test.ts asks the store with SQL of its own; this file asks the questions the control plane asks.
import { afterAll, beforeAll, expect } from 'bun:test';
import { type Param, StoreError, statement } from './http';
import { schemaFiles } from './migrate';
import { QUERIES, type Query, type QueryName } from './queries';
import { TooMany, proveStore, query } from './store';
import { type TestStore, haveStore, storeTest, testStore } from './testStore';

const A = 'org_a', B = 'org_b', now = Date.now();
const minute = new Date(Math.floor(now / 60_000) * 60_000).toISOString();
const range = { app: 'app_1', since: new Date(now - 3600_000), until: new Date(now + 3600_000) };
const spans = { ...range, received_from: range.since, received_until: range.until, kept_from: range.since, kept_until: range.until }, all = { ...spans, vm: '', release: 0, route: '', min_us: 0, errors: 0, at_us: (now + 3600_000) * 1000, at_trace: '', at_span: '', limit: 10 };
const TRACE = 'a'.repeat(32), SPAN = 'b'.repeat(16);
/** Parameters with which each question finds the rows below. A question that is not here fails the first test. */
const any = { q: '', vm: '', release: 0, trace: '', levels: [] };
const ASK: Record<string, Record<string, Param>> = {
  app_usage: range,
  left_out_by_time: { ...range, signal: 'logs', most: 9 },
  logs_before: { app: range.app, from: range.since, at: range.until, at_vm: '', at_boot: '', at_pos: '0', at_event: '', limit: 10, ...any },
  logs_after: {
    ...range, after: range.since, after_ts: range.since, after_vm: '', after_boot: '', after_pos: '0', after_event: '', seen: [], older_at: new Date(0), older_ts: new Date(0), older_vm: '', older_boot: '', older_pos: '0', older_event: '', limit: 10, ...any,
  },
  logs_copies: { app: range.app, from: range.since, until: range.until, pos_min: '0', pos_max: '9', ids: [] },
  logs_counted: { ...range, from: range.since, step: 60, piece: 60, ...any },
  logs_vms: { ...range, limit: 10, ...any },
  logs_capped: range,
  requests_by_time: { ...range, step: 60, vm: '', release: 0 },
  samples_by_time: { ...range, step: 60, vm: '' },
  usage_by_signal: range,
  traces_new: { ...all, with_open: 1 }, traces_slow: { ...all, at_took: 1e12 },
  traces_beside: { ...spans, ids: [TRACE], first: 1, join_s: 60 },
  trace_spans: { ...spans, trace: TRACE, span: SPAN, limit: 10, max_size: 1e6 },
};
const tables = schemaFiles().flatMap((f) => f.tables);
let store: TestStore;

beforeAll(async () => {
  if (!haveStore) return;
  store = await testStore();
  // Alike in everything but the org and what they hold: the same app, VM, place and writer.
  for (const [org, n] of [[A, 1], [B, 1000]] as const) {
    const of = { org_id: org, app_id: 'app_1' };
    // B has a line more: a question that only counts or names lines tells the two apart as well.
    await store.insert('logs', [0, 1].slice(0, org === A ? 1 : 2).map((pos) => ({ ...of, ts: new Date(now + pos).toISOString(), sandbox_id: 'sbx_1', boot: 'b', pos, release: 1 + pos, line: `line of ${org}` })));
    await store.insert('requests', [{ ...of, minute, release: 1, sandbox_id: 'sbx_1', kind: 'http', answered_by: 'app', status: 200, requests: n, bytes_in: n, bytes_out: n, writer: 'w', flush: 1, row: 0 }]);
    await store.insert('samples', [{ ...of, minute, sandbox_id: 'sbx_1', release: 1, cpu_pct: n % 7 }]);
    // One request each, and of B one more step and one more trace whose request is still to come.
    const span = { ...of, received: new Date(now).toISOString(), started: new Date(now).toISOString(), trace_id: TRACE, span_id: SPAN, entry: true, name: `GET /${org}`, route: `GET /${org}`, kind: 'server' as const, status: 200, duration_us: n, sandbox_id: 'sbx_1', release: 1 };
    const step = { ...span, parent_id: SPAN, entry: false, route: '', status: 0 };
    await store.insert('spans', [span, { ...step, span_id: 'c'.repeat(16) }, { ...step, span_id: 'd'.repeat(16), trace_id: 'e'.repeat(32) }].slice(0, org === A ? 1 : 3));
    await store.insert('usage', [{ ...of, minute, signal: 'spans', reason: 'app_day', rows: n, bytes: n, writer: 'w', flush: 1, row: 1 }, { ...of, minute, signal: 'spans', reason: 'sampled_4', rows: n, bytes: 0, writer: 'w', flush: 1, row: 2 }]);
    await store.insert('usage', [{ ...of, minute, signal: 'logs', reason: 'app_day', rows: n, bytes: n, writer: 'w', flush: 1, row: 0 }, { ...of, minute, signal: 'requests', reason: 'app_day', rows: n, bytes: n, writer: 'w', flush: 1, row: 3 }]);
  }
  ASK.logs_copies!.ids = (await query<{ id: string }>(B, 'logs_before', ASK.logs_before)).map((l) => l.id);
});
afterAll(() => store?.stop());

const names = Object.keys(QUERIES) as QueryName[];
const answers = async (org: string) => {
  const got: Record<string, unknown[]> = {};
  for (const name of names) got[name] = await query(org, name, ASK[name]);
  return got;
};
const withoutFilter = async <T>(run: () => Promise<T>): Promise<T> => {
  const all = Object.values(QUERIES) as Query[], was = all.map((q) => q.sql);
  for (const q of all) q.sql = q.sql.replaceAll('org_id = {org:String}', '1');
  try { return await run(); } finally { all.forEach((q, i) => { q.sql = was[i]!; }); }
};

storeTest('each question answers of one org by the filter in its text alone, and by the store\'s policy alone', async () => {
  expect(names.filter((n) => !ASK[n])).toEqual([]);
  const both: Record<string, Record<string, unknown[]>> = { [A]: await answers(A), [B]: await answers(B) };
  for (const n of names) {
    expect([n, both[A]![n]!.length > 0, both[B]![n]!.length > 0]).toEqual([n, true, true]);
    expect([n, both[A]![n]]).not.toEqual([n, both[B]![n]]);
  }
  for (const org of [A, B]) expect(await withoutFilter(() => answers(org))).toEqual(both[org]!);

  await proveStore();
  for (const t of tables) await store.owner(`CREATE ROW POLICY open ON ${t} USING 1 TO ${store.reader}`);
  try {
    // What the text alone keeps apart, asked past query(), which reads nothing of a store that lost its policy.
    const ask = async (org: string, n: QueryName) => {
      const text = await statement(store.readUrl, `${QUERIES[n].sql}\nFORMAT JSONEachRow`, { params: { ...ASK[n], org }, settings: { SQL_org_id: org, readonly: 1, date_time_output_format: 'iso', output_format_json_quote_64bit_integers: 0 }, timeoutMs: 10_000 });
      return text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    };
    for (const org of [A, B]) for (const n of names) expect([n, await ask(org, n)]).toEqual([n, both[org]![n]!]);
    // And that this test can fail: with neither wall, A's answer is not A's.
    for (const n of names) expect([n, await withoutFilter(() => ask(A, n))]).not.toEqual([n, both[A]![n]!]);
  } finally { for (const t of tables) await store.owner(`DROP ROW POLICY open ON ${t}`); }
  expect((await proveStore()).ok).toBe(true);
});

storeTest('the read login lifts no limit and learns nothing of the server', async () => {
  const code = async (sql: string) => statement(store.readUrl, sql, { settings: { SQL_org_id: A, readonly: 1, max_execution_time: 5, max_memory_usage: 100_000_000, max_result_rows: 5, result_overflow_mode: 'throw' }, timeoutMs: 10_000 })
    .then(() => 'answered', (e) => (e as StoreError).code);
  for (const s of ['max_execution_time = 0', 'max_memory_usage = 0', 'max_result_rows = 0', 'readonly = 0']) expect([s, await code(`SELECT 1 SETTINGS ${s}`)]).toEqual([s, 164]);
  expect(await code('SELECT number FROM (SELECT number FROM numbers(100) SETTINGS max_result_rows = 0)')).toBe(396);
  for (const t of ['processes', 'parts', 'users', 'grants', 'query_log', 'errors', 'mutations']) expect([t, await code(`SELECT * FROM system.${t} LIMIT 1`)]).toEqual([t, 497]);
});

storeTest('two orgs at once, some leaving half way: every answer is the asker\'s own', async () => {
  const want: Record<string, Record<string, unknown[]>> = { [A]: await answers(A), [B]: await answers(B) }, end = Date.now() + 3_000;
  let got = 0;
  await Promise.all([A, B, A, B, A, B].map(async (org, w) => {
    for (let i = w; Date.now() < end; i++) {
      const name = names[i % names.length]!, c = new AbortController();
      if (i % 5 === 0) setTimeout(() => c.abort(new Error('left')), i % 7);
      try { expect([org, name, await query(org, name, ASK[name], { signal: c.signal })]).toEqual([org, name, want[org]![name]!]); got++; }
      catch (e: any) { if (!(e instanceof TooMany) && e?.message !== 'left') throw e; await Bun.sleep(1); }
    }
  }));
  expect(got).toBeGreaterThan(50);
}, 20_000);
