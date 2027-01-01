// Research-only protocol: no billing caller. A SQL planner alone cannot remove
// DELETE's late finish() dependency. This pins the alternative ownership needed:
// an awaited, separately atomic transaction already queued behind durable DELETE.
import { beforeAll, afterAll, expect } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { DB_READY, dbTest, isDisposableTestDatabaseUrl } from '../test/integration';
import { url } from './client';
import { pipelinedTransaction } from './pipeline';
import { withPreparedStatements } from './prepare';

let admin: ReturnType<typeof postgres>;
const table = `terminal_tail_protocol_${process.pid}`;
let seq = 0;
beforeAll(async () => {
  if (!DB_READY) return;
  if (!isDisposableTestDatabaseUrl(url)) throw new Error('terminal protocol requires disposable PostgreSQL');
  admin = postgres(url, { max: 3, onnotice() {} });
  await admin.unsafe(`CREATE TABLE ${table} (id int PRIMARY KEY, deleted bool DEFAULT false,
    anchor int DEFAULT 1, settled int DEFAULT 0,
    parent int REFERENCES ${table}(id) DEFERRABLE INITIALLY DEFERRED)`);
});
afterAll(async () => {
  if (!admin) return;
  await admin.unsafe(`DROP TABLE IF EXISTS ${table}`); await admin.end();
});
const t = sql.identifier(table);
async function fixture(prepare: boolean, run: (db: any, peer: ReturnType<typeof postgres>) => Promise<void>) {
  const peer = postgres(url, { max: 1, prepare, onnotice() {} });
  try { await run(drizzle(withPreparedStatements(peer, prepare)), peer); }
  finally { await peer.end({ timeout: 2 }); }
}
for (const prepare of [false, true]) {
  for (const failure of ['none', 'body', 'tail', 'deferred'] as const) {
    dbTest(`research terminal tail: independent atomicity ${failure}, prepare=${prepare}`, async () => fixture(prepare, async (db, peer) => {
      const id = ++seq, token = crypto.randomUUID();
      await admin.unsafe(`INSERT INTO ${table}(id) VALUES ($1)`, [id]);
      const guard = sql`current_setting('pt.committed_audit', true) = ${token}`;
      let done!: Promise<PromiseSettledResult<any>[]>;
      let bodyError: any;
      try {
        await pipelinedTransaction(db, async tx => {
          // BEGIN, lock, fresh post-lock read, mutation and COMMIT are distinct
          // ordered statements. No driver work on this checkout may interleave.
          done = tx.setCommitTail(token, [
            sql`BEGIN`,
            sql`SELECT id FROM ${t} WHERE id=${id} AND ${guard} FOR UPDATE`,
            sql`SELECT set_config('pt.terminal_observed', anchor::text, true) FROM ${t} WHERE id=${id} AND deleted AND ${guard}`,
            sql`UPDATE ${t} SET settled=current_setting('pt.terminal_observed')::int WHERE id=${id} AND deleted AND ${guard}`,
            ...(failure === 'tail' ? [sql`SELECT 1/0`] : []),
            sql`COMMIT`,
          ]);
          await tx.send([
            sql`UPDATE ${t} SET deleted=true WHERE id=${id}`,
            ...(failure === 'body' ? [sql`SELECT 1/0`] : []),
            ...(failure === 'deferred' ? [sql`UPDATE ${t} SET parent=-1 WHERE id=${id}`] : []),
          ], { commit: true });
        });
      } catch (e) { bodyError = e; }
      const replies = await done;
      const [row] = await admin.unsafe(`SELECT * FROM ${table} WHERE id=$1`, [id]);
      expect(!!bodyError).toBe(failure === 'body' || failure === 'deferred');
      if (bodyError) expect(bodyError.code).toBe(failure === 'deferred' ? '23503' : '22012');
      expect(row.deleted).toBe(failure !== 'body' && failure !== 'deferred');
      expect(row.settled).toBe(failure === 'none' ? 1 : 0);
      if (failure === 'tail') expect(replies.some(r => r.status === 'rejected')).toBe(true);
      // A failed tail must be closed before this one-connection pool is reused.
      await peer.begin(async tx => { expect((await tx`SELECT 42 AS n`)[0]?.n).toBe(42); });
    }));
  }
  dbTest(`research terminal tail: post-lock statement takes fresh snapshot, prepare=${prepare}`, async () => fixture(prepare, async db => {
    const id = ++seq, token = crypto.randomUUID();
    await admin.unsafe(`INSERT INTO ${table}(id) VALUES ($1)`, [id]);
    let release!: () => void, taken!: () => void;
    const held = new Promise<void>(r => { release = r; });
    const ready = new Promise<void>(r => { taken = r; });
    const writer = admin.begin(async tx => {
      await tx.unsafe(`SELECT id FROM ${table} WHERE id=$1 FOR UPDATE`, [id]);
      taken(); await held;
      await tx.unsafe(`UPDATE ${table} SET anchor=9 WHERE id=$1`, [id]);
    });
    await ready;
    const guard = sql`current_setting('pt.committed_audit', true) = ${token}`;
    let done!: Promise<PromiseSettledResult<any>[]>;
    const pending = pipelinedTransaction(db, async tx => {
      done = tx.setCommitTail(token, [sql`BEGIN`,
        sql`SELECT id FROM ${t} WHERE id=${id} AND ${guard} FOR UPDATE`,
        sql`UPDATE ${t} SET settled=anchor WHERE id=${id} AND ${guard}`, sql`COMMIT`]);
      // Separate row so DELETE's durable write does not take the financial lock.
      await tx.send([sql`SELECT 1 AS durable_body`], { commit: true });
    });
    pending.catch(() => {});
    try {
      let waiting = false;
      for (let n=0; n<100 && !waiting; n++) {
        const rows = await admin`SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE ${`%${table}%FOR UPDATE%`}`;
        waiting = rows.length > 0;
        if (!waiting) await Bun.sleep(10);
      }
      expect(waiting).toBe(true);
    } finally { release(); await Promise.all([writer, pending]); }
    expect((await done).every(r => r.status === 'fulfilled')).toBe(true);
    const [row] = await admin.unsafe(`SELECT settled FROM ${table} WHERE id=$1`, [id]);
    expect(row.settled).toBe(9);
  }));
}
