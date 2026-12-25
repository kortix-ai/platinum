// The request pool's stall overflow (db/acquireDeadline.ts, db.stall_overflow): while the pool is stalled, a NEW
// request statement or transaction is created on the overflow client instead of being refused; nothing else moves.
// Prod EU 2026-12-25 10:50:03: the request pool's SELECT 1 took 5,556 ms while a fresh client answered in 131 ms.
// The recovery probe: a stall whose statements only ever expire (prod: a 5.1 s connect hang) ends when the pool's own
// SELECT 1 answers, sent at most once per deadline from outside any request; the overflow pool probes itself too.
import { afterEach, expect, test } from 'bun:test';
import { requestScope } from './backgroundStatements';
import { PoolStalledError, acquireMetricsLines, acquireStats, overflowAcquireStats, withAcquireDeadline } from './acquireDeadline';

type FakeQuery = Promise<unknown> & { resolve: (x: unknown) => unknown; reject: (e: unknown) => unknown; executed: boolean; active: boolean;
  state?: unknown; cancel: () => void; cancelled: boolean; text: string; inRequest: boolean };

const DEADLINE = 50;

/** A postgres.js-like client whose statements never answer until answered by hand. A call that is not a tagged
 *  template builds a helper, as postgres.js's sql(rows) does. */
function hangingClient(name: string) {
  const sent: FakeQuery[] = [];
  const make = (text: string): FakeQuery => {
    let res!: (x: unknown) => void; let rej!: (e: unknown) => void;
    const p = new Promise((a, b) => { res = a; rej = b; }) as FakeQuery;
    p.catch(() => {});
    p.resolve = (x) => res(x);
    p.reject = (e) => rej(e);
    p.executed = true; p.active = false; p.cancelled = false; p.text = `${name}:${text}`;
    p.cancel = () => { p.cancelled = true; };
    p.inRequest = requestScope.getStore() === true;
    sent.push(p);
    return p;
  };
  const fn: any = (strings: any, ..._v: unknown[]) => (Array.isArray(strings?.raw) ? make(strings.join('?')) : { helper: name, of: strings });
  fn.unsafe = (q: string) => make(q);
  fn.begins = [] as unknown[];
  fn.begin = (...args: any[]) => { fn.begins.push(args[args.length - 1]); return Promise.resolve(`${name}:tx`); };
  return { fn, sent, probes: () => sent.filter((q) => q.text === `${name}:SELECT 1`) };
}

const inRequest = <T>(fn: () => T): T => requestScope.run(true, fn);
const zero = { shed: 0, expired: 0, overflowed: 0, probes: 0 };
afterEach(() => { Object.assign(acquireStats, zero); Object.assign(overflowAcquireStats, zero); });

function stalledPool(overflowOn: boolean) {
  let t = 0;
  const now = () => t;
  const main = hangingClient('main');
  const over = hangingClient('over');
  const sql: any = withAcquireDeadline(main.fn, DEADLINE, now, {
    overflow: {
      enabled: () => overflowOn,
      client: () => { if (!overflowOn) throw new Error('no overflow client is made while the switch is off'); return over.fn; },
    },
  });
  // A request statement waiting for the pool past the deadline, nothing answered since: stalled.
  inRequest(() => sql`SELECT waiting`);
  t = 100;
  return { sql, main, over, advance: (ms: number) => { t += ms; } };
}

test('while the pool is stalled, a new request statement is created on the overflow and never on the pool', () => {
  const { sql, main, over } = stalledPool(true);
  const q = inRequest(() => sql`SELECT 1 AS routed`);
  expect(over.sent.map((x) => x.text)).toEqual(['over:SELECT 1 AS routed']);
  expect(main.sent.map((x) => x.text)).toEqual(['main:SELECT waiting', 'main:SELECT 1']); // + the recovery probe
  expect(q).toBe(over.sent[0]);
  expect(acquireStats.overflowed).toBe(1);
  const u = inRequest(() => sql.unsafe('SELECT 2'));
  expect(u).toBe(over.sent[1]);
  expect(main.sent.length).toBe(2);
  expect(acquireStats.overflowed).toBe(2);
});

test('a request transaction during a stall runs whole on the overflow (one connection), never begun on the pool', async () => {
  const { sql, main, over } = stalledPool(true);
  const body = async () => 'body';
  const r = await inRequest(() => sql.begin(body));
  expect(r).toBe('over:tx');
  expect(over.fn.begins).toEqual([body]);
  expect(main.fn.begins).toEqual([]);
});

test('with the overflow off: 53300, never sent, no overflow client made and no probe sent, exactly as before', async () => {
  const { sql, main, over } = stalledPool(false);
  const q = inRequest(() => sql`SELECT 1 AS refused`);
  await expect(q).rejects.toBeInstanceOf(PoolStalledError);
  expect(q.executed).toBe(true);
  expect(over.sent).toEqual([]);
  await expect(inRequest(() => sql.begin(async () => 'x'))).rejects.toBeInstanceOf(PoolStalledError);
  expect(main.sent.map((x) => x.text)).toEqual(['main:SELECT waiting', 'main:SELECT 1 AS refused']);
  expect(acquireStats).toEqual({ shed: 2, expired: 0, overflowed: 0, probes: 0 });
});

test('statements from outside a request are never routed, stalled or not', () => {
  const { sql, main, over } = stalledPool(true);
  const before = main.sent.length;
  sql`SELECT background`;
  expect(main.sent.length).toBe(before + 1);
  expect(over.sent).toEqual([]);
});

test('a helper call (sql(rows), sql(name)) during a stall is neither routed nor counted: it holds no connection', () => {
  const { sql, over } = stalledPool(true);
  const h = inRequest(() => sql({ a: 1 }));
  expect(h).toEqual({ helper: 'main', of: { a: 1 } });
  expect(over.sent).toEqual([]);
  expect(acquireStats.overflowed).toBe(0);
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
  const sql: any = withAcquireDeadline(main.fn, DEADLINE, () => t, { overflow: { enabled: () => true, client: () => over.fn } });
  inRequest(() => sql`SELECT a`);
  t = 10; // still within the deadline
  inRequest(() => sql`SELECT b`);
  expect(over.sent).toEqual([]);
  expect(main.sent.length).toBe(2);
});

test('EXPIRE-ONLY STALL: every queued statement expires, nothing answers; the pool\'s own probe ends the routing', async () => {
  let t = 0;
  const main = hangingClient('main');
  const over = hangingClient('over');
  const stats = { ...zero };
  const sql: any = withAcquireDeadline(main.fn, DEADLINE, () => t, { overflow: { enabled: () => true, client: () => over.fn }, stats });
  // A connection that hangs on connect: the statement waits unsent and expires at the deadline.
  const queued = inRequest(() => sql`SELECT queued`);
  await expect(queued).rejects.toBeInstanceOf(PoolStalledError);
  expect(stats.expired).toBe(1);
  t = 100;
  // Stalled with nothing waiting: only an answer ends it.
  inRequest(() => sql`SELECT a`);
  inRequest(() => sql`SELECT b`);
  expect(over.sent.map((q) => q.text)).toEqual(['over:SELECT a', 'over:SELECT b']);
  // One probe per deadline, on the pool itself, from outside any request; never counted as overflowed.
  expect(main.probes().length).toBe(1);
  expect(main.probes()[0].inRequest).toBe(false);
  expect(stats).toMatchObject({ overflowed: 2, probes: 1 });
  t = 100 + DEADLINE - 1;
  inRequest(() => sql`SELECT c`);
  expect(main.probes().length).toBe(1);
  t = 100 + DEADLINE;
  inRequest(() => sql`SELECT d`);
  expect(main.probes().length).toBe(2);
  // The pool answers its probe: the stall is over and the next request statement is the pool's again.
  main.probes()[1].resolve([{ '?column?': 1 }]);
  await Bun.sleep(0);
  const back = inRequest(() => sql`SELECT back`);
  expect(main.sent.at(-1)).toBe(back);
  expect(over.sent.length).toBe(4);
});

test('a probe still in the pool\'s queue at the deadline is withdrawn, so a long stall never piles them up', async () => {
  const { sql, main } = stalledPool(true);
  inRequest(() => sql`SELECT routed`);
  const p = main.probes()[0];
  expect(p.cancelled).toBe(false);
  await Bun.sleep(DEADLINE + 20);
  expect(p.cancelled).toBe(true);
});

test('a probe that errors (connect timeout) is no answer: the routing goes on', async () => {
  const { sql, main, over } = stalledPool(true);
  inRequest(() => sql`SELECT routed`);
  main.probes()[0].reject(Object.assign(new Error('write CONNECT_TIMEOUT'), { code: 'CONNECT_TIMEOUT' }));
  await Bun.sleep(0);
  inRequest(() => sql`SELECT still routed`);
  expect(over.sent.length).toBe(2);
});

test('OVERFLOW ALSO STALLS: it refuses 53300 on its own counters, probes itself, and serves again once that answers', async () => {
  let t = 0;
  const now = () => t;
  const main = hangingClient('main');
  const overRaw = hangingClient('over');
  const overStats = { ...zero };
  const mainStats = { ...zero };
  const over: any = withAcquireDeadline(overRaw.fn, DEADLINE, now, { probe: true, stats: overStats });
  const sql: any = withAcquireDeadline(main.fn, DEADLINE, now, { overflow: { enabled: () => true, client: () => over }, stats: mainStats });
  inRequest(() => sql`SELECT waiting`);
  t = 100;
  // Routed; the overflow's first connect hangs too, so it waits unsent and expires.
  const first = inRequest(() => sql`SELECT on overflow`);
  await expect(first).rejects.toBeInstanceOf(PoolStalledError);
  expect(overStats.expired).toBe(1);
  t = 200;
  const refused = inRequest(() => sql`SELECT refused`);
  await expect(refused).rejects.toBeInstanceOf(PoolStalledError);
  expect(overRaw.sent.find((q) => q.text === 'over:SELECT refused')?.executed).toBe(true); // created, refused, never sent
  expect(overStats).toMatchObject({ shed: 1, expired: 1, probes: 1 });
  // The pool's own queued statement expired meanwhile and it probed once per deadline (t=100, t=200); it refused nothing.
  expect(mainStats).toEqual({ shed: 0, expired: 1, overflowed: 2, probes: 2 });
  const overProbe = overRaw.probes()[0];
  expect(overProbe.inRequest).toBe(false);
  // The overflow's connection comes up and its probe answers: it serves again.
  overProbe.resolve([{ '?column?': 1 }]);
  await Bun.sleep(0);
  const served = inRequest(() => sql`SELECT served`);
  expect(overRaw.sent.at(-1)).toBe(served);
  expect(overStats.shed).toBe(1);
});

test('/metrics: the switch as applied, its cap, and each pool\'s outcomes apart, probes and no-room refusals', () => {
  Object.assign(acquireStats, { shed: 5, expired: 2, overflowed: 3, probes: 1 });
  Object.assign(overflowAcquireStats, { shed: 7, expired: 4, overflowed: 0, probes: 2 });
  const off = acquireMetricsLines(false, 4, 9).join('\n');
  expect(off).toContain('platinum_db_stall_overflow_enabled 0');
  expect(off).toContain('platinum_db_stall_overflow_max 4');
  expect(off).toContain('platinum_db_acquire_statements_total{pool="request",outcome="shed"} 5');
  expect(off).toContain('platinum_db_acquire_statements_total{pool="request",outcome="expired"} 2');
  expect(off).toContain('platinum_db_acquire_statements_total{pool="request",outcome="overflowed"} 3');
  expect(off).toContain('platinum_db_acquire_statements_total{pool="overflow",outcome="shed"} 7');
  expect(off).toContain('platinum_db_acquire_statements_total{pool="overflow",outcome="expired"} 4');
  expect(off).not.toContain('pool="overflow",outcome="overflowed"');
  expect(off).toContain('platinum_db_stall_overflow_no_room_total 9');
  expect(off).toContain('platinum_db_stall_probes_total{pool="request"} 1');
  expect(off).toContain('platinum_db_stall_probes_total{pool="overflow"} 2');
  expect(acquireMetricsLines(true, 4).join('\n')).toContain('platinum_db_stall_overflow_enabled 1');
  for (const name of ['platinum_db_stall_overflow_enabled', 'platinum_db_stall_overflow_max', 'platinum_db_acquire_statements_total',
    'platinum_db_stall_overflow_no_room_total', 'platinum_db_stall_probes_total']) {
    expect(off).toContain(`# HELP ${name} `);
    expect(off).toContain(`# TYPE ${name} `);
  }
});
