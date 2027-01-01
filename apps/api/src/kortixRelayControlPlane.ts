// The relay's actual database/queue boundary. No transaction spans a host wait
// or an outbound HTTP call. Reads deliberately bypass every sandbox-row cache.
import { and, eq, sql as expr } from 'drizzle-orm';
import { db } from './db/client';
import { sandboxes } from './db/schema';
import { enqueueHostCommand } from './hostCommandPolicy';
import { wakeHost } from './commandWake';
import { waitForCommand } from './api/_helpers';
import { createKortixRelay, forwardKortixRelay, relayConfig, type RelaySnapshot } from './kortixRelay';

export async function relaySnapshot(id: string): Promise<RelaySnapshot | null> {
  const [row] = await db.select({
    id: sandboxes.id, orgId: sandboxes.orgId, hostId: sandboxes.hostId,
    state: sandboxes.state, runtime: sandboxes.runtime,
    // A JS Date truncates microseconds, so it is NOT a lifecycle fencing token.
    deleted: expr<string | null>`extract(epoch from ${sandboxes.deletedAt})::text`,
    lifecycle: expr<string | null>`extract(epoch from ${sandboxes.lifecycleClaimedAt})::text`,
  }).from(sandboxes).where(eq(sandboxes.id, id)).limit(1);
  return row ?? null;
}

export async function readRelayBinding(hostId: string, sandboxId: string, signal: AbortSignal): Promise<unknown> {
  const id = await db.transaction(async (tx) => {
    // Serialize only these tiny queue admissions across CP replicas. Never
    // wait on a lock a host's command-completion or another service needs.
    const [lock] = await tx.execute<{ locked: boolean }>(expr`SELECT pg_try_advisory_xact_lock(6305, 1) AS locked`);
    if (!lock?.locked || signal.aborted) return null;
    // Read-only commands which lost their caller must not fill a durable queue
    // forever. A late host result is never cached or used by another request.
    await tx.execute(expr`UPDATE host_commands SET status = 'failed', finished_at = now(), error_message = 'relay read expired'
      WHERE op = 'sandbox.kortix_relay_binding' AND status IN ('pending', 'in_progress')
        AND created_at < now() - interval '5 seconds'`);
    const [counts] = await tx.execute<{ active: number; sandbox_active: number; recent: number; sandbox_recent: number }>(expr`
      SELECT count(*) FILTER (WHERE status IN ('pending', 'in_progress'))::int AS active,
        count(*) FILTER (WHERE status IN ('pending', 'in_progress') AND sandbox_id = ${sandboxId})::int AS sandbox_active,
        count(*) FILTER (WHERE created_at > now() - interval '1 second')::int AS recent,
        count(*) FILTER (WHERE created_at > now() - interval '1 second' AND sandbox_id = ${sandboxId})::int AS sandbox_recent
      FROM host_commands WHERE op = 'sandbox.kortix_relay_binding'
        AND (status IN ('pending', 'in_progress') OR created_at > now() - interval '1 second')`);
    if (!counts || counts.active >= 64 || counts.sandbox_active >= 8 || counts.recent >= 64 || counts.sandbox_recent >= 8 || signal.aborted) return null;
    // Placement is checked by live() before and after the read; this admission
    // also refuses a command for a sandbox which moved while waiting for DB.
    const [placed] = await tx.select({ id: sandboxes.id }).from(sandboxes).where(and(eq(sandboxes.id, sandboxId), eq(sandboxes.hostId, hostId), eq(sandboxes.state, 'running'))).limit(1);
    if (!placed || signal.aborted) return null;
    return enqueueHostCommand({ hostId, sandboxId, op: 'sandbox.kortix_relay_binding', payload: { sandboxId } }, tx);
  });
  if (!id) return null;
  wakeHost(hostId); // transactional enqueue is silent until COMMIT
  if (signal.aborted) return null;
  const result = await waitForCommand(id, 3000, 25);
  if (signal.aborted || result?.status !== 'done') return null;
  return result.result;
}

export const kortixRelay = createKortixRelay({ snapshot: relaySnapshot, readBinding: readRelayBinding, config: relayConfig, forward: forwardKortixRelay });
