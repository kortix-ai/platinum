import { afterAll, beforeAll, expect, test } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { reapZombieBackends } from './zombieBackends';
import { REGISTRY } from '../config';
import { initObservability, flushSentry } from '../observability';

// db/zombieBackends.ts against the exact state of the 2026-10-31 incident: a
// backend left mid-statement (Parse + Describe in, Bind never arrives), which
// Postgres itself never ends. A proxy forwards a client's bytes until its first
// Bind message, then drops everything after it, so postgres.js's describe-first
// statement strands its backend in `active` / ClientRead.

const url = process.env.DATABASE_URL;
const run = url ? test : test.skip;
const APP = `platinum-cp-zombie-test-${process.pid}`;

let proxy: { port: number; stop(closeActive?: boolean): void } | undefined;
// Forwards everything, but drops every server byte after the startup's first
// ReadyForQuery: the server answers the client's statement and goes idle, and
// the client never hears it, so it holds the connection busy forever (prod
// 2026-11-10: 21 request-pool connections, idle at the server 17-96 min).
let mute: { port: number; stop(closeActive?: boolean): void } | undefined;
let admin: ReturnType<typeof postgres> | undefined;
const clients: ReturnType<typeof postgres>[] = [];

beforeAll(async () => {
  if (!url) return;
  admin = postgres(url, { max: 2, prepare: false, ssl: false, onnotice: () => {} });
  const target = new URL(url);
  type Conn = { upstream?: Awaited<ReturnType<typeof Bun.connect>>; pending: Uint8Array[]; buf: Uint8Array; startup: boolean; dropped: boolean };
  const listener = Bun.listen<Conn>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      async open(client) {
        client.data = { pending: [], buf: new Uint8Array(0), startup: true, dropped: false };
        client.data.upstream = await Bun.connect({
          hostname: target.hostname,
          port: Number(target.port || 5432),
          socket: {
            data(_u, chunk) { client.write(new Uint8Array(chunk)); },
            close() { client.end(); },
            error() { client.end(); },
          },
        });
        for (const p of client.data.pending) client.data.upstream.write(p);
        client.data.pending = [];
      },
      data(client, chunk) {
        const c = client.data;
        if (c.dropped) return;
        // Frame the client's messages: the startup packet has no type byte,
        // every later one is [type][int32 length incl. itself][payload].
        const joined = new Uint8Array(c.buf.length + chunk.length);
        joined.set(c.buf); joined.set(new Uint8Array(chunk), c.buf.length);
        let off = 0;
        const out: Uint8Array[] = [];
        while (true) {
          if (c.startup) {
            if (joined.length - off < 4) break;
            const len = new DataView(joined.buffer, joined.byteOffset + off).getInt32(0);
            if (joined.length - off < len) break;
            out.push(joined.slice(off, off + len)); off += len; c.startup = false;
            continue;
          }
          if (joined.length - off < 5) break;
          const type = joined[off];
          const len = new DataView(joined.buffer, joined.byteOffset + off + 1).getInt32(0);
          if (joined.length - off < len + 1) break;
          if (type === 0x42 /* B: Bind */) { c.dropped = true; break; }
          out.push(joined.slice(off, off + len + 1)); off += len + 1;
        }
        c.buf = c.dropped ? new Uint8Array(0) : joined.slice(off);
        for (const m of out) c.upstream ? c.upstream.write(m) : c.pending.push(m);
      },
      close(client) { client.data.upstream?.end(); },
      error(client) { client.data.upstream?.end(); },
    },
  });
  proxy = listener;
  type Muted = { upstream?: Awaited<ReturnType<typeof Bun.connect>>; pending: Uint8Array[]; ready: boolean };
  mute = Bun.listen<Muted>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      async open(client) {
        client.data = { pending: [], ready: false };
        client.data.upstream = await Bun.connect({
          hostname: target.hostname,
          port: Number(target.port || 5432),
          socket: {
            data(_u, chunk) {
              if (client.data.ready) return;            // the client's statements' answers never arrive
              const bytes = new Uint8Array(chunk);
              // The startup ends with ReadyForQuery: 'Z', int32 5, status 'I'.
              for (let i = 0; i + 5 < bytes.length; i++) {
                if (bytes[i] === 0x5a && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 0 && bytes[i + 4] === 5) {
                  client.write(bytes.slice(0, i + 6));
                  client.data.ready = true;
                  return;
                }
              }
              client.write(bytes);
            },
            close() { client.end(); },
            error() { client.end(); },
          },
        });
        for (const p of client.data.pending) client.data.upstream.write(p);
        client.data.pending = [];
      },
      data(client, chunk) {
        const copy = new Uint8Array(chunk);
        client.data.upstream ? client.data.upstream.write(copy) : client.data.pending.push(copy);
      },
      close(client) { client.data.upstream?.end(); },
      error(client) { client.data.upstream?.end(); },
    },
  });
});

afterAll(async () => {
  for (const c of clients) await c.end({ timeout: 1 }).catch(() => {});
  proxy?.stop(true);
  mute?.stop(true);
  await admin?.end({ timeout: 2 });
});

const backends = async (app: string) =>
  admin!`select pid, state, wait_event from pg_stat_activity where application_name = ${app} and backend_type = 'client backend'`;

async function until(fn: () => Promise<boolean>, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await Bun.sleep(50); }
  return false;
}

run('a backend stranded mid-statement is terminated, a healthy idle one is left alone', async () => {
  const stuckApp = `${APP}-stuck`;
  const via = new URL(url!); via.hostname = '127.0.0.1'; via.port = String(proxy!.port);
  // fetch_types off: otherwise the connection's own type query is the one the
  // proxy strands, and the statement under test is never sent.
  const stuck = postgres(via.toString(), { max: 1, prepare: false, ssl: false, fetch_types: false, onnotice: () => {},
    connection: { application_name: stuckApp } as any });
  // A parameterized statement: Parse + Describe + Flush, then the proxy eats the Bind.
  // Its outcome is settled inside the test, so nothing rejects after it.
  const outcome = stuck.unsafe('select $1::int as v', [1]).then(() => 'resolved', (e: any) => String(e?.code ?? e));
  expect(await until(async () => (await backends(stuckApp)).some((b) => b.state === 'active' && b.wait_event === 'ClientRead'))).toBe(true);

  const healthyApp = `${APP}-healthy`;
  const healthy = postgres(url!, { max: 1, prepare: false, ssl: false, onnotice: () => {},
    connection: { application_name: healthyApp } as any });
  clients.push(healthy);
  await healthy`select 1`; // connected and idle

  await Bun.sleep(1200);
  const reaped = await reapZombieBackends(drizzle(admin!), { clientReadS: 1, idleInTxS: 1, appPrefix: APP, reapIdleInTx: false });
  expect(reaped.map((r) => r.app)).toEqual([stuckApp]);
  expect(reaped[0].terminated).toBe(true);
  expect(await until(async () => (await backends(stuckApp)).length === 0)).toBe(true);
  // The stranded statement fails with the backend, rather than hanging forever.
  expect(['57P01', 'CONNECTION_CLOSED', 'CONNECTION_ENDED', 'CONNECTION_DESTROYED'])
    .toContain(await Promise.race([outcome, Bun.sleep(5000).then(() => 'still pending')]));
  await stuck.end({ timeout: 5 }).catch(() => {});
  expect((await backends(healthyApp)).length).toBe(1);
  expect((await healthy`select 2 as v`)[0].v).toBe(2); // still serving
});

run('a backend idle inside an open transaction is reported, and terminated only when that is switched on', async () => {
  const app = `${APP}-idletx`;
  const c = postgres(url!, { max: 1, prepare: false, ssl: false, onnotice: () => {},
    connection: { application_name: app } as any });
  clients.push(c);
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const tx = c.begin(async (t) => { await t`select 1`; await held; }).catch(() => {});
  expect(await until(async () => (await backends(app)).some((b) => b.state === 'idle in transaction'))).toBe(true);
  await Bun.sleep(1200);
  const reported = await reapZombieBackends(drizzle(admin!), { clientReadS: 60, idleInTxS: 1, appPrefix: APP, reapIdleInTx: false });
  expect(reported.map((r) => [r.state, r.terminated])).toEqual([['idle in transaction', false]]);
  expect((await backends(app)).length).toBe(1); // report-only: still there
  const reaped = await reapZombieBackends(drizzle(admin!), { clientReadS: 60, idleInTxS: 1, appPrefix: APP, reapIdleInTx: true });
  expect(reaped.map((r) => [r.state, r.terminated])).toEqual([['idle in transaction', true]]);
  release();
  await tx;
  expect(await until(async () => (await backends(app)).length === 0)).toBe(true);
});

run('a backend idle inside an ABORTED transaction is terminated even with idle-in-transaction reaping off', async () => {
  const app = `${APP}-aborted`;
  const c = postgres(url!, { max: 1, prepare: false, ssl: false, onnotice: () => {},
    connection: { application_name: app } as any });
  clients.push(c);
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  // A statement fails inside the transaction and the body then waits without
  // sending ROLLBACK: the backend sits idle in an aborted transaction.
  const tx = c.begin(async (t) => { await t`select 1/0`.catch(() => {}); await held; }).catch(() => {});
  expect(await until(async () => (await backends(app)).some((b) => b.state === 'idle in transaction (aborted)'))).toBe(true);
  await Bun.sleep(1200);
  const reaped = await reapZombieBackends(drizzle(admin!), { clientReadS: 60, idleInTxS: 1, appPrefix: APP, reapIdleInTx: false });
  expect(reaped.map((r) => [r.state, r.terminated])).toEqual([['idle in transaction (aborted)', true]]);
  expect(await until(async () => (await backends(app)).length === 0)).toBe(true);
  release();
  await tx;
  // The client is not wedged: its pool opens a fresh connection.
  expect((await c`select 3 as v`)[0].v).toBe(3);
});

run('the real Postgres adapter sends bounded backend state with the unchanged aggregate when evidence is enabled', async () => {
  if (!url || !admin) throw new Error('test database was not initialized');
  const events: Array<{ extra: Record<string, unknown> }> = [];
  const ingest = Bun.serve({ port: 0, async fetch(req) {
    const lines = (await req.text()).split('\n');
    for (let i = 1; i + 1 < lines.length; i += 2) {
      if (JSON.parse(lines[i] || '{}').type === 'event') events.push(JSON.parse(lines[i + 1]));
    }
    return new Response('ok');
  } });
  const def = REGISTRY['flags.db_zombie_evidence'];
  const saved = def.default;
  const app = `${APP}-evidence`;
  const c = postgres(url, { max: 1, prepare: false, ssl: false, onnotice: () => {},
    connection: { application_name: app } });
  clients.push(c);
  try {
    process.env.PT_SENTRY_DSN = `http://deadbeef@127.0.0.1:${ingest.port}/1`;
    initObservability({ release: 'zombie-postgres-evidence-test' });
    def.default = true;
    await c`select 1`;
    await Bun.sleep(1200);
    const rows = await reapZombieBackends(drizzle(admin), { appPrefix: app, idleS: 1, reapIdleInTx: false });
    await flushSentry(5000);
    expect(rows).toHaveLength(1);
    const r = rows[0];
    expect(events).toHaveLength(1);
    expect(events[0].extra).toEqual({
      kind: 'db_zombie_backend', pids: String(r.pid), reportOnly: '0', backendsOmitted: 0,
      backends: [{ pid: r.pid, pool: 'other', state: 'idle', wait_event: 'ClientRead',
        age_s: r.age_s, connection_s: r.connection_s, wrote: false, terminated: true }],
    });
    expect(r.age_s).toBeGreaterThanOrEqual(1);
    expect(await until(async () => (await backends(app)).length === 0)).toBe(true);
    expect((await c`select 5 as v`)[0].v).toBe(5);
  } finally {
    def.default = saved;
    delete process.env.PT_SENTRY_DSN;
    initObservability({ release: 'disabled' });
    ingest.stop(true);
  }
});

run('only backends under the prefix are considered', async () => {
  const reaped = await reapZombieBackends(drizzle(admin!), { clientReadS: 0, idleInTxS: 0, appPrefix: `${APP}-nobody` });
  expect(reaped).toEqual([]);
});

run('a backend idle at the server while its client still waits on it is terminated; a briefly idle one is left alone', async () => {
  // Its own prefix: the earlier tests leave idle connections under APP, which idleS=1 would take too.
  const W = `${APP}-w`;
  const wedgedApp = `${W}-wedged`;
  const via = new URL(url!); via.hostname = '127.0.0.1'; via.port = String(mute!.port);
  const wedged = postgres(via.toString(), { max: 1, prepare: false, ssl: false, fetch_types: false, onnotice: () => {},
    connection: { application_name: wedgedApp } as any });
  // The server runs it and goes idle; the answer is dropped, so the client waits.
  const outcome = wedged`select 1 as v`.then(() => 'resolved', (e: any) => String(e?.code ?? e));
  expect(await until(async () => (await backends(wedgedApp)).some((b) => b.state === 'idle'))).toBe(true);

  const healthyApp = `${W}-briefly-idle`;
  const healthy = postgres(url!, { max: 1, prepare: false, ssl: false, onnotice: () => {},
    connection: { application_name: healthyApp } as any });
  clients.push(healthy);
  await Bun.sleep(1200);
  await healthy`select 1`;                                  // idle at the server for well under the threshold

  // Under the 300 s default, 1.2 s of it is not touched yet.
  expect(await reapZombieBackends(drizzle(admin!), { clientReadS: 60, idleInTxS: 60, appPrefix: W, reapIdleInTx: false })).toEqual([]);
  expect((await backends(wedgedApp)).length).toBe(1);
  const reaped = await reapZombieBackends(drizzle(admin!), { clientReadS: 60, idleInTxS: 60, idleS: 1, appPrefix: W, reapIdleInTx: false });
  expect(reaped.map((r) => [r.app, r.state, r.terminated])).toEqual([[wedgedApp, 'idle', true]]);
  expect(await until(async () => (await backends(wedgedApp)).length === 0)).toBe(true);
  // The statement the client was stuck on fails, rather than hanging forever.
  expect(['57P01', 'CONNECTION_CLOSED', 'CONNECTION_ENDED', 'CONNECTION_DESTROYED'])
    .toContain(await Promise.race([outcome, Bun.sleep(5000).then(() => 'still pending')]));
  await wedged.end({ timeout: 2 }).catch(() => {});
  expect((await backends(healthyApp)).length).toBe(1);      // left alone
  expect((await healthy`select 4 as v`)[0].v).toBe(4);

});
