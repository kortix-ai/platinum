import { expect } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { dbTest } from '../test/integration';
import { url } from './client';
import { pipelinedTransaction } from './pipeline';
import { withPreparedStatements } from './prepare';

// Failed terminal batches still own the socket through their audit tail. That
// ownership is not evidence that PostgreSQL still has a transaction to undo.
for (const failure of ['body', 'deferred'] as const) {
  dbTest(`failed terminal tail ${failure} preserves rollback without idle ROLLBACK`, async () => {
    const notices: string[] = [];
    const pg = postgres(url, { max: 1, prepare: true, onnotice(n) { notices.push(n.code); } });
    const db = drizzle(withPreparedStatements(pg, true));
    const name = `tail_rollback_${process.pid}_${failure}`;
    try {
      await pg.unsafe(`CREATE TABLE ${name} (id int PRIMARY KEY, parent int REFERENCES ${name}(id) DEFERRABLE INITIALLY DEFERRED)`);
      await pg.unsafe(`INSERT INTO ${name} VALUES (1, NULL)`);
      let done!: Promise<PromiseSettledResult<any>[]>;
      let caught: any;
      try {
        await pipelinedTransaction(db, async tx => {
          // An earlier awaited batch ensures the terminal COMMIT can execute
          // after a body error rather than being skipped in BEGIN's group.
          await tx.execute(sql`SELECT 1`);
          done = tx.setCommitTail(crypto.randomUUID(), [sql`SELECT 2`]);
          await tx.send([
            sql`INSERT INTO ${sql.identifier(name)} VALUES (2, NULL)`,
            failure === 'body'
              ? sql`INSERT INTO ${sql.identifier(name)} VALUES (1, NULL)`
              : sql`INSERT INTO ${sql.identifier(name)} VALUES (3, 999)`,
          ], { commit: true });
        });
      } catch (e) { caught = e; }
      await done;
      expect(caught?.code).toBe(failure === 'body' ? '23505' : '23503');
      expect((await pg.unsafe(`SELECT id FROM ${name} ORDER BY id`)).map(r => r.id)).toEqual([1]);
      await pg.begin(async tx => {
        await tx.unsafe(`INSERT INTO ${name} VALUES (4, NULL)`);
        expect((await tx`SELECT txid_current() AS id`)[0]?.id).toBeDefined();
      });
      expect((await pg.unsafe(`SELECT id FROM ${name} ORDER BY id`)).map(r => r.id)).toEqual([1, 4]);
      expect(notices.filter(code => code === '25P01')).toEqual([]);
    } finally {
      await pg.unsafe(`DROP TABLE IF EXISTS ${name}`);
      await pg.end({ timeout: 2 });
    }
  });
}
