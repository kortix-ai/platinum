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
  if (sql.includes('schema_version')) return sql.includes('system.tables') ? new Response('app_usage\n') : new Response('1\t\n');
  if (isGuard(sql)) return new Response('1\t0\n');
  if (sql.includes('system.row_policies')) return new Response("app_usage\t0\t(org_id = getSetting('SQL_org_id'))\n");
  if (sql.includes('_partition_id')) return !q.has('SQL_org_id') ? exception(115) : sql.includes('SETTINGS') ? exception(164) : new Response(`app_usage\t${TEST_ORGS[0]}\n`);
  return undefined;
};
/** The question itself; and what is asked after it, before its answer is given out. */
const isQuestion = (sql: string) => sql.includes('FORMAT JSONEachRow'), isGuard = (sql: string) => sql.includes('countIf(org_id != {org:String})');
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
  expect(asked.slice(-2).map((a) => [isQuestion(a.sql), isGuard(a.sql)])).toEqual([[true, false], [false, true]]);
  expect(Object.fromEntries(asked.at(-1)!.q)).toMatchObject({ SQL_org_id: 'org_1', param_org: 'org_1', readonly: '1', use_query_cache: '0' });
  const { q, headers } = asked.at(-2)!;
  expect(Object.fromEntries(q)).toMatchObject({ SQL_org_id: 'org_1', param_org: 'org_1', readonly: '1', max_execution_time: '5', max_result_rows: String(MAX_ROWS), result_overflow_mode: 'throw', use_query_cache: '0', param_since: '0000001000', param_until: '0000002000' });
  expect([headers.get('x-clickhouse-user'), headers.get('x-clickhouse-key')]).toEqual(['reader', 'p@ss']);
  expect([...q.values()].join()).not.toContain('p@ss');
});

test('two queries an org and eight in all, the last two for orgs that have none; one more is told so at once, and a place is given back', async () => {
  await proveStore();
  const go: (() => void)[] = [];
  use((_q, sql) => (isQuestion(sql) ? new Promise<Response>((r) => go.push(() => r(new Response('')))) : undefined));
  await proveStore();
  const two = [ask('org_1'), ask('org_1')];
  await expect(ask('org_1')).rejects.toThrow(TooMany);
  const more = ['org_2', 'org_2', 'org_3', 'org_4'].map((o) => ask(o));
  // Four busy orgs have six; what is left is for others.
  for (const busy of ['org_3', 'org_4']) await expect(ask(busy)).rejects.toThrow(TooMany);
  more.push(ask('org_5'), ask('org_6'));
  await expect(ask('org_7')).rejects.toThrow(TooMany);
  while (go.length < 8) await Bun.sleep(5);
  go.forEach((f) => f());
  await Promise.all([...two, ...more]);
  answer = () => undefined;
  expect(await ask('org_1')).toHaveLength(1);
});

test('a question too big is the asker\'s, everything else is the store\'s', async () => {
  for (const code of [159, 241, 396, 158, 307]) { use((_q, sql) => (isQuestion(sql) ? exception(code) : undefined)); await expect(ask()).rejects.toThrow(TooBroad); }
  // The server's own memory, not this query's.
  use((_q, sql) => (isQuestion(sql) ? exception(241, '(total) memory limit exceeded') : undefined)); await expect(ask()).rejects.toThrow(TelemetryUnavailable);
  for (const code of [60, 202, 516, 47]) { use((_q, sql) => (isQuestion(sql) ? exception(code) : undefined)); await expect(ask()).rejects.toThrow(TelemetryUnavailable); }
});

test('an answer is counted as it arrives: past 2 MiB the rest is not read, and the caller hears it was the answer', async () => {
  let ended = false;
  const line = `${JSON.stringify({ line: '\u0001'.repeat(16_384) })}\n`;
  use((_q, sql) => (isQuestion(sql) ? new Response(new ReadableStream({
    pull(c) { c.enqueue(new TextEncoder().encode(line)); },
    cancel() { ended = true; },
  })) : undefined));
  const e = await ask().catch((x) => x);
  expect([e instanceof TooBroad, e.answer]).toEqual([true, true]);
  for (let i = 0; i < 100 && !ended; i++) await Bun.sleep(10);
  // This answer has no end but the reader's.
  expect(ended).toBe(true);
  use((_q, sql) => (isQuestion(sql) ? exception(159) : undefined));
  expect((await ask().catch((x) => x)).answer).toBe(false);
});

test('nothing is asked before the store has proven itself, and one that fails stays closed', async () => {
  for (const [bad, why] of [
    [(q, sql) => (sql.includes('_partition_id') && q.has('SQL_org_id') && !sql.includes('SETTINGS') ? new Response(`app_usage\t${TEST_ORGS.join(',')}\n`) : undefined), /another's rows/],
    [(q, sql) => (sql.includes('_partition_id') && !q.has('SQL_org_id') ? new Response('app_logs\t\n') : undefined), /names no org is answered/],
    [(_q, sql) => (sql.includes('SETTINGS SQL_org_id') ? new Response('app_logs\t\n') : undefined), /own SQL can change/],
    [(_q, sql) => (sql.includes('system.row_policies') ? new Response('') : undefined), /row policies of app_usage/],
    [(_q, sql) => (sql.includes('system.row_policies') ? new Response("app_usage\t0\torg_id = getSetting('SQL_org_id')\n\t0\t1\n") : undefined), /row policies of app_usage/],
    [(_q, sql) => (sql.includes('argMaxIf') ? new Response('1\tmars-1\n') : undefined), /belongs to region mars-1/],
    [(_q, sql) => (sql.includes('system.tables') ? new Response('') : undefined), /sees no table/],
  ] as [Answer, RegExp][]) {
    use(bad);
    await expect(ask()).rejects.toThrow(TelemetryUnavailable);
    expect(asked.some((a) => isQuestion(a.sql))).toBe(false);
    expect(telemetryStatus()).toMatchObject({ on: true, ready: false });
    expect(telemetryStatus().reason).toMatch(why);
  }
});

test('a store that is away says nothing about isolation, so a fresh proof stands; after any other error there is none', async () => {
  for (const away of [() => exception(210), () => exception(159), () => exception(202), () => exception(241), () => new Response('bad gateway', { status: 502 })]) {
    use();
    expect((await proveStore()).ok).toBe(true);
    answer = away;
    expect((await proveStore()).ok).toBe(true);
    await expect(ask()).rejects.toThrow();
    answer = () => undefined;
    expect(await ask()).toHaveLength(1);
  }
  for (const code of [47, 60, 497, 516, 396, 115]) {
    use();
    expect((await proveStore()).ok).toBe(true);
    answer = (_q, sql) => (sql.includes('system.row_policies') ? exception(code) : undefined);
    expect([code, (await proveStore()).ok]).toEqual([code, false]);
    asked = [];
    await expect(ask()).rejects.toThrow(TelemetryUnavailable);
    expect(asked).toEqual([]);
  }
});

test('an answer is given out only after the store showed, asked again, that it still keeps orgs apart', async () => {
  // Its policy is not the one, or rows of others are seen: 503, and the store is asked to prove itself.
  for (const says of ['0\t0\n', '1\t2\n']) {
    use((_q, sql) => (isGuard(sql) ? new Response(says) : undefined));
    await proveStore(); asked = [];
    await expect(ask()).rejects.toThrow(TelemetryUnavailable);
    expect(asked.slice(0, 2).map((a) => [isQuestion(a.sql), isGuard(a.sql)])).toEqual([[true, false], [false, true]]);
    expect(telemetryStatus().ready).toBe(false);
    await proveStore();
    expect(asked.length).toBeGreaterThan(2);
  }
  // Away in that moment: the proof from before is not taken up again.
  use();
  await proveStore();
  answer = (_q, sql) => (isQuestion(sql) ? undefined : isGuard(sql) ? new Response('1\t2\n') : exception(210));
  await expect(ask()).rejects.toThrow(TelemetryUnavailable);
  asked = [];
  await expect(ask()).rejects.toThrow(TelemetryUnavailable);
  expect([asked.some((a) => isQuestion(a.sql)), telemetryStatus().ready]).toEqual([false, false]);
  // It cannot say: no answer either, and it was not the question that was too broad.
  for (const no of [() => exception(159), () => exception(47), () => new Response(''), () => new Response('', { status: 502 })]) {
    use((_q, sql) => (isGuard(sql) ? no() : undefined));
    await expect(ask()).rejects.toThrow(TelemetryUnavailable);
  }
});

test('a reader who leaves ends the query', async () => {
  await proveStore();
  let gone = false;
  answer = (_q, sql, req) => (isQuestion(sql) ? new Promise<Response>((r) => req.signal.addEventListener('abort', () => { gone = true; r(new Response('')); })) : undefined);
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
