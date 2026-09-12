import { sql } from 'drizzle-orm';
import { dbControl as db } from './db/client';
import { hostCommands } from './db/schema';

/** Expiring a queue lease cannot prove that host-side work failed. JuiceFS
 * operations have durable host receipts, so resolve them with same-operation
 * status instead of retrying a mutation or releasing its resource fence. */
export async function reapExpiredHostCommands() {
  const retried = await db.execute(sql`
    UPDATE ${hostCommands}
       SET status = 'pending', picked_at = NULL, attempts = attempts + 1
     WHERE status = 'in_progress'
       AND COALESCE(picked_at, created_at) < NOW() - (visibility_timeout_s || ' seconds')::INTERVAL
       AND attempts + 1 < max_attempts
       AND starts_with(op, 'volume.juicefs_') = FALSE
     RETURNING id
  `);
  const expired = await db.execute(sql`
    UPDATE ${hostCommands}
       SET status = CASE WHEN starts_with(op, 'volume.juicefs_') THEN 'timeout' ELSE 'failed' END,
           error_message = COALESCE(error_message, '') || ' [reconcile: in_progress past visibility_timeout, host-agent crash?]',
           finished_at = NOW(), attempts = attempts + 1
     WHERE status = 'in_progress'
       AND COALESCE(picked_at, created_at) < NOW() - (visibility_timeout_s || ' seconds')::INTERVAL
     RETURNING id, op, sandbox_id
  `);
  return { retried, expired };
}
