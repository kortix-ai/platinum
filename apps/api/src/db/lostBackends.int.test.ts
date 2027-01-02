// A backend whose client socket went away is ended at once, not 60 s later.
//
// PlanetScale's edge closes the client side of a connection and leaves the
// backend behind it open. A local Postgres sees the EOF and exits by itself, so
// these tests go through a proxy that does what the edge does: drop the client
// and keep the server side open.
import { afterAll, beforeAll, expect } from 'bun:test';
import net from 'node:net';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { dbTest, DB_READY } from '../test/integration';
import { makeClient, sql as requestPool, sqlControl, url } from './client';
import { endLostBackends, noteLostBackend } from './lostBackends';
import { seedWarm } from './warmOnOpen';

const tag = process.pid;
const TABLE = `lost_backend_probe_${tag}`;
let other: ReturnType<typeof postgres>;

function edge(upstreamPort: number, upstreamHost: string, cut?: (chunk: Buffer) => number | null, hold?: (chunk: Buffer) => number | null) {
  const clients = new Set<net.Socket>();
  const upstreams = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const up = net.connect(upstreamPort, upstreamHost);
    let held = false;
    clients.add(client);
    upstreams.add(up);
    client.on('data', (raw) => {
      const d = raw as Buffer;
      // `cut` keeps the first n bytes of a chunk and drops the client there: what
      // a connection lost partway through a pipelined batch delivers.
      const n = cut?.(d) ?? null;
      if (n !== null) { up.write(d.subarray(0, n)); client.destroy(); return; }
      // `hold` keeps the first n bytes and stops listening to the client, who stays
      // connected: replies still reach it and what it writes goes nowhere.
      const h = held ? 0 : hold?.(d) ?? null;
      if (h === null) { up.write(d); return; }
      held = true;
      up.write(d.subarray(0, h));
    });
    up.on('data', (d) => { if (!client.destroyed) client.write(d); });
    client.on('error', () => {});
    up.on('error', () => {});
    client.on('close', () => clients.delete(client)); // the server side stays open
    up.on('close', () => { upstreams.delete(up); client.destroy(); });
  });
  return {
    listen: () => new Promise<number>((res) => server.listen(0, '127.0.0.1', () => res((server.address() as net.AddressInfo).port))),
    drop: () => { for (const c of clients) c.destroy(); },
    close: () => { for (const u of upstreams) u.destroy(); server.close(); },
  };
}

function through(port: number) {
  const u = new URL(url);
  u.hostname = '127.0.0.1';
  u.port = String(port);
  return u.toString();
}

const backends = async (app: string) =>
  (await other`SELECT pid, state FROM pg_stat_activity WHERE application_name = ${app}`) as unknown as Array<{ pid: number; state: string }>;

async function until(check: () => Promise<boolean>, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

beforeAll(async () => {
  if (!DB_READY) return;
  other = postgres(url, { max: 1, onnotice() {} });
  await other.unsafe(`CREATE TABLE IF NOT EXISTS ${TABLE} (id int PRIMARY KEY, n int NOT NULL DEFAULT 0)`);
});
afterAll(async () => {
  if (!DB_READY) return;
  await other.unsafe(`DROP TABLE IF EXISTS ${TABLE}`);
  await other.end({ timeout: 2 });
});

/** Open a transaction through the edge, leave a row locked, and drop the client. */
async function dropped(app: string, id: number, report: boolean) {
  const proxy = edge(Number(new URL(url).port || 5432), new URL(url).hostname);
  const port = await proxy.listen();
  const reported: number[] = [];
  const pg = postgres(through(port), {
    max: 1, onnotice() {}, connection: { application_name: app } as any,
    ...(report ? { onbackendlost: (pid: number) => { reported.push(pid); noteLostBackend(pid, app); } } : {}),
  } as any);
  await other.unsafe(`INSERT INTO ${TABLE} (id) VALUES (${id}) ON CONFLICT DO NOTHING`);
  let release = () => {};
  const held = new Promise<void>((r) => { release = r; });
  const tx = pg.begin(async (s: any) => {
    await s.unsafe(`UPDATE ${TABLE} SET n = n + 1 WHERE id = ${id}`);
    await held;
  }).catch((e: unknown) => e);
  await until(async () => (await backends(app)).length === 1 && (await other.unsafe(
    `SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE a.application_name = '${app}' AND l.mode = 'RowExclusiveLock'`)).length > 0, 3000);
  const [before] = await backends(app);
  proxy.drop();
  const err: any = await Promise.race([tx, new Promise((r) => setTimeout(() => r(new Error('the transaction never failed')), 3000))]);
  release();
  return { proxy, pg, before, err, reported };
}

dbTest('without the report the backend outlives its client, holding its row (the edge, reproduced)', async () => {
  const app = `pt_lost_off_${tag}`;
  const { proxy, pg, before, err } = await dropped(app, 1, false);
  try {
    expect(before?.pid).toBeGreaterThan(0);
    expect(String(err?.code ?? err)).toContain('CONNECTION');
    await new Promise((r) => setTimeout(r, 400));
    expect((await backends(app)).map((b) => b.pid)).toEqual([before!.pid]);
    const blocked = await other.begin(async (s) => {
      await s.unsafe(`SET LOCAL lock_timeout = '200ms'`);
      return s.unsafe(`UPDATE ${TABLE} SET n = n + 1 WHERE id = 1`).then(() => null, (e) => e);
    }).catch((e) => e);
    expect(blocked?.code).toBe('55P03');
  } finally {
    await other`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = ${app}`;
    proxy.close();
    await pg.end({ timeout: 0 }).catch(() => {});
  }
});

dbTest('a transaction idle when its socket goes: the backend is ended and its row is free', async () => {
  const app = `pt_lost_idle_${tag}`;
  const { proxy, pg, before, reported } = await dropped(app, 2, true);
  try {
    expect(reported).toEqual([before!.pid]);
    expect(await until(async () => (await backends(app)).length === 0, 3000)).toBe(true);
    await other.begin(async (s) => {
      await s.unsafe(`SET LOCAL lock_timeout = '500ms'`);
      await s.unsafe(`UPDATE ${TABLE} SET n = n + 1 WHERE id = 2`);
    });
    expect((await other.unsafe(`SELECT n FROM ${TABLE} WHERE id = 2`))[0]!.n).toBe(1); // the lost update rolled back
  } finally {
    proxy.close();
    await pg.end({ timeout: 0 }).catch(() => {});
  }
});

dbTest('a statement in flight outside any transaction: the backend is ended too', async () => {
  const app = `pt_lost_busy_${tag}`;
  const proxy = edge(Number(new URL(url).port || 5432), new URL(url).hostname);
  const reported: number[] = [];
  const pg = postgres(through(await proxy.listen()), {
    max: 1, onnotice() {}, connection: { application_name: app } as any,
    onbackendlost: (pid: number) => { reported.push(pid); noteLostBackend(pid, app); },
  } as any);
  try {
    const running = pg.unsafe('SELECT pg_sleep(30)').catch((e: unknown) => e);
    expect(await until(async () => (await other`SELECT 1 FROM pg_stat_activity
      WHERE application_name = ${app} AND state = 'active' AND query LIKE '%pg_sleep%'`).length === 1, 3000)).toBe(true);
    const [b] = await backends(app);
    proxy.drop();
    await running;
    expect(reported).toEqual([b!.pid]);
    expect(await until(async () => (await backends(app)).length === 0, 3000)).toBe(true);
  } finally {
    proxy.close();
    await pg.end({ timeout: 0 }).catch(() => {});
  }
});

dbTest('the real pools report under the application_name they connect with', async () => {
  for (const [pool, app] of [[requestPool, `platinum-cp-${process.pid}`], [sqlControl, `platinum-cp-ctl-vms-crons-${process.pid}`]] as const) {
    const report = (pool as any).options?.onbackendlost;
    expect(typeof report).toBe('function');
    // A connection of ours named as the pool: the option must end it by that name.
    const named = postgres(url, { max: 1, onnotice() {}, connection: { application_name: app } as any });
    try {
      await named`SELECT 1`;
      const [b] = (await other`SELECT pid FROM pg_stat_activity
        WHERE application_name = ${app} ORDER BY backend_start DESC LIMIT 1`) as unknown as Array<{ pid: number }>;
      report(b!.pid);
      expect(await until(async () => (await other`SELECT 1 FROM pg_stat_activity WHERE pid = ${b!.pid}`).length === 0, 3000)).toBe(true);
    } finally {
      await named.end({ timeout: 0 }).catch(() => {});
    }
  }
});

dbTest('a pool from makeClient reports too: the chunk catalog runs on one', async () => {
  const app = `platinum-cp-catalog-test-${tag}`;
  const { sql: pool } = makeClient(url, 1, app);
  try {
    await pool`SELECT 1`;
    const report = (pool as any).options?.onbackendlost;
    expect(typeof report).toBe('function');
    const [b] = await backends(app);
    report(b!.pid, 'statement');
    expect(await until(async () => (await backends(app)).length === 0, 3000)).toBe(true);
  } finally {
    await pool.end({ timeout: 0 }).catch(() => {});
  }
});

dbTest('a connection this side believes idle: its backend is ended too', async () => {
  const app = `pt_lost_quiet_${tag}`;
  const proxy = edge(Number(new URL(url).port || 5432), new URL(url).hostname);
  const reported: Array<[number, string]> = [];
  const pg = postgres(through(await proxy.listen()), {
    max: 1, onnotice() {}, connection: { application_name: app } as any,
    onbackendlost: (pid: number, on: any) => { reported.push([pid, on]); noteLostBackend(pid, app, on); },
  } as any);
  try {
    await pg`SELECT 1`;
    const [b] = await backends(app);
    proxy.drop();
    expect(await until(async () => reported.length === 1, 2000)).toBe(true);
    expect(reported).toEqual([[b!.pid, 'nothing']]);
    expect(await until(async () => (await backends(app)).length === 0, 3000)).toBe(true);
  } finally {
    proxy.close();
    await pg.end({ timeout: 0 }).catch(() => {});
  }
});

dbTest('a close this side asked for, with nothing on it, is no loss', async () => {
  const app = `pt_lost_orderly_${tag}`;
  const proxy = edge(Number(new URL(url).port || 5432), new URL(url).hostname);
  const reported: number[] = [];
  const pg = postgres(through(await proxy.listen()), {
    max: 1, onnotice() {}, connection: { application_name: app } as any, onbackendlost: (pid: number) => reported.push(pid),
  } as any);
  try {
    await pg`SELECT 1`;
    await pg.end({ timeout: 2 });
    await new Promise((r) => setTimeout(r, 150));
    expect(reported).toEqual([]);
  } finally {
    await other`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = ${app}`;
    proxy.close();
  }
});

const SYNC = Buffer.from([0x53, 0, 0, 0, 4]);

dbTest('a warm-up batch cut before a Sync: the socket is reported though no statement was on it', async () => {
  const app = `pt_lost_warm_${tag}`;
  const reported: Array<[number, string]> = [];
  const needle = Buffer.from('lost_warm_second');
  const proxy = edge(Number(new URL(url).port || 5432), new URL(url).hostname, (chunk) => {
    const at = chunk.indexOf(needle);
    const sync = at < 0 ? -1 : chunk.indexOf(SYNC, at);
    return sync < 0 ? null : sync;
  });
  const pg = postgres(through(await proxy.listen()), {
    max: 1, onnotice() {}, connection: { application_name: app } as any,
    prepare: true, warm_statements: 8, warm_min_per_min: 0,
    onbackendlost: (pid: number, on: any) => { reported.push([pid, on]); noteLostBackend(pid, app, on); },
  } as any);
  const entry = (text: string, score: number) => ({ signature: `23${text}`, string: text, types: [23], score, rank: score, tx: true });
  expect(seedWarm(pg as any, [entry('SELECT $1::int AS lost_warm_first', 5), entry('SELECT $1::int AS lost_warm_second', 4)])).toBe(2);
  const first = pg`SELECT 3 AS after_the_warm_up`.catch((e: unknown) => e);
  try {
    expect(await until(async () => reported.length === 1, 3000)).toBe(true);
    expect(reported[0]![1]).toBe('warm-up');
    const gone = async () => (await backends(app)).filter((b) => b.pid === reported[0]![0]).length === 0;
    expect(await until(gone, 3000)).toBe(true);
    await first; // the warm-up takes the stock path: the query that opened the connection still runs
  } finally {
    await other`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = ${app}`;
    proxy.close();
    await pg.end({ timeout: 0 }).catch(() => {});
  }
});

// A pipelined BEGIN's group ends in Flush, and its Sync goes out only when BEGIN's
// reply is back. So a socket lost in that round trip leaves the backend past its
// last statement, in the open transaction, waiting for a Sync that never comes.
dbTest('a pipelined group cut before its Sync: the shape prod reaps, with the write held, ended at once', async () => {
  const app = `pt_lost_group_${tag}`;
  await other.unsafe(`INSERT INTO ${TABLE} (id) VALUES (3) ON CONFLICT DO NOTHING`);
  let cutting = false;
  const proxy = edge(Number(new URL(url).port || 5432), new URL(url).hostname, (chunk) => {
    const at = cutting ? chunk.indexOf(SYNC) : -1;
    return at < 0 ? null : at;
  });
  const reported: Array<[number, string]> = [];
  let report = false;
  const pg = postgres(through(await proxy.listen()), {
    max: 1, onnotice() {}, prepare: true, connection: { application_name: app } as any,
    onbackendlost: (pid: number, on: any) => { reported.push([pid, on]); if (report) noteLostBackend(pid, app, on); },
  } as any);
  const update = () => pg.begin((s: any) => s`UPDATE ${pg(TABLE)} SET n = n + 1 WHERE id = ${3}`);
  const shape = async () => (await other`SELECT state, wait_event, backend_xid IS NOT NULL AS wrote, query
    FROM pg_stat_activity WHERE application_name = ${app}`) as unknown as Array<{ state: string; wait_event: string; wrote: boolean; query: string }>;
  try {
    await update(); // prepares the UPDATE, so the next one travels in the group
    cutting = true;
    const lost = update().catch((e: unknown) => e);
    expect(await until(async () => {
      const [b] = await shape();
      return b?.state === 'active' && b.wait_event === 'ClientRead' && b.wrote && /^UPDATE/.test(b.query);
    }, 3000)).toBe(true);
    expect(await until(async () => reported.length === 1, 3000)).toBe(true);
    expect(reported[0]![1]).toBe('statement');
    const [b] = await backends(app);
    report = true;
    noteLostBackend(b!.pid, app, 'statement');
    expect(await until(async () => (await backends(app)).length === 0, 3000)).toBe(true);
    await lost;
  } finally {
    await other`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = ${app}`;
    proxy.close();
    await pg.end({ timeout: 0 }).catch(() => {});
  }
});

// The same round trip, later: every reply is in, so the transaction has already
// answered its caller, and only the Sync is lost. The caller saw success and
// nothing on the client failed, so no log line marks the moment. The connection
// is still reserved, waiting for that Sync's ReadyForQuery.
dbTest('every reply in and only the Sync lost: the caller saw success, and the backend is still reported', async () => {
  const app = `pt_lost_sync_${tag}`;
  await other.unsafe(`INSERT INTO ${TABLE} (id) VALUES (4) ON CONFLICT DO NOTHING`);
  let holding = false;
  // Holds back everything from the group's Sync on, with the client left connected.
  const proxy = edge(Number(new URL(url).port || 5432), new URL(url).hostname, undefined, (chunk) => {
    const at = holding ? chunk.indexOf(SYNC) : -1;
    return at < 0 ? null : at;
  });
  const reported: Array<[number, string]> = [];
  const pg = postgres(through(await proxy.listen()), {
    max: 1, onnotice() {}, prepare: true, connection: { application_name: app } as any,
    onbackendlost: (pid: number, on: any) => { reported.push([pid, on]); noteLostBackend(pid, app, on); },
  } as any);
  try {
    const commit = () => pg.begin(async (s: any) => {
      s`UPDATE ${pg(TABLE)} SET n = n + 1 WHERE id = ${4}`.catch(() => {});
    });
    await commit(); // prepares both, so the next group needs no describe
    holding = true;
    await commit().catch((e: unknown) => e);
    const stuck = await until(async () => (await other`SELECT 1 FROM pg_stat_activity
      WHERE application_name = ${app} AND state = 'active' AND wait_event = 'ClientRead'`).length === 1, 2000);
    expect(stuck).toBe(true);
    const [b] = await backends(app);
    expect(reported).toEqual([]); // nothing has gone yet: the socket is open
    proxy.drop();
    expect(await until(async () => reported.length === 1, 3000)).toBe(true);
    expect(reported[0]).toEqual([b!.pid, 'transaction']);
    expect(await until(async () => (await backends(app)).length === 0, 3000)).toBe(true);
  } finally {
    await other`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = ${app}`;
    proxy.close();
    await pg.end({ timeout: 0 }).catch(() => {});
  }
});

dbTest('a pid is only ended under the application_name that lost it', async () => {
  const app = `pt_lost_named_${tag}`;
  const pg = postgres(url, { max: 1, onnotice() {}, connection: { application_name: app } as any });
  try {
    await pg`SELECT 1`;
    const [b] = await backends(app);
    const ex = drizzle(other as any);
    expect(await endLostBackends(ex, [{ pid: b!.pid, app: 'someone-else' }])).toEqual([]);
    expect((await backends(app)).length).toBe(1);
    const ended = await endLostBackends(ex, [{ pid: b!.pid, app }]);
    expect(ended.map((r) => [r.pid, r.terminated])).toEqual([[b!.pid, true]]);
    expect(await endLostBackends(ex, [])).toEqual([]);
  } finally {
    await pg.end({ timeout: 0 }).catch(() => {});
  }
});
