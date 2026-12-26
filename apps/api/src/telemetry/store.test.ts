// What the store's reader does around the query: off without a store, bounds, and which failure is whose. A stand-in
// answers as the store does; isolation.int.test.ts and migrate.int.test.ts ask a real one.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { MAX_ROWS, TelemetryUnavailable, TooBroad, TooMany, proveStore, query, startTelemetrySelfTest, telemetryOn, telemetryStatus } from './store';
import { StoreError, paramText, statement, storeUrl } from './http';
import { TEST_ORGS } from './selfTest';

type Answer = (q: URLSearchParams, sql: string, req: Request) => Response | Promise<Response> | undefined;
let answer: Answer = () => undefined;
let asked: { q: URLSearchParams; sql: string; headers: Headers }[] = [];
const exception = (code: number, text = 'x') => new Response(`Code: ${code}. DB::Exception: ${text}. (SOME_ERROR) (version 1)`, { status: 500, headers: { 'x-clickhouse-exception-code': String(code) } });
/** A store that passes the self-test, region '', schema 1. */
const healthy: Answer = (q, sql) => {
  if (sql.includes('schema_version')) return sql.includes('system.tables') ? new Response('app_logs\n') : new Response('1\t\n');
  if (sql.includes('_partition_id')) return !q.has('SQL_org_id') ? exception(115) : sql.includes('SETTINGS') ? exception(164) : new Response(`app_logs\t${TEST_ORGS[0]}\n`);
  return undefined;
};
const server = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  async fetch(req) {
    const q = new URL(req.url).searchParams, sql = await req.text();
    asked.push({ q, sql, headers: req.headers });
    return await answer(q, sql, req) ?? healthy(q, sql, req) ?? new Response('{"signal":"logs","rows":2}\n');
  },
});
let n = 0;
/** A new address each time: a proof belongs to the store it was asked of. */
const use = (a: Answer = () => undefined) => { answer = a; asked = []; process.env.PT_TELEMETRY_READ_URL = `http://reader:p%40ss@127.0.0.1:${server.port}/t_${++n}`; };
const ask = (org = 'org_1', o: { signal?: AbortSignal } = {}) => query<any>(org, 'app_usage', { app: 'a', since: new Date(1_000_500), until: new Date(2_000_000) }, o);

beforeEach(() => use());
afterEach(() => { delete process.env.PT_TELEMETRY_READ_URL; });

test('without a store: off, silent, and nothing is contacted', async () => {
  delete process.env.PT_TELEMETRY_READ_URL;
  const said: unknown[] = [], { error, warn, log } = console;
  console.error = console.warn = console.log = (...a: unknown[]) => void said.push(a);
  try {
    startTelemetrySelfTest();
    expect(telemetryOn()).toBe(false);
    expect(telemetryStatus()).toEqual({ on: false });
    await expect(ask()).rejects.toThrow(TelemetryUnavailable);
  } finally { Object.assign(console, { error, warn, log }); }
  expect([said, asked]).toEqual([[], []]);
});

test('the org is bound twice, the request is read-only, and the limits go with it', async () => {
  expect(await ask()).toEqual([{ signal: 'logs', rows: 2 }]);
  const { q, headers } = asked.at(-1)!;
  expect(Object.fromEntries(q)).toMatchObject({ SQL_org_id: 'org_1', param_org: 'org_1', readonly: '1', max_execution_time: '5', max_result_rows: String(MAX_ROWS), result_overflow_mode: 'throw', use_query_cache: '0', param_since: '0000001000', param_until: '0000002000' });
  expect([headers.get('x-clickhouse-user'), headers.get('x-clickhouse-key')]).toEqual(['reader', 'p@ss']);
  expect([...q.values()].join()).not.toContain('p@ss');
});

test('two queries an org and eight in all; one more is told so at once, and a place is given back', async () => {
  await proveStore();
  const go: (() => void)[] = [];
  use((_q, sql) => (sql.includes('app_usage') ? new Promise<Response>((r) => go.push(() => r(new Response('')))) : undefined));
  await proveStore();
  const two = [ask('org_1'), ask('org_1')];
  await expect(ask('org_1')).rejects.toThrow(TooMany);
  const more = ['org_2', 'org_2', 'org_3', 'org_3', 'org_4', 'org_4'].map((o) => ask(o));
  await expect(ask('org_5')).rejects.toThrow(TooMany);
  while (go.length < 8) await Bun.sleep(5);
  go.forEach((f) => f());
  await Promise.all([...two, ...more]);
  answer = () => undefined;
  expect(await ask('org_1')).toHaveLength(1);
});

test('a question too big is the asker\'s, everything else is the store\'s', async () => {
  for (const code of [159, 241, 396, 158, 307]) { use((_q, sql) => (sql.includes('app_usage') ? exception(code) : undefined)); await expect(ask()).rejects.toThrow(TooBroad); }
  // The server's own memory, not this query's.
  use((_q, sql) => (sql.includes('app_usage') ? exception(241, '(total) memory limit exceeded') : undefined)); await expect(ask()).rejects.toThrow(TelemetryUnavailable);
  for (const code of [60, 202, 516, 47]) { use((_q, sql) => (sql.includes('app_usage') ? exception(code) : undefined)); await expect(ask()).rejects.toThrow(TelemetryUnavailable); }
});

test('an answer is counted as it arrives: past 2 MiB the rest is not read, and the caller hears it was the answer', async () => {
  let sent = 0, ended = false;
  const line = `${JSON.stringify({ line: '\u0001'.repeat(16_384) })}\n`;
  use((_q, sql) => (sql.includes('app_usage') ? new Response(new ReadableStream({
    pull(c) { sent += line.length; c.enqueue(new TextEncoder().encode(line)); },
    cancel() { ended = true; },
  })) : undefined));
  const e = await ask().catch((x) => x);
  expect([e instanceof TooBroad, e.answer]).toEqual([true, true]);
  for (let i = 0; i < 100 && !ended; i++) await Bun.sleep(10);
  // What was on its way when the reader left, and no more: this answer has no end.
  expect([ended, sent < 16 * 1024 * 1024]).toEqual([true, true]);
  use((_q, sql) => (sql.includes('app_usage') ? exception(159) : undefined));
  expect((await ask().catch((x) => x)).answer).toBe(false);
});

test('nothing is asked before the store has proven itself, and one that fails stays closed', async () => {
  for (const [bad, why] of [
    [(q, sql) => (sql.includes('_partition_id') && q.has('SQL_org_id') && !sql.includes('SETTINGS') ? new Response(`app_logs\t${TEST_ORGS.join(',')}\n`) : undefined), /another's rows/],
    [(q, sql) => (sql.includes('_partition_id') && !q.has('SQL_org_id') ? new Response('app_logs\t\n') : undefined), /names no org is answered/],
    [(_q, sql) => (sql.includes('SETTINGS SQL_org_id') ? new Response('app_logs\t\n') : undefined), /own SQL can change/],
    [(_q, sql) => (sql.includes('argMaxIf') ? new Response('1\tmars-1\n') : undefined), /belongs to region mars-1/],
    [(_q, sql) => (sql.includes('system.tables') ? new Response('') : undefined), /sees no table/],
  ] as [Answer, RegExp][]) {
    use(bad);
    await expect(ask()).rejects.toThrow(TelemetryUnavailable);
    expect(asked.some((a) => a.sql.includes('app_usage'))).toBe(false);
    expect(telemetryStatus()).toMatchObject({ on: true, ready: false });
    expect(telemetryStatus().reason).toMatch(why);
  }
});

test('a store that is down says nothing about isolation: a fresh proof stands', async () => {
  expect((await proveStore()).ok).toBe(true);
  answer = () => exception(210);
  expect((await proveStore()).ok).toBe(true);
  await expect(ask()).rejects.toThrow(TelemetryUnavailable);
  answer = () => undefined;
  expect(await ask()).toHaveLength(1);
});

test('a reader who leaves ends the query', async () => {
  await proveStore();
  let gone = false;
  answer = (_q, sql, req) => (sql.includes('app_usage') ? new Promise<Response>((r) => req.signal.addEventListener('abort', () => { gone = true; r(new Response('')); })) : undefined);
  const c = new AbortController();
  const p = ask('org_1', { signal: c.signal });
  await Bun.sleep(50); c.abort(new Error('left'));
  await expect(p).rejects.toThrow('left');
  for (let i = 0; i < 100 && !gone; i++) await Bun.sleep(10);
  expect(gone).toBe(true);
});

test('values are written so the store reads them back as they were', () => {
  expect(paramText('a\tb\nc\\d')).toBe('a\\tb\\nc\\\\d');
  expect(paramText(["it's", 'a\\b'])).toBe("['it\\'s','a\\\\b']");
  expect(paramText([1, 2])).toBe('[1,2]');
  expect(paramText(new Date(1500), 'DateTime64')).toBe('0000000001.500');
  expect(paramText(new Date(1500), 'DateTime')).toBe('0000000001');
});

test('no error repeats the password, the address or the SQL', async () => {
  for (const url of ['http://reader:topsecret@127.0.0.1:1/db', 'not a url topsecret', 'http://reader:topsecret@127.0.0.1/', `http://reader:topsecret@127.0.0.1:${server.port}/db`]) {
    answer = () => exception(62, 'Syntax error near topsecret SELECT 1');
    const e = await statement(url, 'SELECT 1', { timeoutMs: 1000 }).catch((x) => x);
    expect(e).toBeInstanceOf(StoreError);
    expect(String(e.stack ?? '') + JSON.stringify(e)).not.toMatch(/topsecret@|topsecret SELECT/);
    expect(e.message).not.toContain('topsecret');
  }
  expect(() => storeUrl('ftp://a:b@c/d')).toThrow(StoreError);
});
