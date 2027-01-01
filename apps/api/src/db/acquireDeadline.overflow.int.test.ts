// The stall overflow on a real Postgres (db/acquireDeadline.ts, db.stall_overflow): a one-connection pool held by a
// slow statement, the shape of prod's stalls (EU 2026-12-25 10:50:03: the request pool's SELECT 1 took 5,556 ms
// while a fresh client answered in 131 ms). A request statement queued behind it expires and is never sent; the
// next one goes to a fresh connection and answers inside the deadline; nothing is written twice.
// The expire-only stall (prod: a 5.1 s connect hang): a pool behind a front that accepts connections and never answers
// them. Every queued statement expires and nothing could ever answer; the pool's own recovery probe ends the routing
// once its connections come up again. The overflow probes itself the same way when its own connect hangs.
import net from 'node:net';
import { afterAll, beforeAll, expect } from 'bun:test';
import { sql as dsql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { dbTest } from '../test/integration';
import { url } from './client';
import { requestScope } from './backgroundStatements';
import { PoolStalledError, withAcquireDeadline, type AcquireCounters } from './acquireDeadline';
import { freeConnections, roomFromRow, roomSql } from './stallOverflowRoom';

// Prod's deadline is connect_timeout (5 s); 1 s here leaves a cold overflow connect room on a loaded test box.
const DEADLINE = 1000;
const opts = { connect_timeout: 5, idle_timeout: 5, onnotice: () => {} };
const admin = postgres(url, { max: 1, ...opts });
const overflowRaw = postgres(url, { max: 2, ...opts });
const overflow: any = withAcquireDeadline(overflowRaw, DEADLINE, Date.now, { probe: true });
const T = 'stall_overflow_probe_int';
const inRequest = <T>(fn: () => Promise<T>): Promise<T> => requestScope.run(true, fn);
const ends: Array<{ end: (o: { timeout: number }) => Promise<void> }> = [admin, overflowRaw];
const fronts: Array<{ close: () => void }> = [];
/** A FRESH one-connection pool: statements sent while its connection opens wait unsent, the queue a stall builds. */
function stallingPool(overflowOn: () => boolean) {
  const raw = postgres(url, { max: 1, ...opts });
  ends.push(raw);
  return withAcquireDeadline(raw, DEADLINE, Date.now, { overflow: { enabled: overflowOn, client: () => overflow } }) as any;
}

/** A front for the database that accepts connections and answers none of them (a hung connect, the 5.1 s on prod)
 *  until released; from then on each NEW connection is passed through. Held ones stay hung until their client gives up. */
async function hangingFront() {
  const target = new URL(url);
  let hang = true;
  const held = new Set<net.Socket>();
  const server = net.createServer((c) => {
    c.on('error', () => {});
    if (hang) { held.add(c); c.on('close', () => held.delete(c)); return; }
    const up = net.connect(Number(target.port || 5432), target.hostname);
    up.on('error', () => c.destroy());
    c.on('close', () => up.destroy());
    up.on('close', () => c.destroy());
    c.pipe(up); up.pipe(c);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const front = { port: (server.address() as net.AddressInfo).port, release: () => { hang = false; },
    close: () => { for (const s of held) s.destroy(); server.close(); } };
  fronts.push(front);
  return front;
}
/** A pool reached through a hanging front: its connect hangs and times out after 3 s (past the deadline, so a queued
 *  statement expires before the connect error could reject it), then it tries again. */
function poolBehind(port: number, app: string, max = 1) {
  const raw = postgres(url, { ...opts, host: '127.0.0.1', port, max, connect_timeout: 3, connection: { application_name: app } as any });
  ends.push(raw);
  return raw;
}
const appOf = async (sql: any): Promise<string> => (await inRequest(async () => sql`SELECT current_setting('application_name') AS app`))[0].app;
/** Request statements every 100 ms until one answers from `app`; the ms it took, or null after `withinMs`. A pool
 *  whose connects failed waits out postgres.js's reconnect backoff first ((0.5-1) x min(3^failures / 100, 20) s), so the
 *  bound is that cap and not the 0.4 s it takes when only one connect failed. */
const RECOVERY_BOUND_MS = 25_000;
async function untilAnsweredBy(sql: any, app: string, withinMs: number): Promise<number | null> {
  const t0 = Date.now();
  while (Date.now() - t0 < withinMs) {
    try { if (await appOf(sql) === app) return Date.now() - t0; } catch { /* refused or expired: still stalled */ }
    await Bun.sleep(100);
  }
  return null;
}

beforeAll(async () => {
  try { await admin.unsafe(`CREATE TABLE IF NOT EXISTS ${T} (id int)`); await admin.unsafe(`TRUNCATE ${T}`); } catch { /* no DB: dbTest skips */ }
});
afterAll(async () => {
  try { await admin.unsafe(`DROP TABLE IF EXISTS ${T}`); } catch { /* no DB */ }
  for (const f of fronts) f.close();
  for (const c of ends) await c.end({ timeout: 2 });
});

dbTest('during a stall a new request statement answers through a fresh connection, inside the deadline, written once', async () => {
  const sql = stallingPool(() => true);
  const slow = sql`SELECT pg_sleep(3) AS slow, pg_backend_pid() AS pid`.then((r: any) => r[0].pid);
  await Bun.sleep(20);
  // Queued for the pool's one connection, never sent: fails at the deadline, and its INSERT never lands.
  const behind = inRequest(async () => sql.unsafe(`INSERT INTO ${T} VALUES (1)`)).catch((e) => e);
  await Bun.sleep(DEADLINE + 120);
  expect(await behind).toBeInstanceOf(PoolStalledError);

  // Answered inside the deadline (a SELECT: what is timed is getting a connection and an answer, not a commit's fsync
  // on a busy test disk), on a backend that is not the pool's.
  const t0 = Date.now();
  const [{ pid }] = await inRequest(async () => sql`SELECT pg_backend_pid() AS pid`);
  expect(Date.now() - t0).toBeLessThan(DEADLINE);
  await inRequest(async () => sql.unsafe(`INSERT INTO ${T} VALUES (2)`));

  // A transaction: whole, on one overflow connection.
  const pids = (await inRequest(() => sql.begin(async (tx: any) => {
    const [a] = await tx`SELECT pg_backend_pid() AS pid`;
    await tx.unsafe(`INSERT INTO ${T} VALUES (3)`);
    const [b] = await tx`SELECT pg_backend_pid() AS pid`;
    return [a.pid, b.pid];
  }))) as number[];
  expect(pids[0]).toBe(pids[1]);

  const poolPid = await slow;
  expect(pid).not.toBe(poolPid);
  expect(pids[0]).not.toBe(poolPid);
  // Once the pool has answered, request statements are back on it.
  const [{ pid: after }] = await inRequest(async () => sql`SELECT pg_backend_pid() AS pid`);
  expect(after).toBe(poolPid);
  const rows = await admin.unsafe(`SELECT id FROM ${T} ORDER BY id`);
  expect(rows.map((r: any) => r.id)).toEqual([2, 3]);
}, 20_000);

dbTest('with the overflow off the same stall fails the request 53300 at once, as before', async () => {
  const sql = stallingPool(() => false);
  const slow = sql`SELECT pg_sleep(2)`.then(() => 'slow');
  await Bun.sleep(20);
  const behind = inRequest(async () => sql`SELECT 1`).catch((e) => e);
  await Bun.sleep(DEADLINE + 120);
  expect(await behind).toBeInstanceOf(PoolStalledError);
  const t0 = Date.now();
  await expect(inRequest(async () => sql`SELECT 2`)).rejects.toBeInstanceOf(PoolStalledError);
  expect(Date.now() - t0).toBeLessThan(100);
  expect(await slow).toBe('slow');
}, 20_000);

dbTest('EXPIRE-ONLY STALL: a pool whose connect hangs answers nothing; requests go to the overflow until its own probe answers', async () => {
  const front = await hangingFront();
  const stats: AcquireCounters = { shed: 0, expired: 0, overflowed: 0, probes: 0 };
  const sql: any = withAcquireDeadline(poolBehind(front.port, 'stall-int-main'), DEADLINE, Date.now,
    { overflow: { enabled: () => true, client: () => overflow }, stats });
  // The pool's connection hangs on connect: the statement waits unsent and expires; nothing has answered since.
  const queued = await inRequest(async () => sql`SELECT 'queued'`).catch((e) => e);
  expect(queued).toBeInstanceOf(PoolStalledError);
  expect(stats.expired).toBe(1);
  // Users are served by the overflow (the deadline itself is the first test's), and written once.
  const t0 = Date.now();
  await inRequest(async () => sql.unsafe(`INSERT INTO ${T} VALUES (10)`));
  expect(await appOf(sql)).not.toBe('stall-int-main');
  // Still hung: no answer, so the routing goes on (a probe went out, nothing answered it).
  await Bun.sleep(DEADLINE + 50);
  expect(await appOf(sql)).not.toBe('stall-int-main');
  expect(stats.probes).toBeGreaterThanOrEqual(1);
  // The database is reachable again: the next probe's fresh connection answers, and requests are the pool's again.
  front.release();
  const tookMs = await untilAnsweredBy(sql, 'stall-int-main', RECOVERY_BOUND_MS);
  expect(tookMs).not.toBeNull();
  // At most one probe per deadline the whole time.
  const elapsed = Date.now() - t0;
  expect(stats.probes).toBeLessThanOrEqual(Math.ceil(elapsed / DEADLINE) + 1);
  const rows = await admin.unsafe(`SELECT id FROM ${T} WHERE id >= 10 ORDER BY id`);
  expect(rows.map((r: any) => r.id)).toEqual([10]);
}, 45_000);

dbTest('OVERFLOW ALSO STALLS: refused 53300 fast while its connect hangs, served again once it comes up (it probes itself)', async () => {
  const mainFront = await hangingFront();
  const overFront = await hangingFront();
  const overStats: AcquireCounters = { shed: 0, expired: 0, overflowed: 0, probes: 0 };
  const hungOverflow = withAcquireDeadline(poolBehind(overFront.port, 'stall-int-over', 2), DEADLINE, Date.now, { probe: true, stats: overStats });
  const sql: any = withAcquireDeadline(poolBehind(mainFront.port, 'stall-int-main2'), DEADLINE, Date.now,
    { overflow: { enabled: () => true, client: () => hungOverflow } });
  expect(await inRequest(async () => sql`SELECT 'queued'`).catch((e) => e)).toBeInstanceOf(PoolStalledError);
  // Routed to the overflow, whose connect hangs too: expires at its deadline.
  expect(await inRequest(async () => sql`SELECT 'on overflow'`).catch((e) => e)).toBeInstanceOf(PoolStalledError);
  expect(overStats.expired).toBe(1);
  // Now the overflow is stalled as well: refused at once, never sent.
  const t0 = Date.now();
  expect(await inRequest(async () => sql`SELECT 'refused'`).catch((e) => e)).toBeInstanceOf(PoolStalledError);
  expect(Date.now() - t0).toBeLessThan(100);
  expect(overStats.shed).toBeGreaterThanOrEqual(1);
  expect(overStats.probes).toBeGreaterThanOrEqual(1);
  // The overflow's database comes back (the pool's does not): its probe answers and requests are served there.
  overFront.release();
  expect(await untilAnsweredBy(sql, 'stall-int-over', RECOVERY_BOUND_MS)).not.toBeNull();
}, 45_000);

dbTest('the room reading: max_connections, the reserved slots, the backends in use and the overflow\'s own, from a real server', async () => {
  const named = postgres(url, { ...opts, max: 1, connection: { application_name: 'stall-int-room' } as any });
  ends.push(named);
  await named`SELECT 1`;
  const room = roomFromRow((await admin.unsafe(roomSql('stall-int-room')))[0]);
  expect(room).not.toBeNull();
  expect(room!.max).toBeGreaterThan(0);
  expect(room!.reserved).toBeGreaterThanOrEqual(0);
  expect(room!.used).toBeGreaterThanOrEqual(2); // this connection and the named one at least
  expect(room!.ours).toBe(1);
  expect(freeConnections(room!)).toBeLessThan(room!.max);
});

dbTest('drizzle over an overflowed pool keeps transparent jsonb/timestamp codecs (no double-encoding)', async () => {
  const primaryRaw = postgres(url, { max: 1, ...opts });
  const overRaw = postgres(url, { max: 2, ...opts });
  ends.push(primaryRaw, overRaw);
  const over = withAcquireDeadline(overRaw, 300, Date.now, { probe: true });
  const wrapped: any = withAcquireDeadline(primaryRaw, 300, Date.now, { overflow: { enabled: () => true, client: () => over } });
  const db = drizzle(wrapped);

  // Hold the primary pool's single connection in a transaction so the next request statement expires and trips stall.
  const hold = primaryRaw.begin(async (tx) => {
    const [{ pid }] = await tx`SELECT pg_sleep(2), pg_backend_pid() AS pid`;
    return pid as number;
  });
  await Bun.sleep(50);
  const tripped = await inRequest(() => wrapped.unsafe('SELECT 1')).catch((e: unknown) => e);
  expect(tripped).toBeInstanceOf(PoolStalledError);

  let overflowPid = 0;
  await inRequest(async () => {
    const [who] = await db.execute(dsql`SELECT pg_backend_pid() AS pid`) as any[];
    overflowPid = who.pid;

    // 1. JSONB object payload (host_commands.payload) must remain an object, not a double-encoded JSONB string.
    const payload = JSON.stringify({ volumeId: 'vol_1', subPath: '/app' });
    const [r1] = await db.execute(dsql`SELECT jsonb_typeof(${payload}::jsonb) AS t, ${payload}::jsonb AS v`) as any[];
    expect(r1.t).toBe('object');
    expect(r1.v).toEqual({ volumeId: 'vol_1', subPath: '/app' });

    // 2. JSONB array recordset (cellStates ingestCellStates) must remain an array.
    const rows = JSON.stringify([{ id: 'sbx_1', ok: true, error: null, state: null }]);
    const r2 = await db.execute(dsql`
      SELECT * FROM jsonb_to_recordset(${rows}::jsonb) AS r(id text, ok boolean, error text, state jsonb)
    `) as any[];
    expect(r2).toEqual([{ id: 'sbx_1', ok: true, error: null, state: null }]);

    // 3. JSONB || merge + jsonb_set (hosts heartbeat + commands/complete recentMaterializations) must stay an object.
    const changed = JSON.stringify({ cpu_used_pct: 12 });
    const [r3] = await db.execute(dsql`
      WITH m AS (SELECT COALESCE('{"a":1}'::jsonb, '{}'::jsonb) || ${changed}::jsonb AS metadata)
      SELECT jsonb_typeof(metadata) AS t,
             jsonb_set(COALESCE(metadata, '{}'::jsonb), '{recentMaterializations}', '{"tpl_1": 123}'::jsonb, true) AS updated
        FROM m
    `) as any[];
    expect(r3.t).toBe('object');
    expect(r3.updated).toEqual({ a: 1, cpu_used_pct: 12, recentMaterializations: { tpl_1: 123 } });

    // 4. Timestamp parser stays transparent (string, not Date) as Drizzle expects.
    const [r4] = await db.execute(dsql`SELECT now() AS ts`) as any[];
    expect(typeof r4.ts).toBe('string');

// 5. tx.array still goes out as a list: the primary pool has connected, and knows the array types by now.
    const r5 = await wrapped.begin(async (tx: any) => {
      const [r] = await tx`SELECT pg_backend_pid() AS pid, pg_typeof(${tx.array(['a', 'b'])})::text AS t, 'b' = ANY(${tx.array(['a', 'b'])}) AS found`;
      return r;
    });
    expect(await hold).not.toBe(r5.pid);
    expect(r5).toMatchObject({ t: 'text[]', found: true });
  });

  const primaryPid = await hold;
  expect(overflowPid).not.toBe(primaryPid);
}, 20_000);
