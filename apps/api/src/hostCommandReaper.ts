import { sql } from 'drizzle-orm';
import { dbControl as db } from './db/client';
import { hostCommands } from './db/schema';

/** Re-queue an expired in-progress command while it has attempts left, and
 * fail it once it has none. */
export async function reapExpiredHostCommands() {
  const retried = await db.execute(sql`
    UPDATE ${hostCommands}
       SET status = 'pending', picked_at = NULL, attempts = attempts + 1
     WHERE status = 'in_progress'
       AND COALESCE(picked_at, created_at) < NOW() - (visibility_timeout_s || ' seconds')::INTERVAL
       AND attempts + 1 < max_attempts
     RETURNING id
  `);
  const expired = await db.execute(sql`
    UPDATE ${hostCommands}
       SET status = 'failed',
           error_message = COALESCE(error_message, '') || ' [reconcile: in_progress past visibility_timeout, host-agent crash?]',
           finished_at = NOW(), attempts = attempts + 1
     WHERE status = 'in_progress'
       AND COALESCE(picked_at, created_at) < NOW() - (visibility_timeout_s || ' seconds')::INTERVAL
     RETURNING id, op, sandbox_id
  `);
  return { retried, expired };
}
