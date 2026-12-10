// placement.reserve_before_spawn_tx: WHERE the capacity reservation runs decides
// how long the host row stays locked.
//
// schedule() reserves with one transaction, SELECT .. FOR NO KEY UPDATE, then UPDATE hosts (scheduler.ts Reservation).
// Inside the create transaction that row lock lasts until COMMIT, so every
// create placed on the same host waits for the one ahead of it to finish its
// writes and commit. Prod 2026-10-28 ([create-timing], 30 min): schedule p50
// 519 ms / p90 3.7 s on the one-host fast pool, where a whole CI burst lands on
// one row; 74-114 ms p50 on the general hosts.
//
// reserveHost() run BEFORE the transaction is the same statement on its own,
// so its lock ends when it returns, and placeReserved() draws only the vsock cid
// inside the transaction. These cases use the REAL pool, the REAL statements and
// a real held transaction (pg_sleep standing in for the create's writes + commit).

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost, makeHostCommand, makeOrg, makeTemplate, cleanupOrg } from './test/factories';
import { schedule, reserveHost, placeReserved, releaseCapacity, reconcileHostCapacity, reserveHostStatements, cpuAllocRatio } from './scheduler';
import { inOrder } from './db/pipeline';
import { db } from './db/client';

let pg: ReturnType<typeof postgres> | null = null;
let HOST = '';
const POOL = `rsv-${process.pid}`;
const POLICY_V = 3_000_000 + (process.pid % 100_000) * 10;
const BOX = { cpu: 1, ramMb: 512, diskGb: 1 };
const REQ = { ...BOX, minSecretPolicyV: POLICY_V, pool: POOL, poolFallback: 'none' as const };
const N = 6;
const HOLD_MS = 200;

const allocatedCpu = async () =>
  Number((await pg!`SELECT cpu_allocated FROM hosts WHERE id = ${HOST}`)[0].cpu_allocated);
const resetAlloc = async () => {
  await pg!`DELETE FROM host_recent_reservations WHERE host_id = ${HOST}`;
  await pg!`UPDATE hosts SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, last_heartbeat = now() WHERE id = ${HOST}`;
};
const hold = (tx: any) => tx.execute(sql`select pg_sleep(${HOLD_MS / 1000})`);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  const md = { cpu_used_pct: 5, load1: 1, diskUsage: { fsTotalBytes: 6_000_000_000_000, fsAvailBytes: 5_000_000_000_000 } };
  await pg!`UPDATE hosts
              SET state = 'ready', pool = ${POOL},
                  cpu_total = 64, cpu_allocated = 0, ram_total_mb = 65536, ram_allocated_mb = 0,
                  disk_total_gb = 2000, disk_allocated_gb = 0, gpu_total = 0, gpu_allocated = 0,
                  proxy_reachable = true, secret_policy_v = ${POLICY_V},
                  family = '', last_heartbeat = now(), metadata = ${pg.json(md)}::jsonb
            WHERE id = ${HOST}`;
});
afterAll(async () => {
  if (!pg) return;
  await pg!`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await pg.end();
});

describe('where the create reserves host capacity', () => {
  dbTest('inside the transaction, same-host creates wait for each other on the host row', async () => {
    await resetAlloc();
    const t0 = performance.now();
    const placed = await Promise.all(Array.from({ length: N }, () =>
      db.transaction(async (tx: any) => { const p = await schedule(REQ, tx); await hold(tx); return p; })));
    const ms = performance.now() - t0;
    expect(placed.every((p) => p?.hostId === HOST)).toBe(true);
    // Each holds the row until its COMMIT: the six run one after another.
    expect(ms).toBeGreaterThanOrEqual((N - 1) * HOLD_MS);
    expect(await allocatedCpu()).toBe(N * BOX.cpu);
  }, 20_000);

  dbTest('reserved before the transaction, they do not, and every reservation still counts', async () => {
    await resetAlloc();
    const t0 = performance.now();
    const placed = await Promise.all(Array.from({ length: N }, async () => {
      const r = await reserveHost(REQ);
      return db.transaction(async (tx: any) => { const p = r ? await placeReserved(r, tx) : null; await hold(tx); return p; });
    }));
    const ms = performance.now() - t0;
    expect(placed.every((p) => p?.hostId === HOST && Number.isInteger(p.vsockCid))).toBe(true);
    // The six holds overlap; serialized they would take >= 1,000 ms.
    expect(ms).toBeLessThan((N / 2) * HOLD_MS);
    expect(await allocatedCpu()).toBe(N * BOX.cpu);
  }, 20_000);

  // A create's spawn transaction inserts its sandbox and host command, both foreign keys
  // to hosts, so it holds FOR KEY SHARE on the placed host's row until it commits. The
  // reservation used to lock that row FOR UPDATE, which conflicts with KEY SHARE: on a
  // host with creates in flight every reservation waited for every open spawn
  // transaction there (prod c100 burst 2026-12-10: reservation p95 693 ms), and each
  // spawn INSERT waited for the reservation ahead of it.
  const openCreate = async () => {
    const c = await pg!.reserve();
    await c`BEGIN`;
    await makeHostCommand(c as any, { hostId: HOST });
    return { end: async () => { await c`ROLLBACK`.catch(() => {}); c.release(); } };
  };
  const within = <T,>(p: Promise<T>, ms: number) =>
    Promise.race([p.then((v) => ({ v }), (e) => ({ e })), new Promise<'blocked'>((res) => setTimeout(() => res('blocked'), ms))]);

  dbTest('an open create holding a row that references the host does not hold up the next reservation', async () => {
    await resetAlloc();
    const open = await openCreate();
    let r: Promise<unknown> | undefined;
    try {
      r = reserveHost(REQ);
      const got = await within(r, 1_500);
      expect(got).not.toBe('blocked');
      expect((got as any).v?.id).toBe(HOST);
    } finally {
      await open.end();
      await r?.catch(() => {});   // a reservation that did block finishes once the create ends
    }
    expect(await allocatedCpu()).toBe(BOX.cpu);
  }, 20_000);

  // The one-statement form with FOR NO KEY UPDATE (WITH cand AS (.. FOR NO KEY UPDATE)
  // UPDATE .. WHERE id = (SELECT id FROM cand)) deadlocks here, every time: with the
  // create open, the second reservation's UPDATE scans the version its snapshot saw,
  // whose lock word still names the open create, and takes the tuple lock against the
  // third, which is following the update chain. Two statements, each with its own
  // snapshot, never do.
  dbTest('with a create open on the host, three overlapping reservations all succeed (no deadlock)', async () => {
    await resetAlloc();
    const open = await openCreate();
    let release!: () => void;
    const held = new Promise<void>((res) => { release = res; });
    let reserved!: () => void;
    const first = new Promise<void>((res) => { reserved = res; });
    // R1 reserves inside a transaction it keeps open (the in-transaction path).
    const r1 = db.transaction(async (tx: any) => { const r = await reserveHost(REQ, tx); reserved(); await held; return r; });
    const rest: Promise<unknown>[] = [];
    try {
      expect(await within(first, 3_000)).not.toBe('blocked');
      // R2 and R3: autocommit reservations (reserve_before_spawn_tx) arriving while R1 is open.
      rest.push(reserveHost(REQ));
      await new Promise((res) => setTimeout(res, 100));
      rest.push(reserveHost(REQ));
      await new Promise((res) => setTimeout(res, 100));
      release();
      // All three finish while the create is still open: nothing waits for it.
      const got = await within(Promise.all([r1, ...rest]), 3_000);
      expect(got).not.toBe('blocked');
      expect((got as any).e).toBeUndefined();
      expect(((got as any).v as any[]).map((x) => x?.id)).toEqual([HOST, HOST, HOST]);
    } finally {
      release();
      await open.end();
      await Promise.allSettled([r1, ...rest]);
    }
    expect(await allocatedCpu()).toBe(3 * BOX.cpu);
  }, 20_000);

  dbTest('a burst of creates on one host, each reserving then holding its host-command row open: none fails, every reservation counts', async () => {
    await resetAlloc();
    const n = 12;
    const results = await Promise.allSettled(Array.from({ length: n }, async () => {
      const r = await reserveHost(REQ);
      if (!r) throw new Error('no capacity');
      await db.transaction(async (tx: any) => {
        await tx.execute(sql`INSERT INTO host_commands (id, host_id, op, payload, status, attempts, max_attempts)
                             VALUES (${'cmd_rsv_' + Math.random().toString(36).slice(2)}, ${r.id}, 'template.build_from_image', '{}'::jsonb, 'done', 0, 1)`);
        await hold(tx);
      });
      return r.id;
    }));
    const failed = results.filter((x) => x.status === 'rejected') as PromiseRejectedResult[];
    expect(failed.map((f) => String(f.reason?.code ?? f.reason))).toEqual([]);
    expect(await allocatedCpu()).toBe(n * BOX.cpu);
    await pg!`DELETE FROM host_commands WHERE host_id = ${HOST} AND id LIKE 'cmd_rsv_%'`;
  }, 30_000);

  dbTest('the reservation still excludes a concurrent reservation of the same row', async () => {
    await resetAlloc();
    const held = await pg!.reserve();
    let r: Promise<unknown> | undefined;
    try {
      await held`BEGIN`;
      await held`SELECT id FROM hosts WHERE id = ${HOST} FOR NO KEY UPDATE`;
      r = reserveHost(REQ);
      expect(await within(r, 500)).toBe('blocked');
    } finally {
      await held`ROLLBACK`.catch(() => {});
      held.release();
    }
    // It proceeds once the row is free, and counts once.
    expect(((await r) as any)?.id).toBe(HOST);
    expect(await allocatedCpu()).toBe(BOX.cpu);
  }, 20_000);

  // `pick` must hold the chosen row until its transaction ends: that is what keeps
  // two reservations of one host apart (the UPDATE alone would also wait, but only
  // for the row it already chose).
  dbTest('the reservation\'s pick holds the host row until its transaction ends', async () => {
    await resetAlloc();
    let release!: () => void;
    const held = new Promise<void>((res) => { release = res; });
    let picked!: () => void;
    const didPick = new Promise<void>((res) => { picked = res; });
    const t = db.transaction(async (tx: any) => {
      await Promise.all(inOrder(tx, [reserveHostStatements(REQ)[0]!.reservation.pick]));
      picked(); await held;
    });
    try {
      await didPick;
      const probe = await pg!.reserve();
      try {
        await probe`BEGIN`;
        const got = await probe`SELECT id FROM hosts WHERE id = ${HOST} FOR NO KEY UPDATE NOWAIT`.then(() => 'locked-by-nobody', (e: any) => e.code);
        expect(got).toBe('55P03');   // lock_not_available
      } finally { await probe`ROLLBACK`.catch(() => {}); probe.release(); }
    } finally { release(); await t; }
  }, 20_000);

  // A reservation is in *_allocated before its create commits the sandbox row; the
  // capacity recompute counts only live sandboxes. Within RESERVATION_GRACE_S of the
  // host's last reservation it must not drop the one in flight.
  dbTest('an in-flight reservation survives a capacity recompute; after the grace a leaked one is reclaimed', async () => {
    await resetAlloc();
    const r = await reserveHost(REQ);
    expect(r?.id).toBe(HOST);
    expect(await allocatedCpu()).toBe(BOX.cpu);
    await reconcileHostCapacity();
    expect(await allocatedCpu()).toBe(BOX.cpu);          // kept: its create may still commit
    // Reserved longer ago than the grace and still no sandbox: its create died, it leaked.
    await pg!`UPDATE host_recent_reservations SET at = now() - interval '20 seconds' WHERE host_id = ${HOST}`;
    await reconcileHostCapacity();
    expect(await allocatedCpu()).toBe(0);
  }, 20_000);

  // The recompute exists to reclaim leaks at once (a create that found no room runs
  // it and retries): on a host with reservations in flight it keeps exactly those.
  dbTest('a leak on a busy host is reclaimed down to what is in flight', async () => {
    await resetAlloc();
    expect((await reserveHost(REQ))?.id).toBe(HOST);
    await pg!`UPDATE hosts SET cpu_allocated = 50 WHERE id = ${HOST}`;   // 49 leaked beside the one in flight
    await reconcileHostCapacity();
    expect(await allocatedCpu()).toBe(BOX.cpu);
  }, 20_000);

  // The burst that over-placed: creates reserve (autocommit), then commit their
  // sandbox; when one finds no room, reserveHost recomputes and retries. Without the
  // grace that recompute dropped the reservations still in flight and the retries
  // filled their room again: 100 placed into 75 slots on PG16.
  dbTest('a burst into a full host never places more sandboxes than it has room for', async () => {
    await resetAlloc();
    const slots = 8;
    const cpuTotal = Math.ceil(slots / cpuAllocRatio());
    const room = Math.floor(cpuTotal * cpuAllocRatio());
    const org = await makeOrg(pg!);
    const tpl = await makeTemplate(pg!);
    await pg!`UPDATE hosts SET cpu_total = ${cpuTotal} WHERE id = ${HOST}`;
    try {
      const n = room * 3;
      const results = await Promise.allSettled(Array.from({ length: n }, async () => {
        const r = await reserveHost(REQ);
        if (!r) return null;
        // Between its reservation and its commit a create holds no connection here
        // (its gates, template and policy reads run elsewhere): the reservation is
        // in flight, counted in *_allocated and absent from the live sum.
        await new Promise((res) => setTimeout(res, 150));
        await db.execute(sql`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at, runtime)
                             VALUES (${'sbx_rsv_' + Math.random().toString(36).slice(2)}, ${org}, ${tpl}, ${r.id}, 'provisioning', ${BOX.cpu}, ${BOX.ramMb}, ${BOX.diskGb}, now(), 'microvm')`);
        return r.id;
      }));
      const placed = results.filter((x) => x.status === 'fulfilled' && x.value).length;
      const [{ live }] = await pg!`SELECT count(*)::int AS live FROM sandboxes WHERE host_id = ${HOST} AND org_id = ${org}`;
      expect(live).toBe(placed);
      expect(placed).toBeLessThanOrEqual(room);
      expect(placed).toBeGreaterThan(0);
    } finally {
      await pg!`DELETE FROM sandboxes WHERE org_id = ${org}`.catch(() => {});
      await pg!`UPDATE hosts SET cpu_total = 64 WHERE id = ${HOST}`;
      await pg!`DELETE FROM templates WHERE id = ${tpl}`.catch(() => {});
      await cleanupOrg(pg!, org).catch(() => {});
      await resetAlloc();
    }
  }, 60_000);

  dbTest('a reservation the create does not commit is returned exactly', async () => {
    await resetAlloc();
    const r = await reserveHost(REQ);
    expect(r?.id).toBe(HOST);
    expect(await allocatedCpu()).toBe(BOX.cpu);
    await releaseCapacity(r!.id, BOX.cpu, BOX.ramMb, BOX.diskGb, 0);
    expect(await allocatedCpu()).toBe(0);
  });
});
