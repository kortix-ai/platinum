// The request pool's stall overflow (db/acquireDeadline.ts, db.stall_overflow): while the pool is stalled, a NEW
// request statement or transaction is created on the overflow client instead of being refused; nothing else moves.
// Prod EU 2026-12-25 10:50:03: the request pool's SELECT 1 took 5,556 ms while a fresh client answered in 131 ms.
import { afterEach, expect, test } from 'bun:test';
import { requestScope } from './backgroundStatements';
import { PoolStalledError, acquireMetricsLines, acquireStats, withAcquireDeadline } from './acquireDeadline';

type FakeQuery = Promise<unknown> & { resolve: (x: unknown) => unknown; reject: (e: unknown) => unknown; executed: boolean; active: boolean; state?: unknown; cancel: () => void; text: string };

/** A postgres.js-like client whose statements never answer until answered by hand. */
function hangingClient(name: string) {
  const sent: FakeQuery[] = [];
  const make = (text: string): FakeQuery => {
    let res!: (x: unknown) => void; let rej!: (e: unknown) => void;
    const p = new Promise((a, b) => { res = a; rej = b; }) as FakeQuery;
    p.catch(() => {});
    p.resolve = (x) => res(x);
    p.reject = (e) => rej(e);
    p.executed = true; p.active = false; p.cancel = () => {}; p.text = `${name}:${text}`;
    sent.push(p);
    return p;
  };
  const fn: any = (strings: TemplateStringsArray, ..._v: unknown[]) => make(strings.join('?'));
  fn.unsafe = (q: string) => make(q);
  fn.begins = [] as unknown[];
  fn.begin = (...args: any[]) => { fn.begins.push(args[args.length - 1]); return Promise.resolve(`${name}:tx`); };
  return { fn, sent };
}

const inRequest = <T>(fn: () => T): T => requestScope.run(true, fn);
afterEach(() => { acquireStats.overflowed = 0; });

function stalledPool(overflowOn: boolean) {
  let t = 0;
  const now = () => t;
  const main = hangingClient('main');
  const over = hangingClient('over');
  const sql: any = withAcquireDeadline(main.fn, 50, now, { client: () => (overflowOn ? over.fn : null) });
  // A request statement waiting for the pool past the deadline, nothing answered since: stalled.
  inRequest(() => sql`SELECT waiting`);
  t = 100;
  return { sql, main, over, advance: (ms: number) => { t += ms; } };
}

test('while the pool is stalled, a new request statement is created on the overflow and never on the pool', () => {
  const { sql, main, over } = stalledPool(true);
  const before = main.sent.length;
  const q = inRequest(() => sql`SELECT 1 AS routed`);
  expect(over.sent.map((x) => x.text)).toEqual(['over:SELECT 1 AS routed']);
  expect(main.sent.length).toBe(before);
  expect(q).toBe(over.sent[0]);
  expect(acquireStats.overflowed).toBe(1);
  const u = inRequest(() => sql.unsafe('SELECT 2'));
  expect(u).toBe(over.sent[1]);
  expect(main.sent.length).toBe(before);
});

test('a request transaction during a stall runs whole on the overflow (one connection), never begun on the pool', async () => {
  const { sql, main, over } = stalledPool(true);
  const body = async () => 'body';
  const r = await inRequest(() => sql.begin(body));
  expect(r).toBe('over:tx');
  expect(over.fn.begins).toEqual([body]);
  expect(main.fn.begins).toEqual([]);
});

test('with the overflow off, a request statement during a stall fails 53300 and is never sent, as before', async () => {
  const { sql, over } = stalledPool(false);
  const q = inRequest(() => sql`SELECT 1 AS refused`);
  await expect(q).rejects.toBeInstanceOf(PoolStalledError);
  expect(q.executed).toBe(true);
  expect(over.sent).toEqual([]);
  await expect(inRequest(() => sql.begin(async () => 'x'))).rejects.toBeInstanceOf(PoolStalledError);
  expect(acquireStats.overflowed).toBe(0);
});

test('statements from outside a request are never routed, stalled or not', () => {
  const { sql, main, over } = stalledPool(true);
  const before = main.sent.length;
  sql`SELECT background`;
  expect(main.sent.length).toBe(before + 1);
  expect(over.sent).toEqual([]);
});

test('once the pool answers again, new request statements go back to it: the overflow drains', () => {
  const { sql, main, over } = stalledPool(true);
  inRequest(() => sql`SELECT during`);
  expect(over.sent.length).toBe(1);
  main.sent[0].resolve([{ ok: 1 }]); // the stalled statement answers
  const q = inRequest(() => sql`SELECT after`);
  expect(main.sent.at(-1)).toBe(q);
  expect(over.sent.length).toBe(1);
});

test('a pool that is not stalled never touches the overflow', () => {
  let t = 0;
  const main = hangingClient('main');
  const over = hangingClient('over');
  const sql: any = withAcquireDeadline(main.fn, 50, () => t, { client: () => over.fn });
  inRequest(() => sql`SELECT a`);
  t = 10; // still within the deadline
  inRequest(() => sql`SELECT b`);
  expect(over.sent).toEqual([]);
  expect(main.sent.length).toBe(2);
});

test('an overflow that is stalled too refuses the statement 53300, exactly as the pool did before', async () => {
  let t = 0;
  const now = () => t;
  const main = hangingClient('main');
  const overRaw = hangingClient('over');
  const over: any = withAcquireDeadline(overRaw.fn, 50, now);
  const sql: any = withAcquireDeadline(main.fn, 50, now, { client: () => over });
  inRequest(() => sql`SELECT waiting`);
  t = 100;
  inRequest(() => sql`SELECT on overflow, hangs`); // routed; now the overflow has a waiter too
  t = 200;
  const q = inRequest(() => sql`SELECT refused`);
  await expect(q).rejects.toBeInstanceOf(PoolStalledError);
  expect(overRaw.sent.length).toBe(2); // created on the overflow, refused there, never sent
  expect(overRaw.sent[1].executed).toBe(true);
});

test('/metrics says whether the overflow is on as this process applied it, its cap, and every acquire outcome', () => {
  const before = { ...acquireStats };
  acquireStats.overflowed += 3;
  try {
    const off = acquireMetricsLines(false, 4).join('\n');
    expect(off).toContain('platinum_db_stall_overflow_enabled 0');
    expect(off).toContain('platinum_db_stall_overflow_max 4');
    expect(off).toContain(`platinum_db_acquire_statements_total{outcome="overflowed"} ${before.overflowed + 3}`);
    expect(off).toContain(`platinum_db_acquire_statements_total{outcome="shed"} ${before.shed}`);
    expect(off).toContain(`platinum_db_acquire_statements_total{outcome="expired"} ${before.expired}`);
    expect(acquireMetricsLines(true, 4).join('\n')).toContain('platinum_db_stall_overflow_enabled 1');
    // Every sample has its HELP and TYPE.
    for (const name of ['platinum_db_stall_overflow_enabled', 'platinum_db_stall_overflow_max', 'platinum_db_acquire_statements_total']) {
      expect(off).toContain(`# HELP ${name} `);
      expect(off).toContain(`# TYPE ${name} `);
    }
  } finally {
    Object.assign(acquireStats, before);
  }
});
