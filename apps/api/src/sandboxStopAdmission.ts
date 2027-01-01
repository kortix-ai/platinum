import { and, eq, inArray, isNull, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { sandboxes, hostCommands } from './db/schema';
import { policyFor, stopVisibilityTimeoutSql } from './hostCommandPolicy';
import { ulid } from 'ulid';
import { wakeHost } from './commandWake';
import { forgetPreviewRoute } from './previewRouteCache';
import { forkStopKeepsMemory, stopKeepsForkMemoryOrgs } from './config';
import { CDP_PORT, STOP_CLOSE, browserSandboxSql } from './browsers/cdpClose';

type StopState = 'running' | 'starting';

/**
 * Atomically claim a sandbox lifecycle row and publish its stop command.
 *
 * `database` is explicit so request paths use the request pool while the
 * reconciler keeps its reserved control pool. `extraWhere` lets background
 * policies re-check their eligibility inside the winning UPDATE instead of
 * acting on a stale candidate SELECT.
 */
export async function claimAndEnqueueSandboxStop(
  database: any,
  args: {
    sandboxId: string;
    hostId: string;
    fromStates?: StopState[];
    extraWhere?: SQL;
    /** Hints for the host, merged into the payload. `guestHung`: the guest is
     *  not answering, so the host skips the guest sync and every freeze, kills
     *  the VM first and saves the disk crash-consistently (a bounded stop
     *  instead of ~1 min of RPCs to a guest that will not answer).
     *  `discardMemory`: the caller asked for a stop without memory
     *  (`POST /:id/stop {"memory":"discard"}`): the host syncs the guest, keeps
     *  the disk and takes no memory image, so the next start cold-boots.
     *  `keepForkMemory`: a warm fork stops with a memory image too (host
     *  stop_discard_memory.go), and is never sent with discardMemory or
     *  guestHung. For a browser's sandbox (metadata browser_id) it defaults to
     *  flags.fork_stop_keeps_memory. For any other sandbox it is sent only when
     *  its org has stopKeepsForkMemory (flags.sandbox_fork_stop_keeps_memory,
     *  off by default), decided on the claimed row, and `false` withholds it:
     *  the setting is the opt-in to the cost, since a Kortix pool fork of up
     *  to 8 GiB then waits out its prefault gate and writes and uploads its
     *  whole memory image on every stop, as any sandbox's stop does. The host
     *  ignores the hint for a sandbox that is not a warm fork.
     *  `hotPauseS`: a granted org's /pause (hotPause.ts): the host may pause the
     *  VM in place for this many seconds and stop it when they end. Sent only
     *  with a stop that keeps memory, never for a sandbox with GPUs; an older
     *  host ignores it and stops as before. */
    hints?: { guestHung?: boolean; discardMemory?: boolean; keepForkMemory?: boolean; hotPauseS?: number };
  },
): Promise<string | null> {
  const mayKeep = !args.hints?.discardMemory && !args.hints?.guestHung;
  const hotS = mayKeep && Number.isSafeInteger(args.hints?.hotPauseS) && args.hints!.hotPauseS! > 0 ? args.hints!.hotPauseS! : 0;
  // A browser: as before, the caller's word, else flags.fork_stop_keeps_memory.
  const browserKeeps = mayKeep && (args.hints?.keepForkMemory ?? forkStopKeepsMemory());
  // Any other sandbox: its org's setting, on the claimed row's org_id.
  const otherKeeps = mayKeep && args.hints?.keepForkMemory !== false ? orgKeepsForkMemorySql(sql`c.org_id`) : null;
  const keep = sql`jsonb_build_object('keepForkMemory', true)`, none = sql`'{}'::jsonb`;
  const keepForkMemory = !browserKeeps && !otherKeeps ? none
    : sql`CASE WHEN c.gpus > 0 THEN ${none} WHEN c.browser THEN ${browserKeeps ? keep : none}${otherKeeps ? sql` WHEN ${otherKeeps} THEN ${keep}` : sql``} ELSE '{}'::jsonb END`;
  // ONE STATEMENT. This used to be a transaction of five round trips — BEGIN,
  // the guarded UPDATE, a SELECT of ram_mb for the deadline, the command
  // INSERT, COMMIT — on the critical path of every stop. A data-modifying CTE
  // does the same work atomically in one: the claim's RETURNING feeds the
  // INSERT, so a row that was not in a stoppable state produces no command,
  // and the deadline is computed from the claimed row's own ram_mb
  // (stopVisibilityTimeoutSql == stopVisibilityTimeoutS, tested equal).
  // Payload and policy match what enqueueHostCommand would have written for
  // 'sandbox.stop': it is a no-tap op, so there is no egress replay to fold in.
  const conditions: SQL[] = [
    eq(sandboxes.id, args.sandboxId),
    inArray(sandboxes.state, args.fromStates ?? ['running']),
    isNull(sandboxes.deletedAt),
  ];
  if (args.extraWhere) conditions.push(args.extraWhere);
  const policy = policyFor('sandbox.stop');
  const commandId = `cmd_${ulid()}`;
  // `browser`: the claimed sandbox is a browser's. Its stop may keep the fork's
  // memory (keepForkMemory, above), and this process closes its open CDP
  // sockets once the claim committed (browsers/cdpClose.ts), memory kept or not.
  // `org_id`: whose stopKeepsForkMemory decides for any other sandbox.
  const rows = await database.execute(sql`
    WITH claimed AS (
      UPDATE ${sandboxes}
         SET state = 'stopping'
       WHERE ${and(...conditions)!}
      -- ram_mb: the guest's (a burst RAM sandbox's burst_ram_mb above it), what its stop image and the host's prefault wait hold.
      RETURNING ${sandboxes.id} AS id, ${sandboxes.orgId} AS org_id, ${sandboxes.runtime} AS runtime,
                GREATEST(${sandboxes.ramMb}, COALESCE(${sandboxes.burstRamMb}, 0)) AS ram_mb, ${sandboxes.gpus} AS gpus, ${browserSandboxSql()} AS browser
    ), command AS (
      INSERT INTO ${hostCommands} (id, host_id, sandbox_id, op, payload, status, visibility_timeout_s, max_attempts)
      SELECT ${commandId}, ${args.hostId}, c.id, 'sandbox.stop',
             jsonb_build_object('sandboxId', c.id)
               || CASE WHEN c.runtime IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('runtime', c.runtime) END
               || ${args.hints?.guestHung ? sql`jsonb_build_object('guestHung', true)` : sql`'{}'::jsonb`}
               -- A GPU's state cannot be saved: whoever stops such a sandbox, it stops without memory (gpu.ts).
               || ${args.hints?.discardMemory ? sql`jsonb_build_object('discardMemory', true)` : sql`CASE WHEN c.gpus > 0 THEN jsonb_build_object('discardMemory', true) ELSE '{}'::jsonb END`}
               || ${keepForkMemory}${hotS ? sql` || CASE WHEN c.gpus > 0 THEN '{}'::jsonb ELSE jsonb_build_object('hotPauseSec', ${hotS}::int) END` : sql``},
             'pending',
             ${stopVisibilityTimeoutSql(sql`c.ram_mb`)},
             ${policy.maxAttempts}
        FROM claimed c
      RETURNING id
    )
    SELECT command.id AS id, claimed.browser AS browser FROM command, claimed
  `) as Array<{ id: string; browser?: boolean }>;
  const inserted = rows[0]?.id ?? null;
  if (inserted) {
    // The row says `stopping` from here on, so this process stops signing
    // `running` route hints for it at once, not up to a second later
    // (previewRouteCache.ts). Every stop path claims here.
    forgetPreviewRoute(args.sandboxId);
    if (rows[0]?.browser === true) closeCdpSockets(args.sandboxId);
    wakeHost(args.hostId);
  }
  return inserted;
}

/**
 * Whether the org in `orgId` (the claimed row's column) has stopKeepsForkMemory: its own override,
 * else flags.sandbox_fork_stop_keeps_memory (config.ts stopKeepsForkMemoryOrgs). Null when no org
 * has it, so the statement is the one it was before.
 */
function orgKeepsForkMemorySql(orgId: SQL): SQL | null {
  const orgs = stopKeepsForkMemoryOrgs();
  const byFlag = orgs.all ? (orgs.off.length ? notInArray(orgId, orgs.off) : sql`true`) : null;
  if (!orgs.on.length) return byFlag;
  const granted = inArray(orgId, orgs.on);
  return byFlag ? or(granted, byFlag)! : granted;
}

/**
 * A stopping browser's CDP sockets would hang into its frozen guest: this
 * process closes them now, open or still in their handshake (sandboxProxy.ts
 * closePreviewSockets). Their URLs stay valid. Also when the stop keeps the
 * browser's memory (keepForkMemory): Chromium and its tabs come back at the
 * resume, but the socket would hang just the same while the browser is
 * paused; a client reconnects with the same URL, which wakes the browser, and
 * finds the same tabs. Loaded on first use: the stop claim is imported by the
 * reconciler and its tests, which have no preview proxy.
 */
function closeCdpSockets(sandboxId: string): void {
  import('./sandboxProxy')
    .then((m) => m.closePreviewSockets(sandboxId, CDP_PORT, STOP_CLOSE.code, STOP_CLOSE.reason))
    .catch((e: any) => console.warn(`[stop] ${sandboxId}: open CDP sockets not closed: ${e?.message ?? e}`));
}
