// The driver's egress hook (patches/postgres@3.4.9.patch, connection.js rx)
// against a real Postgres: every statement is reported once, with the bytes
// of its own reply, also when it shares one connection with others in flight
// (pipelined statements, a pipelined BEGIN's group), and db/client.ts's pools
// feed the process meter (db/egressMeter.ts). No tables: the rows come from
// generate_series.
import { afterAll, beforeAll, expect } from 'bun:test';
import postgres from 'postgres';
import { dbTest, DB_READY } from '../test/integration';
import { sql as clientSql, url } from './client';
import { egressMeter } from './egressMeter';

const ROWS = 50_000;
const PAD = 200;
// A DataRow of one text column: type (1) + length (4) + column count (2) +
// value length (4) + the value.
const ROW_BYTES = 1 + 4 + 2 + 4 + PAD;
const BIG_MIN = ROWS * ROW_BYTES; // 10.55 MB of rows alone
const BIG_MAX = BIG_MIN + 512;    // + RowDescription, CommandComplete, ReadyForQuery, parse/bind replies
const SMALL_MAX = 256;
// unsafe() with no parameters defaults to the simple protocol: these go as Parse/Bind/Execute.
const EXTENDED = { prepare: true, simple: false } as Record<string, unknown>;

type Rec = { statement: string | null; bytes: number };
const recs: Rec[] = [];
const sentAt = new Map<string, number>();
let pg: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!DB_READY) return;
  // One connection, so every statement below shares it.
  pg = postgres(url, {
    max: 1, prepare: true, onnotice() {},
    debug: (_c: number, q: string) => { sentAt.set(q.trim(), performance.now()); },
    egress: (statement: string | null, bytes: number) => { recs.push({ statement, bytes }); },
  } as any);
  await pg`select 1`; // connected, so the statements below pipeline on an open connection
});
afterAll(async () => {
  if (!DB_READY) return;
  await pg.end({ timeout: 2 });
});

/** Bytes reported for statements whose text contains `marker`, and how many reports. */
function reported(marker: string): { bytes: number; n: number } {
  const mine = recs.filter((r) => r.statement?.includes(marker));
  return { bytes: mine.reduce((a, r) => a + r.bytes, 0), n: mine.length };
}

const bigText = (m: string) => `select repeat('x', ${PAD}) as pad from generate_series(1, ${ROWS}) /* ${m} */`;
const smallText = (m: string) => `select 1 as one /* ${m} */`;

dbTest('simple protocol: a 50k-row reply and a 1-row reply pipelined on one connection each get their own bytes', async () => {
  recs.length = 0;
  sentAt.clear();
  let bigDone = 0;
  // small, big, small, in this order (a query starts on its first then()):
  // both boundaries of the big reply share a socket read with a small one's.
  const a = pg.unsafe(smallText('egress-s1')).then((r) => r);
  const big = pg.unsafe(bigText('egress-big')).then((r) => { bigDone = performance.now(); return r; });
  const b = pg.unsafe(smallText('egress-s2')).then((r) => r);
  const [ra, rbig, rb] = await Promise.all([a, big, b]);
  expect(ra).toHaveLength(1);
  expect(rbig).toHaveLength(ROWS);
  expect(rb).toHaveLength(1);
  // Pipelined: the second small statement was on the socket before the big reply was in.
  expect(sentAt.get(smallText('egress-s2'))!).toBeLessThan(bigDone);

  const s1 = reported('egress-s1');
  const bg = reported('egress-big');
  const s2 = reported('egress-s2');
  expect([s1.n, bg.n, s2.n]).toEqual([1, 1, 1]);
  expect(bg.bytes).toBeGreaterThanOrEqual(BIG_MIN);
  expect(bg.bytes).toBeLessThan(BIG_MAX);
  expect(s1.bytes).toBeGreaterThan(0);
  expect(s1.bytes).toBeLessThan(SMALL_MAX);
  expect(s2.bytes).toBeGreaterThan(0);
  expect(s2.bytes).toBeLessThan(SMALL_MAX);
});

dbTest('extended protocol, prepared and parameterized: the same, in both orders', async () => {
  const big = (m: string) => pg`select repeat('x', ${PAD}::int) as pad from generate_series(1, ${ROWS}::int) /* ${pg.unsafe(m)} */`;
  const small = (m: string) => pg`select ${1}::int as one /* ${pg.unsafe(m)} */`;
  // Prepare both first: a cold parameterized statement waits for its describe
  // round trip and is not pipelined behind.
  await big('egress-pbig');
  await small('egress-psmall');
  for (const order of [['big', 'small'], ['small', 'big']] as const) {
    recs.length = 0;
    sentAt.clear();
    let firstDone = 0;
    const qs = order.map((k) => (k === 'big' ? big('egress-pbig') : small('egress-psmall')));
    qs[0] = qs[0]!.then((r) => { firstDone = performance.now(); return r; }) as any;
    const out = await Promise.all(qs);
    expect(out.map((r) => r.length)).toEqual(order.map((k) => (k === 'big' ? ROWS : 1)));
    const secondSent = [...sentAt].find(([q]) => q.includes(order[1] === 'big' ? 'egress-pbig' : 'egress-psmall'))![1];
    expect(secondSent).toBeLessThan(firstDone);
    const bg = reported('egress-pbig');
    const sm = reported('egress-psmall');
    expect([bg.n, sm.n]).toEqual([1, 1]);
    expect(bg.bytes).toBeGreaterThanOrEqual(BIG_MIN);
    expect(bg.bytes).toBeLessThan(BIG_MAX);
    expect(sm.bytes).toBeGreaterThan(0);
    expect(sm.bytes).toBeLessThan(SMALL_MAX);
  }
});

dbTest('a pipelined BEGIN\'s group: BEGIN, a big and a small statement behind it, and COMMIT each get their own bytes', async () => {
  // Warm both so they pipeline right behind BEGIN, in its group.
  await pg.unsafe(bigText('egress-gbig'), [], EXTENDED);
  await pg.unsafe(smallText('egress-gsmall'), [], EXTENDED);
  recs.length = 0;
  const [rbig, rsmall] = await pg.begin(async (tx) => Promise.all([
    tx.unsafe(bigText('egress-gbig'), [], EXTENDED),
    tx.unsafe(smallText('egress-gsmall'), [], EXTENDED),
  ]));
  expect(rbig).toHaveLength(ROWS);
  expect(rsmall).toHaveLength(1);
  const bg = reported('egress-gbig');
  const sm = reported('egress-gsmall');
  expect([bg.n, sm.n]).toEqual([1, 1]);
  expect(bg.bytes).toBeGreaterThanOrEqual(BIG_MIN);
  expect(bg.bytes).toBeLessThan(BIG_MAX);
  expect(sm.bytes).toBeLessThan(SMALL_MAX);
  const begin = recs.filter((r) => r.statement === 'begin');
  const commit = recs.filter((r) => r.statement === 'commit');
  expect(begin).toHaveLength(1);
  expect(commit).toHaveLength(1);
  expect(begin[0]!.bytes).toBeLessThan(SMALL_MAX);
  expect(commit[0]!.bytes).toBeLessThan(SMALL_MAX);
  // Everything the socket delivered in the transaction is accounted for, and
  // only once: the reports add up to the big reply plus small change.
  const all = recs.reduce((a, r) => a + r.bytes, 0);
  expect(all).toBeGreaterThanOrEqual(BIG_MIN);
  expect(all).toBeLessThan(BIG_MAX + 4 * SMALL_MAX);
});

dbTest('a statement that fails after some of its rows is still reported, and the next one gets only its own', async () => {
  recs.length = 0;
  // Rows stream out until the division by zero on row 20000.
  const failing = pg.unsafe(`select repeat('x', ${PAD}) as pad, 1 / (20000 - g) as boom from generate_series(1, ${ROWS}) g /* egress-fail */`);
  const after = pg.unsafe(smallText('egress-after'));
  const [f, a] = await Promise.allSettled([failing, after]);
  expect(f.status).toBe('rejected');
  expect(a.status).toBe('fulfilled');
  const fl = reported('egress-fail');
  const af = reported('egress-after');
  expect(fl.n).toBe(1);
  expect(fl.bytes).toBeGreaterThan(1_000); // some rows came before the error
  expect(af.n).toBe(1);
  expect(af.bytes).toBeLessThan(SMALL_MAX);
});

dbTest('db/client.ts pools report into the process meter under their pool name', async () => {
  egressMeter.roll(1_000); // start a clean window
  const rows = await clientSql.unsafe(`select repeat('y', 300) as pad from generate_series(1, 2000) /* egress_wiring_probe */`);
  expect(rows).toHaveLength(2000);
  const w = egressMeter.roll(1_000);
  const mine = w.top.filter((s) => s.text.includes('egress_wiring_probe'));
  expect(mine).toHaveLength(1);
  expect(mine[0]!.pool).toBe('req');
  expect(mine[0]!.n).toBe(1);
  expect(mine[0]!.bytes).toBeGreaterThanOrEqual(2000 * (1 + 4 + 2 + 4 + 300));
  expect(w.pools.find((p) => p.pool === 'req')!.bytes).toBeGreaterThanOrEqual(mine[0]!.bytes);
});

// A child process's stdout belongs to whoever reads it: the request-meter
// settlement tests spawn children that print one JSON line and parse it, and
// an exit-time [db.egress] report on stdout broke them (PR #2831, first CI
// run). Importing db/client.ts must print nothing about egress; a process
// that opts in reports on stderr only.
const CLIENT = new URL('./client.ts', import.meta.url).href;
const METER = new URL('./egressMeter.ts', import.meta.url).href;

async function child(optIn: boolean): Promise<{ exit: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, '--eval', `
    ${optIn ? `(await import(${JSON.stringify(METER)})).startEgressReporter();` : ''}
    const c = await import(${JSON.stringify(CLIENT)});
    const rows = await c.sql.unsafe("select repeat('z', 300) as pad from generate_series(1, 500) /* egress_child_probe */");
    console.log(JSON.stringify({ rows: rows.length }));
    await c.sql.end({ timeout: 2 });
  `], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env } });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { exit: await proc.exited, out, err };
}

/** stdout without db/client.ts's own boot lines ("[db] pool ...", "[db] prepared statements ..."), which predate the meter. */
const payload = (out: string) => out.split('\n').filter((l) => !l.startsWith('[db] ')).join('\n');

dbTest('a child process that imports db/client.ts and queries prints exactly its own stdout, and no egress line anywhere', async () => {
  const r = await child(false);
  expect(r.exit, r.err).toBe(0);
  expect(payload(r.out)).toBe('{"rows":500}\n');
  expect(r.out).not.toContain('db.egress');
  expect(r.err).not.toContain('db.egress');
}, 30_000);

dbTest('a process that opts in reports its windows on stderr, never on stdout', async () => {
  const r = await child(true);
  expect(r.exit, r.err).toBe(0);
  expect(payload(r.out)).toBe('{"rows":500}\n');
  expect(r.out).not.toContain('db.egress');
  expect(r.err).toMatch(/\[db\.egress\] window=\d+s \(exit, partial\) total=/);
  expect(r.err).toContain('egress_child_probe');
}, 30_000);
