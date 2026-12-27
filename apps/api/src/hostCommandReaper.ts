import { sql, type SQL } from 'drizzle-orm';
import { dbControl as db } from './db/client';
import { hostCommands } from './db/schema';
import { GPU_BOOT_OPS } from './gpu';

/** Re-queue an expired in-progress command while it has attempts left, and
 * fail it once it has none.
 *
 * The re-queue clears acked_at, as releasePreviousAgentClaims below does. The
 * claim hands a pending row out without looking at acked_at, but redelivers an
 * in_progress one only while acked_at IS NULL. Left set, the PREVIOUS
 * delivery's receipt stood in for this one: a re-claim whose poll response was
 * lost was never redelivered after 3 s and sat out a whole visibility timeout
 * (40 min for a create) before this reaper saw it again. */
export async function reapExpiredHostCommands() {
  const retried = await db.execute(sql`
    UPDATE ${hostCommands}
       SET status = 'pending', picked_at = NULL, acked_at = NULL, attempts = attempts + 1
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
     RETURNING id, op, sandbox_id, picked_at, payload
  `);
  // picked_at + payload ride along so the reconciler can bill a stalled template
  // build for the CPU it burned before it was terminalized here (buildMetering.ts
  // via reconciler §3.1). A non-build command carries them harmlessly.
  return { retried, expired };
}

/**
 * End the unanswered boots of a sandbox with GPUs that is being taken off its lost host: `ex` is the transaction
 * that does it, and this goes first in it (a completion locks the command, then the sandbox). Such a boot holds the
 * org's GPUs until it ends (orgPool.ts orgGpusHeld), and a host that never polls again never ends one it did not
 * pick up. A finished command takes no late report, so a host that comes back cannot make the sandbox run on GPUs
 * another one has by then. Without GPUs nothing is touched: a host that returns may still run the boot.
 */
export async function endBootsOnLostHost(ex: { execute: (q: any) => Promise<any> }, sbx: { id: string; host_id: string; gpus: number | null }): Promise<void> {
  if (!((sbx.gpus ?? 0) > 0)) return;
  await ex.execute(sql`
    UPDATE ${hostCommands} SET status = 'failed', finished_at = NOW(), error_message = ${BOOT_ON_LOST_HOST}
     WHERE sandbox_id = ${sbx.id} AND host_id = ${sbx.host_id} AND finished_at IS NULL AND op IN (${gpuBootOps})`);
}
const BOOT_ON_LOST_HOST = '[reconcile: its host was lost before it answered this boot]';
const gpuBootOps = sql.join(GPU_BOOT_OPS.map((op) => sql`${op}`), sql`, `);

/**
 * The same for the boots left behind: their sandbox was already failed-start or stopped when the host was lost, or is
 * a first boot no other pass judges while its command is open. `lost`: the host `h` is lost, in this region.
 */
export async function reapBootsOnLostHosts(lost: SQL): Promise<string[]> {
  const rows = await db.execute(sql`
    UPDATE ${hostCommands} hc SET status = 'failed', finished_at = NOW(), error_message = ${BOOT_ON_LOST_HOST}
      FROM sandboxes s, hosts h
     WHERE s.gpus > 0 AND s.deleted_at IS NULL AND s.state IN ('failed-start', 'stopped', 'provisioning')
       AND h.id = s.host_id AND ${lost}
       AND hc.sandbox_id = s.id AND hc.host_id = s.host_id AND hc.finished_at IS NULL AND hc.op IN (${gpuBootOps})
    RETURNING hc.sandbox_id`) as unknown as Array<{ sandbox_id: string }>;
  return rows.map((r) => r.sandbox_id);
}

/** Give back the commands a host's PREVIOUS agent process held, now instead of at
 * their visibility timeout (40 min for a create, hostCommandPolicy.ts).
 *
 * The host agent calls this once at startup, before its first poll
 * (releasePreviousAgentClaims in command_recover.go), so every in_progress row of the
 * host claimed before this statement belongs to a process that no longer exists: it
 * crashed, or a deploy restart's drain hit its bound. Prod 2026-10-17 00:17:24 on
 * 51.158.248.122: a create claimed in the agent's last poll stayed in_progress while
 * the client waited on a box nothing was building.
 *
 * Only ACKED claims: an unacked one is redelivered by the poll anyway, to this agent.
 * Same rule as the reaper above: re-queue while attempts remain, fail otherwise. */
export async function releasePreviousAgentClaims(hostId: string) {
  const retried = await db.execute(sql`
    UPDATE ${hostCommands}
       SET status = 'pending', picked_at = NULL, acked_at = NULL, attempts = attempts + 1
     WHERE host_id = ${hostId}
       AND status = 'in_progress'
       AND acked_at IS NOT NULL
       AND picked_at < NOW()
       AND attempts + 1 < max_attempts
     RETURNING id, op
  `);
  const failed = await db.execute(sql`
    UPDATE ${hostCommands}
       SET status = 'failed',
           error_message = COALESCE(error_message, '') || ' [reconcile: the host agent restarted while it held this command; it never finished]',
           finished_at = NOW(), attempts = attempts + 1
     WHERE host_id = ${hostId}
       AND status = 'in_progress'
       AND acked_at IS NOT NULL
       AND picked_at < NOW()
     RETURNING id, op, sandbox_id, payload
  `);
  return { retried: retried as unknown as Array<{ id: string; op: string }>, failed: failed as unknown as Array<{ id: string; op: string; sandbox_id: string | null; payload: unknown }> };
}

