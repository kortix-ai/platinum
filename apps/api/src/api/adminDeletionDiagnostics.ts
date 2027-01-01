import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import type { AuthCtx } from '../auth';
import { cfgBool } from '../config';
import { db } from '../db/client';

/** Existing ledger only. Statement shapes are evidence, not proof of an actor.
 * No query text, identifiers, errors, storage locators or network addresses leave SQL.
 * Unknown shapes remain unattributed; do not infer a cause from a row's old state.
 */
export const adminDeletionDiagnosticsRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .get('/deletion-diagnostics.json', async (c) => {
    if (c.get('auth')?.role !== 'admin') return c.json({ error: 'admin only' }, 403);
    if (!cfgBool('flags.deletion_diagnostics')) return c.json({ error: 'not found' }, 404);
    const raw = c.req.query('hours') ?? '24';
    if (!['1', '24', '168'].includes(raw)) return c.json({ error: 'hours must be 1, 24 or 168' }, 400);
    const hours = Number(raw);
    const groups = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
      await tx.execute(sql`SET LOCAL transaction_read_only = on`);
      return tx.execute<{ cause: string; hard_deleted: boolean; had_backup: boolean; count: string }>(sql`
      WITH recent AS (
        SELECT hard_deleted, had_backup, query
        FROM sandbox_deletions
        WHERE recorded_at >= NOW() - make_interval(hours => ${hours})
        ORDER BY recorded_at DESC, id DESC
        LIMIT 1000
      ), classified AS (
        SELECT hard_deleted, had_backup,
          CASE
            WHEN NOT hard_deleted THEN 'soft_delete'
            WHEN query ~* '^\\s*DELETE FROM "?sandboxes"?\\s+WHERE state = ''failed-start'''
              THEN 'failed_start_ttl_candidate'
            WHEN query ~* '^\\s*DELETE FROM "?sandboxes"?\\s+WHERE id IN' AND query LIKE '%LIMIT%'
              AND query LIKE '%stopped_at%' THEN 'failed_start_retention_candidate'
            WHEN query ~* '^\\s*DELETE FROM "?sandboxes"?\\s+WHERE id IN'
              AND query LIKE '%make_interval(days =>%' THEN 'tombstone_retention_candidate'
            WHEN query ~* '^\\s*DELETE FROM sandboxes WHERE id = ANY'
              AND query LIKE '%org_id%' AND query LIKE '%deleted_at IS NOT NULL%'
              THEN 'org_erasure_candidate'
            ELSE 'unattributed'
          END AS cause
        FROM recent
      )
      SELECT cause, hard_deleted, had_backup, count(*)::text AS count
      FROM classified GROUP BY cause, hard_deleted, had_backup
      ORDER BY cause, hard_deleted, had_backup
    `);
    });
    c.header('Cache-Control', 'no-store');
    return c.json({ hours, sample_limit: 1000, truncated: groups.reduce((n, row) => n + Number(row.count), 0) >= 1000,
      attribution: 'statement_shape_only', groups });
  });
