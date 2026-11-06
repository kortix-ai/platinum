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
import { sql as requestPool, sqlControl, url } from './client';
import { endLostBackends, noteLostBackend } from './lostBackends';

const tag = process.pid;
const TABLE = `lost_backend_probe_${tag}`;
let other: ReturnType<typeof postgres>;

function edge(upstreamPort: number, upstreamHost: string) {
  const clients = new Set<net.Socket>();
  const upstreams = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const up = net.connect(upstreamPort, upstreamHost);
    clients.add(client);
    upstreams.add(up);
    client.on('data', (d) => up.write(d));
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
  for (const [pool, app] of [[requestPool, `platinum-cp-${process.pid}`], [sqlControl, `platinum-cp-ctl-${process.pid}`]] as const) {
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

dbTest('an idle pooled connection that goes is not reported: it held nothing', async () => {
  const app = `pt_lost_quiet_${tag}`;
  const proxy = edge(Number(new URL(url).port || 5432), new URL(url).hostname);
  const reported: number[] = [];
  const pg = postgres(through(await proxy.listen()), {
    max: 1, onnotice() {}, connection: { application_name: app } as any, onbackendlost: (pid: number) => reported.push(pid),
  } as any);
  try {
    await pg`SELECT 1`;
    proxy.drop();
    await new Promise((r) => setTimeout(r, 200));
    expect(reported).toEqual([]);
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
