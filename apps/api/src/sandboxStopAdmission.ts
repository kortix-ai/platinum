import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { sandboxes, hostCommands } from './db/schema';
import { policyFor, stopVisibilityTimeoutSql } from './hostCommandPolicy';
import { ulid } from 'ulid';
import { wakeHost } from './commandWake';
import { forgetPreviewRoute } from './previewRouteCache';
import { forkStopKeepsMemory } from './config';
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
     *  stop_discard_memory.go); defaults to flags.fork_stop_keeps_memory, is
     *  never sent with discardMemory or guestHung, and for now only for a
     *  browser's sandbox (metadata browser_id): a Kortix pool fork of up to
     *  8 GiB would wait out its prefault gate and upload the whole image on
     *  every stop. */
    hints?: { guestHung?: boolean; discardMemory?: boolean; keepForkMemory?: boolean };
  },
): Promise<string | null> {
  const askKeepForkMemory = !args.hints?.discardMemory && !args.hints?.guestHung
    && (args.hints?.keepForkMemory ?? forkStopKeepsMemory());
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
  const rows = await database.execute(sql`
    WITH claimed AS (
      UPDATE ${sandboxes}
         SET state = 'stopping'
       WHERE ${and(...conditions)!}
      RETURNING ${sandboxes.id} AS id, ${sandboxes.runtime} AS runtime, ${sandboxes.ramMb} AS ram_mb, ${browserSandboxSql()} AS browser
    ), command AS (
      INSERT INTO ${hostCommands} (id, host_id, sandbox_id, op, payload, status, visibility_timeout_s, max_attempts)
      SELECT ${commandId}, ${args.hostId}, c.id, 'sandbox.stop',
             jsonb_build_object('sandboxId', c.id)
               || CASE WHEN c.runtime IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('runtime', c.runtime) END
               || ${args.hints?.guestHung ? sql`jsonb_build_object('guestHung', true)` : sql`'{}'::jsonb`}
               || ${args.hints?.discardMemory ? sql`jsonb_build_object('discardMemory', true)` : sql`'{}'::jsonb`}
               || ${askKeepForkMemory ? sql`CASE WHEN c.browser THEN jsonb_build_object('keepForkMemory', true) ELSE '{}'::jsonb END` : sql`'{}'::jsonb`},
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
