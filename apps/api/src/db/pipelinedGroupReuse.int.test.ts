// A connection goes back to the pool only when its transaction's group is finished.
//
// A pipelined transaction's COMMIT is a simple query, with its own ReadyForQuery,
// and the group it rode in also owes one, for the Sync written when BEGIN's reply
// came back. The first of those used to hand the connection to the pool. On a pool
// with a queue the next BEGIN took it at once and opened a new group, and the old
// Sync's answer, one round trip later, then cleared that new group. The next
// transaction's BEGIN reply no longer closed its group, so its Sync was never
// written: a body with no simple statement of its own had its COMMIT left waiting
// for that Sync, with the client waiting for the answer.
//
// Prod 2026-11-06: 67 backends in 75 minutes on the chunk catalog's six-connection
// client, all `active/ClientRead`, all `nothing written`, 56 of them on `commit`,
// each ended by the reaper after 60-90 s and each a sixth of that client gone. No
// client error marked any of them, and the caller had already been answered.
//
// The window is one round trip, so these tests run through a proxy with prod's
// latency, and on a pool with a queue, which is what fills that window.
import { afterAll, beforeAll, expect } from 'bun:test';
import net from 'node:net';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { dbTest, DB_READY } from '../test/integration';
import { url } from './client';
import { pipelinedTransaction } from './pipeline';
import { withPreparedStatements } from './prepare';

const tag = process.pid;
const TABLE = `group_reuse_probe_${tag}`;
let other: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!DB_READY) return;
  other = postgres(url, { max: 2, onnotice() {} });
  await other.unsafe(`CREATE TABLE IF NOT EXISTS ${TABLE} (id int PRIMARY KEY)`);
});
afterAll(async () => {
  if (!DB_READY) return;
  await other.unsafe(`DROP TABLE IF EXISTS ${TABLE}`);
  await other.end({ timeout: 2 });
});

/** A proxy that delays every chunk by `ms`, each way: a round trip of twice that. */
function slow(ms: number) {
  const target = new URL(url);
  const server = net.createServer((client) => {
    const up = net.connect(Number(target.port || 5432), target.hostname);
    client.on('data', (d) => setTimeout(() => { if (!up.destroyed) up.write(d); }, ms));
    up.on('data', (d) => setTimeout(() => { if (!client.destroyed) client.write(d); }, ms));
    client.on('close', () => up.destroy());
    up.on('close', () => client.destroy());
    client.on('error', () => {});
    up.on('error', () => {});
  });
  return new Promise<{ url: string; close: () => void }>((res) => server.listen(0, '127.0.0.1', () => {
    const u = new URL(url);
    u.hostname = '127.0.0.1';
    u.port = String((server.address() as net.AddressInfo).port);
    res({ url: u.toString(), close: () => server.close() });
  }));
}

// In lockstep: every worker runs the same kind of transaction in the same round, so
// every connection comes back with a Sync owed just as the other kind takes it.
async function burst(label: string, body: (tx: any, round: number, n: number) => Promise<unknown>) {
  const app = `pt_group_${label}_${tag}`;
  const proxy = await slow(7);
  const pg = postgres(proxy.url, { max: 6, prepare: true, onnotice() {}, connection: { application_name: app } as any });
  const db = drizzle(withPreparedStatements(pg, true));
  const outcomes = { ok: 0, failed: [] as string[], hung: 0 };
  let n = 0;
  try {
    await Promise.all(Array.from({ length: 12 }, async () => {
      for (let i = 0; i < 12; i++) {
        const me = n++;
        const r = await Promise.race([
          pipelinedTransaction(db, (tx) => body(tx, i, me)).then(() => 'ok', (e) => String(e?.code ?? e?.message)),
          new Promise<string>((res) => setTimeout(() => res('hung'), 2000)),
        ]);
        if (r === 'ok') outcomes.ok++;
        else if (r === 'hung') outcomes.hung++;
        else outcomes.failed.push(r);
      }
    }));
    // A caller is answered before its group's Sync is, so give the last Syncs their round trip.
    let busy = -1;
    for (let tries = 0; tries < 50 && busy !== 0; tries++) {
      await new Promise((r) => setTimeout(r, 20));
      busy = (await other`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE application_name = ${app} AND state <> 'idle'`)[0]!.n as number;
    }
    return { ...outcomes, busy };
  } finally {
    await other`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = ${app}`.catch(() => {});
    await pg.end({ timeout: 0 }).catch(() => {});
    proxy.close();
  }
}

dbTest('an empty transaction behind a committing batch on a pool with a queue: nothing hangs', async () => {
  const r = await burst('empty', async (tx, round) => (round % 2
    ? 'nothing to do' // a catalog call that ran out while it waited for a connection
    : tx.send([sql`SELECT ${round}::int AS n`], { commit: true })));
  expect(r).toEqual({ ok: 144, failed: [], hung: 0, busy: 0 });
}, 30_000);

dbTest('a statement behind a committing batch answers with its own result, and what it wrote is there', async () => {
  await other.unsafe(`TRUNCATE ${TABLE}`);
  const answered: unknown[] = [];
  const r = await burst('rows', async (tx, round, n) => {
    if (round % 2) return tx.send([sql`SELECT ${n}::int AS n`], { commit: true });
    const [rows] = await tx.send([sql`INSERT INTO ${sql.raw(TABLE)} (id) VALUES (${n}) RETURNING id`], { commit: true });
    answered.push((rows as any[])[0]?.id);
  });
  expect(r).toEqual({ ok: 144, failed: [], hung: 0, busy: 0 });
  const rows = await other.unsafe(`SELECT id FROM ${TABLE} ORDER BY id`);
  expect(rows.length).toBe(answered.length);
  expect(answered.every((id) => typeof id === 'number')).toBe(true);
}, 30_000);
