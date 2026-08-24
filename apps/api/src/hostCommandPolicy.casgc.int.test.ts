import { expect } from 'bun:test';
import { dbTest, intPg } from './test/integration';

/**
 * The partial unique index is the race boundary. This uses two independent
 * connections and a temporary table with the exact production predicate so it
 * remains isolated from ambient host fixtures while exercising PostgreSQL's
 * concurrent conflict handling.
 */
dbTest('cas.gc coalescing permits one live row per host under concurrent enqueue', async () => {
  const pg = intPg(2);
  try {
    await pg`CREATE TEMP TABLE cas_gc_concurrency (
      id text PRIMARY KEY,
      host_id text NOT NULL,
      op text NOT NULL,
      status text NOT NULL
    )`;
    await pg`CREATE UNIQUE INDEX cas_gc_concurrency_uq
      ON cas_gc_concurrency (host_id)
      WHERE op = 'cas.gc' AND status IN ('pending', 'in_progress')`;

    const attempt = async (id: string) => pg.begin(async (sql) => {
      const rows = await sql`
        INSERT INTO cas_gc_concurrency (id, host_id, op, status)
        VALUES (${id}, 'host-1', 'cas.gc', 'pending')
        ON CONFLICT DO NOTHING
        RETURNING id
      `;
      return rows.length;
    });
    const inserted = await Promise.all([attempt('cmd-a'), attempt('cmd-b')]);
    expect(inserted.sort()).toEqual([0, 1]);

    const [live] = await pg`
      SELECT count(*)::int AS n FROM cas_gc_concurrency
       WHERE host_id = 'host-1' AND op = 'cas.gc'
         AND status IN ('pending', 'in_progress')
    `;
    expect(live.n).toBe(1);

    await pg`UPDATE cas_gc_concurrency SET status = 'done' WHERE host_id = 'host-1'`;
    const [afterTerminal] = await pg`
      INSERT INTO cas_gc_concurrency (id, host_id, op, status)
      VALUES ('cmd-c', 'host-1', 'cas.gc', 'pending')
      RETURNING id
    `;
    expect(afterTerminal.id).toBe('cmd-c');
  } finally {
    await pg.end();
  }
});
