import { sql } from 'drizzle-orm';
import { JuicefsVolumeLimitError } from './juicefsVolumeQuota';

const hash = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function validJuicefsCheckpointDrain(value: unknown, lease: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof lease !== 'string' || !lease) return false;
  const proof = value as Record<string, unknown>;
  return proof.protocolVersion === 2 && proof.runtimeAbi === 'platinum-juicefs-control-v1'
    && typeof proof.clientGeneration === 'string' && uuid.test(proof.clientGeneration)
    && typeof proof.rootGeneration === 'string' && hash.test(proof.rootGeneration)
    && typeof proof.nonce === 'string' && hash.test(proof.nonce)
    && proof.checkpointLeaseId === lease && proof.sealed === true && proof.drained === true;
}

/** The v2 runtime seals a whole client, not just one volume. Serialize active
 * checkpoints across the filesystem so two cross-host barriers cannot acquire
 * clients in opposite orders. The advisory lock covers admission only; the
 * durable parent remains the exclusion after this transaction commits. */
export async function admitJuicefsClientCheckpoint(tx: any, fingerprint: string, operationId: string): Promise<void> {
  const rows = await tx.execute(sql`SELECT pg_try_advisory_xact_lock(
    hashtextextended(${'juicefs-client-checkpoint:' + fingerprint}, 0)) AS acquired`) as Array<{ acquired: boolean }>;
  if (rows[0]?.acquired !== true) {
    throw new JuicefsVolumeLimitError('juicefs_checkpoint_client_busy', 'another checkpoint is being admitted for this filesystem');
  }
  const active = await tx.execute(sql`
    SELECT operation.id FROM juicefs_volume_operations operation
    JOIN volumes volume ON volume.id = operation.volume_id
    WHERE volume.driver = 'juicefs' AND volume.storage_config_fingerprint = ${fingerprint}
      AND operation.kind = 'checkpoint' AND operation.id <> ${operationId}
      AND (operation.state IN ('pending', 'dispatched', 'uncertain')
        OR volume.snapshot_operation_run_id = operation.id)
    LIMIT 1
  `) as Array<{ id: string }>;
  if (active.length) {
    throw new JuicefsVolumeLimitError('juicefs_checkpoint_client_busy', 'another checkpoint still owns this filesystem client barrier');
  }
}
