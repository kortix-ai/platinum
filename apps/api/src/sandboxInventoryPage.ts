// Shared read-only inventory projection. Authentication may prefetch a bounded
// first page; the route owns authorization, rendering and regional merging.
import { desc, getTableColumns, inArray, sql as sqlExpr, type SQL } from 'drizzle-orm';
import { db } from './db/client';
import { sandboxes } from './db/schema';
import { pageDiskColumns } from './vol/rootDisk';
import type { ScratchPageRow } from './scratchDisk';

export const { envVars: _omitEnvVars, ...SANDBOX_LIST_COLUMNS } = getTableColumns(sandboxes);

// Regional merging must retain PostgreSQL's microseconds. A Date rounds these
// down to milliseconds, making distinct creation times look tied and allowing
// an expanding regional prefix to duplicate or omit rows on later offset pages.
const SANDBOX_INVENTORY_COLUMNS = {
  ...SANDBOX_LIST_COLUMNS,
  createdAt: sqlExpr<string>`to_char(${sandboxes.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
};

// Correlated projections run only for the returned page IDs, never OFFSET rows.
// A failed projection retries the original page and independently safe lookups.
export function pageAnnotations() {
  return {
    ...pageDiskColumns(),
    __templateInput: sqlExpr<{ name: string; defaultCpu: number | null; defaultRamMb: number | null } | null>`(
      SELECT json_build_object('name', t.name, 'defaultCpu', t.default_cpu, 'defaultRamMb', t.default_ram_mb)
      FROM templates t WHERE t.id = ${sandboxes.templateId})`,
    __scratchInputs: sqlExpr<ScratchPageRow[]>`(SELECT coalesce(json_agg(d), '[]'::json) FROM (
      SELECT id, size_gb, allocated_bytes, host_id, state FROM sandbox_scratch_disks
      WHERE id = "sandboxes"."id" AND "sandboxes"."id" ~ '^sbx_[A-Za-z0-9]+$' AND state <> 'deleted'
    ) d)`,
  };
}

/**
 * One page of an org's sandbox list: the OFFSET walks only the ids (an
 * index-only scan of sandboxes_org_created_idx), and the wide columns are read
 * for the page's rows alone. A plain `SELECT <columns> ... OFFSET n` reads n
 * heap rows to throw them away: prod 2026-11-03, one org with 51,940 live
 * sandboxes paged its list and four requests in 20 min ran into the 30 s
 * statement timeout (503); at offset 5,000 the wide read was 1,666-2,429 ms
 * (3,915 buffers from disk), this shape 3.3 ms (5).
 */
export function sandboxPage(connection: Pick<typeof db, 'select'>, where: SQL, limit: number, offset: number, withTotal = false, annotated = false) {
  const page = sqlExpr`(
    SELECT id FROM sandboxes WHERE ${where}
     ORDER BY created_at DESC, id DESC
     LIMIT ${limit} OFFSET ${offset}
  )`;
  return connection.select({ ...SANDBOX_INVENTORY_COLUMNS, ...(withTotal ? { listTotal: listTotalColumn(where) } : {}), ...(annotated ? pageAnnotations() : {}) }).from(sandboxes)
    .where(inArray(sandboxes.id, page))
    .orderBy(desc(sandboxes.createdAt), desc(sandboxes.id));
}

/**
 * The paginated list's total as a column of its page statement: an
 * uncorrelated subquery, so Postgres runs it once (an InitPlan), and one
 * statement is one snapshot, so the total and the rows agree without the
 * repeatable-read transaction the two statements needed.
 */
const listTotalColumn = (where: SQL) => sqlExpr<number>`(SELECT count(*)::int FROM sandboxes WHERE ${where})`.mapWith(Number);

/** Bound child membership before fetching wide rows; avoid scanning newer siblings. */
export function sandboxChildPage(connection: Pick<typeof db, 'select'>, where: SQL, limit: number, offset: number, withTotal = false, annotated = false) {
  const page = sqlExpr`(
    WITH child_keys AS MATERIALIZED (
      SELECT id, created_at FROM sandboxes WHERE ${where}
    )
    SELECT id FROM child_keys ORDER BY created_at DESC, id DESC
    LIMIT ${limit} OFFSET ${offset}
  )`;
  return connection.select({ ...SANDBOX_INVENTORY_COLUMNS, ...(withTotal ? { listTotal: listTotalColumn(where) } : {}), ...(annotated ? pageAnnotations() : {}) }).from(sandboxes)
    .where(inArray(sandboxes.id, page))
    .orderBy(desc(sandboxes.createdAt), desc(sandboxes.id));
}

