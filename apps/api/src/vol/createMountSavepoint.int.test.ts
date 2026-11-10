// Driver-owned savepoint admission may overlap its body, but cannot move its
// errors to the parent or let a failed admission authorize autocommit work.
import { expect } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { dbTest } from '../test/integration';
import { url } from '../db/client';
import { withPreparedStatements } from '../db/prepare';
import { pipelinedSavepoint } from '../db/pipeline';

for (const prepare of [false, true]) {
  dbTest(`mount savepoint joins admission and isolates child errors prepare=${prepare}`, async () => {
    const pg = postgres(url, { max: 1, prepare, onnotice() {} });
    const db = drizzle(withPreparedStatements(pg, prepare));
    const table = `mount_savepoint_${process.pid}_${prepare ? 'p' : 'u'}`;
    const id = sql.identifier(table);
    const ids = async () => (await pg.unsafe(`SELECT id FROM ${table} ORDER BY id`)).map(r => r.id);
    try {
      await pg.unsafe(`CREATE TABLE ${table} (id int PRIMARY KEY)`);
      for (const kind of ['success', 'sql', 'sync', 'caught', 'nested', 'admission'] as const) {
        await pg.unsafe(`TRUNCATE ${table}`);
        if (kind === 'admission') {
          let error: any;
          try {
            await db.transaction(async tx => {
              await tx.execute(sql`INSERT INTO ${id} VALUES (1)`);
              try { await tx.execute(sql`SELECT 1/0`); } catch {}
              await pipelinedSavepoint(tx, async sp => {
                await sp.execute(sql`INSERT INTO ${id} VALUES (2)`);
              });
            });
          } catch (e) { error = e; }
          expect(error?.code).toBe('22012'); // parent preserves its earlier authoritative failure
          expect(await ids()).toEqual([]);
          continue;
        }
        await db.transaction(async tx => {
          await tx.execute(sql`INSERT INTO ${id} VALUES (1)`);
          let error: any;
          try {
            await pipelinedSavepoint(tx, async sp => {
              if (kind === 'sync') throw new Error('synchronous body refusal');
              await sp.execute(sql`INSERT INTO ${id} VALUES (2)`);
              if (kind === 'sql') await sp.execute(sql`INSERT INTO ${id} VALUES (1)`);
              if (kind === 'caught') {
                try { await sp.execute(sql`INSERT INTO ${id} VALUES (1)`); } catch {}
              }
              if (kind === 'nested') {
                await sp.transaction(async (inner: any) => {
                  await inner.execute(sql`INSERT INTO ${id} VALUES (3)`);
                });
              }
            });
          } catch (e) { error = e; }
          if (kind === 'sql' || kind === 'caught') expect(error?.code).toBe('23505');
          else if (kind === 'sync') expect(error?.message).toBe('synchronous body refusal');
          else expect(error).toBeUndefined();
          // Child rollback must not leak uncaughtError into the parent.
          await tx.execute(sql`INSERT INTO ${id} VALUES (4)`);
        });
        expect(await ids()).toEqual(kind === 'success' ? [1, 2, 4] : kind === 'nested' ? [1, 2, 3, 4] : [1, 4]);
      }
      // The single checkout is usable after failed admission and recovery.
      await db.transaction(async tx => { await tx.execute(sql`INSERT INTO ${id} VALUES (9)`); });
      expect(await ids()).toEqual([9]);
    } finally {
      await pg.unsafe(`DROP TABLE IF EXISTS ${table}`);
      await pg.end({ timeout: 2 });
    }
  }, 10000);
}

dbTest('mount first pass queues SQL before SAVEPOINT admission reply', async () => {
  const { dirname, join } = await import('node:path');
  const { Query } = await import(join(dirname(Bun.resolveSync('postgres', import.meta.dir)), 'query.js'));
  const handle = Query.prototype.handle;
  let release!: () => void, bodySent!: () => void, admissionHeld = false;
  const held = new Promise<void>(r => { release = r; });
  const sent = new Promise<void>(r => { bodySent = r; });
  Query.prototype.handle = function(this: any) {
    if (!this.executed && /^SAVEPOINT \"s/.test(String(this.strings?.[0] ?? ''))) {
      const resolve = this.resolve;
      this.resolve = (value: any) => { admissionHeld = true; held.then(() => resolve(value)); };
    }
    return handle.call(this);
  };
  const pg = postgres(url, { max: 1, onnotice() {} });
  const db = drizzle(withPreparedStatements(pg, true));
  let pending: Promise<unknown> | undefined;
  try {
    pending = db.transaction(async tx => {
      let settled = false;
      const child = pipelinedSavepoint(tx, async sp => {
        const [row] = await sp.execute(sql`SELECT 42::int AS answer`);
        bodySent();
        return row.answer;
      }).then(value => { settled = true; return value; });
      try {
        await Promise.race([sent, Bun.sleep(2000).then(() => { throw new Error('body waited for admission reply'); })]);
        expect(admissionHeld).toBe(true); expect(settled).toBe(false);
      } finally { release(); }
      expect(await child).toBe(42);
    });
    await pending;
  } finally {
    release(); await pending?.catch(() => {});
    Query.prototype.handle = handle;
    await pg.end({ timeout: 2 });
  }
});
