import { createHash } from 'node:crypto';

// The host command body is intentionally a pure, shared production builder.
// It is dispatched by the admin route and consumed by the Go/Bun wire test.
export function juicefsRuntimeRecoveryAbortHostPayload(input: {
  operationId: string; volumeId: string; organizationId: string; namespaceFingerprint: string; volumeGeneration: number;
  checkpointLeaseId: string; previousClientGeneration: string; clientGeneration: string; filesystemUuid: string;
  recoveryIncidentId: string; recoveryLeaseId: string; recoveryProofDigest: string;
}) {
  return { operationId: input.operationId, volumeId: input.volumeId, organizationId: input.organizationId,
    namespaceFingerprint: input.namespaceFingerprint, volumeGeneration: String(input.volumeGeneration), checkpointLeaseId: input.checkpointLeaseId,
    previousClientGeneration: input.previousClientGeneration, clientGeneration: input.clientGeneration, filesystemUuid: input.filesystemUuid,
    recoveryOperationId: input.operationId, recoveryIncidentId: input.recoveryIncidentId, recoveryLeaseId: input.recoveryLeaseId,
    recoveryProofDigest: input.recoveryProofDigest };
}

// Pure counterpart of the host's versioned checkpoint-abort-effect digest.
// Keep the JSON array and UTF-8 encoding explicit so the wire fixture tests
// serialization rather than a copied expected hash.
export function juicefsCheckpointAbortEffectDigest(input: {
  frozenAggregateDigest: string; perHostProofDigest: string; checkpointFingerprint: string; operationId: string;
}) {
  const digest = (value: string) => typeof value === 'string' && /^[0-9a-f]{64}$/.exec(value)?.[0] === value;
  const operationIDValid = (value: string) => typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/.exec(value)?.[0] === value;
  if (!digest(input.frozenAggregateDigest) || !digest(input.perHostProofDigest) || !digest(input.checkpointFingerprint)
    || !operationIDValid(input.operationId)) {
    throw new Error('checkpoint abort effect authority is incomplete');
  }
  const parts = ['platinum-checkpoint-abort-effect-v1', input.frozenAggregateDigest, input.perHostProofDigest,
    input.checkpointFingerprint, input.operationId];
  return createHash('sha256').update(JSON.stringify(parts), 'utf8').digest('hex');
}
