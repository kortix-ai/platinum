import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { hostCommands } from './db/schema';
import { BUILD_GATED_OPS_SQL, HOST_BUILD_SLOTS_SQL } from './buildOps';

/**
 * The most sandbox.archive commands a host holds at once. Anything past this
 * stays 'pending' here and is handed out as the host finishes the ones it has.
 *
 * WHY THE CLAIM HAS TO CAP IT. The host runs 2 archives at a time
 * (archiveGate, buildio.go) but starts each one's deadline the moment the
 * command arrives (offloadUploadDeadline, offload_deadline.go), because the
 * reaper's clock starts at picked_at. Every archive the host holds beyond its
 * two slots spends that deadline waiting for a slot. Prod 2026-09-22, node-6:
 * one org archiving right after every stop pushed ~80 archives onto each host.
 * The host drained ~1 a minute, so the tail waited 50 min for a slot, finished
 * its tar, found no time left to upload inside the 3180 s window and threw the
 * work away. Backups share the same two slots, so running sandboxes' backups
 * failed the same way. A pending row carries no deadline, so the queue belongs
 * here, not on the host.
 *
 * The enqueue sites cap themselves (auto-archive 4, drain 12) but
 * POST /v1/sandboxes/:id/archive does not, and neither is a bound on the total.
 * 4 = twice the gate: the next archive is already on the host when a slot
 * frees, and one never waits behind more than one other for a slot.
 */
export const ARCHIVE_CLAIM_INFLIGHT_PER_HOST = 4;

// Builds follow the same rule, capped at the host's build slots (buildGate,
// buildio.go) and not at twice them: a pending build can still be moved to an
// idle host (reconcileQueuedBuilds), one delivered early cannot. Prod
// 2026-10-24: a 2-slot host was handed 8 builds at once; the extras waited up to
// 90 min for a slot on the host, invisible and on the visibility clock.

/** The most command ids one POST /internal/hosts/:id/commands/ack takes (api/hosts.ts). The host acks a poll's whole
 *  batch in one request (host-agent main.go pollLoop), and an ack the route refuses leaves the batch unacked, so it is
 *  handed out again 3 s later: no poll may hand a host more than this. */
export const HOST_COMMAND_ACK_MAX = 64;

/**
 * How many commands one poll claims for a host: the host's own ask (`hostAsk`, the agent's ?max=4) unless
 * hosts.poll_claim_max (`knob`) is 1 or more; then the knob, at most HOST_COMMAND_ACK_MAX.
 *
 * WHY. The agent polls one batch at a time and asks again only once the answer is in, so a host takes its queue 4
 * commands per poll round trip (claim + answer + the agent's next ask). Prod us-east 2026-12-15 06:10Z, 100 creates
 * at once on 2 hosts: 45 and 56 restores reached their hosts in 12 and 14 polls spread over 0.73-0.83 s, claims 17-138
 * ms; a create waited from its commit to the poll that handed it out p50 204 ms, p90 290 ms, while the creates
 * themselves committed over 0.55-0.66 s. A larger batch hands a host what is due in one claim instead of one per 4.
 *
 * It does not change WHAT a host holds, only how many round trips it takes: an agent that got commands asks again at
 * once (no sleep), so a backlog of N was already delivered within N/4 back-to-back polls. Archives and builds keep
 * their own caps inside the claim (ARCHIVE_CLAIM_INFLIGHT_PER_HOST, the host's build slots).
 */
export function pollClaimLimit(hostAsk: number, knob: number): number {
  // Below 1 is off, never LIMIT 0: a claim of nothing would stop every host's delivery.
  if (!(Number.isFinite(knob) && knob >= 1)) return hostAsk;
  return Math.min(Math.floor(knob), HOST_COMMAND_ACK_MAX);
}

/** Hand `hostId` up to `max` of its runnable commands, oldest first, and mark
 *  them in_progress. The ONLY thing that gives a command to a host; the poll
 *  route decides only when it runs. */
export async function claimHostCommands(hostId: string, max: number): Promise<any[]> {
  const rows = await db.execute(claimHostCommandsSql(hostId, max)) as any[];
  for (const r of rows) {
    r.sandbox_env_version = r.sandbox_facts?.env_version ?? null;
    if (r.sandbox_facts?.gpus) r.sandbox_gpus = r.sandbox_facts.gpus;
    if (r.sandbox_facts?.gpu_type) r.sandbox_gpu_type = r.sandbox_facts.gpu_type;
    delete r.sandbox_facts;
  }
  return rows;
}

/**
 * The poll's FIRST claim, answered within `deadlineMs` (hosts.poll_claim_deadline_ms) or as nothing.
 *
 * WHY. A statement sent on a database connection that went silent waits for TCP to give up on it, and a claim is a
 * write, so no read hedge re-sends it (db/readOnlyRetry.ts). The host's poll gives the control plane 3 s to start
 * its answer (host-agent pollHeaderTimeout). Prod 2026-12-09, 100 creates at once: one host's claim had no answer
 * for 3.4 s, its poll had already timed out on the host, so what the claim took was answered to no one, and that
 * host's commands reached it up to 12.5 s after their creates committed (the other hosts: p50 61 ms).
 *
 * A late claim is answered empty (the route answers at once, no long-poll wait, so the host polls again within
 * its loop's pause, on another connection). If the late claim then lands with rows, `onLate` gets them: the route
 * makes them due again (releaseLateClaim) and wakes the host. If it fails, `onLate` gets null (whatever it may
 * have taken is due 3 s after it was picked). An empty one calls nothing. 0: wait, as before.
 */
export async function claimHostCommandsWithin(hostId: string, max: number, deadlineMs: number,
  claim: (hostId: string, max: number) => Promise<any[]> = claimHostCommands,
  onLate?: (rows: any[] | null) => void): Promise<{ rows: any[]; late: boolean }> {
  const p = claim(hostId, max);
  if (!(deadlineMs > 0)) return { rows: await p, late: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((r) => { timer = setTimeout(() => r(null), deadlineMs); (timer as any).unref?.(); });
  try {
    const rows = await Promise.race([p, deadline]);
    if (rows === null) {
      p.then((late) => { if (late.length) onLate?.(late); }, () => onLate?.(null)).catch(() => {});
      return { rows: [], late: true };
    }
    return { rows, late: false };
  } finally { clearTimeout(timer); }
}

/**
 * Make what a late claim took due again at once: each row stays in progress (an unacked row is not proof the host
 * never got it: an earlier poll may have delivered it and its ack be slow, and pending + picked_at NULL means "the
 * host has not taken it" to api/volumes.ts apiCommitCommand and buildScheduler.ts reconcileQueuedBuilds), with its
 * picked_at moved back past the 3 s redelivery line, so the next claim hands it out again; the host keeps one run
 * per command id. Only rows still exactly as that claim left them (in progress, unacked, unfinished, picked at that
 * claim's instant: a later claim that handed one out again moved picked_at). Returns how many were made due.
 */
export async function releaseLateClaim(hostId: string, rows: any[]): Promise<number> {
  const picks = rows.filter((r) => r?.id && r?.picked_at).map((r) => ({ id: String(r.id), ms: new Date(r.picked_at).toISOString() }));
  if (!picks.length) return 0;
  const released = await db.execute(sql`
    UPDATE ${hostCommands} hc SET picked_at = now() - interval '3 seconds 1 millisecond'
      FROM jsonb_to_recordset(${JSON.stringify(picks)}::jsonb) AS x(id text, ms timestamptz)
     WHERE hc.id = x.id AND hc.host_id = ${hostId}
       AND hc.status = 'in_progress' AND hc.acked_at IS NULL AND hc.finished_at IS NULL
       AND date_trunc('milliseconds', hc.picked_at) = x.ms
    RETURNING hc.id`) as any[];
  return released.length;
}

/** The claim statement itself, for claimHostCommands and for a test that
 *  checks how Postgres plans it. */
export function claimHostCommandsSql(hostId: string, max: number) {
  return sql`
    WITH archive_held AS (
      -- Archives the host already has. An unacked row older than 3 s is not
      -- held: the poll below redelivers it, so it competes for a slot instead.
      SELECT COUNT(*)::int AS n FROM ${hostCommands}
       WHERE host_id = ${hostId} AND op = 'sandbox.archive'
         AND status = 'in_progress' AND finished_at IS NULL
         AND (acked_at IS NOT NULL OR picked_at >= now() - interval '3 seconds')
    ), build_held AS (
      SELECT COUNT(*)::int AS n FROM ${hostCommands}
       WHERE host_id = ${hostId} AND op IN ${BUILD_GATED_OPS_SQL}
         AND status = 'in_progress' AND finished_at IS NULL
         AND (acked_at IS NOT NULL OR picked_at >= now() - interval '3 seconds')
    ), build_slots AS (
      SELECT ${HOST_BUILD_SLOTS_SQL} AS n FROM hosts WHERE hosts.id = ${hostId}
    ), unfinished AS MATERIALIZED (
      -- This host's unfinished commands: every row the delete barrier below
      -- can match, and a superset of what runnable hands out. Read once, from
      -- the unfinished partial index. The barrier used to be a subquery
      -- against the whole table, which the planner answered from
      -- host_commands_sbx_idx: every command the sandbox ever had, fetched
      -- from the heap to test finished_at, once per candidate. Prod 2026-10-31:
      -- a long-lived volume sandbox has ~1,600 rows (416 ms to count cold), so
      -- its sandbox.start sat 0.3-2 s between picked_at and the host's ack
      -- (p90 1.26 s) while a fresh sandbox's took 10 ms. MATERIALIZED, so the
      -- planner cannot fold it back into that subquery.
      SELECT id, op, sandbox_id, created_at FROM ${hostCommands}
       WHERE host_id = ${hostId} AND finished_at IS NULL
    ), runnable AS (
      SELECT hc.id, hc.op, hc.created_at FROM ${hostCommands} hc
       WHERE hc.host_id = ${hostId} AND hc.finished_at IS NULL AND (
         hc.status = 'pending'
         OR (hc.status = 'in_progress' AND hc.acked_at IS NULL
             AND hc.picked_at < now() - interval '3 seconds')
       )
       -- A delete is a terminal fence for one sandbox, not just another
       -- host-wide queue item.  It must wait for earlier work on that
       -- sandbox; conversely, work queued after it must wait for the delete.
       -- Without this, a poll could hand a live backup and sandbox.delete to
       -- two goroutines at once.  The host guard then has to refuse the
       -- delete (correctly), but immediate retries only race the same backup.
       --
       -- A bare NOT EXISTS, so Postgres plans it as a hash anti-join on
       -- sandbox_id: linear in this host's unfinished commands. Wrapped in
       -- 'sandbox_id IS NULL OR ...' (which adds nothing: a NULL sandbox_id
       -- equals no barrier row, so NOT EXISTS is already true for it) it was a
       -- per-row scan of the CTE, quadratic in a lost host's backlog.
       AND NOT EXISTS (
         SELECT 1 FROM unfinished barrier
          WHERE barrier.sandbox_id = hc.sandbox_id
            AND (barrier.created_at, barrier.id) < (hc.created_at, hc.id)
            AND (
              hc.op = 'sandbox.delete'
              OR barrier.op = 'sandbox.delete'
            )
       )
    ), archive_next AS (
      -- Chosen from RUNNABLE archives only: one fenced behind a delete must
      -- not take a slot, or it starves the archives that could run.
      SELECT id FROM runnable
       WHERE op = 'sandbox.archive'
       ORDER BY created_at ASC, id ASC
       LIMIT GREATEST(0, ${ARCHIVE_CLAIM_INFLIGHT_PER_HOST} - (SELECT n FROM archive_held))
    ), build_next AS (
      SELECT id FROM runnable
       WHERE op IN ${BUILD_GATED_OPS_SQL}
       ORDER BY created_at ASC, id ASC
       LIMIT GREATEST(0, COALESCE((SELECT n FROM build_slots), 0) - (SELECT n FROM build_held))
    ), picked AS (
      SELECT hc.id FROM ${hostCommands} hc
       -- Keep this row-locking scan host-local even when runnable is materialized.
       WHERE hc.host_id = ${hostId}
         AND hc.id IN (SELECT id FROM runnable)
         AND (hc.op <> 'sandbox.archive' OR hc.id IN (SELECT id FROM archive_next))
         AND (hc.op NOT IN ${BUILD_GATED_OPS_SQL} OR hc.id IN (SELECT id FROM build_next))
         -- Restated on the row itself: runnable is read from the snapshot, and
         -- only these predicates are rechecked once the row lock is taken, so
         -- they are what stop a row a concurrent poll just claimed going twice.
         AND hc.finished_at IS NULL AND (
           hc.status = 'pending'
           OR (hc.status = 'in_progress' AND hc.acked_at IS NULL
               AND hc.picked_at < now() - interval '3 seconds')
         )
       -- User-facing BOOTS (someone is waiting on the box to come up) are handed
       -- out before background byte-movers (backup/archive/fetch_snap/migrate/
       -- warm). Pure created_at-only made a user's create/start queue behind a
       -- wall of background maintenance on a churning host — the dominant source
       -- of the cold-start tail (latency audit 2026-10-13: create queue-wait p90
       -- 6.2 s / max 48 s while execute p90 was only 3.1 s; worst waits were all
       -- on the hosts running one org's archive/backup storm). Within each class
       -- still oldest-first, so FIFO fairness is preserved per class. Background
       -- ops keep their own deadlines, archive cap and host gates, and user boots
       -- are bursty not sustained, so a boot cannot starve maintenance — it only
       -- jumps the queue the moment it arrives, which is exactly the point.
       ORDER BY (CASE WHEN hc.op IN (
                   'sandbox.create','sandbox.start','sandbox.resume',
                   'sandbox.restore','sandbox.restore_from_backup','sandbox.restore_clone',
                   'sandbox.unarchive','sandbox.fork','sandbox.clone'
                 ) THEN 0 ELSE 1 END) ASC,
                hc.created_at ASC
       LIMIT ${max}
       FOR UPDATE SKIP LOCKED
    )
    UPDATE ${hostCommands}
       SET status = 'in_progress', picked_at = now()
     WHERE id IN (SELECT id FROM picked)
     -- The sandbox's facts ride the claim, in one primary-key read per returned row. Its env version, so the poll
     -- can attach a by-reference env from the control plane's cache without another round trip
     -- (hostCommandEnv.ts). attachEnvByRef takes the column off before the host sees the row.
     -- Its GPUs and gpu_type, for the poll to check against the host's (api/hosts.ts withholdWrongGpuBoots).
     RETURNING *, (SELECT json_build_object('env_version', s.env_version, 'gpus', s.gpus, 'gpu_type', s.gpu_type)
                     FROM sandboxes s WHERE s.id = ${hostCommands}.sandbox_id) AS sandbox_facts
  `;
}
