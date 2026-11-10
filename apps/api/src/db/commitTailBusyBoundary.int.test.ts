import { expect } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { dbTest } from '../test/integration';
import { url } from './client';
import { pipelinedTransaction } from './pipeline';
import { withPreparedStatements } from './prepare';

// A pre-existing pool read's ReadyForQuery precedes BEGIN's group Sync.
// End-group must not make that older ReadyForQuery look like the group's.
for (const withTail of [false, true]) dbTest(`commit tail behind a busy pool read preserves reply boundaries tail=${withTail}`, async () => {
  const pg = postgres(url, { max: 1, prepare: true, max_lifetime: 120, onnotice() {} });
  const db = drizzle(withPreparedStatements(pg, true));
  try {
    await pipelinedTransaction(db, async tx => {
      if (withTail) tx.setCommitTail(crypto.randomUUID(), [sql`SELECT 2::int AS tail`]);
      await tx.send([sql`SELECT 1::int AS transaction_value`], { commit: true });
    });
    const read = pg`SELECT pg_sleep(.1), 42::int AS answer`.execute();
    let tail!: Promise<PromiseSettledResult<any>[]>;
    const txn = pipelinedTransaction(db, async tx => {
      tail = withTail ? tx.setCommitTail(crypto.randomUUID(), [sql`SELECT 2::int AS tail`]) : Promise.resolve([{ status: 'fulfilled', value: [] }]);
      await tx.send([sql`SELECT 1::int AS transaction_value`], { commit: true });
    });
    const [rows] = await Promise.all([read, txn]);
    expect(rows[0]?.answer).toBe(42);
    expect((await tail)[0]?.status).toBe('fulfilled');
    expect((await pg`SELECT 99::int AS n`)[0]?.n).toBe(99);
  } finally { await pg.end({ timeout: 1 }); }
}, 5000);
