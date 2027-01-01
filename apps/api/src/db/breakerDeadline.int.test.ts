// The global database breaker's call deadline stops what it gives up on.
//
// #5590 review: the deadline rejected the caller with CONNECT_TIMEOUT and left the
// call running. withReadOnlyRetry (inside the breaker) went on retrying the
// connect, and a later attempt ran the write after the caller had been told to
// retry. Against this database behind a proxy that blackholed new connections
// for 2.3 s, with a 1.5 s deadline: the caller got CONNECT_TIMEOUT at 1,504 ms and
// the row was in the table afterwards. Here: no row once the caller has its
// answer. And a write a connection had taken is answered DB_OUTCOME_UNKNOWN and
// left to finish (it does apply), a read CONNECT_TIMEOUT.
import { expect } from 'bun:test';
import net from 'node:net';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { pgTable, text } from 'drizzle-orm/pg-core';
import { sql as raw } from 'drizzle-orm';
import { dbTest } from '../test/integration';
import { url } from './client';
import { withReadOnlyRetry } from './readOnlyRetry';

// The deadline is read when breaker.ts loads: 1.5 s for this file's copy.
process.env.PT_GLOBAL_DB_CALL_TIMEOUT_MS = '1500';
const { withCircuitBreaker } = await import(`./breaker?deadline-int=${process.pid}`);

/** A TCP proxy to the test database: `pass` forwards, `blackhole` accepts and never answers. */
async function proxy() {
  const target = new URL(url);
  let mode: 'pass' | 'blackhole' = 'pass';
  const sockets = new Set<net.Socket>();
  const track = (s: net.Socket) => { sockets.add(s); s.on('close', () => sockets.delete(s)); s.on('error', () => {}); };
  const server = net.createServer((c) => {
    track(c);
    if (mode === 'blackhole') return;
    const up = net.connect(Number(target.port || 5432), target.hostname);
    track(up);
    up.on('close', () => c.destroy());
    c.on('close', () => up.destroy());
    c.pipe(up);
    up.pipe(c);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const via = new URL(url);
  via.hostname = '127.0.0.1';
  via.port = String((server.address() as net.AddressInfo).port);
  return {
    url: via.toString(),
    set(m: 'pass' | 'blackhole') { mode = m; },
    cut() { for (const s of sockets) s.destroy(); },
    close() { this.cut(); server.close(); },
  };
}

const settle = (p: PromiseLike<unknown>) => Promise.resolve(p).then((v) => ({ ok: v as unknown, err: null as any }), (e) => ({ ok: null, err: e }));

async function setup(table: string) {
  const admin = postgres(url, { max: 1, onnotice() {} });
  await admin.unsafe(`CREATE TABLE IF NOT EXISTS ${table} (id text PRIMARY KEY)`);
  await admin.unsafe(`TRUNCATE ${table}`);
  const p = await proxy();
  // The global client's wrappers (db/global.ts): withReadOnlyRetry inside the breaker.
  // connect_timeout 1 s against the 1.5 s deadline: prod's 5 s against 10 s, scaled.
  const raw = postgres(p.url, { max: 2, connect_timeout: 1, idle_timeout: 30, prepare: false, onnotice() {} });
  const d = drizzle(withCircuitBreaker(withReadOnlyRetry(raw, { hedge: false }), 'global database').client);
  const rows = async () => (await admin.unsafe(`SELECT id FROM ${table} ORDER BY id`)).map((r: any) => r.id);
  const done = async () => {
    p.close();
    await raw.end({ timeout: 1 });
    await admin.unsafe(`DROP TABLE IF EXISTS ${table}`);
    await admin.end({ timeout: 1 });
  };
  return { p, d, rows, admin, done, t: pgTable(table, { id: text('id').primaryKey() }) };
}

dbTest('a RETURNING write during a connect blip: the caller gets CONNECT_TIMEOUT at the deadline and the write never runs', async () => {
  const s = await setup(`deadline_blip_${process.pid}`);
  try {
    s.p.set('blackhole');
    s.p.cut();
    await Bun.sleep(200);                          // the pool has seen its connections close
    // The link comes back at 1.6 s: after the 1.5 s deadline, while the second attempt's
    // connection (taken in the blackhole) still waits out its 1 s connect timeout, and
    // before a third attempt (>= 2.2 s) can start. Main ran that third attempt.
    setTimeout(() => s.p.set('pass'), 1_600);
    const t0 = performance.now();
    const r = await settle(s.d.insert(s.t).values({ id: 'tmpl-1' }).returning());
    const ms = performance.now() - t0;
    expect(r.err?.code).toBe('CONNECT_TIMEOUT');   // nothing had been sent: retryable, as before
    expect(r.err?.ptCallTimeout).toBe(true);
    expect(ms).toBeLessThan(2_000);                // the 1.5 s deadline, with room for a busy runner
    await Bun.sleep(4_000);                         // past the link's return and every retry the driver had left
    expect(await s.rows()).toEqual([]);             // main: ['tmpl-1'], a write after "retry"
    // The link is back: the caller's retry is the only write.
    expect(await s.d.insert(s.t).values({ id: 'tmpl-1' }).returning()).toEqual([{ id: 'tmpl-1' }]);
  } finally { await s.done(); }
}, 30_000);

dbTest('a write a connection took is answered DB_OUTCOME_UNKNOWN and left to finish; a read CONNECT_TIMEOUT', async () => {
  const s = await setup(`deadline_sent_${process.pid}`);
  try {
    expect(await s.d.insert(s.t).values({ id: 'warm' }).returning()).toEqual([{ id: 'warm' }]);
    const tbl = `deadline_sent_${process.pid}`;
    // Sent, then 2 s on the server: past the 1.5 s deadline.
    const t0 = performance.now();
    const write = await settle(s.d.execute(raw.raw(`INSERT INTO ${tbl} (id) SELECT 'slow' FROM pg_sleep(2) RETURNING id`)));
    expect(performance.now() - t0).toBeLessThan(1_900);
    expect(write.err?.code).toBe('DB_OUTCOME_UNKNOWN');      // not the retryable CONNECT_TIMEOUT
    expect(write.err?.ptOutcomeUnknown).toBe(true);
    const read = await settle(s.d.execute(raw.raw(`SELECT id FROM ${tbl}, pg_sleep(2)`)));
    expect(read.err?.code).toBe('CONNECT_TIMEOUT');           // a read is safe to send again
    await Bun.sleep(1_000);
    // Applied after its caller's answer: why that answer could not be "retry".
    expect(await s.rows()).toEqual(['slow', 'warm']);
  } finally { await s.done(); }
}, 30_000);
