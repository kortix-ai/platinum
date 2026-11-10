import { expect } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { dbTest } from '../test/integration';
import { url } from './client';
import { pipelinedTransaction } from './pipeline';
import { withPreparedStatements } from './prepare';

for (const tail of [false, true]) dbTest(`queued checkout survives connection retirement tail=${tail}`, async () => {
  const pg = postgres(url, { max: 1, max_lifetime: () => .02, prepare: true, onnotice() {} } as any);
  const db = drizzle(withPreparedStatements(pg, true));
  let entered!: () => void;
  const started = new Promise<void>(resolve => entered = resolve);
  try {
    const transaction = pipelinedTransaction(db, async tx => {
      if (tail) tx.setCommitTail(crypto.randomUUID(), [sql`SELECT pg_sleep(.1)`]);
      entered();
      await tx.send([tail ? sql`SELECT 1` : sql`SELECT pg_sleep(.1)`], { commit: true });
    });
    await started;
    const read = pg`SELECT 42 AS n`.execute();
    const settled = await Promise.allSettled([transaction, read]);
    expect(settled[0].status).toBe('fulfilled');
    expect(settled[1].status).toBe('fulfilled');
    if (settled[1].status === 'fulfilled') expect((settled[1].value as any)[0].n).toBe(42);
    expect((await pg`SELECT 43 AS n`)[0].n).toBe(43);
  } finally { await pg.end({ timeout: 2 }); }
}, 5000);
