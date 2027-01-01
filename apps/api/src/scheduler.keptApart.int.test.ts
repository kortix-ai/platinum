// A create kept apart from others (scheduler.ts KEPT APART) that loses the host it was put on: what places it then, what
// it leaves locked, and what the next one sees of it. The real statements, on a real Postgres.
// apps/apart.int.test.ts deploys an app whose VMs are kept apart.
import { afterAll, afterEach, expect } from 'bun:test';
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { makeHost } from './test/factories';
import { dbTest, intPg } from './test/integration';
import { newBurstSpread, reserveHost, settleBurstSpread, uncommittedSpawns, type BurstSpread } from './scheduler';

const pg = intPg(4);
// No other host in the database carries it, so only this file's are candidates.
const FLEET = 6_000_000 + (process.pid % 1_000_000);
const POOL = `apart-${process.pid}`, IMAGE = `apart__${process.pid}`;
const REQ = { cpu: 1, ramMb: 1024, diskGb: 5, minSecretPolicyV: FLEET, preferTemplateDir: IMAGE };
afterEach(async () => { await pg`DELETE FROM hosts WHERE secret_policy_v = ${FLEET}`; });
afterAll(() => pg.end());

/** A host with room. The one with the `image` is where any create goes that is kept apart from none. */
async function host(name: string, o: { pool?: string; image?: boolean } = {}): Promise<string> {
  const id = await makeHost(pg, { id: `host_${name}_${process.pid}`, state: 'ready', region: 'fr-par' });
  const md = { cpu_used_pct: 5, load1: 1, templatePresence: { templates: o.image ? [{ name: IMAGE, hasRootfs: true }] : [] } };
  await pg`UPDATE hosts SET pool = ${o.pool ?? 'general'}, cpu_total = 64, ram_total_mb = 65536, disk_total_gb = 2000, proxy_reachable = true, secret_policy_v = ${FLEET}, metadata = ${pg.json(md)} WHERE id = ${id}`;
  return id;
}
/** One of a group that has a sandbox on each of `on`. */
const apart = (...on: string[]): BurstSpread => newBurstSpread({ group: 'an app', hosts: sql`SELECT unnest(${`{${on.join(',')}}`}::text[])` });
const drain = (ex: any, id: string) => ex`UPDATE hosts SET state = 'draining' WHERE id = ${id}`;
/** Which of these rows a transaction holds: another cannot have them. */
async function held(ids: string[]): Promise<boolean[]> {
  const free = (await pg`SELECT id FROM hosts WHERE id = ANY(${ids}) FOR NO KEY UPDATE SKIP LOCKED`).map((h) => h.id);
  return ids.map((id) => !free.includes(id));
}
/** Place one in a transaction of its own, and look at what it holds before that ends. `lost`: run once its first statement is answered. */
const place = (req: any, look: string[], lost = async () => {}) => db.transaction(async (tx: any) => {
  const execute = tx.execute.bind(tx);
  let first = true;
  tx.execute = async (q: any) => { const r = await execute(q); if (first) { first = false; await lost(); } return r; };
  const at = await reserveHost(req, tx);
  return { at: at && [at.id, at.pool], held: await held(look) };
});

dbTest('the host it was put on drains: another of its pool takes it, not the pool after that, and it holds no more than any other create', async () => {
  const [first, second, general] = [await host('a', { pool: POOL, image: true }), await host('b', { pool: POOL }), await host('c')];
  const all = [first, second, general];
  const req = { ...REQ, pool: POOL };
  /** `first` drains, and that is not committed before somebody waits for its row. */
  const whileWaited = async (r: any) => {
    await pg`UPDATE hosts SET state = 'ready' WHERE id = ${first}`;
    const other = await pg.reserve();
    try {
      await other`BEGIN`;
      await drain(other, first);
      const placed = place(r, all);
      while (!(await pg`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`).length) await Bun.sleep(5);
      await other`COMMIT`;
      return await placed;
    } finally { other.release(); }
  };
  const any = await whileWaited(req);
  expect(any).toEqual({ at: [second, POOL], held: [true, true, false] });
  const mine = apart(second);
  expect(await whileWaited({ ...req, burstSpread: mine })).toEqual(any);
  settleBurstSpread(mine, null);

  // Between the read that ranks the hosts and the reservation, where nothing has waited for it.
  await pg`UPDATE hosts SET state = 'ready' WHERE id = ${first}`;
  const next = apart(second);
  expect(await place({ ...req, burstSpread: next }, all, async () => { await drain(pg, first); })).toEqual({ at: [second, POOL], held: [false, true, false] });
  settleBurstSpread(next, null);

  // With no room left in the pool it goes on to the next, as any other.
  await drain(pg, second);
  const last = apart(second);
  expect((await place({ ...req, burstSpread: last }, all)).at).toEqual([general, 'general']);
  settleBurstSpread(last, null);
});

dbTest('the next one of the same moment stays clear of a host that one was placed on after it lost its own', async () => {
  const [lost, image, free] = [await host('a'), await host('b', { image: true }), await host('c')];
  // One of them runs on `image` and one on `free`, so the first is put on `lost`.
  const [one, two] = [apart(image, free), apart(image, free)];
  expect((await place({ ...REQ, burstSpread: one }, [], async () => { await drain(pg, lost); })).at).toEqual([image, 'general']);
  // Nothing of it is written yet that the second could read.
  expect(await reserveHost({ ...REQ, burstSpread: two })).toMatchObject({ id: free });
  // Settled like any other: seen by a read from before its commit, and by none that can see what was committed.
  const before = performance.now() - 1;
  settleBurstSpread(one, image);
  settleBurstSpread(two, null);
  expect([...uncommittedSpawns(before)]).toEqual([[image, 1]]);
  expect(uncommittedSpawns(performance.now() + 1).size).toBe(0);
});
