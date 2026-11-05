// THE DEPRECATED-TEMPLATE PURGE: hourly, on the control pool.
//
// templates: hard-delete rows in state='deprecated' once zero sandboxes (live
// OR soft-deleted) reference them. By the time the sandbox purge has drained,
// mock/inline/old-version templates have no FK refs left and can be dropped —
// keeping them around is just admin-view clutter and confusing for operators
// picking a template. On-disk rootfs.ext4 files stay until an operator runs the
// cleanup script; we don't auto-rm them from a reconciler because the wrong
// delete is unrecoverable.
//
// It ran every 30 reconciler ticks through dbGlobal, which in the home region
// IS the request pool. Prod 2026-11-05: 2,009 deprecated templates, every one
// still referenced, so each pass probed the sandboxes index 2,009 times and
// deleted nothing: 162 ms warm, over 1 s 36 times in a day (send to answer).
// At 00:26 the backend sat 6.1 s in IO/DataFileRead on one pass while seven
// user reads queued behind it on the same connection hedged at 5 s. A template becomes
// deletable only when the sandbox purge hard-deletes its last reference, so
// once an hour is plenty, and it waits on the control pool, where no request
// queues. A control plane outside the home region still writes the global
// table through dbGlobal, its separate client to the home database.
import { sql } from 'drizzle-orm';
import { dbControl } from './db/client';
import { dbGlobal, GLOBAL_DB_IS_SEPARATE } from './db/global';
import { sandboxes } from './db/schema';

export const DEPRECATED_TPL_PURGE_MS = 3_600_000;

let lastPurgeAt = 0;

/** Tests only: the next call runs. */
export function resetDeprecatedTemplatePurgeForTests(): void { lastPurgeAt = 0; }

/**
 * Delete the deprecated templates no sandbox row references, at most once per
 * DEPRECATED_TPL_PURGE_MS. Returns how many it deleted, or null when it was
 * not due.
 */
export async function purgeDeprecatedTemplates(now = Date.now()): Promise<number | null> {
  if (now - lastPurgeAt < DEPRECATED_TPL_PURGE_MS) return null;
  // Set before the statement: a pass that fails is retried next hour, not on
  // every tick.
  lastPurgeAt = now;
  const handle = GLOBAL_DB_IS_SEPARATE ? dbGlobal : dbControl;
  const reaped = await handle.execute(sql`
    DELETE FROM templates t
     WHERE t.state = 'deprecated'
       AND NOT EXISTS (SELECT 1 FROM ${sandboxes} s WHERE s.template_id = t.id)
     RETURNING id
  `) as unknown as Array<{ id: string }>;
  if (reaped.length > 0) {
    console.log(`[reconciler] purged ${reaped.length} deprecated templates (0 sandbox refs)`);
  }
  return reaped.length;
}
