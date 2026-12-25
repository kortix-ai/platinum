// The stall overflow on a real Postgres (db/acquireDeadline.ts, db.stall_overflow): a one-connection pool held by a
// slow statement, the shape of prod's stalls (EU 2026-12-25 10:50:03: the request pool's SELECT 1 took 5,556 ms
// while a fresh client answered in 131 ms). A request statement queued behind it expires and is never sent; the
// next one goes to a fresh connection and answers inside the deadline; nothing is written twice.
import { afterAll, beforeAll, expect } from 'bun:test';
import postgres from 'postgres';
import { dbTest } from '../test/integration';
import { url } from './client';
import { requestScope } from './backgroundStatements';
import { PoolStalledError, withAcquireDeadline } from './acquireDeadline';

const DEADLINE = 300;
const opts = { connect_timeout: 5, idle_timeout: 5, onnotice: () => {} };
const admin = postgres(url, { max: 1, ...opts });
const overflowRaw = postgres(url, { max: 2, ...opts });
const overflow: any = withAcquireDeadline(overflowRaw, DEADLINE);
const T = 'stall_overflow_probe_int';
const inRequest = <T>(fn: () => Promise<T>): Promise<T> => requestScope.run(true, fn);
const ends: Array<{ end: (o: { timeout: number }) => Promise<void> }> = [admin, overflowRaw];
/** A FRESH one-connection pool: statements sent while its connection opens wait unsent, the queue a stall builds. */
function stallingPool(overflowOn: () => boolean) {
  const raw = postgres(url, { max: 1, ...opts });
  ends.push(raw);
  return withAcquireDeadline(raw, DEADLINE, Date.now, { client: () => (overflowOn() ? overflow : null) }) as any;
}

beforeAll(async () => {
  try { await admin.unsafe(`CREATE TABLE IF NOT EXISTS ${T} (id int)`); await admin.unsafe(`TRUNCATE ${T}`); } catch { /* no DB: dbTest skips */ }
});
afterAll(async () => {
  try { await admin.unsafe(`DROP TABLE IF EXISTS ${T}`); } catch { /* no DB */ }
  for (const c of ends) await c.end({ timeout: 2 });
});

dbTest('during a stall a new request statement answers through a fresh connection, inside the deadline, written once', async () => {
  const sql = stallingPool(() => true);
  const slow = sql`SELECT pg_sleep(1.5) AS slow, pg_backend_pid() AS pid`.then((r: any) => r[0].pid);
  await Bun.sleep(20);
  // Queued for the pool's one connection, never sent: fails at the deadline, and its INSERT never lands.
  const behind = inRequest(async () => sql.unsafe(`INSERT INTO ${T} VALUES (1)`)).catch((e) => e);
  await Bun.sleep(DEADLINE + 120);
  expect(await behind).toBeInstanceOf(PoolStalledError);

  const t0 = Date.now();
  await inRequest(async () => sql.unsafe(`INSERT INTO ${T} VALUES (2)`));
  const [{ pid }] = await inRequest(async () => sql`SELECT pg_backend_pid() AS pid`);
  expect(Date.now() - t0).toBeLessThan(DEADLINE);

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
  const slow = sql`SELECT pg_sleep(1.0)`.then(() => 'slow');
  await Bun.sleep(20);
  const behind = inRequest(async () => sql`SELECT 1`).catch((e) => e);
  await Bun.sleep(DEADLINE + 120);
  expect(await behind).toBeInstanceOf(PoolStalledError);
  const t0 = Date.now();
  await expect(inRequest(async () => sql`SELECT 2`)).rejects.toBeInstanceOf(PoolStalledError);
  expect(Date.now() - t0).toBeLessThan(100);
  expect(await slow).toBe('slow');
}, 20_000);
