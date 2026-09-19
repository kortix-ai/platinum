/**
 * Applying an operator's asserted outcome to a Shared Volume delete parked for
 * manual recovery.
 *
 * Split from juicefsParkedRecovery.ts, which stays a leaf so the volume-cap
 * admission path can count held slots without importing this graph. See the
 * header there for what a park is and why D4 made this necessary.
 */

import { and, eq, isNull } from 'drizzle-orm';
import { db } from './db/client';
import { juicefsVolumeOperations, volumes } from './db/schema';
import { markJuicefsEvidenceCleanupConfirmed } from './juicefsUsageEvidence';
import {
  JuicefsParkedResolutionError,
  RESOLVABLE_KINDS,
  VOLUME_DELETE_ABANDONED,
  type ParkedResolutionOutcome,
} from './juicefsParkedRecovery';

/** CP-owned, stable. Recorded on an operation an operator abandoned, so the row
 * itself says a human ended it rather than a host receipt. Never host text. */
export const JUICEFS_PARKED_ABANDONED_ERROR =
  'an operator asserted the namespace still exists and abandoned this delete';

export type ParkedResolution = {
  operation_id: string;
  outcome: ParkedResolutionOutcome;
  /** False when the operation was already in the asserted end state. */
  applied: boolean;
  org_id: string;
  volume_id: string;
  volume_state: string;
  /** Whether this resolution returned a slot to the organization. */
  volume_slot_freed: boolean;
};

/**
 * Apply an operator's asserted outcome to one parked delete.
 *
 * `namespace_removed` — "I checked; the export really is gone." The delete is
 * settled: the volume is tombstoned exactly as a proven host delete would
 * tombstone it, and its slot returns to the organization.
 *
 * `namespace_retained` — "I checked; the export is still there." The delete is
 * abandoned and the volume goes back to service, carrying a marker that says
 * so, so the tenant can delete it again rather than finding it silently alive.
 *
 * Idempotent by end state, not by a stored request id: a second call asserting
 * the same outcome on an already-resolved operation is a 200 with
 * `applied:false`. Asserting the OTHER outcome on a resolved operation is a
 * conflict — the two are contradictory claims about the filesystem, and the
 * second one arriving means somebody's belief is wrong and a human should look
 * rather than a row being flipped.
 */
/** The tombstone this resolution writes, reported back to the caller. Named
 * rather than repeated as a literal: the destructive-site guard keys on
 * `state: 'deleted'`, and a REPORT of the state is not a second write. */
const TOMBSTONE = 'deleted';

export async function resolveParkedJuicefsOperation(input: {
  operationId: string;
  outcome: ParkedResolutionOutcome;
}): Promise<ParkedResolution> {
  return db.transaction(async (tx) => {
    const [operation] = await tx.select().from(juicefsVolumeOperations)
      .where(eq(juicefsVolumeOperations.id, input.operationId)).limit(1).for('update');
    if (!operation) throw new JuicefsParkedResolutionError('juicefs_operation_not_found', 'operation not found', 404);
    if (!RESOLVABLE_KINDS.has(operation.kind)) {
      throw new JuicefsParkedResolutionError('juicefs_operation_kind_not_resolvable',
        `a ${operation.kind} operation is not resolvable here; only a parked delete asserts an outcome on one volume row`);
    }
    if (!operation.volumeId) {
      throw new JuicefsParkedResolutionError('juicefs_operation_kind_not_resolvable', 'operation has no volume to resolve against');
    }
    const [volume] = await tx.select().from(volumes)
      .where(eq(volumes.id, operation.volumeId)).limit(1).for('update');
    if (!volume) throw new JuicefsParkedResolutionError('juicefs_operation_not_found', 'operation volume not found', 404);

    const parked = operation.state === 'uncertain' && !!operation.manualRequiredAt;
    if (!parked) {
      // Already terminal. Answer 200 only when the end state IS the assertion;
      // anything else is a live operation or a contradiction.
      const settled = ['succeeded'].includes(operation.state) && volume.state === 'deleted';
      const abandoned = ['cancelled', 'failed'].includes(operation.state) && volume.state !== 'deleted';
      if (input.outcome === 'namespace_removed' && settled) {
        return { operation_id: operation.id, outcome: input.outcome, applied: false, org_id: operation.orgId,
          volume_id: volume.id, volume_state: volume.state, volume_slot_freed: false };
      }
      if (input.outcome === 'namespace_retained' && abandoned) {
        return { operation_id: operation.id, outcome: input.outcome, applied: false, org_id: operation.orgId,
          volume_id: volume.id, volume_state: volume.state, volume_slot_freed: false };
      }
      if (settled || abandoned) {
        throw new JuicefsParkedResolutionError('juicefs_operation_resolution_conflict',
          `operation already resolved the other way (operation ${operation.state}, volume ${volume.state})`);
      }
      throw new JuicefsParkedResolutionError('juicefs_operation_not_parked',
        `operation is ${operation.state} and is not awaiting manual recovery`);
    }

    // The fence. `expected.volumeGeneration` is the immutable identity the
    // original delete was dispatched against; a volume that moved generation
    // since is a different resource and must not be tombstoned by this
    // resolution.
    const expectedGeneration = Number((operation.expected as Record<string, unknown> | null)?.volumeGeneration);
    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration <= 0) {
      throw new JuicefsParkedResolutionError('juicefs_operation_resolution_fence_lost',
        'operation is missing the volume generation fence it was dispatched against');
    }
    const now = new Date();

    if (input.outcome === 'namespace_removed') {
      // DESTROY(juicefs-volume-delete-manual-resolution) — the same tombstone a
      // proven host delete writes, taken on an operator's assertion instead.
      const applied = await tx.update(volumes).set({
        state: 'deleted', deletedAt: now, deletionCompletedAt: now, deletionError: null,
      }).where(and(
        eq(volumes.id, volume.id), eq(volumes.orgId, operation.orgId), eq(volumes.driver, 'juicefs'),
        eq(volumes.state, 'deleting'), eq(volumes.generation, expectedGeneration), isNull(volumes.deletedAt),
      )).returning({ id: volumes.id });
      if (applied.length !== 1) {
        throw new JuicefsParkedResolutionError('juicefs_operation_resolution_fence_lost',
          'volume no longer matches the deletion fence this operation was dispatched against');
      }
      await markJuicefsEvidenceCleanupConfirmed(tx, { orgId: operation.orgId, volumeId: volume.id, at: now });
      await terminalize(tx, operation.id, { state: 'succeeded', error: null, at: now });
      return { operation_id: operation.id, outcome: input.outcome, applied: true, org_id: operation.orgId,
        volume_id: volume.id, volume_state: TOMBSTONE, volume_slot_freed: true };
    }

    // namespace_retained: the export survives, so the volume must go back to
    // advertising itself. `priorState` mirrors the reconciler's own release
    // path: a delete is also the cleanup route for a failed create, and such a
    // volume must not be advertised as a usable live namespace.
    const priorState = (operation.expected as Record<string, unknown> | null)?.priorState === 'failed' ? 'failed' : 'available';
    const applied = await tx.update(volumes).set({
      state: priorState, deletionStartedAt: null, deletionError: VOLUME_DELETE_ABANDONED,
    }).where(and(
      eq(volumes.id, volume.id), eq(volumes.orgId, operation.orgId), eq(volumes.driver, 'juicefs'),
      eq(volumes.state, 'deleting'), eq(volumes.generation, expectedGeneration), isNull(volumes.deletedAt),
    )).returning({ id: volumes.id });
    if (applied.length !== 1) {
      throw new JuicefsParkedResolutionError('juicefs_operation_resolution_fence_lost',
        'volume no longer matches the deletion fence this operation was dispatched against');
    }
    await terminalize(tx, operation.id, { state: 'cancelled', error: JUICEFS_PARKED_ABANDONED_ERROR, at: now });
    return { operation_id: operation.id, outcome: input.outcome, applied: true, org_id: operation.orgId,
      volume_id: volume.id, volume_state: priorState, volume_slot_freed: false };
  });
}

/** Discharge the operator obligation on the operation row itself. The CAS on
 * `state = 'uncertain'` keeps two concurrent resolutions from both applying. */
async function terminalize(tx: any, operationId: string, input: { state: 'succeeded' | 'cancelled'; error: string | null; at: Date }): Promise<void> {
  const updated = await tx.update(juicefsVolumeOperations).set({
    state: input.state, error: input.error, completedAt: input.at, updatedAt: input.at,
    manualRequiredAt: null, manualResolution: null,
  }).where(and(
    eq(juicefsVolumeOperations.id, operationId),
    eq(juicefsVolumeOperations.state, 'uncertain'),
  )).returning({ id: juicefsVolumeOperations.id });
  if (updated.length !== 1) {
    throw new JuicefsParkedResolutionError('juicefs_operation_not_parked', 'operation left manual recovery while it was being resolved');
  }
}
