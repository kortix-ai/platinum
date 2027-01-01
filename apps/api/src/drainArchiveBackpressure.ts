// The drain's archive-to-evacuate path has no back-pressure of its own.
//
// Every reconciler cycle claims up to DRAIN_MIGRATIONS_PER_CYCLE unmovable
// stopped sandboxes (stopped → 'archiving') and queues sandbox.archive for
// each, whatever the host is already doing. A host archives about one a
// minute (tar + zstd + S3 PUT of a multi-GB rootfs); the drain issued four a
// minute. node-5, 2026-09-16 19:26–20:30Z: 171 issued, 59 finished, 153 rows
// sitting in 'archiving' — every one of them answering a tenant's /start with
// 409 for up to two hours instead of the fifteen minutes one archive takes,
// and the host grinding a 150-deep queue on a 92 % disk.
//
// The gate: count the host's archive commands still open and only claim
// enough to fill the allowance. Nothing else changes — the same query, the
// same claim, the same command — so a host that keeps up sees no difference.
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { hostCommands } from './db/schema';

/**
 * Archives a draining host may have open at once. Four times the per-cycle
 * claim: enough that a host that finishes them keeps a full pipeline, small
 * enough that a tenant's box is never stuck 'archiving' behind a long queue.
 */
export const DRAIN_ARCHIVE_INFLIGHT_MAX = 12;

/** sandbox.archive commands on `hostId` that the host has not finished. */
export async function openArchiveCommands(hostId: string): Promise<number> {
  const [row] = await db.execute(sql`
    SELECT count(*)::int AS n FROM ${hostCommands}
     WHERE host_id = ${hostId} AND op = 'sandbox.archive'
       AND status IN ('pending', 'in_progress') AND finished_at IS NULL
  `) as Array<{ n: number }>;
  return Number(row?.n ?? 0);
}

/** How many new archives this cycle may claim on `hostId`: 0 when the host is full. */
export function archiveSlots(open: number, perCycle: number, max = DRAIN_ARCHIVE_INFLIGHT_MAX): number {
  return Math.max(0, Math.min(perCycle, max - open));
}
