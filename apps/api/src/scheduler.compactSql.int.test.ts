// placement.compact_reservation_sql on a real connection: a reservation on a
// connection that has not run it yet is one round trip, not three.
//
// The pick statement was 18-19 KB of text, past the 16,384 characters under which
// the driver (patches/postgres) remembers a statement's described parameter types
// for every connection of its pool. So on each connection that had not prepared
// it, the pick went out as Parse + Describe alone, waited a round trip for its
// types, executed (taking the host row lock), and apply and COMMIT went out once
// its reply was back: three round trips, the last one and a half of them with the
// host row locked. Request connections live 42-70 s on prod, so a burst after a
// quiet minute meets it cold on most of them. Here the database is reached
// through a proxy that holds every chunk 50 ms each way (RTT 100 ms), so round
// trips are what the clock counts.
import { afterAll, afterEach, beforeAll, describe, expect } from 'bun:test';
import net from 'node:net';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { __setConfigValueForTest } from './config';
import { reserveHost } from './scheduler';
import { db, url } from './db/client';
import { withPreparedStatements } from './db/prepare';

const FLAG = 'placement.compact_reservation_sql';
const ONE_WAY_MS = 50;
const RTT = 2 * ONE_WAY_MS;
const POOL = `cmp-${process.pid}`;
const POLICY_V = 4_000_000 + (process.pid % 100_000) * 10;
const BOX = { cpu: 1, ramMb: 512, diskGb: 1 };
const REQ = { ...BOX, minSecretPolicyV: POLICY_V, pool: POOL, poolFallback: 'none' as const };

let pg: ReturnType<typeof postgres> | null = null;
let HOST = '';
let proxy: net.Server | null = null;
let proxyPort = 0;

/** A TCP proxy to the test database that holds every chunk ONE_WAY_MS in each direction, in order. */
function startProxy(): Promise<number> {
  const target = new URL(url);
  const upstreamPort = Number(target.port || 5432);
  const upstreamHost = target.hostname;
  proxy = net.createServer((client) => {
    const up = net.connect(upstreamPort, upstreamHost);
    const pipe = (from: net.Socket, to: net.Socket) => {
      from.on('data', (chunk) => { setTimeout(() => { if (!to.destroyed) to.write(chunk); }, ONE_WAY_MS); });
      from.on('end', () => setTimeout(() => to.end(), ONE_WAY_MS));
      from.on('error', () => to.destroy());
      from.on('close', () => setTimeout(() => to.destroy(), ONE_WAY_MS + 1));
    };
    pipe(client, up);
    pipe(up, client);
  });
  return new Promise((res) => proxy!.listen(0, '127.0.0.1', () => res((proxy!.address() as net.AddressInfo).port)));
}

/**
 * A one-connection pool through the proxy whose connection closes after 0.4 s idle,
 * with prepared statements as the request pool has them (db/client.ts, db/prepare.ts).
 */
function slowPool() {
  const u = new URL(url);
  u.hostname = '127.0.0.1';
  u.port = String(proxyPort);
  const client = withPreparedStatements(postgres(u.toString(), { max: 1, idle_timeout: 0.4, prepare: true, onnotice: () => {} }), true);
  return { client, db: drizzle(client) };
}

const allocatedCpu = async () => Number((await pg!`SELECT cpu_allocated FROM hosts WHERE id = ${HOST}`)[0].cpu_allocated);
const resetAlloc = async () => {
  await pg!`DELETE FROM host_recent_reservations WHERE host_id = ${HOST}`;
  await pg!`UPDATE hosts SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, last_heartbeat = now() WHERE id = ${HOST}`;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(3);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  const md = { cpu_used_pct: 5, load1: 1, diskUsage: { fsTotalBytes: 6_000_000_000_000, fsAvailBytes: 5_000_000_000_000 } };
  await pg`UPDATE hosts
              SET state = 'ready', pool = ${POOL},
                  cpu_total = 64, cpu_allocated = 0, ram_total_mb = 65536, ram_allocated_mb = 0,
                  disk_total_gb = 2000, disk_allocated_gb = 0, gpu_total = 0, gpu_allocated = 0,
                  proxy_reachable = true, secret_policy_v = ${POLICY_V},
                  family = '', last_heartbeat = now(), metadata = ${pg.json(md)}::jsonb
            WHERE id = ${HOST}`;
  proxyPort = await startProxy();
});
afterEach(() => __setConfigValueForTest(FLAG, undefined));
afterAll(async () => {
  proxy?.close();
  if (!pg) return;
  await pg`DELETE FROM host_recent_reservations WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await pg.end();
});

/**
 * The second reservation of a pool, on a NEW connection: the first ran on a
 * connection that has since closed (idle 0.4 s), so whatever the pool remembers
 * about the statements it remembers, and the new connection has prepared nothing.
 * Answers the round trips (RTTs) that reservation took.
 */
async function coldConnectionReservation(): Promise<number> {
  const { client, db: slow } = slowPool();
  try {
    expect((await reserveHost(REQ, slow))?.id).toBe(HOST);
    await new Promise((r) => setTimeout(r, 900));                 // the connection closes
    await client`select 1`;                                        // a new one opens (its startup is not timed)
    const t0 = performance.now();
    expect((await reserveHost(REQ, slow))?.id).toBe(HOST);
    return (performance.now() - t0) / RTT;
  } finally {
    await client.end({ timeout: 1 });
  }
}

describe('a reservation on a connection that has not run it', () => {
  dbTest('flag on: one round trip, BEGIN through COMMIT', async () => {
    await resetAlloc();
    __setConfigValueForTest(FLAG, true);
    const rtts = await coldConnectionReservation();
    // One round trip and the server's few milliseconds; a cold pick costs at least three.
    expect(rtts).toBeLessThan(1.8);
    expect(await allocatedCpu()).toBe(2 * BOX.cpu);
  }, 30_000);

  dbTest('flag off (today): the 18 KB pick is described first, and apply and COMMIT wait for its reply', async () => {
    await resetAlloc();
    __setConfigValueForTest(FLAG, false);
    const rtts = await coldConnectionReservation();
    expect(rtts).toBeGreaterThan(2.5);
    expect(await allocatedCpu()).toBe(2 * BOX.cpu);
  }, 30_000);
});

describe('flag on, the locking is unchanged', () => {
  const within = <T,>(p: Promise<T>, ms: number) =>
    Promise.race([p.then((v) => ({ v }), (e) => ({ e })), new Promise<'blocked'>((res) => setTimeout(() => res('blocked'), ms))]);

  /** A create's open spawn transaction: its sandbox row references the host (FOR KEY SHARE on it until it ends). */
  async function openCreate() {
    const c = postgres(url, { max: 1, onnotice: () => {} });
    const reserved = c.reserve ? await c.reserve() : null;
    const q = reserved ?? c;
    await q`BEGIN`;
    await q`INSERT INTO host_commands (id, host_id, op, payload, status, attempts, max_attempts)
            VALUES (${'cmd_cmp_' + Math.random().toString(36).slice(2)}, ${HOST}, 'template.build_from_image', '{}'::jsonb, 'pending', 0, 1)`;
    return { end: async () => { await q`ROLLBACK`.catch(() => {}); reserved?.release(); await c.end({ timeout: 1 }); } };
  }

  dbTest('with a create open on the host, three overlapping reservations all succeed (no deadlock)', async () => {
    await resetAlloc();
    __setConfigValueForTest(FLAG, true);
    const open = await openCreate();
    let release!: () => void;
    const held = new Promise<void>((res) => { release = res; });
    let reserved!: () => void;
    const first = new Promise<void>((res) => { reserved = res; });
    const r1 = db.transaction(async (tx: any) => { const r = await reserveHost(REQ, tx); reserved(); await held; return r; });
    const rest: Promise<unknown>[] = [];
    try {
      expect(await within(first, 3_000)).not.toBe('blocked');
      rest.push(reserveHost(REQ));
      await new Promise((res) => setTimeout(res, 100));
      rest.push(reserveHost(REQ));
      await new Promise((res) => setTimeout(res, 100));
      release();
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

  dbTest('a burst of 12 reservations on one host: none fails, every one counts', async () => {
    await resetAlloc();
    __setConfigValueForTest(FLAG, true);
    const results = await Promise.allSettled(Array.from({ length: 12 }, async () => {
      const r = await reserveHost(REQ);
      if (!r) throw new Error('no capacity');
      return r.id;
    }));
    const failed = results.filter((x) => x.status === 'rejected') as PromiseRejectedResult[];
    expect(failed.map((f) => String(f.reason?.code ?? f.reason))).toEqual([]);
    expect(await allocatedCpu()).toBe(12 * BOX.cpu);
    const [{ n }] = await pg!`SELECT count(*)::int AS n FROM host_recent_reservations WHERE host_id = ${HOST}`;
    expect(n).toBe(12);
    await pg!`DELETE FROM host_commands WHERE host_id = ${HOST} AND id LIKE 'cmd_cmp_%'`;
  }, 30_000);
});
