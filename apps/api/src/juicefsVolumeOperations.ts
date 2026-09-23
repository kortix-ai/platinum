import { juicefsNamespace } from './juicefsEnvironment';
// Durable idempotency for JuiceFS lifecycle requests.
//
// An HTTP response can be lost after the database commits or while a host is
// executing. The stable operation row is therefore the authority; callers may
// replay the same Idempotency-Key and get the same desired operation rather
// than issuing a second mount/clone/delete command.

import { ulid } from 'ulid';
import { and, eq } from 'drizzle-orm';
import { canonicalJson, sha256hex, IDEM_KEY_MAX, IDEM_KEY_MIN, idemKeyInvalid } from './idempotency';
import { juicefsFilesystemRecoveryEpochs, juicefsVolumeOperations } from './db/schema';

export type JuicefsOperationKind =
  | 'bootstrap' | 'create' | 'resize' | 'attach' | 'detach' | 'quiesce' | 'quota_repair' | 'root_recovery_ack' | 'delete' | 'usage' | 'checkpoint' | 'snapshot_delete' | 'restore'
  | 'git_workspace_create' | 'git_checkpoint' | 'git_restore' | 'git_workspace_delete' | 'git_merge' | 'git_project_usage' | 'git_project_delete' | 'git_project_quota_repair' | 'runtime_recovery_probe' | 'runtime_recovery_abort';

export class JuicefsOperationIdempotencyError extends Error {
  constructor(readonly code: 'idempotency_key_required' | 'idempotency_key_invalid' | 'idempotency_key_reused', message: string) {
    super(message);
    this.name = 'JuicefsOperationIdempotencyError';
  }
}

/** A root-client incident fences the shared filesystem before any normal
 * mutation. Replays remain readable/idempotent; only a fresh unrelated write
 * is rejected. This error deliberately contains no host detail. */
export class JuicefsFilesystemRecoveryFenceError extends Error {
  constructor() {
    super('JuiceFS filesystem recovery is active; new mutations are temporarily fenced');
    this.name = 'JuicefsFilesystemRecoveryFenceError';
  }
}

function mayRunDuringFilesystemRecovery(kind: JuicefsOperationKind): boolean {
  // Only recovery plumbing is allowed to run while the shared root is fenced.
  // A delete/purge can mutate the same namespace and usage can publish a
  // pre-repair reading, so neither is an escape hatch merely because it is
  // often considered "cleanup" elsewhere.
  if (kind === 'detach' || kind === 'quiesce' || kind === 'quota_repair' || kind === 'root_recovery_ack'
    || kind === 'git_project_quota_repair') return true;
  return false;
}

/** Public JuiceFS mutations require a caller-owned key. Generating a new key
 * after an HTTP response is lost turns a retry into a second format/mount/clone
 * request, so only durable internal desired-state dispatch may synthesize its
 * own stable identity. */
export function juicefsOperationKey(header: string | undefined): string {
  const supplied = header?.trim();
  if (!supplied) throw new JuicefsOperationIdempotencyError('idempotency_key_required', 'Idempotency-Key is required for JuiceFS lifecycle mutations; reuse it when retrying this logical operation');
  if (idemKeyInvalid(supplied) || !/^[A-Za-z0-9:_.-]+$/.test(supplied)) {
    throw new JuicefsOperationIdempotencyError('idempotency_key_invalid', `Idempotency-Key must be ${IDEM_KEY_MIN}-${IDEM_KEY_MAX} characters and contain only A-Z a-z 0-9 : _ . -`);
  }
  return supplied;
}

/** Read-only idempotency probe. Call it before any mutable resource guard so a
 * lost response can return the original durable operation after its attachment,
 * snapshot, or workspace has changed state. Fresh admission still uses
 * getOrCreate in the same transaction. */
export async function findJuicefsOperationReplay(tx: any, input: {
  orgId: string;
  kind: JuicefsOperationKind;
  idempotencyKey: string;
  request: Record<string, unknown>;
}): Promise<typeof juicefsVolumeOperations.$inferSelect | null> {
  const [existing] = await tx.select().from(juicefsVolumeOperations).where(and(
    eq(juicefsVolumeOperations.orgId, input.orgId),
    eq(juicefsVolumeOperations.kind, input.kind),
    eq(juicefsVolumeOperations.idempotencyKey, input.idempotencyKey),
  )).limit(1).for('update');
  if (!existing) return null;
  if (existing.requestHash !== sha256hex(canonicalJson(input.request))) {
    throw new JuicefsOperationIdempotencyError('idempotency_key_reused', 'this Idempotency-Key was already used with a different JuiceFS request');
  }
  return existing;
}

/**
 * A public operation can have more than one host-side phase.  The host keeps
 * a durable receipt keyed by `operationId` and deliberately rejects a second
 * command kind under the same key.  Keep the caller-visible parent operation
 * stable while giving every destructive phase a safe, deterministic child
 * receipt identity.  Hyphens are accepted by the host's stable-ID validator;
 * do not use a path-like separator here.
 */
export function juicefsHostStageOperationId(parentOperationId: string, stage: 'create' | 'restore' | 'conservative-init' | 'repair' | 'ack'): string {
  return `${parentOperationId}-${stage}`;
}

/** Use inside the same transaction that writes the desired volume/attachment
 * state and enqueues the command. Request values must be public-safe IDs,
 * quotas, modes and hashes only -- never a filesystem path or storage config. */
export async function getOrCreateJuicefsOperation(tx: any, input: {
  orgId: string;
  kind: JuicefsOperationKind;
  idempotencyKey: string;
  /** Stable caller-visible request used for idempotency hashing. */
  request: Record<string, unknown>;
  /** Immutable host-receipt fence. Dynamic current-state facts belong here,
   * not in `request`, so a retry after completion remains a true replay. */
  expected?: Record<string, unknown>;
  volumeId?: string | null;
  targetVolumeId?: string | null;
  attachmentId?: string | null;
  snapshotId?: string | null;
  gitWorkspaceId?: string | null;
  gitProjectId?: string | null;
  hostId?: string | null;
}): Promise<{ row: typeof juicefsVolumeOperations.$inferSelect; created: boolean }> {
  const requestHash = sha256hex(canonicalJson(input.request));
  // Return a caller's prior durable operation before consulting mutable
  // recovery gates. A lost response must stay replayable even if a root loss
  // happened immediately after the original admission committed.
  const [prior] = await tx.select().from(juicefsVolumeOperations).where(and(
    eq(juicefsVolumeOperations.orgId, input.orgId), eq(juicefsVolumeOperations.kind, input.kind),
    eq(juicefsVolumeOperations.idempotencyKey, input.idempotencyKey),
  )).limit(1).for('update');
  if (prior) {
    if (prior.requestHash !== requestHash) throw new JuicefsOperationIdempotencyError('idempotency_key_reused', 'this Idempotency-Key was already used with a different JuiceFS request');
    return { row: prior, created: false };
  }
  // Public routes already hold their canonical org/resource rows before they
  // reach this helper. Do not take the global epoch row `FOR UPDATE` here: the
  // root-loss recorder deliberately takes epoch -> sorted orgs -> resources,
  // and reversing that order would deadlock an otherwise harmless replay. A
  // read-committed snapshot is sufficient for fresh admission: an incident
  // that commits immediately after this read fences/quiesces this just-created
  // desired row before any later recovery release; any committed incident is
  // rejected here. The durable operation replay above remains authoritative.
  const [recovery] = await tx.select().from(juicefsFilesystemRecoveryEpochs)
    .where(eq(juicefsFilesystemRecoveryEpochs.namespace, juicefsNamespace())).limit(1);
  if (recovery && recovery.state !== 'completed' && !mayRunDuringFilesystemRecovery(input.kind)) {
    // Desired reattach is the one normal lifecycle command that can run in a
    // recovery epoch, but only after the exact global lease comparison. An
    // arbitrary nonempty lease must never bypass the filesystem fence.
    const recoveryOwnedReattach = input.kind === 'attach'
      && typeof input.expected?.quotaRepairLeaseId === 'string'
      && input.expected.quotaRepairLeaseId === recovery.leaseId;
    if (!recoveryOwnedReattach) throw new JuicefsFilesystemRecoveryFenceError();
  }
  // Do not select-then-insert here. Two API workers can both observe a gap
  // before either locks a row. PostgreSQL's unique index is the arbiter;
  // after a conflicting insert waits for the winning transaction, the locked
  // re-read gives the caller that exact operation (or detects a key reuse).
  const inserted = await tx.insert(juicefsVolumeOperations).values({
    id: `jfop_${ulid()}`,
    orgId: input.orgId,
    kind: input.kind,
    idempotencyKey: input.idempotencyKey,
    requestHash,
    expected: input.expected ?? input.request,
    volumeId: input.volumeId ?? null,
    targetVolumeId: input.targetVolumeId ?? null,
    attachmentId: input.attachmentId ?? null,
    snapshotId: input.snapshotId ?? null,
    gitWorkspaceId: input.gitWorkspaceId ?? null,
    gitProjectId: input.gitProjectId ?? null,
    hostId: input.hostId ?? null,
    state: 'pending',
  }).onConflictDoNothing({
    target: [
      juicefsVolumeOperations.orgId,
      juicefsVolumeOperations.kind,
      juicefsVolumeOperations.idempotencyKey,
    ],
  }).returning();
  if (inserted[0]) return { row: inserted[0], created: true };

  const [existing] = await tx.select().from(juicefsVolumeOperations).where(and(
    eq(juicefsVolumeOperations.orgId, input.orgId),
    eq(juicefsVolumeOperations.kind, input.kind),
    eq(juicefsVolumeOperations.idempotencyKey, input.idempotencyKey),
  )).limit(1).for('update');
  if (!existing) throw new Error('JuiceFS idempotency operation disappeared after conflict');
  if (existing.requestHash !== requestHash) {
    throw new JuicefsOperationIdempotencyError('idempotency_key_reused', 'this Idempotency-Key was already used with a different JuiceFS request');
  }
  return { row: existing, created: false };
}
