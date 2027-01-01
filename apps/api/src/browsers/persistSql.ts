// The one test of "this sandbox is a live persist browser's" (browsers/persist.ts). The reconciler's
// idle sweep stops every idle sandbox for which it is false; persist.ts stops, after saving, every
// idle sandbox for which it is true. One fragment for both sides, so no idle sandbox falls between
// them. Its own module, with no imports of ours, so the reconciler takes it without a cycle.

import { sql, type SQL } from 'drizzle-orm';

/** SQL: the sandbox whose id is `sandboxId` belongs to a ready, live persist browser. */
export const persistBrowserSandboxSql = (sandboxId: SQL): SQL => sql`EXISTS (
  SELECT 1 FROM browsers pb
   WHERE pb.sandbox_id = ${sandboxId} AND pb.persist
     AND pb.ready_at IS NOT NULL AND pb.failed_at IS NULL AND pb.deleted_at IS NULL)`;
