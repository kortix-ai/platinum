// Separate statements after the advisory lock must see the generation whose
// writer just committed, even when their requests left before the lock answer.
import { afterAll, expect } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql, type SQL } from 'drizzle-orm';
import { dbTest } from './test/integration';
import { db, url } from './db/client';
import { withPreparedStatements } from './db/prepare';
import { BILLING_CONFIG_LOCK, K, lockBillingConfig } from './config';

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}
const keys = [K.COMPACT_READ_FROM, K.BILLING_WRITE_MODE, K.BILLING_RESUME_AT];
const peers: ReturnType<typeof postgres>[] = [];
afterAll(async () => { for (const pg of peers) await pg.end({ timeout: 1 }); });
const classify = (s: string) => s.includes('pg_advisory_') || s.includes('pg_try_advisory_')
  ? 'lock' : s.includes('WHERE key IN') ? 'mode' : 'boundary';
function observed(tx: any, hook: (kind: string, q: SQL) => any) {
  return { execute: (q: SQL) => hook(classify(tx.dialect.sqlToQuery(q).sql), q) };
}

for (const prepare of [false, true]) {
  for (const mode of ['shared', 'exclusive'] as const) {
    dbTest(`${mode} pipeline reads the committed generation after contention (prepare=${prepare}, cold and warm)`, async () => {
      const pg = postgres(url, { max: 1 }); peers.push(pg);
      const conn = drizzle(withPreparedStatements(pg, prepare));
      // Same statement texts twice: a cold and a warm prepared execution.
      for (let i = 0; i < 2; i++) {
        const held = deferred(), release = deferred();
        const boundary = `2026-01-0${i + 1}T00:00:00Z`;
        const resume = `2026-01-0${i + 3}T00:00:00Z`;
        // Release the exclusive lock by COMMITing the writer's transaction;
        // restore all fixture config rows after the reader finishes.
        const saved = await db.execute(sql`SELECT * FROM app_config WHERE key IN (${keys[0]}, ${keys[1]}, ${keys[2]})`);
        const writer = db.transaction(async (tx) => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${BILLING_CONFIG_LOCK}))`);
          for (const [key, value] of [[keys[0], boundary], [keys[1], 'dual'], [keys[2], resume]]) {
            await tx.execute(sql`INSERT INTO app_config (key, value, updated_by) VALUES (${key}, to_jsonb(${value}::text), 'pipeline-test')
              ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
          }
          held.resolve(); await release.promise;
        });
        await held.promise;
        let returned = false;
        const pending = conn.transaction(async (tx) => {
          const value = await lockBillingConfig(tx, mode);
          returned = true;
          expect(value).toMatchObject({ text: boundary, mode: 'dual', resumeAt: resume });
        });
        try {
          // Observe the actual blocked server statement, not a timing guess.
          let waiting = false;
          for (let n = 0; n < 100 && !waiting; n++) {
            const rows = await db.execute(sql`SELECT 1 FROM pg_stat_activity WHERE wait_event = 'advisory'
              AND query LIKE '%pg_advisory_xact_lock%' AND pid <> pg_backend_pid()`);
            waiting = rows.length > 0;
            if (!waiting) await Bun.sleep(10);
          }
          expect(waiting).toBe(true);
          expect(returned).toBe(false);
        } finally {
          release.resolve();
          const done = await Promise.allSettled([writer, pending]);
          await db.transaction(async (tx) => {
            await tx.execute(sql`DELETE FROM app_config WHERE key IN (${keys[0]}, ${keys[1]}, ${keys[2]})`);
            for (const r of saved as any[]) await tx.execute(sql`INSERT INTO app_config (key, value, updated_by, updated_at)
              VALUES (${r.key}, ${JSON.stringify(r.value)}::jsonb, ${r.updated_by}, ${r.updated_at})`);
          });
          const failure = done.find((r) => r.status === 'rejected');
          if (failure?.status === 'rejected') throw failure.reason;
        }
      }
    });
  }
}

dbTest('all raw reads are sent behind the lock before its answer; return joins every answer', async () => {
  await db.transaction(async (tx) => {
    const lockAnswer = deferred(), boundaryAnswer = deferred(), modeSent = deferred();
    let returned = false;
    const order: string[] = [];
    const pending = lockBillingConfig(observed(tx, (kind, q) => {
      order.push(kind);
      const run = tx.execute(q).then((rows) => rows);
      if (kind === 'lock') return run.then(async (rows) => { await lockAnswer.promise; return rows; });
      if (kind === 'boundary') return run.then(async (rows) => { await boundaryAnswer.promise; return rows; });
      modeSent.resolve(); return run;
    }), 'shared').then((v) => { returned = true; return v; });
    try {
      expect(await Promise.race([modeSent.promise.then(() => true), Bun.sleep(1000).then(() => false)])).toBe(true);
      expect(order).toEqual(['lock', 'boundary', 'mode']);
      lockAnswer.resolve(); await Bun.sleep(20);
      expect(returned).toBe(false);
    } finally { lockAnswer.resolve(); boundaryAnswer.resolve(); }
    await pending;
  });
});

dbTest('denied try-lock drains both reads and does not decode unprotected values', async () => {
  const held = deferred(), release = deferred();
  const writer = db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${BILLING_CONFIG_LOCK}))`);
    held.resolve(); await release.promise;
  });
  await held.promise;
  try {
    await db.transaction(async (tx) => {
      const order: string[] = [];
      let finished = 0;
      const result = await lockBillingConfig(observed(tx, (kind, q) => {
        order.push(kind);
        return tx.execute(q).then((rows) => {
          finished++;
          if (kind === 'lock') return rows;
          // Reading anything from a denied lock's results is forbidden.
          return new Proxy([], { get(_target, prop) {
            if (prop === 'then') return undefined; // promise assimilation, not decoding
            throw new Error('decoded unprotected generation');
          } });
        });
      }), 'try-shared');
      expect(result).toBeNull(); expect(finished).toBe(3);
      expect(order).toEqual(['lock', 'boundary', 'mode']);
      expect((await tx.execute(sql`SELECT 1 AS ok`))[0].ok).toBe(1);
    });
  } finally { release.resolve(); await writer; }
});

for (const failAt of ['lock', 'boundary', 'mode']) {
  dbTest(`${failAt} failure drains the batch, retains SQLSTATE, rolls back and reuses the connection`, async () => {
    await db.transaction(async (parent) => {
      const finished: string[] = [];
      let caught: any;
      try {
        await parent.transaction(async (tx) => {
          await lockBillingConfig(observed(tx, (kind, q) => {
            return tx.execute(kind === failAt ? sql`SELECT 1 / 0` : q).then(
              (r) => { finished.push(kind); return r; },
              (e) => { finished.push(kind); throw e; },
            );
          }));
        });
      } catch (e) { caught = e; }
      expect(caught?.cause?.code ?? caught?.code).toBe('22012');
      expect(finished.sort()).toEqual(['boundary', 'lock', 'mode']);
      expect((await parent.execute(sql`SELECT 1 AS ok`))[0].ok).toBe(1);
    });
  });
}

dbTest('a read error is not swallowed by a denied try-lock', async () => {
  // Structural executor isolates error-priority from contention; real SQL
  // abort/rollback is covered above. Check that every sibling was awaited.
  const first = Object.assign(new Error('read-only backend'), { code: '25006' });
  let drained = false;
  let n = 0;
  let caught: unknown;
  try {
    await lockBillingConfig({ execute: async () => {
      if (++n === 1) return [{ ok: false }];
      if (n === 2) throw first;
      await Bun.sleep(10); drained = true; throw Object.assign(new Error('aborted'), { code: '25P02' });
    } }, 'try-shared');
  } catch (e) { caught = e; }
  expect(caught).toBe(first); expect(drained).toBe(true);
});
