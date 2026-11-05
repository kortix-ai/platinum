// "Is this the sandbox's newest start (archive)?", asked by a command's
// completion inside its transaction, with the sandbox row locked FOR UPDATE
// (api/hosts.ts).
//
// host_commands_sbx_lifecycle_idx (sandbox_id, op, created_at DESC, id DESC,
// partial on these two ops) answers it with one index descent. The op is a
// literal, not a bind parameter: prepared statements run on a generic plan,
// which cannot prove `op = $2` satisfies the index's predicate, and the
// planner then walks host_cmd_created_idx back from now until it meets this
// sandbox's command. Prod 2026-11-03, read-only EXPLAIN ANALYZE: 4,108 rows
// and 306 ms for a start 1.7 h back, past a 40 s timeout for a sandbox with
// none (lifecycleLookup.int.test.ts).
import { and, eq, sql } from 'drizzle-orm';
import type { db } from './db/client';
import { hostCommands } from './db/schema';

const OP_IS: Record<'sandbox.start' | 'sandbox.archive', ReturnType<typeof sql>> = {
  'sandbox.start': sql`${hostCommands.op} = 'sandbox.start'`,
  'sandbox.archive': sql`${hostCommands.op} = 'sandbox.archive'`,
};

/** The sandbox's newest command of `op`, as a query (await it for `[{ id }]` or `[]`). */
export function newestLifecycleCommand(q: Pick<typeof db, 'select'>, sandboxId: string, op: 'sandbox.start' | 'sandbox.archive') {
  return q.select({ id: hostCommands.id }).from(hostCommands)
    .where(and(eq(hostCommands.sandboxId, sandboxId), OP_IS[op]))
    .orderBy(sql`${hostCommands.createdAt} DESC`, sql`${hostCommands.id} DESC`)
    .limit(1);
}
