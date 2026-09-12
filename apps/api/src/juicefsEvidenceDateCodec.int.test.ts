import { expect, test } from 'bun:test';
import { and, eq, lt } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import { url as baseUrl } from './db/client';
import { DB_READY } from './test/integration';

// The production outbox reconciler uses the same typed `lt(timestamp, Date)`
// predicate. This is an execution regression for postgres-js' encoder: raw
// SQL interpolation previously passed Date to Buffer.byteLength and crashed
// the whole reconciler cycle before it could inspect either empty or live rows.
const dateCodecOutbox = pgTable('__juicefs_date_codec_outbox', {
  id: text('id').primaryKey(),
  state: text('state').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
});

test('typed stale-outbox Date predicates execute for empty and populated JuiceFS evidence rows', async () => {
  if (!DB_READY) return;
  const client = postgres(baseUrl, { max: 1, prepare: false, onnotice: () => {} });
  try {
    await client.unsafe('CREATE TEMP TABLE __juicefs_date_codec_outbox (id text primary key, state text not null, updated_at timestamptz not null)');
    const database = drizzle(client);
    const cutoff = new Date(Date.now() - 5 * 60_000);
    const empty = await database.update(dateCodecOutbox).set({ state: 'pending' })
      .where(and(eq(dateCodecOutbox.state, 'delivering'), lt(dateCodecOutbox.updatedAt, cutoff))).returning({ id: dateCodecOutbox.id });
    expect(empty).toEqual([]);
    await database.insert(dateCodecOutbox).values([
      { id: 'old', state: 'delivering', updatedAt: new Date(cutoff.getTime() - 1) },
      { id: 'fresh', state: 'delivering', updatedAt: new Date(cutoff.getTime() + 1) },
    ]);
    const recovered = await database.update(dateCodecOutbox).set({ state: 'pending' })
      .where(and(eq(dateCodecOutbox.state, 'delivering'), lt(dateCodecOutbox.updatedAt, cutoff))).returning({ id: dateCodecOutbox.id });
    expect(recovered).toEqual([{ id: 'old' }]);
  } finally {
    await client.end();
  }
});
