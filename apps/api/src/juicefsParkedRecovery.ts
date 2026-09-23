/**
 * A Shared Volume delete that parked for manual recovery, made visible and
 * made recoverable.
 *
 * WHAT PARKING IS
 * ---------------
 * `reconcileJuicefsVolumeOperations` gives a lifecycle operation a bounded
 * number of re-drives (juicefsOperationRetry.ts). When the bound is spent and
 * the operation still cannot be terminalized against its own resource, the
 * reconciler refuses to guess: it writes `manual_required_at` +
 * `manual_resolution` onto the still-`uncertain` row and stops. That refusal
 * is correct. A delete whose outcome is unknown must not be rolled back (the
 * namespace may already be gone) and must not be settled (it may still be
 * there).
 *
 * WHAT WENT WRONG WITH IT
 * -----------------------
 * Measured on the two-host rig, 2026-09-19 (defect D4 in
 * verify/unified-volumes-bench/evidence/failure-recovery.md). Three Shared
 * Volume deletes parked. From that moment on:
 *
 *   - the owning organization saw `{"state":"deleting","deletion_error":null}`
 *     for ever — no error, no explanation, nothing to act on;
 *   - retrying the delete answered `409 juicefs_volume_lifecycle_busy`;
 *   - every admin JuiceFS surface was read-only, so an operator could not
 *     clear it either;
 *   - each parked row kept consuming one of the organization's five volume
 *     slots, so the fourth create answered `409 organization has reached its
 *     5 ... volume limit` with no hint that three of the five were held.
 *
 * An operator cleared all three by hand in the database. This module is the
 * alternative to that: a truthful tenant-visible signal, a held-slot-aware
 * cap error, and one explicit, audited, idempotent operator resolution.
 *
 * WHAT THIS MODULE DOES NOT DO
 * ----------------------------
 * It never decides what happened on the filesystem. The whole point of a park
 * is that the control plane cannot know; the operator states the outcome they
 * have verified. Applying that assertion lives in juicefsParkedResolution.ts.
 * There is deliberately no "auto-resolve", no timeout that settles a delete on
 * its own, and no inference from the host's redacted error text.
 *
 * WHY THE SPLIT. This half is a LEAF: drizzle, the db handle, and nothing
 * else. `juicefsVolumeQuota` imports it so the cap can explain held slots, and
 * that admission module sits under every volume-creating route. Pulling the
 * resolution's graph (usage evidence, and through it the control-pool handle)
 * in behind it would widen the module graph of routes that never touch
 * recovery.
 */

import { sql } from 'drizzle-orm';
import { db } from './db/client';

/**
 * The tenant-visible marker for "this delete is parked awaiting an operator".
 *
 * A CODE, not a sentence, and deliberately free of any engine name: it travels
 * on `deletion_error`, which is a public field, and the dashboard turns it
 * into customer copy through `userFacingStorageError` in
 * apps/web/lib/storage-vocabulary.ts. Inventing the wording here would put a
 * second, drifting copy of that sentence in a route.
 *
 * `volume_`-prefixed rather than `juicefs_`-prefixed because it describes a
 * product state a tenant can reason about, not an engine's failure mode — and
 * because the funnel collapses unmapped `juicefs_*` codes to a generic line,
 * which is the opposite of what a state that needs explaining wants.
 */
export const VOLUME_DELETE_AWAITING_RECOVERY = 'volume_delete_awaiting_recovery';

/** Written when an operator abandons a parked delete and returns the volume to
 * service. The volume is usable again and the tenant may delete it again; the
 * marker exists so the delete they asked for is not silently forgotten. */
export const VOLUME_DELETE_ABANDONED = 'volume_delete_abandoned';

/** The two outcomes an operator may assert. There is no third, and no default:
 * guessing between them is exactly what the park exists to prevent. */
export type ParkedResolutionOutcome = 'namespace_removed' | 'namespace_retained';

export class JuicefsParkedResolutionError extends Error {
  constructor(readonly code: string, message: string, readonly status: 404 | 409 = 409) {
    super(message);
    this.name = 'JuicefsParkedResolutionError';
  }
}

/** Parked = the reconciler stopped and asked for a human. Both halves matter:
 * `uncertain` alone is an operation still being re-driven. */
const PARKED = sql`o.state = 'uncertain' AND o.manual_required_at IS NOT NULL`;

/** Only a delete is resolvable through this surface.
 *
 * A parked attach/quiesce/checkpoint has its own fences (attachment leases,
 * checkpoint barriers, recovery epochs) and its own recovery routes; giving
 * them a generic "assert an outcome" button would let an operator release a
 * lease no one verified. A delete's fence is one volume row and one
 * generation, which is small enough to state and check. Other kinds are still
 * LISTED, so nothing is hidden — they are just not resolvable here. */
export const RESOLVABLE_KINDS: ReadonlySet<string> = new Set(['delete']);

export type ParkedOperationView = {
  operation_id: string;
  kind: string;
  state: string;
  org_id: string;
  volume_id: string | null;
  volume_name: string | null;
  volume_state: string | null;
  host_id: string | null;
  attempt: number;
  manual_resolution: string | null;
  /** CP-owned error constant. Operator-facing, so the engine name may appear. */
  error: string | null;
  manual_required_at: string | null;
  created_at: string | null;
  updated_at: string | null;
  /** Seconds the operation has been parked. The number an operator triages on. */
  parked_age_seconds: number;
  /** False for kinds this route refuses to resolve; see RESOLVABLE_KINDS. */
  resolvable: boolean;
  /** True while this row is still holding one of the org's volume slots. */
  holding_volume_slot: boolean;
};

function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  return typeof value === 'string' ? value : null;
}

/** Everything parked right now, newest obligation last so an operator works the
 * oldest first. Admin-facing: engine names and CP error constants are fine
 * here, which is the whole reason this is not a tenant surface. */
export async function listParkedJuicefsOperations(input: { limit?: number } = {}): Promise<ParkedOperationView[]> {
  const limit = Math.min(Math.max(Math.floor(input.limit ?? 100), 1), 500);
  const rows = await db.execute(sql`
    SELECT o.id, o.kind, o.state, o.org_id, o.volume_id, o.host_id, o.attempt,
           o.manual_resolution, o.error, o.manual_required_at, o.created_at, o.updated_at,
           EXTRACT(EPOCH FROM (NOW() - o.manual_required_at))::int AS parked_age_seconds,
           v.name AS volume_name, v.state AS volume_state, v.deleted_at AS volume_deleted_at
      FROM juicefs_volume_operations o
      LEFT JOIN volumes v ON v.id = o.volume_id
     WHERE ${PARKED}
     ORDER BY o.manual_required_at ASC
     LIMIT ${limit}
  `) as Array<Record<string, any>>;
  return rows.map((row) => ({
    operation_id: String(row.id),
    kind: String(row.kind),
    state: String(row.state),
    org_id: String(row.org_id),
    volume_id: row.volume_id ?? null,
    volume_name: row.volume_name ?? null,
    volume_state: row.volume_state ?? null,
    host_id: row.host_id ?? null,
    attempt: Number(row.attempt ?? 0),
    manual_resolution: row.manual_resolution ?? null,
    error: row.error ?? null,
    manual_required_at: iso(row.manual_required_at),
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
    parked_age_seconds: Number(row.parked_age_seconds ?? 0),
    resolvable: RESOLVABLE_KINDS.has(String(row.kind)) && !!row.volume_id,
    holding_volume_slot: row.volume_id != null && row.volume_deleted_at == null,
  }));
}

/**
 * How many of an organization's volume slots are held by a delete that is
 * parked awaiting an operator.
 *
 * Runs on the caller's transaction so the answer is taken under the same
 * advisory lock as the count it explains — a held slot that appeared between
 * the two queries would produce a cap error whose arithmetic does not add up.
 */
export async function heldJuicefsVolumeSlots(tx: {
  execute: (query: any) => Promise<any>;
}, orgId: string): Promise<number> {
  const rows = await tx.execute(sql`
    SELECT count(*)::int AS count
      FROM volumes v
     WHERE v.org_id = ${orgId} AND v.driver = 'juicefs' AND v.deleted_at IS NULL
       AND EXISTS (
         SELECT 1 FROM juicefs_volume_operations o
          WHERE o.volume_id = v.id AND o.kind = 'delete' AND ${PARKED}
       )
  `) as Array<{ count: number }>;
  return Number(rows[0]?.count ?? 0);
}

/**
 * Keep `volumes.deletion_error` telling the truth about parked deletes.
 *
 * WHY A SWEEP AND NOT A WRITE AT PARK TIME. The park happens deep inside the
 * reconciler's completion transaction, which already carries the fence CAS for
 * every kind; the marker is a tenant-presentation concern with no bearing on
 * that fence, and a sweep can also CLEAR the marker when an operation stops
 * being parked (an operator resumes it, the host finally answers), which a
 * one-shot write at park time cannot.
 *
 * Both halves are conservative:
 *   - it only writes over NULL, so a real failure message already on the row
 *     is never replaced by this softer one;
 *   - it only clears its own marker, so nothing else's message is erased.
 */
export async function refreshParkedJuicefsVolumeNotices(): Promise<{ marked: number; cleared: number }> {
  const marked = await db.execute(sql`
    UPDATE volumes v
       SET deletion_error = ${VOLUME_DELETE_AWAITING_RECOVERY}
     WHERE v.driver = 'juicefs' AND v.state = 'deleting' AND v.deleted_at IS NULL
       AND v.deletion_error IS NULL
       AND EXISTS (
         SELECT 1 FROM juicefs_volume_operations o
          WHERE o.volume_id = v.id AND o.kind = 'delete' AND ${PARKED}
       )
     RETURNING v.id
  `) as Array<{ id: string }>;
  const cleared = await db.execute(sql`
    UPDATE volumes v
       SET deletion_error = NULL
     WHERE v.deletion_error = ${VOLUME_DELETE_AWAITING_RECOVERY}
       AND v.deleted_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM juicefs_volume_operations o
          WHERE o.volume_id = v.id AND o.kind = 'delete' AND ${PARKED}
       )
     RETURNING v.id
  `) as Array<{ id: string }>;
  return { marked: marked.length, cleared: cleared.length };
}

const NOTICE_SWEEP_MS = 60_000;
let noticeSweepStarted = false;

/** Leader-only background refresh of the tenant-visible marker. Idempotent, so
 * a second call (a re-election, a test) does not start a second loop. */
export function startJuicefsParkedVolumeNotices(intervalMs = NOTICE_SWEEP_MS): void {
  if (noticeSweepStarted) return;
  noticeSweepStarted = true;
  (async () => {
    while (true) {
      try {
        const { marked, cleared } = await refreshParkedJuicefsVolumeNotices();
        if (marked || cleared) console.log(`[juicefs-parked] delete notices marked=${marked} cleared=${cleared}`);
      } catch (error: any) {
        console.warn(`[juicefs-parked] notice sweep err: ${error?.message}`);
      }
      await Bun.sleep(intervalMs);
    }
  })();
}
