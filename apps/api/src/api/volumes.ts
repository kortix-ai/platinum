// Volume API — persistent volumes attached to sandboxes.
// v1: local NVMe sparse file per volume, single-attach.
// Survives sandbox stop/start because the file lives at /var/platinum/data/volumes/<id>.ext4
// and is referenced by the sandbox's host_commands payload at create time.

import { Hono } from 'hono';
import { z } from 'zod';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { volumes, volumeAttachments, volumeSnapshots, volumeWriteLeases, hostCommands, hosts, sandboxes, juicefsVolumeOperations, juicefsFilesystemBootstraps, juicefsFilesystemRecoveryEpochs, juicefsGitWorkspaces } from '../db/schema';
import { audit as writeAudit } from '../audit';
import { eq, and, or, sql as sqlExpr, desc, inArray, isNull, getTableColumns } from 'drizzle-orm';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { orgScope, isCrossOrgActor, waitForCommand } from './_helpers';
import type { AuthCtx } from '../auth';
import { openSharedVolumeStorage, SharedVolumeDirectoryTooLargeError, SharedVolumeNotFoundError, SharedVolumePathError, SharedVolumeSnapshotTooLargeError, validateRelativePath, type VolumeObjectStorage } from '../sharedVolumeStorage';
import {
  LixCommitOutcomeUnknownError,
  LixConflictError,
  LixDaemonError,
  LixDurabilityUnprovenError,
  LixInvalidRequestError,
  LixNoRemoteConfiguredError,
  LixPartialReplicaWriteLimitError,
  LixUnsupportedOperationError,
  LixVolumeStorage,
  clampBarrierTimeout,
  lixBackendUnavailableReason,
  lixCheckpointManifestKey,
  lixCommitIdFromManifestKey,
  openLixVolumeStorage,
  openVolumeStorage,
} from '../lixVolumeStorage';
import { sharedVolumesEnabled, sharedVolumeLimits, localVolumesEnabled, juicefsVolumesEnabled, juicefsVolumeLimits, lixVolumesEnabled } from '../config';
import {
  admitLocalVolumeCreate,
  assertLocalSnapshotAdmissionInTransaction,
  assertLocalMountedLimitInTransaction,
  bindLocalVolumeReservation,
  localVolumeLimitResponse,
  releaseLocalVolumeReservation,
} from '../localVolumeQuota';
import {
  admitSharedSnapshot,
  assertMountedVolumeCountInTransaction,
  assertSharedAttachLimitsInTransaction,
  lockSharedVolumeOrgInTransaction,
  createSharedVolumeWithLimits,
  refreshSharedVolumeReservation,
  releaseSharedVolumeReservation,
  reserveSharedVolumeBytes,
  resizeSharedVolumeWithLimits,
  sharedSnapshotManifestReservationBytes,
  sharedVolumeLimitResponse,
} from '../sharedVolumeQuota';
import {
  configuredSharedVolumeFingerprint,
  hostSupportsSharedVolumeConfig,
  hostSupportsSharedVolumeWriteGateway,
  sharedVolumeStorageBindingMatches,
} from '../sharedVolumeHostCapability';
import { wakeHost } from '../commandWake';
import {
  publicSharedVolumeFileEntry,
  publicSharedVolumeFileStat,
  publicVolume,
  publicVolumeAttachment,
  sharedVolumeDownloadHeaders,
  publicVolumeSnapshot,
} from './volumeApiModels';
import { sandboxVolumeMountPathCollision } from '../volumeMountPaths';
import { MAX_REQUEST_BODY_BYTES } from '../limits';
import {
  JUICEFS_GIB,
  JuicefsVolumeLimitError,
  admitJuicefsSnapshot,
  admitJuicefsVolumeCreate,
  assertJuicefsAttachLimitsInTransaction,
  juicefsVolumeLimitResponse,
  lockJuicefsVolumeOrgInTransaction,
} from '../juicefsVolumeQuota';
import {
  readyJuicefsConfigFingerprint,
  juicefsBootstrapConfigFingerprint,
  hostSupportsJuicefs,
  hostSupportsJuicefsGit,
  hostSupportsJuicefsSnapshots,
  hostSupportsJuicefsBootstrap,
  juicefsBootstrapHostSqlGate,
  juicefsHostSqlGate,
  juicefsSnapshotHostSqlGate,
} from '../juicefsHostCapability';
import { findJuicefsOperationReplay, getOrCreateJuicefsOperation, JuicefsFilesystemRecoveryFenceError, JuicefsOperationIdempotencyError, juicefsHostStageOperationId, juicefsOperationKey } from '../juicefsVolumeOperations';
import { sha256hex } from '../idempotency';
import { admitJuicefsClientCheckpoint } from '../juicefsCheckpointProtocol';
import { isUniqueViolation, pgConstraintName } from '../db/pgErrors';

// Keep this aligned with hostCommandPolicy's volume.shared_* visibility
// budget. A shorter HTTP wait is not a failure: the command can still finish
// and the attachment reconciler will then converge the persisted state.
const SHARED_ATTACHMENT_INLINE_WAIT_MS = 60_000;
const DIRECT_UPLOAD_QUOTA_BYTES_PER_GB = 1024 * 1024 * 1024;
const DIRECT_UPLOAD_MAX_OBJECTS = 100_000;

class SharedVolumeSnapshotBusyError extends Error {
  constructor(message = 'shared volume is snapshotting; retry after the operation completes') { super(message); }
}

class SharedVolumeQuotaError extends Error {
  constructor(message: string) { super(message); }
}

/** A rejected JuiceFS attachment must roll back its just-created durable
 * operation. Persisting a cancelled row and returning a generic replay later
 * changes a same-key 409 into 202, which is neither idempotent nor safe for a
 * caller recovering a lost response. The route maps this typed error only
 * after the transaction is rolled back. */
class JuicefsAttachmentAdmissionError extends Error {
  constructor(readonly kind: 'sandbox' | 'host' | 'capture_busy' | 'deleted' | 'locked' | 'lifecycle' | 'collision') {
    super(kind);
  }
}

class SharedVolumeWriteBusyError extends Error {
  constructor() { super('another direct Shared Volume mutation is in progress; retry after it completes'); }
}

function quotaBoundedBody(body: ReadableStream<Uint8Array> | null, maximumBytes: number): ReadableStream<Uint8Array> {
  if (!body) return new ReadableStream({ start(controller) { controller.close(); } });
  const reader = body.getReader();
  let seen = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await reader.read();
      if (next.done) { controller.close(); return; }
      if (seen + next.value.byteLength > maximumBytes) {
        await reader.cancel('declared Content-Length exceeded').catch(() => undefined);
        controller.error(new SharedVolumeQuotaError('request body exceeded declared Content-Length'));
        return;
      }
      seen += next.value.byteLength;
      controller.enqueue(next.value);
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}

async function withReservationHeartbeat<T>(reservationId: string, operation: () => Promise<T>): Promise<T> {
  let heartbeatError: Error | undefined;
  const refresh = async () => {
    try {
      if (!await refreshSharedVolumeReservation(reservationId, 24 * 3600)) {
        heartbeatError = new SharedVolumeQuotaError('Shared Volume quota reservation was lost during provider mutation');
      }
    } catch (error) {
      heartbeatError = new SharedVolumeQuotaError(`Shared Volume quota reservation refresh failed: ${String(error)}`);
    }
  };
  await refresh();
  if (heartbeatError) throw heartbeatError;
  const timer = setInterval(() => {
    void refresh();
  }, 30_000);
  timer.unref?.();
  try {
    const result = await operation();
    await refresh();
    if (heartbeatError) throw heartbeatError;
    return result;
  } finally {
    clearInterval(timer);
  }
}

class SharedVolumeWriteLeaseLostError extends Error {
  constructor() { super('Shared Volume write ownership expired or was revoked; retry the operation'); }
}

export function validateVolumeName(input: string): string {
  const name = input.trim();
  if (!name) throw new Error('volume name must not be empty');
  if (name.length > 128) throw new Error('volume name exceeds 128 characters');
  if (name !== name.normalize('NFC')) throw new Error('volume name must use normalized Unicode');
  if (/\p{Cc}/u.test(name)) throw new Error('volume name contains a control character');
  // Lone UTF-16 surrogates are replaced by the UTF-8 encoder. A round trip
  // preserves every well-formed Unicode scalar (including emoji) exactly.
  const roundTrip = new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(name));
  if (roundTrip !== name) throw new Error('volume name contains malformed Unicode');
  return name;
}

const VolumeName = z.string().transform((value, ctx) => {
  try { return validateVolumeName(value); }
  catch (error) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: String((error as Error).message) });
    return z.NEVER;
  }
});

function isDuplicateVolumeName(error: unknown): boolean {
  return isUniqueViolation(error) && pgConstraintName(error) === 'volumes_org_live_name_ci_uq';
}

export function resolveVolumeCreateName(id: string, type: 'local' | 'shared', name?: string): string {
  if (name) return name;
  if (type === 'shared') throw new Error('name_required');
  // Stable, collision-free compatibility name for pre-named-volume clients.
  // Rename changes only this row; backing keys and Local paths continue to use
  // the immutable volume id.
  return `local-${id}`;
}

// The only value `mount_path` takes when nobody sets one. Kept as a named
// constant (rather than re-typing the literal) so the opt-in derivation
// below can tell "caller didn't ask for a path" apart from "caller asked for
// this exact path AND opted into server-side derivation", which is the one
// combination that has to be rejected rather than silently resolved.
export const DEFAULT_LOCAL_MOUNT_PATH = '/mnt/data';

/** Thrown by `resolveLocalMountPath` when the caller's `mount_path_policy`
 * and `mount_path` contradict each other. Carries a `code` so the route can
 * report a structured error instead of a bare 500/parse failure. */
export class MountPathPolicyConflictError extends Error {
  code = 'mount_path_conflict' as const;
  constructor() { super('mount_path_policy: "volume_id" cannot be combined with an explicit mount_path'); }
}

/**
 * Resolves the mount path a new Local Volume row is written with.
 *
 * Absent (or default) `mount_path_policy` preserves today's behavior exactly
 * — whatever `mount_path` the caller sent (or its schema default) is used
 * unchanged. `mount_path_policy: 'volume_id'` asks the server to derive
 * `/mnt/<id>` from the id it just minted, instead — the id already exists by
 * the time this runs, so the row is never written with the default path and
 * corrected later.
 *
 * The one combination this refuses is both being set to different things:
 * that is a caller contradiction to reject, not a preference to arbitrate
 * silently in either direction.
 */
export function resolveLocalMountPath(
  id: string,
  body: { mount_path: string; mount_path_policy?: 'volume_id' },
): string {
  let path: string;
  if (body.mount_path_policy === 'volume_id') {
    if (body.mount_path !== DEFAULT_LOCAL_MOUNT_PATH) throw new MountPathPolicyConflictError();
    path = `/mnt/${id}`;
  } else {
    path = body.mount_path;
  }
  // Every path this returns must be guest-mountable: the caller inserts the
  // row with exactly this value, and an oversized or malformed path (e.g. a
  // 4096-char string, which `CreateBody.mount_path`'s length cap alone
  // cannot catch every shape of) would otherwise be accepted at create and
  // could never actually be mounted.
  validateGuestMountPath(path);
  return path;
}

type VolumeDriver = 'local' | 'object_fuse' | 'juicefs' | 'lix';

/** Legacy database rows predate the explicit column. Their fallback is their
 * already-established implementation, never JuiceFS and never Lix. */
function volumeDriver(volume: Pick<typeof volumes.$inferSelect, 'type' | 'driver'>): VolumeDriver {
  if (volume.driver === 'local' || volume.driver === 'object_fuse' || volume.driver === 'juicefs' || volume.driver === 'lix') return volume.driver;
  return volume.type === 'shared' ? 'object_fuse' : 'local';
}

/** A caller retry must address the same attachment before any mutable-state
 * check. Never put a freshly minted ULID into an idempotency request hash. */
export function stableJuicefsAttachmentId(orgId: string, idempotencyKey: string): string {
  return `vatt_${sha256hex(`${orgId}\u0000juicefs_attach\u0000${idempotencyKey}`).slice(0, 40)}`;
}

function createVolumeDriver(body: { type?: 'local' | 'shared'; driver?: VolumeDriver }): { type: 'local' | 'shared'; driver: VolumeDriver } {
  const driver = body.driver ?? (body.type === 'shared' ? 'object_fuse' : 'local');
  const type = body.type ?? (driver === 'local' ? 'local' : 'shared');
  if ((driver === 'local' && type !== 'local') || (driver !== 'local' && type !== 'shared')) {
    throw new Error('volume_type_driver_mismatch');
  }
  return { type, driver };
}

// ── EXPERIMENTAL Lix backend (driver = 'lix') ────────────────────────────────
//
// Everything below is additive. No branch here is reachable for a local,
// object_fuse or juicefs volume: each one tests `volumeDriver(v) === 'lix'`
// first, and the Lix grant is a separate config flag that defaults to off.

/** The 409 a Lix-native route returns when it is pointed at another backend.
 * These endpoints are documented as backend-specific; they never silently
 * degrade into a generic answer. */
function lixDriverUnsupported(c: any, driver: VolumeDriver): Response {
  return c.json({
    error: 'this endpoint is specific to the Lix volume backend',
    code: 'driver_unsupported', driver,
  }, 409);
}

/**
 * Map a Lix backend failure onto HTTP.
 *
 * The two contractual codes are exact: an operation Lix cannot perform is 409
 * `lix_unsupported_operation` carrying the verbatim limitation, and an unproven
 * commit is 504 `lix_durability_unproven` carrying `proven: false`. Neither is
 * ever collapsed into a generic 5xx, and no failure is ever answered with 200.
 */
function lixError(c: any, error: unknown): Response | null {
  if (error instanceof LixUnsupportedOperationError) {
    return c.json({ error: error.message, code: error.code, operation: error.operation, reason: error.reason }, 409);
  }
  if (error instanceof LixDurabilityUnprovenError) {
    return c.json({
      error: error.message, code: error.code, proven: false,
      commit_id: error.commitId, elapsed_ms: error.elapsedMs,
      method: error.method, reason: error.reason,
    }, 504);
  }
  if (error instanceof LixNoRemoteConfiguredError) {
    return c.json({ error: error.message, code: error.code }, 409);
  }
  if (error instanceof LixConflictError) {
    // A conflict is the caller's request meeting existing state, so it is a
    // 409 they can act on — never a 502 that reports the backend as broken.
    return c.json({ error: error.message, code: error.code, daemon_code: error.daemonCode, reason: error.reason }, 409);
  }
  if (error instanceof LixInvalidRequestError) {
    // The caller's request, not the backend's fault: 400, never a 502. lixvold
    // enforces path limits the CP's relative-path validator does not (4096-byte
    // paths, 255-byte segments, the reserved /.lix namespace), and the caller
    // needs to see which rule they hit.
    return c.json({ error: error.message, code: error.code, reason: error.reason }, 400);
  }
  if (error instanceof LixPartialReplicaWriteLimitError) {
    // TERMINAL and UNRECOVERABLE. 409 keeps a client retry loop away, but 409
    // is also the status a caller reads as "you are out of room, free some and
    // try again" — which is precisely wrong here: on the rig the wedged replica
    // failed writes, deletes AND reads, so there is nothing the tenant can
    // delete to get out of it. `recoverable: false` says so in the body.
    return c.json({
      error: error.message, code: error.code,
      retryable: false, recoverable: false, reason: error.reason,
    }, 409);
  }
  if (error instanceof LixCommitOutcomeUnknownError) {
    // The write MAY have applied. Saying either "it worked" or "it failed"
    // would be a claim we cannot support, so the ambiguity is the answer.
    return c.json({ error: error.message, code: error.code, outcome_known: false, reason: error.reason }, 502);
  }
  if (error instanceof LixDaemonError) {
    // Do not reflect the daemon's own message: it is an internal component and
    // its errors are not part of any tenant contract. The STATUS is carried,
    // because an anonymous 500 made a misrouted control call undiagnosable.
    if (error.status === 0) {
      return c.json({ error: 'the Lix volume daemon is unreachable', code: 'lix_daemon_unreachable' }, 503);
    }
    return c.json({ error: 'lix volume backend operation failed', code: 'lix_daemon_error', daemon_status: error.status }, 502);
  }
  return null;
}

/** Resolve exactly one authorised Lix volume plus its daemon handle. Shares the
 * ordering of `sharedStorageFor`: existence, then driver, then grant. */
async function lixStorageFor(c: any): Promise<Response | { volume: typeof volumes.$inferSelect; store: LixVolumeStorage }> {
  const auth = c.get('auth') as AuthCtx;
  const [volume] = await db.select().from(volumes).where(and(
    eq(volumes.id, c.req.param('id')),
    orgScope(auth, volumes),
  )).limit(1);
  if (!volume || volume.deletedAt) return c.json({ error: 'volume not found' }, 404);
  const driver = volumeDriver(volume);
  if (driver !== 'lix') return lixDriverUnsupported(c, driver);
  if (!lixVolumesEnabled(volume.orgId, auth.role === 'admin')) return c.json({ error: 'Lix volumes are not enabled for this organization' }, 404);
  // An admin may operate on another org's row; the repository identity must
  // remain the row owner's, never the administrator's org.
  const store = openLixVolumeStorage(volume.orgId, volume.id);
  if (!store) return lixBackendUnavailable(c);
  return { volume, store };
}

/** Public projection of the daemon's SyncStatus. `applied_cursor` and
 * `observed_cursor` are INBOUND server-repository cursors: they are not an
 * acknowledgement of this tenant's own writes, and the field names and the
 * OpenAPI description both say so. Only `last_proven_*` means durable. */
function publicLixSyncStatus(status: {
  mode: string; state: string; appliedCursor: number; observedCursor: number;
  failures: Record<string, unknown>; terminalError: string | null;
  localHeadCommitId: string | null; lastProvenRemoteCommitId: string | null;
  lastProvenAt: string | null; unprovenCommits: number;
}) {
  return {
    mode: status.mode,
    state: status.state,
    applied_cursor: status.appliedCursor,
    observed_cursor: status.observedCursor,
    failures: status.failures,
    terminal_error: status.terminalError,
    local_head_commit_id: status.localHeadCommitId,
    last_proven_remote_commit_id: status.lastProvenRemoteCommitId,
    last_proven_at: status.lastProvenAt,
    unproven_commits: status.unprovenCommits,
  };
}

/**
 * camelCase -> snake_case, keys only, recursively.
 *
 * lixvold and the Lix SDK speak camelCase; this API is snake_case everywhere
 * (and `/sync` already was). A key rename is the whole transformation: no value
 * is touched, no key is dropped, and a field the daemon adds later arrives
 * already converted instead of re-opening the split.
 */
function snakeCaseKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(snakeCaseKeysDeep);
  // Dates and other class instances are values, not records: never walk them.
  if (value === null || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return value;
  const out: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    out[key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()] = snakeCaseKeysDeep(nested);
  }
  return out;
}

/**
 * A history row: `change_type`, `path`, `previous_path`, `size_bytes`,
 * `commit_id`, `previous_commit_id`, `created_at`, `is_checkpoint`. Paths are
 * already tenant-relative and reserved-namespace filtered by the time they
 * arrive here.
 *
 * `affected_path` is added because `path` is "the path AFTER the change" and is
 * therefore legitimately null on a removal — which left a deletion row naming
 * no file at all. It is DERIVED, never invented: `path` when there is one, else
 * `previous_path`, else null. It stays null if the backend supplied neither, so
 * a missing previous path shows up as missing rather than being papered over.
 * `path` itself keeps its exact meaning; overwriting it would make a deletion
 * indistinguishable from a live file and would corrupt a rename, where `path`
 * and `previous_path` are both set and different.
 */
function publicLixHistoryEntry(entry: Record<string, unknown>) {
  const projected = snakeCaseKeysDeep(entry) as Record<string, unknown>;
  const path = typeof projected.path === 'string' ? projected.path : null;
  const previousPath = typeof projected.previous_path === 'string' ? projected.previous_path : null;
  return { ...projected, affected_path: path ?? previousPath };
}

/** A branch: `branch_id`, `name`, `hidden`, `commit_id`,
 * `working_base_commit_id`, `active`. */
function publicLixBranch(branch: Record<string, unknown>) {
  return snakeCaseKeysDeep(branch);
}

/** Which quota pool a direct file mutation is charged to. Per-volume limits
 * are measured against the row itself either way; the pools are separate so an
 * experiment can never consume the object-FUSE product's aggregate budget. */
function reservationDriver(volume: Pick<typeof volumes.$inferSelect, 'type' | 'driver'>): 'object_fuse' | 'lix' {
  return volumeDriver(volume) === 'lix' ? 'lix' : 'object_fuse';
}

function lixBackendUnavailable(c: any): Response {
  return c.json({
    error: 'the Lix volume backend is unavailable',
    code: 'lix_backend_unavailable',
    // A rule and a variable name, never a value and never a credential.
    reason: lixBackendUnavailableReason() ?? 'the Lix backend configuration is incomplete',
  }, 503);
}

/**
 * Per-organization admission for a Lix volume.
 *
 * It reuses the Shared Volume per-org count/size limits but counts ONLY
 * `driver = 'lix'` rows, so an experimental volume can neither consume nor be
 * consumed by the object-FUSE product's budget. `createSharedVolumeWithLimits`
 * is deliberately not reused: its count query and its INSERT are both pinned to
 * `object_fuse`, and widening them would change that product's accounting.
 */
async function insertLixVolumeWithLimits(input: { id: string; orgId: string; name: string; sizeGiB: number }): Promise<void> {
  const limits = sharedVolumeLimits(input.orgId);
  if (input.sizeGiB > limits.sharedVolumeMaxSizeGiB) {
    throw new SharedVolumeQuotaError(`volume size exceeds the ${limits.sharedVolumeMaxSizeGiB} GiB organization limit`);
  }
  await db.transaction(async (tx) => {
    await lockSharedVolumeOrgInTransaction(tx, input.orgId);
    const count = await tx.execute(sqlExpr`
      SELECT count(*)::int AS count FROM ${volumes}
       WHERE org_id = ${input.orgId} AND driver = 'lix'
         AND deletion_completed_at IS NULL
    `) as Array<{ count: number }>;
    if (Number(count[0]?.count ?? 0) >= limits.sharedVolumeMaxCount) {
      throw new SharedVolumeQuotaError(`organization has reached its ${limits.sharedVolumeMaxCount} volume limit`);
    }
    await tx.insert(volumes).values({
      id: input.id, orgId: input.orgId, name: input.name, type: 'shared',
      sizeGb: input.sizeGiB, state: 'pending', backingType: 'lix', mountPath: null,
      driver: 'lix',
      // storage_config_fingerprint stays NULL: it identifies an S3 Shared
      // Volume namespace, and a Lix repository is not one. Every Shared Volume
      // path that reads it also requires driver = 'object_fuse'.
    });
  });
}

function juicefsLifecycleError(c: any, error: unknown): Response | null {
  const limited = juicefsVolumeLimitResponse(error);
  if (limited) return c.json(limited.body, limited.status as any);
  if (error instanceof JuicefsFilesystemRecoveryFenceError) return c.json({ error: error.message, code: 'juicefs_filesystem_recovery_active' }, 409);
  if (error instanceof JuicefsOperationIdempotencyError) return c.json({ error: error.message, code: error.code }, error.code === 'idempotency_key_reused' ? 409 : 400);
  return null;
}

export function publicJuicefsOperation(row: typeof juicefsVolumeOperations.$inferSelect) {
  return {
    id: row.id,
    operation_id: row.id,
    kind: row.kind,
    state: row.state,
    volume_id: row.volumeId ?? null,
    target_volume_id: row.targetVolumeId ?? null,
    attachment_id: row.attachmentId ?? null,
    snapshot_id: row.snapshotId ?? null,
    error: row.error ?? null,
    manual_required: Boolean(row.manualRequiredAt),
    manual_resolution: row.manualRequiredAt ? row.manualResolution ?? null : null,
    created_at: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
    completed_at: row.completedAt instanceof Date ? row.completedAt.toISOString() : row.completedAt ?? null,
  };
}

/**
 * A JuiceFS create REPLAY must look like the create it is replaying.
 *
 * The first call answers the volume — `{id: "vol_…", state, operation_id:
 * "jfop_…"}`. The replay answered the operation row, whose `id` is the
 * OPERATION id, so a client comparing `id` across a retry sees a different
 * resource and concludes its request forked when nothing forked at all. Same
 * identity, same shape; the operation stays reachable under `operation_id` and,
 * in full, under `operation`.
 */
export function juicefsCreateReplayBody(
  operation: typeof juicefsVolumeOperations.$inferSelect,
  volume: { id: string; name: string; sizeGb: number; inodeQuota: number | null; state: string } | null,
) {
  return {
    id: volume?.id ?? operation.volumeId ?? null,
    name: volume?.name ?? null,
    type: 'shared' as const,
    driver: 'juicefs' as const,
    size_gb: volume?.sizeGb ?? null,
    inode_quota: volume?.inodeQuota ?? null,
    state: volume?.state ?? 'pending',
    operation_id: operation.id,
    operation: publicJuicefsOperation(operation),
  };
}

function publicJuicefsOperationSettled(row: Pick<typeof juicefsVolumeOperations.$inferSelect, 'state' | 'manualRequiredAt'>): boolean {
  // This only settles public polling. It never changes the durable resource
  // state: a manual-required receipt leaves all writes/attachments/checkpoint
  // leases fenced until an operator resolves the exact host-side evidence.
  return ['succeeded', 'failed', 'cancelled'].includes(row.state) || Boolean(row.manualRequiredAt);
}

/**
 * The HTTP status a replayed JuiceFS operation gets.
 *
 * 202 means "accepted, still being processed". Every replay answered
 * `succeeded ? 200 : 202`, so replaying a request whose operation had already
 * FAILED — or been cancelled — answered 202 Accepted with `state: "failed"`
 * buried in the body. A client that retries on a transport error, gets a 2xx,
 * and moves on then believes its delete/attach/detach is in flight when nothing
 * is in flight and nothing ever will be.
 *
 * Reproduced as a bulk teardown that left volumes behind with no evidence on
 * the row that a delete had ever been attempted, found only by counting rows
 * afterwards. A settled operation is reported as settled.
 */
export function juicefsReplayStatus(row: Pick<typeof juicefsVolumeOperations.$inferSelect, 'state' | 'manualRequiredAt'>): 200 | 202 {
  return publicJuicefsOperationSettled(row) ? 200 : 202;
}

/**
 * A JuiceFS delete that is refused BEFORE it can be admitted leaves nothing on
 * the volume: no deletion_started_at, no operation row, no deletion_error. The
 * caller is told (503), but if the caller drops that answer the volume is
 * indistinguishable from one nobody ever tried to delete.
 *
 * Record the refusal where a later census can see it. State and
 * deletion_started_at are deliberately untouched — the volume is still fully
 * usable and a later delete still has to pass every fence — and admission
 * clears deletion_error as it always did, so a successful retry erases the
 * note. The text is a fixed code, never host coordinates.
 */
export async function noteJuicefsDeleteRefused(volumeId: string, code: string): Promise<void> {
  await db.update(volumes)
    .set({ deletionError: `delete refused: ${code}` })
    .where(and(eq(volumes.id, volumeId), eq(volumes.driver, 'juicefs'), isNull(volumes.deletionStartedAt), isNull(volumes.deletedAt)))
    .catch(() => undefined);
}


/** Operation polling is an org boundary, not an opaque globally-readable
 * command id. A bare operator token can inspect cross-org lifecycle state;
 * dashboard/admin sessions retain their active organization scope. */
export function canReadJuicefsOperation(auth: AuthCtx, operation: Pick<typeof juicefsVolumeOperations.$inferSelect, 'orgId'>): boolean {
  return operation.orgId === auth.orgId || isCrossOrgActor(auth);
}

// Separate from /volumes/:id so a lost create/restore response has a stable,
// safe polling handle even if the resource is not yet available. `wait_ms` is
// deliberately short: lifecycle convergence remains asynchronous and callers
// must retry the same operation key rather than hold server connections.
export const juicefsVolumeOperationsRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .get('/:id', async (c) => {
    const auth = c.get('auth');
    const waitMs = Math.max(0, Math.min(5_000, Number(c.req.query('wait_ms') ?? 0) || 0));
    const deadline = Date.now() + waitMs;
    let row: typeof juicefsVolumeOperations.$inferSelect | undefined;
    do {
      [row] = await db.select().from(juicefsVolumeOperations).where(and(
        eq(juicefsVolumeOperations.id, c.req.param('id')),
        orgScope(auth, juicefsVolumeOperations),
      )).limit(1);
      // An accepted operation stays readable by its owning organization even
      // when an administrator subsequently disables new JuiceFS admission.
      // Otherwise a global/org gate could strand an active clone, detach, or
      // emergency quiesce without a public recovery handle.
      if (!row || !canReadJuicefsOperation(auth, row)) {
        return c.json({ error: 'JuiceFS operation not found' }, 404);
      }
      if (publicJuicefsOperationSettled(row) || Date.now() >= deadline) break;
      await Bun.sleep(Math.min(100, Math.max(1, deadline - Date.now())));
    } while (true);
    return c.json({ ...publicJuicefsOperation(row!), poll_after_ms: publicJuicefsOperationSettled(row!) ? null : 500 });
  });

function volumeReadableForOrg(row: Pick<typeof volumes.$inferSelect, 'orgId' | 'type' | 'driver'>, isAdmin: boolean): boolean {
  const driver = volumeDriver(row);
  // Gates control new admission and discovery before a resource exists. Once
  // a tenant owns a JuiceFS row it must retain list/read/attachment visibility
  // so disablement cannot hide an in-flight operation or block cleanup.
  if (driver === 'juicefs') return true;
  // The Lix backend is an EXPERIMENT behind an explicit per-org grant. Unlike
  // JuiceFS it has no in-flight durable operation rows to keep observable, so
  // an ungranted organization simply does not see the product at all.
  if (driver === 'lix') return lixVolumesEnabled(row.orgId, isAdmin);
  return driver !== 'object_fuse' || sharedVolumesEnabled(row.orgId, isAdmin);
}

const CreateBody = z.object({
  // Optional only for the legacy Local Volume writer. New callers should
  // always provide a name; Shared Volume creation rejects omission.
  name: VolumeName.optional(),
  type: z.enum(['local', 'shared']).optional(),
  // `driver` is explicit for every new implementation. Existing rows keep a
  // null database driver and retain their original Local/object-FUSE behavior.
  driver: z.enum(['local', 'object_fuse', 'juicefs', 'lix']).optional(),
  size_gb: z.number().int().min(1).max(8192).default(1),
  inode_quota: z.number().int().min(1).max(100_000_000).optional(),
  mount_path: z.string().max(255).default(DEFAULT_LOCAL_MOUNT_PATH),
  // Opt-in, additive: absent (default) preserves today's explicit-mount_path
  // behavior exactly. 'volume_id' asks the server to derive `/mnt/<id>` from
  // the id it mints for this row, in the same insert — so the row can never
  // be written with the default path and corrected later. Callers that don't
  // know the id yet (every dashboard create) send this instead of a path.
  mount_path_policy: z.enum(['volume_id']).optional(),
  // Pin the volume to a specific host. Two ways: pass a sandbox_id (we look
  // up its host) or a host_id directly. Both optional — omit for scheduler
  // pick. Pinning to a sandbox is the common case: the volume only matters
  // if it can attach somewhere, and v1 volumes are host-local.
  sandbox_id: z.string().optional(),
  host_id:    z.string().optional(),
});

export const volumesRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  // Tenant-safe product availability. Feature grants answer whether an
  // organization may use a storage product; this endpoint separately answers
  // whether the backing service can accept a new operation right now. Keep the
  // projection boolean-only: host ids, fingerprints and dependency details
  // belong in the operator JuiceFS surface.
  .get('/availability', async (c) => {
    const auth = c.get('auth');
    const isAdmin = auth.role === 'admin';
    const localEnabled = localVolumesEnabled(auth.orgId, isAdmin);
    const sharedEnabled = sharedVolumesEnabled(auth.orgId, isAdmin);
    const juicefsEnabled = juicefsVolumesEnabled(auth.orgId, isAdmin);
    const sharedAvailable = sharedEnabled && Boolean(configuredSharedVolumeFingerprint());
    let juicefsAvailable = false;

    if (juicefsEnabled) {
      const namespaceFingerprint = await readyJuicefsConfigFingerprint();
      const [recovery] = await db.select({ state: juicefsFilesystemRecoveryEpochs.state }).from(juicefsFilesystemRecoveryEpochs)
        .where(eq(juicefsFilesystemRecoveryEpochs.namespace, 'development')).limit(1);
      // A healthy peer cannot admit new volumes while another host's root
      // incident has fenced the shared filesystem globally.
      if (namespaceFingerprint && (!recovery || recovery.state === 'completed')) {
        const [host] = await db.select({
          juicefsVolumeV: hosts.juicefsVolumeV,
          juicefsConfigFingerprint: hosts.juicefsConfigFingerprint,
        }).from(hosts).where(and(
          eq(hosts.state, 'ready'),
          sqlExpr`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`,
          juicefsHostSqlGate(namespaceFingerprint),
        )).orderBy(desc(hosts.lastHeartbeat)).limit(1);
        juicefsAvailable = hostSupportsJuicefs(host, namespaceFingerprint);
      }
    }

    // EXPERIMENTAL Lix. `enabled` is the organization grant; `available`
    // additionally requires the PT_LIX_* coordinates to resolve (which includes
    // the bucket/prefix isolation rules) AND the daemon to answer its health
    // probe. The probe is bounded and non-throwing: an unreachable daemon makes
    // this endpoint report false, never fail.
    const lixEnabled = lixVolumesEnabled(auth.orgId, isAdmin);
    let lixAvailable = false;
    let lixReason: string | undefined;
    if (!lixEnabled) {
      lixReason = 'the organization has no Lix volume grant';
    } else {
      const configReason = lixBackendUnavailableReason();
      if (configReason) {
        lixReason = configReason;
      } else {
        // Probed against the daemon itself, not a volume: availability is asked
        // before any Lix volume exists.
        const probe = await openLixVolumeStorage(auth.orgId, 'vol_availability_probe')?.health() ?? null;
        if (!probe?.ok) lixReason = 'the Lix volume daemon did not answer its health probe';
        else lixAvailable = true;
      }
    }

    return c.json({
      local: { enabled: localEnabled, available: localEnabled },
      shared: { enabled: sharedEnabled, available: sharedAvailable },
      juicefs: { enabled: juicefsEnabled, available: juicefsAvailable },
      lix: { enabled: lixEnabled, available: lixAvailable, ...(lixReason ? { reason: lixReason } : {}) },
    });
  })

  .post('/', async (c) => {
    const auth = c.get('auth');
    const body = CreateBody.parse(await c.req.json());
    const id = `vol_${ulid()}`;
    let requested: { type: 'local' | 'shared'; driver: VolumeDriver };
    try { requested = createVolumeDriver(body); }
    catch { return c.json({ error: 'local volumes require driver=local and shared volumes require driver=object_fuse, driver=juicefs or driver=lix', code: 'volume_type_driver_mismatch' }, 400); }
    let name: string;
    try { name = resolveVolumeCreateName(id, requested.type, body.name); }
    catch { return c.json({ error: 'name is required for Shared Volumes', code: 'name_required' }, 400); }
    if (!body.name) {
      c.header('Deprecation', 'true');
      c.header('Warning', '299 - "Local Volume creation without name is deprecated; provide name explicitly"');
    }

    if (requested.driver === 'juicefs') {
      let idempotencyKey: string;
      try { idempotencyKey = juicefsOperationKey(c.req.header('idempotency-key')); }
      catch (error) { return juicefsLifecycleError(c, error)!; }
      // A caller retry must recover the same durable request before a later
      // flag, carrier, or host-health change turns an already-accepted create
      // into an unrelated 404/503. This contains caller input only; host
      // identity and namespace fencing belong in the immutable expectation.
      const createRequest = {
        name, sizeGb: body.size_gb, inodeQuota: body.inode_quota ?? null,
        volumeGeneration: 1, driver: 'juicefs' as const,
      };
      const earlyReplay = await db.transaction((tx) => findJuicefsOperationReplay(tx, {
        orgId: auth.orgId, kind: 'create', idempotencyKey, request: createRequest,
      }));
      if (earlyReplay) {
        const [replayed] = earlyReplay.volumeId
          ? await db.select().from(volumes).where(eq(volumes.id, earlyReplay.volumeId)).limit(1) : [];
        return c.json(juicefsCreateReplayBody(earlyReplay, replayed ?? null), juicefsReplayStatus(earlyReplay));
      }
      if (!juicefsVolumesEnabled(auth.orgId, auth.role === 'admin')) return c.json({ error: 'JuiceFS volumes are not enabled for this organization' }, 404);
      if (!body.inode_quota) return c.json({ error: 'inode_quota is required for JuiceFS volumes', code: 'inode_quota_required' }, 400);
      const namespaceFingerprint = await readyJuicefsConfigFingerprint();
      if (!namespaceFingerprint) return c.json({ error: 'JuiceFS Development configuration is unavailable', code: 'juicefs_configuration_unavailable' }, 503);
      const [host] = await db.select({
        id: hosts.id, juicefsVolumeV: hosts.juicefsVolumeV,
        juicefsConfigFingerprint: hosts.juicefsConfigFingerprint,
      }).from(hosts).where(and(
        eq(hosts.state, 'ready'),
        sqlExpr`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`,
        juicefsHostSqlGate(namespaceFingerprint),
      )).orderBy(desc(hosts.lastHeartbeat)).limit(1);
      if (!host || !hostSupportsJuicefs(host, namespaceFingerprint)) {
        return c.json({ error: 'no fresh host advertises the required JuiceFS filesystem', code: 'juicefs_host_incompatible' }, 503);
      }
      let operation: typeof juicefsVolumeOperations.$inferSelect | undefined;
      try {
        const admitted = await admitJuicefsVolumeCreate({
          orgId: auth.orgId, sizeGiB: body.size_gb, inodeQuota: body.inode_quota,
          replay: async (tx) => {
            const replay = await getOrCreateJuicefsOperation(tx, {
              orgId: auth.orgId, kind: 'create', idempotencyKey,
              request: createRequest,
              volumeId: null, hostId: host.id,
            });
            operation = replay.row;
            return !replay.created;
          },
          insertPending: async (tx) => {
            await tx.insert(volumes).values({
              id, orgId: auth.orgId, name, type: 'shared', driver: 'juicefs',
              sizeGb: body.size_gb, inodeQuota: body.inode_quota, state: 'pending',
              backingType: 'juicefs', mountPath: null, storageConfigFingerprint: namespaceFingerprint,
            });
            const created = await getOrCreateJuicefsOperation(tx, {
              orgId: auth.orgId, kind: 'create', idempotencyKey,
              request: createRequest,
              volumeId: id, hostId: host.id,
            });
            // The replay probe intentionally creates the operation before a
            // volume ID exists.  Bind it in the same transaction as the row so
            // a lost response never leaves a durable operation without its
            // resource identity.
            const [bound] = await tx.update(juicefsVolumeOperations).set({ volumeId: id, updatedAt: new Date() })
              .where(eq(juicefsVolumeOperations.id, created.row.id)).returning();
            const persistedOperation = bound ?? created.row;
            operation = persistedOperation;
            const commandId = await enqueueHostCommand({
              hostId: host.id, sandboxId: null, op: 'volume.juicefs_create',
              payload: { volumeId: id, organizationId: auth.orgId, quotaBytes: body.size_gb * JUICEFS_GIB, inodeQuota: body.inode_quota, volumeGeneration: 1, namespaceFingerprint, operationId: persistedOperation.id },
            }, tx);
            await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', updatedAt: new Date() })
              .where(eq(juicefsVolumeOperations.id, persistedOperation.id));
          },
        });
        if (admitted.replayed && operation) {
          const [replayed] = operation.volumeId
            ? await db.select().from(volumes).where(eq(volumes.id, operation.volumeId)).limit(1) : [];
          return c.json(juicefsCreateReplayBody(operation, replayed ?? null), juicefsReplayStatus(operation));
        }
      } catch (error) {
        const response = juicefsLifecycleError(c, error);
        if (response) return response;
        if (isDuplicateVolumeName(error)) return c.json({ error: 'a volume with this name already exists', code: 'duplicate_name' }, 409);
        throw error;
      }
      if (!operation) throw new Error('JuiceFS create operation was not persisted');
      await wakeHost(host.id);
      await audit(auth, 'juicefs_volume.create', id, c, { driver: 'juicefs', size_gib: body.size_gb, inode_quota: body.inode_quota, operation_id: operation.id });
      return c.json({ id, name, type: 'shared', driver: 'juicefs', size_gb: body.size_gb, inode_quota: body.inode_quota, state: 'pending', operation_id: operation.id }, 202);
    }

    if (requested.driver === 'lix') {
      if (!lixVolumesEnabled(auth.orgId, auth.role === 'admin')) return c.json({ error: 'Lix volumes are not enabled for this organization' }, 404);
      const store = openLixVolumeStorage(auth.orgId, id);
      if (!store) return lixBackendUnavailable(c);
      // Row first, as `pending`: a daemon repository that no row references is
      // an orphan nobody can find or delete. The reverse order can only leave a
      // row in `failed`, which the tenant can see and delete.
      try {
        await insertLixVolumeWithLimits({ id, orgId: auth.orgId, name, sizeGiB: body.size_gb });
      } catch (error) {
        if (isDuplicateVolumeName(error)) return c.json({ error: 'a volume with this name already exists', code: 'duplicate_name' }, 409);
        if (error instanceof SharedVolumeQuotaError) return c.json({ error: error.message, code: 'lix_volume_limit' }, 409);
        throw error;
      }
      try {
        const created = await store.createRepository({ sizeBytes: body.size_gb * 1024 ** 3, inodeQuota: body.inode_quota ?? null });
        const info = await store.info();
        await db.update(volumes).set({
          state: 'available',
          lixRepoId: created.lixId ?? null,
          lixBranchId: info.branchId,
          lixHeadCommitId: info.headCommitId,
          lixServerUrl: store.cfg.serverUrl,
        }).where(eq(volumes.id, id));
      } catch (error) {
        // Observable failure, never a silent success and never a silent
        // rollback: the row stays, in `failed`, so the tenant can delete it and
        // the operator can see that the daemon refused.
        await db.update(volumes).set({ state: 'failed', deletionError: 'lix repository creation failed' }).where(eq(volumes.id, id)).catch(() => undefined);
        const mapped = lixError(c, error);
        if (mapped) return mapped;
        throw error;
      }
      await audit(auth, 'lix_volume.create', id, c, { driver: 'lix', size_gib: body.size_gb });
      return c.json({ id, name, type: 'shared', driver: 'lix', size_gb: body.size_gb, state: 'available' }, 201);
    }

    if (requested.driver === 'object_fuse') {
      if (!sharedVolumesEnabled(auth.orgId, auth.role === 'admin')) return c.json({ error: 'shared volumes are not enabled for this organization' }, 404);
      // Validate the dedicated configuration before admitting an otherwise
      // unusable object-backed resource. No host or CAS state is touched.
      const storageConfigFingerprint = configuredSharedVolumeFingerprint();
      if (!storageConfigFingerprint || !openSharedVolumeStorage(auth.orgId, id)) return c.json({ error: 'shared volume object storage is unavailable' }, 503);
      try {
        await createSharedVolumeWithLimits({ id, orgId: auth.orgId, name, sizeGiB: body.size_gb, storageConfigFingerprint });
      } catch (error) {
        const limited = sharedVolumeLimitResponse(error);
        if (limited) return c.json(limited.body, limited.status as any);
        if (isDuplicateVolumeName(error)) return c.json({ error: 'a volume with this name already exists', code: 'duplicate_name' }, 409);
        throw error;
      }
      await audit(auth, 'shared_volume.create', id, c);
      return c.json({ id, name, type: 'shared', driver: 'object_fuse', size_gb: body.size_gb, state: 'available' }, 201);
    }

    // The id was minted above, before this row (or any path) existed, so the
    // derived path is available here — and only here, inside the same
    // request that inserts the row below. It is never computed anywhere the
    // row could be written with the default path first and corrected later.
    let resolvedMountPath: string;
    try { resolvedMountPath = resolveLocalMountPath(id, body); }
    catch (error) {
      if (error instanceof MountPathPolicyConflictError) return c.json({ error: error.message, code: error.code }, 400);
      if (error instanceof SharedVolumePathError) return c.json({ error: error.message }, 400);
      throw error;
    }

    // Resolve the PREFERRED host: explicit host_id > sandbox_id's host >
    // scheduler pick. A preference is not an admission: whichever host we end
    // up naming still has to survive the capacity gate below, under that
    // host's advisory lock, before any row is written.
    let preferHostId: string | undefined;
    if (body.sandbox_id) {
      const [sbx] = await db.select().from(sandboxes).where(and(
        eq(sandboxes.id, body.sandbox_id),
        orgScope(auth, sandboxes),
      )).limit(1);
      if (!sbx) return c.json({ error: 'sandbox not found', sandbox_id: body.sandbox_id }, 404);
      if (!sbx.hostId) return c.json({ error: 'sandbox has no host yet', sandbox_id: body.sandbox_id, state: sbx.state }, 409);
      preferHostId = sbx.hostId;
    } else if (body.host_id) {
      const [h] = await db.select().from(hosts).where(and(eq(hosts.id, body.host_id), eq(hosts.state, 'ready'))).limit(1);
      if (!h) return c.json({ error: 'host not ready', host_id: body.host_id }, 409);
      preferHostId = h.id;
    }

    // Org policy + physical host capacity + the pending row, in ONE
    // transaction. Two replicas racing for the last slot cannot both win it:
    // the org lock serializes the caps and the host lock serializes the disk.
    let admission: Awaited<ReturnType<typeof admitLocalVolumeCreate>>;
    let duplicateName = false;
    try {
      admission = await admitLocalVolumeCreate({
        orgId: auth.orgId,
        userId: auth.userId ?? null,
        isAdmin: auth.role === 'admin',
        sizeGb: body.size_gb,
        preferHostId,
        insertPending: async (tx, hostId) => {
          try {
            await tx.insert(volumes).values({
              id, orgId: auth.orgId, hostId,
              name, type: 'local', sizeGb: body.size_gb, mountPath: resolvedMountPath,
              driver: 'local', state: 'pending',
            });
          } catch (error) {
            if (isDuplicateVolumeName(error)) { duplicateName = true; }
            throw error;
          }
        },
      });
    } catch (error) {
      if (duplicateName) return c.json({ error: 'a volume with this name already exists', code: 'duplicate_name' }, 409);
      const limited = localVolumeLimitResponse(error);
      if (limited) return c.json(limited.body, limited.status as any);
      throw error;
    }
    const host = { id: admission.hostId };
    // Bind the reservation to the row it produced. Until this lands the
    // reservation is anonymous but still counted, so a crash here over-counts
    // (safe) rather than under-counting (an overcommitted host).
    await bindLocalVolumeReservation(admission.reservationId, id);

    const releaseReservation = async () => {
      await releaseLocalVolumeReservation(admission.reservationId).catch((error) => {
        console.error(`[local-volumes] could not release reservation ${admission.reservationId}: ${String(error)}`);
      });
    };

    // Enqueue allocation command. Per-op policy gives volume.create
    // a 60s visibility timeout and 3 max attempts (transient virtio races).
    const cmdId = await enqueueHostCommand({
      hostId: host.id, sandboxId: null,
      op: 'volume.create',
      payload: { volumeId: id, sizeGb: body.size_gb },
    });

    // Wait for completion (≤30s for sparse file alloc — should be near-instant).
    // On every failure/timeout path we HARD-DELETE the volume row: leaving it
    // in 'pending' was the bug that made volumes appear stuck forever in the
    // UI. The host-side ext4 file (if create partially succeeded) is reaped
    // by the reconciler's orphan sweep.
    const cCmd = await waitForCommand(cmdId, 30_000);
    if (!cCmd) {
      // The row is gone, so release the capacity it was holding. A host that
      // completes the command later has its orphan file reaped by the sweep.
      await db.delete(volumes).where(eq(volumes.id, id));
      await releaseReservation();
      return c.json({ error: 'volume create timed out' }, 504);
    }
    if (cCmd.status === 'failed') {
      await db.delete(volumes).where(eq(volumes.id, id));
      await releaseReservation();
      return c.json({ error: 'volume create failed', detail: cCmd.errorMessage }, 500);
    }
    const cResult = (cCmd.result ?? {}) as any;
    const backingPath = cResult.path as string;
    await db.update(volumes).set({ state: 'available', backingPath }).where(eq(volumes.id, id));
    // The durable row now carries this volume's declared capacity in both the
    // org and host accounting, so the admission reservation has done its job.
    await releaseReservation();
    await audit(auth, 'volume.create', id, c);

    // Chain attach when sandbox_id was provided AND that sandbox is running.
    // Means the caller goes from zero to mounted-and-usable in one HTTP call.
    // On attach failure or timeout we leave the volume in 'available' state
    // (it IS allocated and usable) and surface a structured `auto_attach`
    // field so SDKs can branch on error_code instead of parsing strings.
    if (body.sandbox_id) {
      const [sbx] = await db.select().from(sandboxes).where(eq(sandboxes.id, body.sandbox_id)).limit(1);
      if (sbx && sbx.state === 'running' && sbx.hostId === host.id) {
        const attachmentId = `vatt_${ulid()}`;
        let attachCmdId: string;
        try {
          attachCmdId = await db.transaction(async (tx) => {
            const lockedSandbox = await tx.execute(sqlExpr`
              SELECT id, state, host_id, deleted_at
                FROM ${sandboxes}
               WHERE id = ${body.sandbox_id!}
               FOR UPDATE
            `) as Array<{ id: string; state: string; host_id: string | null; deleted_at: Date | null }>;
            const sandboxRow = lockedSandbox[0];
            if (!sandboxRow || sandboxRow.deleted_at || sandboxRow.state !== 'running' || sandboxRow.host_id !== host.id) {
              throw new Error('volume_auto_attach_sandbox_changed');
            }
            if (await sandboxVolumeMountPathCollision(tx, sandboxRow.id, resolvedMountPath)) {
              throw new Error('volume_mount_path_collision');
            }
            // The same ceiling the explicit /attach route takes. Without it,
            // create-with-sandbox_id was a way to mount past the per-sandbox
            // limit simply by creating volumes attached rather than attaching
            // them afterwards.
            await assertLocalMountedLimitInTransaction(tx, { orgId: auth.orgId, sandboxId: sandboxRow.id });
            await tx.update(volumes).set({
              state: 'attaching', attachedTo: body.sandbox_id, mountPath: resolvedMountPath,
            }).where(and(eq(volumes.id, id), eq(volumes.state, 'available')));
            await tx.insert(volumeAttachments).values({
              id: attachmentId,
              volumeId: id,
              sandboxId: body.sandbox_id!,
              hostId: host.id,
              mountPath: resolvedMountPath,
              subpath: '',
              mode: 'rw',
              state: 'pending',
            });
            const operationCommandId = await enqueueHostCommand({
              hostId: host.id, sandboxId: body.sandbox_id, op: 'volume.attach',
              payload: { attachmentId, sandboxId: body.sandbox_id, volumeId: id, backingPath, mountPath: resolvedMountPath },
            }, tx);
            await tx.update(volumeAttachments).set({ operationCommandId, updatedAt: new Date() })
              .where(and(eq(volumeAttachments.id, attachmentId), eq(volumeAttachments.state, 'pending')));
            return operationCommandId;
          });
        } catch (error: any) {
          const collision = error?.code === '23505' || error?.message === 'volume_mount_path_collision';
          const baseResp = { id, name, type: 'local' as const, size_gb: body.size_gb, mount_path: resolvedMountPath, host_id: host.id, state: 'available' as const };
          // The volume itself was created; only the chained attach was refused.
          // Report the real reason instead of a generic dispatch failure.
          const limited = localVolumeLimitResponse(error);
          if (limited) return c.json({ ...baseResp, auto_attach: { ok: false, error_code: limited.body.code.toUpperCase(), detail: limited.body.error } }, 207);
          return c.json({ ...baseResp, auto_attach: { ok: false, error_code: collision ? 'MOUNT_PATH_COLLISION' : 'ATTACH_DISPATCH_FAILED', detail: collision ? 'mount path is already attached on this sandbox' : 'attach could not be queued; the volume remains available' } }, 207);
        }
        const aCmd = await waitForCommand(attachCmdId, 30_000);
        const baseResp = { id, name, type: 'local' as const, size_gb: body.size_gb, mount_path: resolvedMountPath, host_id: host.id };
        if (!aCmd) return c.json({ ...baseResp, attachment_id: attachmentId, state: 'attaching', auto_attach: { ok: false, error_code: 'ATTACH_PENDING', detail: 'attach is still completing asynchronously' } }, 202);
        if (aCmd.status === 'failed') {
          const closed = await db.transaction(async (tx) => {
            const rows = await tx.update(volumeAttachments).set({ state: 'failed', error: aCmd.errorMessage ?? 'attach failed', detachedAt: new Date(), updatedAt: new Date() }).where(and(eq(volumeAttachments.id, attachmentId), eq(volumeAttachments.operationCommandId, attachCmdId), eq(volumeAttachments.state, 'pending'), isNull(volumeAttachments.detachedAt))).returning({ id: volumeAttachments.id });
            if (!rows.length) return false;
            await tx.update(volumes).set({ state: 'available', attachedTo: null }).where(and(eq(volumes.id, id), eq(volumes.state, 'attaching'), eq(volumes.attachedTo, body.sandbox_id!)));
            return true;
          });
          if (!closed) return c.json({ ...baseResp, state: 'available', auto_attach: { ok: false, error_code: 'ATTACH_STATE_CHANGED', detail: 'attachment state changed while the host command completed' } }, 207);
          return c.json({ ...baseResp, state: 'available', auto_attach: { ok: false, error_code: 'ATTACH_FAILED', detail: aCmd.errorMessage ?? 'unknown' } }, 207);
        }
        const aResult = (aCmd.result ?? {}) as any;
        const attached = await db.transaction(async (tx) => {
          const rows = await tx.update(volumeAttachments).set({ state: 'attached', attachedAt: new Date(), error: null, updatedAt: new Date() }).where(and(eq(volumeAttachments.id, attachmentId), eq(volumeAttachments.operationCommandId, attachCmdId), eq(volumeAttachments.state, 'pending'), isNull(volumeAttachments.detachedAt))).returning({ id: volumeAttachments.id });
          if (!rows.length) return false;
          const projected = await tx.update(volumes).set({
            state: 'attached', attachedTo: body.sandbox_id,
            attachedDevicePath: aResult.device_path ?? null,
            attachedAt: new Date(),
          }).where(and(eq(volumes.id, id), eq(volumes.state, 'attaching'), eq(volumes.attachedTo, body.sandbox_id!))).returning({ id: volumes.id });
          if (!projected.length) throw new Error('stale local volume auto-attachment projection');
          return true;
        });
        if (!attached) return c.json({ ...baseResp, state: 'available', auto_attach: { ok: false, error_code: 'ATTACH_STATE_CHANGED', detail: 'attachment state changed while the host command completed' } }, 207);
        await audit(auth, 'volume.attach', id, c);
        return c.json({ ...baseResp, state: 'attached', attached_to: body.sandbox_id, device_path: aResult.device_path, auto_attach: { ok: true } });
      }
      // Sandbox provided but not eligible (deleted, wrong host, not running).
      // Volume is still created; caller can use /attach when ready.
      return c.json({
        id, name, type: 'local', size_gb: body.size_gb, state: 'available',
        mount_path: resolvedMountPath, host_id: host.id,
        auto_attach: { ok: false, error_code: 'SANDBOX_NOT_ELIGIBLE',
          detail: sbx ? `sandbox state=${sbx.state} host=${sbx.hostId} (expected running on ${host.id})` : 'sandbox not found' },
      }, 207);
    }
    return c.json({ id, name, type: 'local', size_gb: body.size_gb, state: 'available', mount_path: resolvedMountPath, host_id: host.id });
  })

  // One CP-owned, durable formatter claim. The common host carrier always has
  // bootstrap-owner disabled; only this lease-bearing command can format.
  .post('/bootstrap', async (c) => {
    const auth = c.get('auth');
    if (auth.role !== 'admin') return c.json({ error: 'admin required' }, 403);
    let idempotencyKey: string;
    try { idempotencyKey = juicefsOperationKey(c.req.header('idempotency-key')); }
    catch (error) { return juicefsLifecycleError(c, error)!; }
    // Bootstrap is global to Development, but its operation remains scoped to
    // the granted administrator's org. Probe before config/carrier checks so
    // a lease accepted before a rollout can still be observed and recovered.
    const bootstrapRequest = { namespace: 'development' };
    const earlyReplay = await db.transaction((tx) => findJuicefsOperationReplay(tx, {
      orgId: auth.orgId, kind: 'bootstrap', idempotencyKey, request: bootstrapRequest,
    }));
    if (earlyReplay) return c.json(publicJuicefsOperation(earlyReplay), juicefsReplayStatus(earlyReplay));
    // Formatting/mount enrollment is not an administrative bypass around the
    // Development beta grant. An explicit granted org must own the durable
    // bootstrap operation before any host-side JuiceFS command is admitted.
    if (!juicefsVolumesEnabled(auth.orgId, true)) return c.json({ error: 'JuiceFS volumes are not enabled for this organization' }, 404);
    const bootstrapConfigFingerprint = juicefsBootstrapConfigFingerprint();
    const filesystemName = process.env.PT_JUICEFS_FILESYSTEM_NAME?.trim();
    if (!bootstrapConfigFingerprint || !filesystemName) return c.json({ error: 'JuiceFS bootstrap configuration is unavailable', code: 'juicefs_bootstrap_configuration_unavailable' }, 503);
    const [candidate] = await db.select({
      id: hosts.id,
      juicefsBootstrapV: hosts.juicefsBootstrapV,
      juicefsBootstrapConfigFingerprint: hosts.juicefsBootstrapConfigFingerprint,
    }).from(hosts).where(and(
      eq(hosts.state, 'ready'),
      sqlExpr`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`,
      juicefsBootstrapHostSqlGate(bootstrapConfigFingerprint),
    )).orderBy(desc(hosts.lastHeartbeat)).limit(1);
    if (!candidate || !hostSupportsJuicefsBootstrap(candidate, bootstrapConfigFingerprint)) {
      return c.json({ error: 'no fresh Development host advertises the required JuiceFS bootstrap carrier', code: 'juicefs_bootstrap_host_unavailable' }, 503);
    }
    let outcome: any;
    try {
      outcome = await db.transaction(async (tx) => {
      const existingRows = await tx.select().from(juicefsFilesystemBootstraps).where(eq(juicefsFilesystemBootstraps.namespace, 'development')).limit(1).for('update');
      let bootstrap = existingRows[0];
      if (!bootstrap) {
        [bootstrap] = await tx.insert(juicefsFilesystemBootstraps).values({ namespace: 'development', bootstrapConfigFingerprint, filesystemName, state: 'uninitialized' }).returning();
      }
      if (bootstrap!.state === 'ready' && bootstrap!.storageIdentityHash && /^[0-9a-f]{64}$/.test(bootstrap!.storageIdentityHash)) {
        return { kind: 'ready' as const, bootstrap: bootstrap! };
      }
      // This covers a rolling CP where a legacy ready row survived until the
      // 0088 migration runs. Keep the prior owner/UUID for host-side adoption
      // but revoke every ready/scheduling implication before a new lease can
      // ask that host to prove the exact redacted storage identity.
      if (bootstrap!.state === 'ready') {
        await tx.update(juicefsFilesystemBootstraps).set({
          state: 'failed', bootstrapOwnerHostId: null, leaseId: null, leaseExpiresAt: null,
          error: 'storage identity hash required after upgrade', updatedAt: new Date(),
        }).where(eq(juicefsFilesystemBootstraps.namespace, 'development'));
        bootstrap = { ...bootstrap!, state: 'failed', bootstrapOwnerHostId: null, leaseId: null, leaseExpiresAt: null, storageIdentityHash: null };
      }
      if (bootstrap!.bootstrapConfigFingerprint !== bootstrapConfigFingerprint || bootstrap!.filesystemName !== filesystemName) return { kind: 'mismatch' as const };
      const leaseExpired = bootstrap!.state === 'formatting' && (!bootstrap!.leaseExpiresAt || bootstrap!.leaseExpiresAt <= new Date());
      const replay = await getOrCreateJuicefsOperation(tx, { orgId: auth.orgId, kind: 'bootstrap', idempotencyKey, request: bootstrapRequest, expected: { namespace: 'development', bootstrapConfigFingerprint, filesystemName }, hostId: bootstrap!.bootstrapOwnerHostId ?? candidate.id });
      if (!replay.created) return { kind: 'replay' as const, operation: replay.row };
      // A new idempotency key while a lease is live must not leave a
      // cancelled operation behind. Throwing rolls back the just-created
      // operation, so only the original key can observe/recover the active
      // formatter and every competing key sees the same 409.
      if (bootstrap!.state === 'formatting' && !leaseExpired) {
        throw new JuicefsVolumeLimitError('juicefs_bootstrap_busy', 'a different JuiceFS bootstrap lease is active');
      }
      if (leaseExpired) {
        await tx.update(juicefsVolumeOperations).set({ state: 'uncertain', error: 'bootstrap lease expired; awaiting idempotent verification', updatedAt: new Date() }).where(and(eq(juicefsVolumeOperations.hostId, bootstrap!.bootstrapOwnerHostId!), eq(juicefsVolumeOperations.kind, 'bootstrap'), eq(juicefsVolumeOperations.state, 'dispatched')));
        await tx.update(juicefsFilesystemBootstraps).set({ state: 'uninitialized', bootstrapOwnerHostId: null, leaseId: null, leaseExpiresAt: null, error: 'previous bootstrap lease expired', updatedAt: new Date() }).where(eq(juicefsFilesystemBootstraps.namespace, 'development'));
        bootstrap = { ...bootstrap!, state: 'uninitialized', bootstrapOwnerHostId: null, leaseId: null, leaseExpiresAt: null };
      }
      const leaseId = `jflease_${ulid()}`;
      const ownerHostId = bootstrap!.bootstrapOwnerHostId ?? candidate.id;
      const commandId = await enqueueHostCommand({ hostId: ownerHostId, sandboxId: null, op: 'volume.juicefs_bootstrap', payload: { bootstrapNamespace: 'development', bootstrapFingerprint: bootstrapConfigFingerprint, leaseId, operationId: replay.row.id } }, tx);
      const [operation] = await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() }).where(eq(juicefsVolumeOperations.id, replay.row.id)).returning();
      await tx.update(juicefsFilesystemBootstraps).set({ state: 'formatting', bootstrapOwnerHostId: ownerHostId, leaseId, leaseExpiresAt: new Date(Date.now() + 10 * 60_000), error: null, updatedAt: new Date() }).where(eq(juicefsFilesystemBootstraps.namespace, 'development'));
      return { kind: 'ok' as const, operation: operation!, hostId: ownerHostId };
      });
    } catch (error) {
      const response = juicefsLifecycleError(c, error);
      if (response) return response;
      throw error;
    }
    if (outcome.kind === 'ready') return c.json({ namespace: 'development', state: 'ready', filesystem_name: outcome.bootstrap.filesystemName, filesystem_uuid: outcome.bootstrap.filesystemUuid }, 200);
    if (outcome.kind === 'mismatch') return c.json({ error: 'recorded JuiceFS bootstrap identity does not match Development configuration', code: 'juicefs_bootstrap_identity_mismatch' }, 409);
    if (outcome.kind === 'replay') return c.json(publicJuicefsOperation(outcome.operation), juicefsReplayStatus(outcome.operation));
    wakeHost(outcome.hostId);
    await audit(auth, 'juicefs_filesystem.bootstrap', 'development', c, { operation_id: outcome.operation.id });
    return c.json(publicJuicefsOperation(outcome.operation), 202);
  })

  .get('/', async (c) => {
    const auth = c.get('auth');
    const includeDeleted = c.req.query('include_deleted') === 'true';
    const includeDeleting = c.req.query('include_deleting') === 'true';
    const scope = orgScope(auth, volumes);
    const where = includeDeleted
      ? scope
      : includeDeleting
        ? and(scope, sqlExpr`(deleted_at IS NULL OR (type = 'shared' AND deletion_started_at IS NOT NULL AND deletion_completed_at IS NULL))`)!
        : and(scope, sqlExpr`deleted_at IS NULL`)!;
    const rows = await db.select({
      ...getTableColumns(volumes),
      // Qualify the outer column. `${volumes.id}` renders as a bare "id",
      // which inside this subquery binds to volume_attachments' own id — so the
      // predicate became a.volume_id = a.id, matched nothing, and every volume
      // reported attachment_count 0 while genuinely attached. Silent, because a
      // correlated subquery that resolves to the wrong table is still valid SQL.
      activeAttachmentCount: sqlExpr<number>`(
        SELECT count(*)::int FROM ${volumeAttachments} a
         WHERE a.volume_id = ${volumes}.id AND a.detached_at IS NULL
      )`,
    }).from(volumes).where(where).orderBy(desc(volumes.createdAt)).limit(200);
    // A Shared Volume grant is per owning organization. This is
    // intentionally applied after the org-scoped lookup rather than relying on
    // a request-role bypass: an administrator listing multiple organizations
    // must not discover or operate an ungranted org's Shared Volume surface.
    return c.json(rows
      .filter((row) => volumeReadableForOrg(row, auth.role === 'admin'))
      .map(publicVolume));
  })

  // Names are organization-unique case-insensitively. Resolve by name
  // directly so named-volume clients do not rely on the 200-row list cap.
  .get('/by-name', async (c) => {
    const auth = c.get('auth');
    const rawName = c.req.query('name');
    if (!rawName) return c.json({ error: 'name is required' }, 400);
    let name: string;
    try { name = validateVolumeName(rawName); }
    catch (error) { return c.json({ error: String((error as Error).message) }, 400); }
    const [row] = await db.select({
      ...getTableColumns(volumes),
      // Qualify the outer column. `${volumes.id}` renders as a bare "id",
      // which inside this subquery binds to volume_attachments' own id — so the
      // predicate became a.volume_id = a.id, matched nothing, and every volume
      // reported attachment_count 0 while genuinely attached. Silent, because a
      // correlated subquery that resolves to the wrong table is still valid SQL.
      activeAttachmentCount: sqlExpr<number>`(
        SELECT count(*)::int FROM ${volumeAttachments} a
         WHERE a.volume_id = ${volumes}.id AND a.detached_at IS NULL
      )`,
    }).from(volumes).where(and(
      sqlExpr`LOWER(${volumes.name}) = LOWER(${name})`,
      orgScope(auth, volumes),
      sqlExpr`${volumes.deletedAt} IS NULL`,
    )).limit(1);
    if (!row || !volumeReadableForOrg(row, auth.role === 'admin')) {
      return c.json({ error: 'volume not found' }, 404);
    }
    return c.json(publicVolume(row));
  })

  // Shared Volumes have many concurrent attachment records. Expose the active
  // set directly instead of projecting the legacy local `attached_to` column;
  // callers need host, mount path, subpath, mode and errors to diagnose a
  // mount without having to infer anything from sandbox state.
  .get('/:id/attachments', async (c) => {
    const auth = c.get('auth');
    const [v] = await db.select().from(volumes).where(and(
      eq(volumes.id, c.req.param('id')),
      orgScope(auth, volumes),
    )).limit(1);
    if (!v) return c.json({ error: 'volume not found' }, 404);
    if (!volumeReadableForOrg(v, auth.role === 'admin')) return c.json({ error: 'volume storage driver is not enabled for this organization' }, 404);
    const includeDetached = c.req.query('include_detached') === 'true';
    const includeManual = c.req.query('include_manual') === 'true';
    const rows = await db.select().from(volumeAttachments).where(and(
      eq(volumeAttachments.volumeId, v.id),
      ...(includeDetached ? [] : [sqlExpr`${volumeAttachments.detachedAt} is null`]),
    )).orderBy(desc(volumeAttachments.createdAt)).limit(200);
    if (!includeManual || !rows.length) return c.json(rows.map(publicVolumeAttachment));
    // Surface WHY an attachment is stuck instead of leaving a caller to
    // infer it from a bare 409 on detach/delete: the most recent operation
    // that reached `manual_required_at` for each row, if any. Read-only and
    // additive -- an attachment with no such operation is unchanged.
    const attachmentIds = rows.map((r) => r.id);
    const ops = await db.select().from(juicefsVolumeOperations).where(and(
      inArray(juicefsVolumeOperations.attachmentId, attachmentIds),
      sqlExpr`${juicefsVolumeOperations.manualRequiredAt} is not null`,
    )).orderBy(desc(juicefsVolumeOperations.updatedAt));
    const latestByAttachment = new Map<string, typeof ops[number]>();
    for (const op of ops) {
      if (op.attachmentId && !latestByAttachment.has(op.attachmentId)) latestByAttachment.set(op.attachmentId, op);
    }
    return c.json(rows.map((row) => {
      const pub = publicVolumeAttachment(row);
      const op = latestByAttachment.get(row.id);
      return op ? { ...pub, manual_operation: publicJuicefsOperation(op) } : pub;
    }));
  })

  .get('/:id', async (c) => {
    const auth = c.get('auth');
    // Carry the same active-attachment count the list and by-name routes carry.
    // A bare select() left this route serving attachment_count 0 with an empty
    // attachments array while the other two reported the real number, so a
    // client that read one volume saw it as unattached and a client that listed
    // saw it attached. Same correlated-subquery shape, and the outer column is
    // qualified for the same reason it is there.
    const [v] = await db.select({
      ...getTableColumns(volumes),
      activeAttachmentCount: sqlExpr<number>`(
        SELECT count(*)::int FROM ${volumeAttachments} a
         WHERE a.volume_id = ${volumes}.id AND a.detached_at IS NULL
      )`,
    }).from(volumes).where(and(
      eq(volumes.id, c.req.param('id')),
      orgScope(auth, volumes),
    )).limit(1);
    if (!v || v.deletedAt || !volumeReadableForOrg(v, auth.role === 'admin')) {
      return c.json({ error: 'not found' }, 404);
    }
    return c.json(publicVolume(v));
  })

  .patch('/:id', async (c) => {
    const auth = c.get('auth');
    const { name } = z.object({ name: VolumeName }).parse(await c.req.json());
    const [v] = await db.select().from(volumes).where(and(eq(volumes.id, c.req.param('id')), orgScope(auth, volumes), sqlExpr`deleted_at IS NULL`)).limit(1);
    if (!v) return c.json({ error: 'volume not found' }, 404);
    if (!volumeReadableForOrg(v, auth.role === 'admin')) return c.json({ error: 'volume storage driver is not enabled for this organization' }, 404);
    // A volume already mid-delete (deletionStartedAt set, or in a
    // lifecycle-owned state) must not accept a rename: the row is either
    // about to disappear or is not yet a stable resource, and renaming it
    // out from under that transition serves no caller.
    if (v.deletionStartedAt || ['deleting', 'pending', 'restoring'].includes(v.state)) {
      return c.json({ error: 'volume is mid-delete or not yet available', code: 'juicefs_volume_lifecycle_busy', state: v.state }, 409);
    }
    try {
      await db.update(volumes).set({ name }).where(eq(volumes.id, v.id));
    } catch (error) {
      if (isDuplicateVolumeName(error)) return c.json({ error: 'a volume with this name already exists', code: 'duplicate_name' }, 409);
      throw error;
    }
    await audit(auth, 'volume.rename', v.id, c);
    return c.json({ id: v.id, name, type: v.type });
  })

  .post('/:id/resize', async (c) => {
    const auth = c.get('auth');
    const body = z.object({ size_gb: z.number().int().min(1).max(8192) }).parse(await c.req.json().catch(() => ({})));
    const [v] = await db.select().from(volumes).where(and(eq(volumes.id, c.req.param('id')), orgScope(auth, volumes))).limit(1);
    if (!v) return c.json({ error: 'volume not found' }, 404);
    if (volumeDriver(v) === 'lix') {
      if (!lixVolumesEnabled(v.orgId, auth.role === 'admin')) return c.json({ error: 'Lix volumes are not enabled for this organization' }, 404);
      // Refused, not faked: changing only the declared `size_gb` here would
      // advertise a quota the backend does not hold.
      return c.json({
        error: 'the Lix volume backend cannot perform resize', code: 'lix_unsupported_operation', operation: 'resize',
        reason: 'lixvold registers a repository size at creation and exposes no quota mutation endpoint; a Lix volume cannot be resized in place',
      }, 409);
    }
    if (v && volumeDriver(v) === 'juicefs') {
      let idempotencyKey: string; try { idempotencyKey = juicefsOperationKey(c.req.header('idempotency-key')); } catch (error) { return juicefsLifecycleError(c, error)!; }
      const resizeRequest = { volumeId: v.id, sizeGb: body.size_gb };
      const earlyReplay = await db.transaction((tx) => findJuicefsOperationReplay(tx, {
        orgId: v.orgId, kind: 'resize', idempotencyKey, request: resizeRequest,
      }));
      if (earlyReplay) return c.json(publicJuicefsOperation(earlyReplay), juicefsReplayStatus(earlyReplay));
      if (!juicefsVolumesEnabled(v.orgId, auth.role === 'admin')) return c.json({ error: 'JuiceFS volumes are not enabled for this organization' }, 404);
      // JuiceFS itself is the hard enforcement boundary.  Lowering below
      // current use is valid: it prevents further growth while preserving
      // POSIX reads and deletes so tenants can recover without an operator.
      const namespaceFingerprint = await readyJuicefsConfigFingerprint();
      if (!namespaceFingerprint || v.storageConfigFingerprint !== namespaceFingerprint) return c.json({ error: 'JuiceFS storage configuration does not match the volume namespace', code: 'juicefs_storage_mismatch' }, 503);
      const [host] = await db.select({ id: hosts.id, juicefsVolumeV: hosts.juicefsVolumeV, juicefsConfigFingerprint: hosts.juicefsConfigFingerprint }).from(hosts).where(and(eq(hosts.state, 'ready'), sqlExpr`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsHostSqlGate(namespaceFingerprint))).limit(1);
      if (!host || !hostSupportsJuicefs(host, namespaceFingerprint)) return c.json({ error: 'no fresh host advertises the required JuiceFS filesystem', code: 'juicefs_host_incompatible' }, 503);
      let operation: typeof juicefsVolumeOperations.$inferSelect;
      try {
      operation = await db.transaction(async (tx) => {
        await lockJuicefsVolumeOrgInTransaction(tx, v.orgId);
        const [locked] = await tx.select().from(volumes).where(and(eq(volumes.id, v.id), eq(volumes.orgId, v.orgId))).limit(1).for('update');
          if (!locked || locked.deletedAt || locked.driver !== 'juicefs') {
            throw new JuicefsVolumeLimitError('juicefs_volume_not_found', 'JuiceFS volume not found');
          }
          // Hash only the caller's stable requested target. The immutable
          // `expected` fence below carries the current quota/generation, so a
          // retry after success remains a replay rather than a false key reuse.
          const replay = await getOrCreateJuicefsOperation(tx, {
            orgId: locked.orgId, kind: 'resize', idempotencyKey,
            request: resizeRequest,
            expected: {
              volumeId: locked.id, quotaBytes: body.size_gb * JUICEFS_GIB,
              inodeQuota: locked.inodeQuota, volumeGeneration: locked.generation,
              currentQuotaBytes: locked.sizeGb * JUICEFS_GIB,
              currentInodeQuota: locked.inodeQuota,
            },
            volumeId: locked.id, hostId: host.id,
          });
          if (!replay.created) return replay.row;
          // Throw after the INSERT on every fresh precondition failure. The
          // transaction rolls that row back, preserving same-key 4xx replay
          // semantics instead of retaining a cancelled 202 operation.
          if (locked.state !== 'available' || locked.deletionStartedAt || locked.snapshottingAt || locked.writeLocked) {
            throw new JuicefsVolumeLimitError('juicefs_resize_volume_busy', 'JuiceFS quota cannot change during checkpoint, restore, delete, or write lock');
          }
          if (juicefsVolumeLimits(locked.orgId).emergencyWriteLock) {
            throw new JuicefsVolumeLimitError('juicefs_emergency_write_lock', 'JuiceFS quota mutation is disabled by the emergency write lock', 503);
          }
          if (body.size_gb > locked.sizeGb) {
            throw new JuicefsVolumeLimitError('juicefs_resize_growth_disabled', 'JuiceFS Development resize only permits lowering a quota');
          }
          if (locked.juicefsResizeOperationId) {
            throw new JuicefsVolumeLimitError('juicefs_resize_in_progress', 'a JuiceFS quota mutation is already awaiting a verified host receipt');
          }
          if (locked.juicefsUsageOperationId) {
            throw new JuicefsVolumeLimitError('juicefs_resize_usage_reconcile_active', 'wait for the active JuiceFS usage reconciliation before changing its declared quota');
          }
          const claimed = await tx.update(volumes).set({ juicefsResizeOperationId: replay.row.id })
            .where(and(eq(volumes.id, locked.id), isNull(volumes.juicefsResizeOperationId))).returning({ id: volumes.id });
          if (!claimed.length) throw new JuicefsVolumeLimitError('juicefs_resize_in_progress', 'a JuiceFS quota mutation is already awaiting a verified host receipt');
          const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: 'volume.juicefs_resize', payload: {
            volumeId: locked.id, organizationId: locked.orgId, quotaBytes: body.size_gb * JUICEFS_GIB,
            inodeQuota: locked.inodeQuota, volumeGeneration: locked.generation,
            // Any compatible host may execute this operation. It must hydrate
            // its local cache only after reading this exact prior `/live`
            // quota, rather than assuming the create owner still has state.
            currentQuotaBytes: locked.sizeGb * JUICEFS_GIB,
            currentInodeQuota: locked.inodeQuota,
            namespaceFingerprint, operationId: replay.row.id,
          } }, tx);
          const [row] = await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() })
            .where(eq(juicefsVolumeOperations.id, replay.row.id)).returning();
          return row!;
        });
      } catch (error) {
        const response = juicefsLifecycleError(c, error);
        if (response) return response;
        throw error;
      }
      if (operation.hostId) wakeHost(operation.hostId);
      await audit(auth, 'juicefs_volume.resize', v.id, c, { operation_id: operation.id, size_gb: body.size_gb });
      return c.json(publicJuicefsOperation(operation), juicefsReplayStatus(operation));
    }
    if (v.type !== 'shared') return c.json({ error: 'online Local Volume resize is not supported' }, 409);
    if (!sharedVolumesEnabled(v.orgId, auth.role === 'admin')) return c.json({ error: 'shared volumes are not enabled for this organization' }, 404);
    try {
      await resizeSharedVolumeWithLimits({ orgId: v.orgId, volumeId: v.id, sizeGiB: body.size_gb });
      await audit(auth, 'shared_volume.resize', v.id, c, { previous_size_gib: v.sizeGb, size_gib: body.size_gb }, v.orgId);
      return c.json({ id: v.id, size_gb: body.size_gb });
    } catch (error) {
      return sharedFileError(c, error);
    }
  })

  // Read-only host reconciliation: logical JuiceFS bytes/inodes are distinct
  // from object allocation and cache use. The result is fenced by its durable
  // operation before updating the public usage projection.
  .post('/:id/usage/reconcile', async (c) => {
    const auth = c.get('auth');
    const [v] = await db.select().from(volumes).where(and(eq(volumes.id, c.req.param('id')), orgScope(auth, volumes))).limit(1);
    if (!v || volumeDriver(v) !== 'juicefs') return c.json({ error: 'JuiceFS volume not found' }, 404);
    let idempotencyKey: string;
    try { idempotencyKey = juicefsOperationKey(c.req.header('idempotency-key')); }
    catch (error) { return juicefsLifecycleError(c, error)!; }
    const usageRequest = { volumeId: v.id };
    const earlyReplay = await db.transaction((tx) => findJuicefsOperationReplay(tx, {
      orgId: v.orgId, kind: 'usage', idempotencyKey, request: usageRequest,
    }));
    if (earlyReplay) return c.json(publicJuicefsOperation(earlyReplay), juicefsReplayStatus(earlyReplay));
    if (v.deletedAt) return c.json({ error: 'JuiceFS volume not found' }, 404);
    if (!juicefsVolumesEnabled(v.orgId, auth.role === 'admin')) return c.json({ error: 'JuiceFS volumes are not enabled for this organization' }, 404);
    const namespaceFingerprint = await readyJuicefsConfigFingerprint();
    if (!namespaceFingerprint || v.storageConfigFingerprint !== namespaceFingerprint) return c.json({ error: 'JuiceFS storage configuration does not match the volume namespace', code: 'juicefs_storage_mismatch' }, 503);
    const [host] = await db.select({ id: hosts.id, juicefsVolumeV: hosts.juicefsVolumeV, juicefsConfigFingerprint: hosts.juicefsConfigFingerprint }).from(hosts).where(and(eq(hosts.state, 'ready'), sqlExpr`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsHostSqlGate(namespaceFingerprint))).orderBy(desc(hosts.lastHeartbeat)).limit(1);
    if (!host || !hostSupportsJuicefs(host, namespaceFingerprint)) return c.json({ error: 'no fresh host advertises the required JuiceFS filesystem', code: 'juicefs_host_incompatible' }, 503);
    let operation: typeof juicefsVolumeOperations.$inferSelect;
    try {
      operation = await db.transaction(async (tx) => {
        await lockJuicefsVolumeOrgInTransaction(tx, v.orgId);
        const [locked] = await tx.select().from(volumes).where(and(eq(volumes.id, v.id), eq(volumes.orgId, v.orgId))).limit(1).for('update');
        if (!locked || locked.deletedAt || locked.driver !== 'juicefs') {
          throw new JuicefsVolumeLimitError('juicefs_volume_not_found', 'JuiceFS volume not found');
        }
        // The caller's identity is stable; the current quota/generation is a
        // receipt fence only, so repeating this key after completion remains
        // a replay even though the public usage projection has advanced.
        const replay = await getOrCreateJuicefsOperation(tx, {
          orgId: locked.orgId, kind: 'usage', idempotencyKey,
          request: usageRequest,
          expected: {
            volumeId: locked.id, quotaBytes: locked.sizeGb * JUICEFS_GIB,
            inodeQuota: locked.inodeQuota, volumeGeneration: locked.generation,
          },
          volumeId: locked.id, hostId: host.id,
        });
        if (!replay.created) return replay.row;
        // A quota/status sample describes one stable live generation. Do not
        // publish a pre-create/pre-restore/deleting or clone-barrier sample,
        // and do not issue it beside a quota mutation whose receipt could make
        // the declared-quota comparison immediately stale.
        if (locked.state !== 'available' || locked.deletionStartedAt || locked.snapshottingAt || locked.writeLocked || locked.juicefsResizeOperationId) {
          throw new JuicefsVolumeLimitError('juicefs_usage_volume_busy', 'JuiceFS usage requires an available volume with no lifecycle, checkpoint, or quota mutation in progress');
        }
        const activeIncoming = await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations).where(and(
          or(eq(juicefsVolumeOperations.volumeId, locked.id), eq(juicefsVolumeOperations.targetVolumeId, locked.id)),
          inArray(juicefsVolumeOperations.kind, ['create', 'restore', 'delete']),
          inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain']),
        )).limit(1).for('update');
        if (activeIncoming.length) {
          throw new JuicefsVolumeLimitError('juicefs_usage_lifecycle_active', 'JuiceFS usage cannot be reconciled while create, restore, or delete is active');
        }
        if (locked.juicefsUsageOperationId) {
          throw new JuicefsVolumeLimitError('juicefs_usage_reconcile_in_progress', 'a JuiceFS usage reconciliation is already awaiting a verified host receipt');
        }
        const claimed = await tx.update(volumes).set({ juicefsUsageOperationId: replay.row.id })
          .where(and(eq(volumes.id, locked.id), isNull(volumes.juicefsUsageOperationId))).returning({ id: volumes.id });
        if (!claimed.length) throw new JuicefsVolumeLimitError('juicefs_usage_reconcile_in_progress', 'a JuiceFS usage reconciliation is already awaiting a verified host receipt');
        const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: 'volume.juicefs_usage', payload: {
          volumeId: locked.id, organizationId: locked.orgId,
          quotaBytes: locked.sizeGb * JUICEFS_GIB, inodeQuota: locked.inodeQuota,
          volumeGeneration: locked.generation, namespaceFingerprint, operationId: replay.row.id,
        } }, tx);
        const [updated] = await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() })
          .where(eq(juicefsVolumeOperations.id, replay.row.id)).returning();
        return updated!;
      });
    } catch (error) {
      const response = juicefsLifecycleError(c, error);
      if (response) return response;
      throw error;
    }
    if (operation.hostId) wakeHost(operation.hostId);
    await audit(auth, 'juicefs_volume.usage_reconcile', v.id, c, { operation_id: operation.id });
    return c.json(publicJuicefsOperation(operation), juicefsReplayStatus(operation));
  })

  // Explicit volume snapshots are deliberately separate from sandbox
  // snapshots. They never smuggle mutable volume contents into a sandbox
  // checkpoint. Shared snapshots are quiesced S3 generations; Local snapshots
  // fail closed until the host can prove an offline ext4 capture.
  // A tenant-visible, deliberately narrow placement projection. It exposes
  // only opaque host ids that could serve THIS caller's JuiceFS namespace;
  // no storage URL, filesystem root, host IP, cache path or other tenant data.
  .get('/:id/compatible-hosts', async (c) => {
    const auth = c.get('auth');
    const [v] = await db.select().from(volumes).where(and(eq(volumes.id, c.req.param('id')), orgScope(auth, volumes))).limit(1);
    if (!v || v.deletedAt) return c.json({ error: 'volume not found' }, 404);
    if (volumeDriver(v) !== 'juicefs') return c.json({ driver: volumeDriver(v), compatible: null, hosts: [] });
    if (!juicefsVolumesEnabled(v.orgId, auth.role === 'admin')) return c.json({ error: 'JuiceFS volumes are not enabled for this organization' }, 404);
    const namespaceFingerprint = await readyJuicefsConfigFingerprint();
    if (!namespaceFingerprint || v.storageConfigFingerprint !== namespaceFingerprint) {
      return c.json({ driver: 'juicefs', compatible: false, hosts: [] });
    }
    const rows = await db.select({
      id: hosts.id,
      juicefsVolumeV: hosts.juicefsVolumeV,
      juicefsConfigFingerprint: hosts.juicefsConfigFingerprint,
      juicefsGitV: hosts.juicefsGitV,
    }).from(hosts).where(and(
      eq(hosts.state, 'ready'),
      sqlExpr`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`,
      juicefsHostSqlGate(namespaceFingerprint),
    )).orderBy(desc(hosts.lastHeartbeat)).limit(100);
    // `git_available` is deliberately a boolean rather than a host capability
    // dump. It lets a tenant hide the Git surface until at least one host can
    // safely service its namespace, without exposing an unverified host as a
    // generic project endpoint or leaking any storage coordinate.
    const gitHosts = rows.filter((row) => hostSupportsJuicefsGit(row, namespaceFingerprint));
    return c.json({
      driver: 'juicefs', compatible: true,
      hosts: rows.map((row) => ({ id: row.id })),
      git_available: gitHosts.length > 0,
      git_hosts: gitHosts.map((row) => ({ id: row.id })),
    });
  })

  .get('/:id/snapshots', async (c) => {
    const auth = c.get('auth');
    const [v] = await db.select().from(volumes).where(and(
      eq(volumes.id, c.req.param('id')),
      orgScope(auth, volumes),
    )).limit(1);
    if (!v) return c.json({ error: 'volume not found' }, 404);
    if (!volumeReadableForOrg(v, auth.role === 'admin')) return c.json({ error: 'volume storage driver is not enabled for this organization' }, 404);
    const rows = await db.select().from(volumeSnapshots).where(and(
      eq(volumeSnapshots.volumeId, v.id),
      sqlExpr`${volumeSnapshots.deletedAt} is null`,
    )).orderBy(desc(volumeSnapshots.createdAt)).limit(200);
    return c.json(rows.map(publicVolumeSnapshot));
  })

  .post('/:id/snapshots', async (c) => {
    const auth = c.get('auth');
    const [v] = await db.select().from(volumes).where(and(
      eq(volumes.id, c.req.param('id')),
      orgScope(auth, volumes),
    )).limit(1);
    // Replay must precede flags, namespace/host health and the soft-delete
    // guard. A completed clone remains the same operation when a later
    // request sees a gate rollout or the source was deleted.
    let juicefsSnapshotKey: string | undefined;
    if (v && volumeDriver(v) === 'juicefs') {
      try { juicefsSnapshotKey = juicefsOperationKey(c.req.header('idempotency-key')); }
      catch (error) { return juicefsLifecycleError(c, error)!; }
      const replay = await db.transaction((tx) => findJuicefsOperationReplay(tx, {
        orgId: v.orgId, kind: 'checkpoint', idempotencyKey: juicefsSnapshotKey!,
        // Generation is an immutable admission expectation, not caller
        // intent. A retry after an unrelated quota resize must return the
        // original checkpoint instead of falsely reporting key reuse.
        request: { volumeId: v.id },
      }));
      if (replay) return c.json({
        id: replay.snapshotId, volume_id: replay.volumeId, driver: 'juicefs',
        operation: publicJuicefsOperation(replay),
      }, juicefsReplayStatus(replay));
    }
    if (!v || v.deletedAt) return c.json({ error: 'volume not found' }, 404);
    if (volumeDriver(v) === 'juicefs') {
      if (!juicefsVolumesEnabled(v.orgId, auth.role === 'admin')) return c.json({ error: 'JuiceFS volumes are not enabled for this organization' }, 404);
      const namespaceFingerprint = await readyJuicefsConfigFingerprint();
      if (!namespaceFingerprint || v.storageConfigFingerprint !== namespaceFingerprint) return c.json({ error: 'JuiceFS storage configuration does not match the volume namespace', code: 'juicefs_storage_mismatch' }, 503);
      const [host] = await db.select({ id: hosts.id, juicefsVolumeV: hosts.juicefsVolumeV, juicefsConfigFingerprint: hosts.juicefsConfigFingerprint, juicefsSnapshotV: hosts.juicefsSnapshotV })
        .from(hosts).where(and(eq(hosts.state, 'ready'), sqlExpr`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsSnapshotHostSqlGate(namespaceFingerprint))).orderBy(desc(hosts.lastHeartbeat)).limit(1);
      if (!host || !hostSupportsJuicefsSnapshots(host, namespaceFingerprint)) return c.json({ error: 'no fresh host advertises the required JuiceFS snapshot capability', code: 'juicefs_snapshot_host_incompatible' }, 503);
      const idempotencyKey = juicefsSnapshotKey!;
      const snapshotId = `vsnap_${ulid()}`;
      const snapshotLimits = juicefsVolumeLimits(v.orgId);
      const retentionUntil = snapshotLimits.juicefsSnapshotRetentionDays > 0
        ? new Date(Date.now() + snapshotLimits.juicefsSnapshotRetentionDays * 24 * 60 * 60_000)
        : null;
      let operation: typeof juicefsVolumeOperations.$inferSelect | undefined;
      let checkpointLeaseId: string | undefined;
      try {
        const admittedSnapshot = await admitJuicefsSnapshot({
          orgId: v.orgId, volumeId: v.id, snapshotId, sourceGeneration: v.generation, retentionUntil,
          reservedBytes: v.sizeGb * JUICEFS_GIB, reservedInodes: v.inodeQuota ?? 0,
          replay: async (tx) => {
            const replay = await getOrCreateJuicefsOperation(tx, {
              orgId: v.orgId, kind: 'checkpoint', idempotencyKey,
              request: { volumeId: v.id },
              expected: { volumeId: v.id, sourceGeneration: v.generation, volumeGeneration: v.generation, namespaceFingerprint, checkpointProtocolVersion: 2 },
              volumeId: v.id, hostId: host.id,
            });
            operation = replay.row;
            checkpointLeaseId = replay.row.id;
            if (replay.created) await admitJuicefsClientCheckpoint(tx, namespaceFingerprint, replay.row.id);
            return !replay.created;
          },
          prepare: async (tx) => {
            const locked = await tx.execute(sqlExpr`
              SELECT id, driver, state, deleted_at, deletion_started_at,
                     snapshotting_at, write_locked, juicefs_resize_operation_id, generation
                FROM ${volumes} WHERE id = ${v.id} FOR UPDATE
            `) as Array<{ id: string; driver: string | null; state: string; deleted_at: Date | null; deletion_started_at: Date | null; snapshotting_at: Date | null; write_locked: boolean; juicefs_resize_operation_id: string | null; generation: number }>;
            const current = locked[0];
            if (!current || current.deleted_at || current.driver !== 'juicefs') throw new JuicefsVolumeLimitError('juicefs_volume_not_found', 'JuiceFS volume not found');
            // A checkpoint clones a live generation. It must never begin from
            // a create/restore target or a deletion tombstone, even if an old
            // writer has not yet populated the advisory barrier columns.
            if (current.state !== 'available' || current.deletion_started_at) {
              throw new JuicefsVolumeLimitError('juicefs_checkpoint_volume_unavailable', 'a JuiceFS checkpoint requires an available live volume');
            }
            if (current.snapshotting_at || current.write_locked || current.juicefs_resize_operation_id) throw new JuicefsVolumeLimitError('juicefs_checkpoint_busy', 'a checkpoint, quota mutation, restore, or emergency write lock is already active');
            // Volume state alone is not a sufficient fence during a rolling
            // deployment: a create/restore/delete receipt can be in flight
            // while the resource row still appears available. Hold the same
            // organization advisory lock as delete admission and reject every
            // active incoming lifecycle operation before claiming this clone.
            const activeIncoming = await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations).where(and(
              or(eq(juicefsVolumeOperations.volumeId, v.id), eq(juicefsVolumeOperations.targetVolumeId, v.id)),
              inArray(juicefsVolumeOperations.kind, ['create', 'restore', 'delete']),
              inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain']),
            )).limit(1).for('update');
            if (activeIncoming.length) throw new JuicefsVolumeLimitError('juicefs_checkpoint_lifecycle_active', 'a JuiceFS create, restore, or delete is still active for this volume');
            // A volume clone must not race a Git checkpoint/restore/create.
            // Git worktrees are attachments, but the operation fence covers
            // the small pre-attach and post-detach windows too.
            const activeGit = await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations).where(and(
              eq(juicefsVolumeOperations.volumeId, v.id),
              inArray(juicefsVolumeOperations.kind, ['git_workspace_create', 'git_checkpoint', 'git_restore', 'git_workspace_delete']),
              inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain']),
            )).limit(1);
            if (activeGit.length) throw new JuicefsVolumeLimitError('juicefs_checkpoint_git_mutation_active', 'a Git workspace mutation is active; retry checkpoint after its exact operation completes');
            if (!checkpointLeaseId) throw new Error('checkpoint operation lease was not created');
            // The dispatcher and completion fence use the durable checkpoint
            // operation/lease ID, not the user-visible snapshot ID. Keeping
            // those identities distinct prevents a completed clone from
            // unlocking a later checkpoint with the same snapshot reference.
            await tx.update(volumes).set({ snapshottingAt: new Date(), snapshotOperation: 'create', snapshotOperationId: snapshotId, snapshotOperationRunId: checkpointLeaseId, snapshotOperationError: null, writeLocked: true })
              .where(eq(volumes.id, v.id));
            // Existing writers are not rejected or silently ignored. Mark the
            // checkpoint-owned desired exports before the clone can dispatch;
            // the reconciler issues one durable host quiesce/flush receipt per
            // attachment and restores only these leases after finalization.
            // Pending attach/detach rows remain barriers until their own host
            // receipt proves whether any guest RW export still exists.
            await tx.update(volumeAttachments).set({ checkpointLeaseId, updatedAt: new Date() }).where(and(
              eq(volumeAttachments.volumeId, v.id), eq(volumeAttachments.driver, 'juicefs'), eq(volumeAttachments.mode, 'rw'),
              isNull(volumeAttachments.detachedAt), inArray(volumeAttachments.state, ['pending', 'attached']),
            ));
          },
          afterInsert: async (tx) => {
            const created = await getOrCreateJuicefsOperation(tx, {
              orgId: v.orgId, kind: 'checkpoint', idempotencyKey,
              request: { volumeId: v.id },
              expected: { volumeId: v.id, sourceGeneration: v.generation, volumeGeneration: v.generation, namespaceFingerprint, checkpointProtocolVersion: 2 },
              volumeId: v.id, snapshotId, hostId: host.id,
            });
            const [bound] = await tx.update(juicefsVolumeOperations).set({ snapshotId, updatedAt: new Date() }).where(eq(juicefsVolumeOperations.id, created.row.id)).returning();
            operation = bound ?? created.row;
            // The durable operation id is the opaque checkpoint lease. It is
            // held in the volume-row barrier and sent only to the host, never
            // exposed through APIs/audit payloads or the guest.
            await tx.update(volumes).set({ snapshotOperationRunId: created.row.id }).where(and(eq(volumes.id, v.id), eq(volumes.snapshotOperationId, snapshotId), eq(volumes.writeLocked, true)));
            // `dispatchPendingJuicefsCheckpoints` owns the next phase. It
            // must first receive positive quiesce/detach receipts for all
            // pre-existing RW exports; enqueueing clone here would race them.
          },
        });
        if (admittedSnapshot.replayed && operation) return c.json({
          id: operation.snapshotId, volume_id: operation.volumeId, driver: 'juicefs',
          operation: publicJuicefsOperation(operation),
        }, juicefsReplayStatus(operation));
      } catch (error) {
        const response = juicefsLifecycleError(c, error);
        if (response) return response;
        throw error;
      }
      if (!operation) throw new Error('JuiceFS checkpoint operation was not persisted');
      await audit(auth, 'juicefs_volume.checkpoint_create', v.id, c, { operation_id: operation.id, snapshot_id: snapshotId });
      return c.json({ id: snapshotId, volume_id: v.id, driver: 'juicefs', operation: publicJuicefsOperation(operation) }, 202);
    }
    if (!v || v.deletedAt) return c.json({ error: 'volume not found' }, 404);
    if (volumeDriver(v) === 'lix') {
      if (!lixVolumesEnabled(v.orgId, auth.role === 'admin')) return c.json({ error: 'Lix volumes are not enabled for this organization' }, 404);
      const store = openLixVolumeStorage(v.orgId, v.id);
      if (!store) return lixBackendUnavailable(c);
      const snapshotId = `vsnap_${ulid()}`;
      try {
        // `createSnapshotGeneration` is a Lix checkpoint: one immutable commit
        // in the repository's own history. It copies nothing, which is why
        // `physicalBytes` is 0 rather than a duplicate of the live size.
        const result = await store.createSnapshotGeneration(snapshotId);
        const [row] = await db.insert(volumeSnapshots).values({
          id: snapshotId, volumeId: v.id, orgId: v.orgId, type: 'shared', driver: 'lix',
          state: 'ready', manifestKey: result.manifestKey,
          objectCount: result.usage.objectCount, sizeBytes: result.usage.sizeBytes,
          physicalBytes: result.physicalBytes, completedAt: new Date(),
        }).returning();
        await db.update(volumes).set({
          usageBytes: result.usage.sizeBytes, objectCount: result.usage.objectCount, usageUpdatedAt: new Date(),
          lixHeadCommitId: lixCommitIdFromManifestKey(result.manifestKey),
        }).where(eq(volumes.id, v.id));
        await audit(auth, 'lix_volume.checkpoint_create', v.id, c, { snapshot_id: snapshotId });
        return c.json(publicVolumeSnapshot(row), 201);
      } catch (error) {
        const mapped = lixError(c, error);
        if (mapped) return mapped;
        throw error;
      }
    }
    if (v.type === 'local') {
      const snapshotId = `vsnap_${ulid()}`;
      // Only CREATE is admission-gated. Restore and delete stay open so a
      // revoked grant or an exhausted quota never traps existing data.
      let admitted: Awaited<ReturnType<typeof beginLocalSnapshot>>;
      try {
        admitted = await beginLocalSnapshot(v.id, 'create', snapshotId, { userId: auth.userId ?? null });
      } catch (error) {
        const limited = localVolumeLimitResponse(error);
        if (limited) return c.json(limited.body, limited.status as any);
        throw error;
      }
      if (admitted.kind !== 'ok') return localSnapshotAdmissionError(c, admitted.kind);
      wakeHost(admitted.hostId);
      await audit(auth, 'local_volume.snapshot_create', v.id, c);
      return c.json({ id: snapshotId, volume_id: v.id, state: 'creating' }, 202);
    }
    if (!sharedVolumesEnabled(v.orgId, auth.role === 'admin')) return c.json({ error: 'shared volumes are not enabled for this organization' }, 404);
    const storageConfigFingerprint = configuredSharedVolumeFingerprint();
    if (!sharedVolumeStorageBindingMatches(v, storageConfigFingerprint)) return c.json({ error: 'shared volume storage configuration does not match the volume namespace', code: 'shared_volume_storage_mismatch' }, 503);
    const snapshotId = `vsnap_${ulid()}`;
    let reservationId: string;
    try {
      reservationId = await admitSharedSnapshot({
        snapshotId, volumeId: v.id, orgId: v.orgId,
        // Directory markers are physical objects but intentionally absent from
        // the logical object_count projection. Reserve the absolute supported
        // object ceiling so marker-heavy volumes cannot underfund a manifest.
        bytes: v.usageBytes + sharedSnapshotManifestReservationBytes(DIRECT_UPLOAD_MAX_OBJECTS), objectCount: v.objectCount,
      });
    } catch (error) {
      const limited = sharedVolumeLimitResponse(error);
      if (limited) return c.json(limited.body, limited.status as any);
      throw error;
    }
    const admitted = await beginSharedSnapshot(v.id, 'create', snapshotId, false);
    if (admitted.status !== 'ok') {
      await db.delete(volumeSnapshots).where(and(eq(volumeSnapshots.id, snapshotId), eq(volumeSnapshots.state, 'creating')));
      await releaseSharedVolumeReservation(reservationId).catch(() => undefined);
      return snapshotAdmissionError(c, admitted.status);
    }
    const store = openSharedVolumeStorage(v.orgId, v.id);
    if (!store) {
      await failSharedSnapshot(v.id, snapshotId, admitted.runId, 'shared volume object storage is unavailable');
      await releaseSharedVolumeReservation(reservationId).catch(() => undefined);
      return c.json({ error: 'shared volume object storage is unavailable' }, 503);
    }
    try {
      const guard = () => assertSharedSnapshotOwnership(v.id, 'create', snapshotId, admitted.runId);
      const result = await withReservationHeartbeat(reservationId, () => withSharedSnapshotHeartbeat(v.id, 'create', snapshotId, admitted.runId, () => store.createSnapshotGeneration(snapshotId, guard)));
      await db.transaction(async (tx) => {
        const owned = await tx.update(volumes).set({
          usageBytes: result.usage.sizeBytes, objectCount: result.usage.objectCount, usageUpdatedAt: new Date(),
          snapshottingAt: null, snapshotOperation: null, snapshotOperationId: null,
          snapshotOperationRunId: null, snapshotOperationError: null,
        }).where(and(eq(volumes.id, v.id), eq(volumes.snapshotOperation, 'create'), eq(volumes.snapshotOperationId, snapshotId), eq(volumes.snapshotOperationRunId, admitted.runId))).returning({ id: volumes.id });
        if (!owned.length) throw new Error('snapshot operation ownership changed');
        await tx.update(volumeSnapshots).set({
          state: 'ready', manifestKey: result.manifestKey,
          objectCount: result.usage.objectCount, sizeBytes: result.usage.sizeBytes,
          physicalBytes: result.physicalBytes, completedAt: new Date(),
        }).where(eq(volumeSnapshots.id, snapshotId));
      });
      await releaseSharedVolumeReservation(reservationId);
      await audit(auth, 'shared_volume.snapshot_create', v.id, c);
      return c.json({ id: snapshotId, volume_id: v.id, state: 'ready', manifest_key: result.manifestKey, object_count: result.usage.objectCount, size_bytes: result.usage.sizeBytes }, 201);
    } catch (error) {
      await failSharedSnapshot(v.id, snapshotId, admitted.runId, 'snapshot copy failed');
      // A failed generation may contain a copied prefix without a manifest.
      // Count the full source conservatively until its explicit deletion
      // proves the provider objects are gone.
      await db.update(volumeSnapshots).set({
        sizeBytes: v.usageBytes,
        physicalBytes: v.usageBytes + sharedSnapshotManifestReservationBytes(DIRECT_UPLOAD_MAX_OBJECTS),
        objectCount: v.objectCount,
      }).where(and(eq(volumeSnapshots.id, snapshotId), eq(volumeSnapshots.state, 'failed')));
      await releaseSharedVolumeReservation(reservationId).catch(() => undefined);
      return sharedFileError(c, error);
    }
  })

  .post('/:id/snapshots/:snapshotId/restore', async (c) => {
    const auth = c.get('auth');
    const [v] = await db.select().from(volumes).where(and(eq(volumes.id, c.req.param('id')), orgScope(auth, volumes))).limit(1);
    if (v && volumeDriver(v) === 'juicefs') {
      const body = z.object({ name: VolumeName.optional() }).parse(await c.req.json().catch(() => ({})));
      let idempotencyKey: string; try { idempotencyKey = juicefsOperationKey(c.req.header('idempotency-key')); } catch (error) { return juicefsLifecycleError(c, error)!; }
      const snapshotId = c.req.param('snapshotId');
      // Do not hash the generated display name or source's mutable name. A
      // restore-fork retry after the source is renamed must return its original
      // target, even if the source has since been deleted or gates changed.
      const restoreRequest = { sourceVolumeId: c.req.param('id'), snapshotId, targetName: body.name ?? null };
      const earlyReplay = await db.transaction((tx) => findJuicefsOperationReplay(tx, {
        orgId: auth.orgId, kind: 'restore', idempotencyKey, request: restoreRequest,
      }));
      if (earlyReplay) return c.json({
        operation: publicJuicefsOperation(earlyReplay), target_volume_id: earlyReplay.targetVolumeId,
        source_volume_id: earlyReplay.volumeId, snapshot_id: earlyReplay.snapshotId,
      }, juicefsReplayStatus(earlyReplay));
      if (!v || v.deletedAt) return c.json({ error: 'volume not found' }, 404);
      if (!juicefsVolumesEnabled(v.orgId, auth.role === 'admin')) return c.json({ error: 'JuiceFS volumes are not enabled for this organization' }, 404);
      const namespaceFingerprint = await readyJuicefsConfigFingerprint();
      if (!namespaceFingerprint || v.storageConfigFingerprint !== namespaceFingerprint) return c.json({ error: 'JuiceFS storage configuration does not match the volume namespace', code: 'juicefs_storage_mismatch' }, 503);
      // A checkpoint that does not exist is a 404, and it is a 404 whatever the
      // fleet's snapshot capability happens to be. The capability gate below
      // used to run first, so restoring a made-up snapshot id answered
      // "no fresh host advertises the required JuiceFS snapshot capability"
      // (503) — a caller cannot tell a typo from an unrolled fleet. The
      // authoritative FOR UPDATE re-read inside insertPending is unchanged and
      // is still what admits the restore.
      const [candidateSnapshot] = await db.select({ id: volumeSnapshots.id, state: volumeSnapshots.state })
        .from(volumeSnapshots)
        .where(and(eq(volumeSnapshots.id, snapshotId), eq(volumeSnapshots.volumeId, v.id), eq(volumeSnapshots.driver, 'juicefs')))
        .limit(1);
      if (!candidateSnapshot) return c.json({ error: 'checkpoint not found', code: 'juicefs_snapshot_not_found', snapshot_id: snapshotId }, 404);
      const [host] = await db.select({ id: hosts.id, juicefsVolumeV: hosts.juicefsVolumeV, juicefsConfigFingerprint: hosts.juicefsConfigFingerprint, juicefsSnapshotV: hosts.juicefsSnapshotV }).from(hosts).where(and(eq(hosts.state, 'ready'), sqlExpr`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsSnapshotHostSqlGate(namespaceFingerprint))).limit(1);
      if (!host || !hostSupportsJuicefsSnapshots(host, namespaceFingerprint)) return c.json({ error: 'no fresh host advertises the required JuiceFS snapshot capability', code: 'juicefs_snapshot_host_incompatible' }, 503);
      const targetId = `vol_${ulid()}`; const targetName = body.name ?? `${v.name}-restore-${snapshotId.slice(-6)}`;
      let operation: typeof juicefsVolumeOperations.$inferSelect | undefined;
      try { await admitJuicefsVolumeCreate({ orgId: v.orgId, sizeGiB: v.sizeGb, inodeQuota: v.inodeQuota!, replay: async (tx) => {
        // The database makes request/expected and all identity edges one-way
        // immutable. A replay probe must therefore only *find* a committed
        // restore; it cannot mint a source-only operation and fill in the
        // checkpoint generation/target FK after `insertPending`.
        const prior = await findJuicefsOperationReplay(tx, {
          orgId: v.orgId, kind: 'restore', idempotencyKey, request: restoreRequest,
        });
        operation = prior ?? undefined;
        return Boolean(prior);
      }, insertPending: async (tx) => {
        const [snap] = await tx.select().from(volumeSnapshots).where(and(eq(volumeSnapshots.id, snapshotId), eq(volumeSnapshots.volumeId, v.id), eq(volumeSnapshots.driver, 'juicefs'), eq(volumeSnapshots.state, 'ready'))).limit(1).for('update'); if (!snap) throw new JuicefsVolumeLimitError('juicefs_snapshot_not_ready', 'ready JuiceFS checkpoint not found');
        await tx.insert(volumes).values({ id: targetId, orgId: v.orgId, name: targetName, type: 'shared', driver: 'juicefs', sizeGb: v.sizeGb, inodeQuota: v.inodeQuota, state: 'restoring', backingType: 'juicefs', storageConfigFingerprint: namespaceFingerprint, generation: v.generation });
        const r = await getOrCreateJuicefsOperation(tx, { orgId: v.orgId, kind: 'restore', idempotencyKey, request: restoreRequest, expected: { sourceVolumeId: v.id, targetVolumeId: targetId, snapshotId, sourceGeneration: snap.sourceGeneration, targetGeneration: v.generation, volumeGeneration: v.generation, targetQuotaBytes: v.sizeGb * JUICEFS_GIB, targetInodeQuota: v.inodeQuota, targetName }, volumeId: v.id, targetVolumeId: targetId, snapshotId, hostId: host.id });
        // Lock the immutable checkpoint before the first restore operation
        // exists, then insert the complete target/snapshot/generation graph in
        // one write.  0087 correctly forbids retargeting or mutating expected
        // after admission; a post-insert patch here would strand every fork.
        operation = r.row;
        const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: 'volume.juicefs_create', payload: { volumeId: targetId, organizationId: v.orgId, quotaBytes: v.sizeGb * JUICEFS_GIB, inodeQuota: v.inodeQuota, volumeGeneration: v.generation, namespaceFingerprint, operationId: juicefsHostStageOperationId(r.row.id, 'create') } }, tx); const [u] = await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() }).where(eq(juicefsVolumeOperations.id, r.row.id)).returning(); operation = u ?? r.row;
      }}); } catch (error) { const response = juicefsLifecycleError(c, error); if (response) return response; throw error; }
      if (!operation) throw new Error('JuiceFS restore operation was not persisted');
      wakeHost(host.id);
      const persistedTargetId = operation.targetVolumeId ?? targetId;
      await audit(auth, 'juicefs_volume.restore_fork', v.id, c, { operation_id: operation.id, snapshot_id: snapshotId, target_volume_id: persistedTargetId });
      return c.json({ operation: publicJuicefsOperation(operation), target_volume_id: persistedTargetId, source_volume_id: v.id, snapshot_id: snapshotId }, 202);
    }
    if (!v || v.deletedAt) return c.json({ error: 'volume not found' }, 404);
    if (volumeDriver(v) === 'lix') {
      if (!lixVolumesEnabled(v.orgId, auth.role === 'admin')) return c.json({ error: 'Lix volumes are not enabled for this organization' }, 404);
      const store = openLixVolumeStorage(v.orgId, v.id);
      if (!store) return lixBackendUnavailable(c);
      const snapshotId = c.req.param('snapshotId');
      const [snapshot] = await db.select().from(volumeSnapshots).where(and(
        eq(volumeSnapshots.id, snapshotId), eq(volumeSnapshots.volumeId, v.id),
        eq(volumeSnapshots.driver, 'lix'), eq(volumeSnapshots.state, 'ready'),
        isNull(volumeSnapshots.deletedAt),
      )).limit(1);
      if (!snapshot) return c.json({ error: 'ready volume snapshot not found' }, 404);
      const commitId = lixCommitIdFromManifestKey(snapshot.manifestKey);
      if (!commitId) return c.json({ error: 'the snapshot does not record a Lix commit id', code: 'lix_snapshot_commit_missing' }, 409);
      try {
        // Restore is a WRITE-BACK of the checkpoint's content through
        // `lix_as_of()`, so it appends a commit; it never rewinds history and
        // never destroys the pre-restore state.
        const restored = await store.restoreCommit(commitId);
        await db.update(volumes).set({
          usageBytes: restored.usage.sizeBytes, objectCount: restored.usage.objectCount,
          usageUpdatedAt: new Date(), lixHeadCommitId: restored.commitId,
        }).where(eq(volumes.id, v.id));
        await audit(auth, 'lix_volume.checkpoint_restore', v.id, c, { snapshot_id: snapshotId });
        return c.json({ id: snapshotId, volume_id: v.id, state: 'restored', object_count: restored.usage.objectCount, size_bytes: restored.usage.sizeBytes });
      } catch (error) {
        const mapped = lixError(c, error);
        if (mapped) return mapped;
        throw error;
      }
    }
    if (v.type === 'local') {
      const snapshotId = c.req.param('snapshotId');
      const admitted = await beginLocalSnapshot(v.id, 'restore', snapshotId);
      if (admitted.kind !== 'ok') return localSnapshotAdmissionError(c, admitted.kind);
      wakeHost(admitted.hostId);
      await audit(auth, 'local_volume.snapshot_restore_requested', v.id, c);
      return c.json({ id: snapshotId, volume_id: v.id, state: 'restoring' }, 202);
    }
    if (!sharedVolumesEnabled(v.orgId, auth.role === 'admin')) return c.json({ error: 'shared volumes are not enabled for this organization' }, 404);
    const storageConfigFingerprint = configuredSharedVolumeFingerprint();
    if (!sharedVolumeStorageBindingMatches(v, storageConfigFingerprint)) return c.json({ error: 'shared volume storage configuration does not match the volume namespace', code: 'shared_volume_storage_mismatch' }, 503);
    const snapshotId = c.req.param('snapshotId');
    const [restoreSnapshot] = await db.select({ sizeBytes: volumeSnapshots.sizeBytes }).from(volumeSnapshots).where(and(
      eq(volumeSnapshots.id, snapshotId), eq(volumeSnapshots.volumeId, v.id), eq(volumeSnapshots.state, 'ready'), isNull(volumeSnapshots.deletedAt),
    )).limit(1);
    if (!restoreSnapshot) return c.json({ error: 'ready volume snapshot not found' }, 404);
    let restoreReservation: string;
    try {
      const growth = Math.max(0, restoreSnapshot.sizeBytes - v.usageBytes);
      restoreReservation = await reserveSharedVolumeBytes({ orgId: v.orgId, volumeId: v.id, kind: 'copy', bytes: growth, volumeBytes: growth, objectCount: 0, ttlSeconds: 24 * 3600 });
    } catch (error) {
      return sharedFileError(c, error);
    }
    const admitted = await beginSharedSnapshot(v.id, 'restore', snapshotId);
    if (admitted.status !== 'ok') {
      await releaseSharedVolumeReservation(restoreReservation).catch(() => undefined);
      return snapshotAdmissionError(c, admitted.status);
    }
    if (admitted.takeover) await Bun.sleep(35_000);
    const store = openSharedVolumeStorage(v.orgId, v.id);
    if (!store) {
      await degradeSharedSnapshotOperation(v.id, 'restore', snapshotId, admitted.runId, 'shared volume object storage is unavailable; retry this restore');
      await releaseSharedVolumeReservation(restoreReservation).catch(() => undefined);
      return c.json({ error: 'shared volume object storage is unavailable' }, 503);
    }
    try {
      const guard = () => assertSharedSnapshotOwnership(v.id, 'restore', snapshotId, admitted.runId);
      const usage = await withReservationHeartbeat(restoreReservation, () => withSharedSnapshotHeartbeat(v.id, 'restore', snapshotId, admitted.runId, () => store.restoreSnapshotGeneration(snapshotId, guard)));
      const owned = await db.update(volumes).set({
        usageBytes: usage.sizeBytes, objectCount: usage.objectCount, usageUpdatedAt: new Date(),
        snapshottingAt: null, snapshotOperation: null, snapshotOperationId: null,
        snapshotOperationRunId: null, snapshotOperationError: null,
      }).where(and(eq(volumes.id, v.id), eq(volumes.snapshotOperation, 'restore'), eq(volumes.snapshotOperationId, snapshotId), eq(volumes.snapshotOperationRunId, admitted.runId))).returning({ id: volumes.id });
      if (!owned.length) throw new Error('snapshot operation ownership changed');
      await releaseSharedVolumeReservation(restoreReservation);
      await audit(auth, 'shared_volume.snapshot_restore', v.id, c);
      return c.json({ id: snapshotId, volume_id: v.id, state: 'restored', object_count: usage.objectCount, size_bytes: usage.sizeBytes });
    } catch (error) {
      // Do not clear this barrier: delete-then-copy can leave a partial live
      // prefix. Only retrying this exact immutable generation makes the volume
      // writable again; callers get a hard failure rather than invented state.
      await degradeSharedSnapshotOperation(v.id, 'restore', snapshotId, admitted.runId, 'restore interrupted after admission; retry this exact snapshot before writing');
      // Restore is delete-then-copy. On any ambiguous failure, charge the
      // provider-observed live prefix before releasing the reservation.
      const accounted = await recordSharedUsage(v.id, store).then(() => true, () => false);
      if (accounted) await releaseSharedVolumeReservation(restoreReservation).catch(() => undefined);
      return sharedFileError(c, error);
    }
  })

  .delete('/:id/snapshots/:snapshotId', async (c) => {
    const auth = c.get('auth');
    const [v] = await db.select().from(volumes).where(and(eq(volumes.id, c.req.param('id')), orgScope(auth, volumes))).limit(1);
    if (!v) return c.json({ error: 'volume not found' }, 404);
    if (volumeDriver(v) === 'juicefs') {
      const snapshotId = c.req.param('snapshotId');
      let idempotencyKey: string;
      try { idempotencyKey = juicefsOperationKey(c.req.header('idempotency-key')); }
      catch (error) { return juicefsLifecycleError(c, error)!; }
      const snapshotDeleteRequest = { volumeId: v.id, snapshotId, volumeGeneration: v.generation };
      try {
      const earlyReplay = await db.transaction((tx) => findJuicefsOperationReplay(tx, { orgId: v.orgId, kind: 'snapshot_delete', idempotencyKey, request: snapshotDeleteRequest }));
      if (earlyReplay) return c.json(publicJuicefsOperation(earlyReplay), juicefsReplayStatus(earlyReplay));
      if (v.deletedAt) return c.json({ error: 'volume not found' }, 404);
      const namespaceFingerprint = await readyJuicefsConfigFingerprint();
      if (!namespaceFingerprint || v.storageConfigFingerprint !== namespaceFingerprint) return c.json({ error: 'JuiceFS storage configuration does not match the volume namespace', code: 'juicefs_storage_mismatch' }, 503);
      const [host] = await db.select({ id: hosts.id, juicefsVolumeV: hosts.juicefsVolumeV, juicefsConfigFingerprint: hosts.juicefsConfigFingerprint, juicefsSnapshotV: hosts.juicefsSnapshotV }).from(hosts).where(and(eq(hosts.state, 'ready'), sqlExpr`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsSnapshotHostSqlGate(namespaceFingerprint))).orderBy(desc(hosts.lastHeartbeat)).limit(1);
      if (!host || !hostSupportsJuicefsSnapshots(host, namespaceFingerprint)) return c.json({ error: 'no fresh host advertises the required JuiceFS snapshot capability', code: 'juicefs_snapshot_host_incompatible' }, 503);
      const admitted = await db.transaction(async (tx) => {
        // Restore admission uses this same organization lock, so this check
        // closes the delete-vs-fork window rather than merely observing it.
        await lockJuicefsVolumeOrgInTransaction(tx, v.orgId);
        const prior = await findJuicefsOperationReplay(tx, { orgId: v.orgId, kind: 'snapshot_delete', idempotencyKey, request: snapshotDeleteRequest });
        if (prior) return { kind: 'replay' as const, operation: prior };
        // A terminal delete failure is explicitly returned to `failed` rather
        // than stranded in `deleting`; a caller with a new idempotency key may
        // retry its confined host cleanup. A failed clone is likewise never
        // restorable and may only be cleaned up.
        const [snapshot] = await tx.select().from(volumeSnapshots).where(and(eq(volumeSnapshots.id, snapshotId), eq(volumeSnapshots.volumeId, v.id), eq(volumeSnapshots.driver, 'juicefs'), isNull(volumeSnapshots.deletedAt))).limit(1).for('update');
        if (!snapshot) return { kind: 'missing' as const };
        if (snapshot.state === 'creating') return { kind: 'creating' as const };
        if (snapshot.state === 'deleting') return { kind: 'deleting' as const };
        if (snapshot.state !== 'ready' && snapshot.state !== 'failed') return { kind: 'missing' as const };
        const activeRestore = await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations).where(and(
          eq(juicefsVolumeOperations.orgId, v.orgId),
          eq(juicefsVolumeOperations.snapshotId, snapshotId),
          eq(juicefsVolumeOperations.kind, 'restore'),
          inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain']),
        )).limit(1);
        if (activeRestore.length) return { kind: 'referenced' as const };
        const activeDelete = await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations).where(and(
          eq(juicefsVolumeOperations.orgId, v.orgId), eq(juicefsVolumeOperations.snapshotId, snapshotId),
          eq(juicefsVolumeOperations.kind, 'snapshot_delete'),
          inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain']),
        )).limit(1);
        if (activeDelete.length) return { kind: 'deleting' as const };
        const replay = await getOrCreateJuicefsOperation(tx, { orgId: v.orgId, kind: 'snapshot_delete', idempotencyKey, request: snapshotDeleteRequest, volumeId: v.id, snapshotId, hostId: host.id });
        if (!replay.created) return { kind: 'replay' as const, operation: replay.row };
        const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: 'volume.juicefs_snapshot_delete', payload: { volumeId: v.id, organizationId: v.orgId, quotaBytes: v.sizeGb * JUICEFS_GIB, inodeQuota: v.inodeQuota, volumeGeneration: v.generation, namespaceFingerprint, snapshotId, checkpointLeaseId: replay.row.id, operationId: replay.row.id } }, tx);
        const [operation] = await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() }).where(eq(juicefsVolumeOperations.id, replay.row.id)).returning();
        await tx.update(volumeSnapshots).set({ state: 'deleting' }).where(eq(volumeSnapshots.id, snapshotId));
        return { kind: 'ok' as const, operation: operation!, hostId: host.id };
      });
      if (admitted.kind === 'missing') return c.json({ error: 'JuiceFS checkpoint not found' }, 404);
      if (admitted.kind === 'creating') return c.json({ error: 'cancel or finish the active checkpoint and verify its writer barriers before deleting it', code: 'juicefs_checkpoint_in_progress' }, 409);
      if (admitted.kind === 'referenced') return c.json({ error: 'JuiceFS checkpoint is referenced by an active fork restore', code: 'juicefs_snapshot_restore_active' }, 409);
      if (admitted.kind === 'deleting') return c.json({ error: 'JuiceFS checkpoint deletion is already awaiting a verified host receipt', code: 'juicefs_snapshot_delete_active' }, 409);
      if (admitted.kind === 'replay') return c.json(publicJuicefsOperation(admitted.operation), juicefsReplayStatus(admitted.operation));
      wakeHost(admitted.hostId);
      await audit(auth, 'juicefs_volume.checkpoint_delete', v.id, c, { operation_id: admitted.operation.id, snapshot_id: snapshotId });
      return c.json(publicJuicefsOperation(admitted.operation), 202);
      } catch (error) {
        const response = juicefsLifecycleError(c, error);
        if (response) return response;
        throw error;
      }
    }
    const snapshotId = c.req.param('snapshotId');
    if (volumeDriver(v) === 'lix') {
      if (!lixVolumesEnabled(v.orgId, auth.role === 'admin')) return c.json({ error: 'Lix volumes are not enabled for this organization' }, 404);
      // Refused rather than soft-deleted: marking the row `deleted` while the
      // commit stays reachable in Lix history would report a deletion that did
      // not happen.
      return c.json({
        error: 'the Lix volume backend cannot perform snapshot delete', code: 'lix_unsupported_operation',
        operation: 'removeSnapshotGeneration',
        reason: 'Lix history is append-only: a checkpoint is a commit in the repository and cannot be deleted without rewriting history, which lixvold does not expose',
      }, 409);
    }
    if (v.type === 'local') {
      const admitted = await beginLocalSnapshot(v.id, 'delete', snapshotId);
      if (admitted.kind !== 'ok') return localSnapshotAdmissionError(c, admitted.kind);
      wakeHost(admitted.hostId);
      await audit(auth, 'local_volume.snapshot_delete_requested', v.id, c);
      return c.json({ id: snapshotId, volume_id: v.id, state: 'deleting' }, 202);
    }
    const storageConfigFingerprint = configuredSharedVolumeFingerprint();
    if (!sharedVolumeStorageBindingMatches(v, storageConfigFingerprint)) return c.json({ error: 'shared volume storage configuration does not match the volume namespace', code: 'shared_volume_storage_mismatch' }, 503);
    // A failed create can have copied a prefix before publishing its manifest.
    // It is never restorable, but must be removable through the same run-fenced
    // generation deletion path as a ready snapshot. Leaving it forever would
    // make a retry leak immutable objects on every failed attempt.
    const [snapshot] = await db.select().from(volumeSnapshots).where(and(
      eq(volumeSnapshots.id, snapshotId),
      eq(volumeSnapshots.volumeId, v.id),
      inArray(volumeSnapshots.state, ['ready', 'failed']),
      sqlExpr`${volumeSnapshots.deletedAt} is null`,
    )).limit(1);
    if (!snapshot) return c.json({ error: 'volume snapshot not found' }, 404);
    // Reuse the volume-row barrier so restore cannot race a manifest delete.
    // This is intentionally conservative (it also refuses rw attachments).
    const admitted = await beginSharedSnapshot(v.id, 'delete', snapshotId);
    if (admitted.status !== 'ok') return snapshotAdmissionError(c, admitted.status);
    if (admitted.takeover) await Bun.sleep(35_000);
    const store = openSharedVolumeStorage(v.orgId, v.id);
    if (!store) {
      await degradeSharedSnapshotOperation(v.id, 'delete', snapshotId, admitted.runId, 'shared volume object storage is unavailable; retry snapshot deletion');
      return c.json({ error: 'shared volume object storage is unavailable' }, 503);
    }
    try {
      const guard = () => assertSharedSnapshotOwnership(v.id, 'delete', snapshotId, admitted.runId);
      await withSharedSnapshotHeartbeat(v.id, 'delete', snapshotId, admitted.runId, () => store.removeSnapshotGeneration(snapshotId, guard));
      await db.transaction(async (tx) => {
        const owned = await tx.update(volumes).set({
          snapshottingAt: null, snapshotOperation: null, snapshotOperationId: null,
          snapshotOperationRunId: null, snapshotOperationError: null,
        }).where(and(
          eq(volumes.id, v.id), eq(volumes.snapshotOperation, 'delete'),
          eq(volumes.snapshotOperationId, snapshotId), eq(volumes.snapshotOperationRunId, admitted.runId),
        )).returning({ id: volumes.id });
        if (!owned.length) throw new Error('snapshot operation ownership changed');
        // DESTROY(shared-volume-snapshot-generation-delete): the exact
        // immutable generation was removed under this operation's run fence.
        await tx.update(volumeSnapshots).set({ state: 'deleted', deletedAt: new Date() }).where(eq(volumeSnapshots.id, snapshot.id));
      });
      await audit(auth, 'shared_volume.snapshot_delete', v.id, c);
      return c.json({ id: snapshotId, volume_id: v.id, state: 'deleted' });
    } catch (error) {
      await degradeSharedSnapshotOperation(v.id, 'delete', snapshotId, admitted.runId, 'snapshot deletion interrupted; retry this exact deletion');
      return sharedFileError(c, error);
    }
  })

  // Direct Shared Volume file operations work while unmounted.  The only S3
  // keys this router can construct are scoped below orgs/<org>/volumes/<id>/;
  // callers never provide a bucket, prefix, or raw object key.
  .put('/:id/files', async (c) => {
    const shared = await sharedStorageFor(c);
    if (shared instanceof Response) return shared;
    const path = c.req.query('path') ?? '';
    try {
      validateRelativePath(path);
      const contentType = c.req.header('content-type')?.split(';', 1)[0];
      const rawLength = c.req.header('content-length');
      const contentLength = rawLength === undefined ? NaN : Number(rawLength);
      if (!Number.isSafeInteger(contentLength) || contentLength < 0) return c.json({ error: 'direct shared uploads require a valid Content-Length for quota admission' }, 411);
      // Reject before Bun starts streaming. Exceeding maxRequestBodySize at the
      // transport layer aborts the upstream S3 write and otherwise surfaces as
      // a misleading 500 instead of the explicit rollout upload limit.
      if (contentLength > MAX_REQUEST_BODY_BYTES) {
        return c.json({ error: 'direct shared upload exceeds the control-plane request limit', code: 'payload_too_large', max_bytes: MAX_REQUEST_BODY_BYTES }, 413);
      }
      let reservationId: string | undefined;
      const written = await withSharedWriteLease(shared.volume.id, async (guard) => {
        const [usage, old] = await Promise.all([shared.store.usage(), shared.store.stat(path)]);
        const projected = usage.sizeBytes - (old?.size ?? 0) + contentLength;
        const cap = Math.min(shared.volume.sizeGb, sharedVolumeLimits(shared.volume.orgId).sharedVolumeMaxSizeGiB) * DIRECT_UPLOAD_QUOTA_BYTES_PER_GB;
        if (projected > cap) throw new SharedVolumeQuotaError(`direct upload exceeds configured ${shared.volume.sizeGb} GiB volume size`);
        if (!old && usage.objectCount >= DIRECT_UPLOAD_MAX_OBJECTS) throw new SharedVolumeQuotaError(`direct upload exceeds the ${DIRECT_UPLOAD_MAX_OBJECTS} object rollout limit`);
        await recordSharedUsage(shared.volume.id, shared.store);
        const finalGrowth = Math.max(0, contentLength - (old?.size ?? 0));
        reservationId = await reserveSharedVolumeBytes({ orgId: shared.volume.orgId, volumeId: shared.volume.id, kind: 'upload', bytes: contentLength + finalGrowth, volumeBytes: finalGrowth, objectCount: old ? 0 : 1, ttlSeconds: 24 * 3600, driver: reservationDriver(shared.volume) });
        const uploadId = `vup_${ulid()}`;
        let commitAttempted = false;
        try {
          const actual = await withReservationHeartbeat(reservationId, () => shared.store.putStaged(uploadId, new Response(quotaBoundedBody(c.req.raw.body, contentLength), { headers: c.req.raw.headers }), contentType));
          if (actual !== contentLength) {
            throw new SharedVolumeQuotaError(`direct upload body size ${actual} did not match declared Content-Length ${contentLength}`);
          }
          commitAttempted = true;
          await withReservationHeartbeat(reservationId, () => shared.store.commitStaged(uploadId, path, guard));
          return actual;
        } catch (error) {
          // Release only after provider cleanup is proven. If cleanup is
          // ambiguous, retain the reservation so staged bytes remain charged
          // until the stale-upload reaper or reconciliation resolves them.
          const discarded = await shared.store.discardStaged(uploadId).then(() => true, () => false);
          const accounted = !commitAttempted || await recordSharedUsage(shared.volume.id, shared.store).then(() => true, () => false);
          if (discarded && accounted && reservationId) await releaseSharedVolumeReservation(reservationId).catch(() => undefined);
          throw error;
        }
      });
      const usage = await recordSharedUsage(shared.volume.id, shared.store);
      if (reservationId) await releaseSharedVolumeReservation(reservationId);
      await audit(c.get('auth'), 'shared_volume.file_upload', shared.volume.id, c, { path, size_bytes: written }, shared.volume.orgId);
      return c.json({ path, size_bytes: written, usage_bytes: usage.sizeBytes, object_count: usage.objectCount, quota_enforcement: 'direct_api_only' }, 201);
    } catch (error) {
      return sharedFileError(c, error);
    }
  })

  .get('/:id/files/download', async (c) => {
    const shared = await sharedStorageFor(c);
    if (shared instanceof Response) return shared;
    const path = c.req.query('path') ?? '';
    try {
      const stat = await shared.store.stat(path);
      if (!stat) return c.json({ error: 'file not found' }, 404);
      // `stream()` leaves the bytes in the S3 client → response pipe; do not
      // buffer a dataset/model in control-plane memory.
      return new Response(await shared.store.readableStream(path), { headers: sharedVolumeDownloadHeaders(path, stat) });
    } catch (error) {
      return sharedFileError(c, error);
    }
  })

  .get('/:id/files/stat', async (c) => {
    const shared = await sharedStorageFor(c);
    if (shared instanceof Response) return shared;
    try {
      const path = c.req.query('path') ?? '';
      const stat = await shared.store.stat(path);
      if (!stat) return c.json({ error: 'file not found' }, 404);
      return c.json(publicSharedVolumeFileStat(path, stat));
    } catch (error) {
      return sharedFileError(c, error);
    }
  })

  .get('/:id/files', async (c) => {
    const shared = await sharedStorageFor(c);
    if (shared instanceof Response) return shared;
    try {
      const requestedLimit = Number(c.req.query('limit') ?? 100);
      if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 1000) return c.json({ error: 'limit must be an integer between 1 and 1000' }, 400);
      const page = await shared.store.list(c.req.query('path') ?? '', c.req.query('cursor'), requestedLimit);
      return c.json({
        path: c.req.query('path') ?? '',
        entries: page.entries.map(publicSharedVolumeFileEntry),
        next_cursor: page.nextCursor ?? null,
      });
    } catch (error) {
      return sharedFileError(c, error);
    }
  })

  .post('/:id/files/mkdir', async (c) => {
    const shared = await sharedStorageFor(c);
    if (shared instanceof Response) return shared;
    try {
      const { path } = z.object({ path: z.string() }).parse(await c.req.json());
      const reservationId = await reserveSharedVolumeBytes({ orgId: shared.volume.orgId, volumeId: shared.volume.id, kind: 'upload', bytes: 0, objectCount: 1, driver: reservationDriver(shared.volume) });
      try {
        await withSharedWriteLease(shared.volume.id, async (guard) => {
          const [usage, existing] = await Promise.all([shared.store.usage(), shared.store.stat(path)]);
          if (!existing && usage.objectCount >= DIRECT_UPLOAD_MAX_OBJECTS) throw new SharedVolumeQuotaError(`mkdir exceeds the ${DIRECT_UPLOAD_MAX_OBJECTS} object rollout limit`);
          await shared.store.mkdir(path, guard);
        });
        await recordSharedUsage(shared.volume.id, shared.store);
      } finally {
        await releaseSharedVolumeReservation(reservationId).catch(() => undefined);
      }
      await audit(c.get('auth'), 'shared_volume.mkdir', shared.volume.id, c, { path }, shared.volume.orgId);
      return c.json({ path, type: 'directory' }, 201);
    } catch (error) {
      return sharedFileError(c, error);
    }
  })

  .delete('/:id/files', async (c) => {
    const shared = await sharedStorageFor(c);
    if (shared instanceof Response) return shared;
    try {
      const body = await c.req.json().catch(() => ({}));
      const path = z.string().parse(body.path ?? c.req.query('path'));
      const recursive = body.recursive === true || c.req.query('recursive') === 'true';
      const removed = await withSharedWriteLease(shared.volume.id, (guard) => recursive ? shared.store.removeDirectory(path, undefined, guard) : shared.store.remove(path, guard).then((didRemove) => didRemove ? 1 : 0));
      if (removed === 0 && !recursive) return c.json({ error: 'file not found' }, 404);
      await recordSharedUsage(shared.volume.id, shared.store);
      await audit(c.get('auth'), recursive ? 'shared_volume.directory_delete' : 'shared_volume.file_delete', shared.volume.id, c, { path, recursive, deleted: removed }, shared.volume.orgId);
      return c.json({ path, deleted: removed, recursive });
    } catch (error) {
      return sharedFileError(c, error);
    }
  })

  .post('/:id/files/copy', async (c) => {
    const shared = await sharedStorageFor(c);
    if (shared instanceof Response) return shared;
    try {
      const body = z.object({ source_path: z.string(), destination_path: z.string() }).parse(await c.req.json());
      let reservationId: string | undefined;
      await withSharedWriteLease(shared.volume.id, async (guard) => {
        const [usage, source, destination] = await Promise.all([
          shared.store.usage(),
          shared.store.stat(body.source_path),
          shared.store.stat(body.destination_path),
        ]);
        if (!source) throw new SharedVolumeNotFoundError('source object not found');
        const cap = Math.min(shared.volume.sizeGb, sharedVolumeLimits(shared.volume.orgId).sharedVolumeMaxSizeGiB) * DIRECT_UPLOAD_QUOTA_BYTES_PER_GB;
        if (usage.sizeBytes - (destination?.size ?? 0) + source.size > cap) {
          throw new SharedVolumeQuotaError(`copy exceeds configured ${shared.volume.sizeGb} GiB volume size`);
        }
        if (!destination && usage.objectCount >= DIRECT_UPLOAD_MAX_OBJECTS) throw new SharedVolumeQuotaError(`copy exceeds the ${DIRECT_UPLOAD_MAX_OBJECTS} object rollout limit`);
        const growth = Math.max(0, source.size - (destination?.size ?? 0));
        await recordSharedUsage(shared.volume.id, shared.store);
        reservationId = await reserveSharedVolumeBytes({ orgId: shared.volume.orgId, volumeId: shared.volume.id, kind: 'copy', bytes: growth, volumeBytes: growth, objectCount: destination ? 0 : 1, ttlSeconds: 24 * 3600, driver: reservationDriver(shared.volume) });
        try { await withReservationHeartbeat(reservationId, () => shared.store.copy(body.source_path, body.destination_path, guard)); }
        catch (error) {
          // CopyObject is atomic, but a transport failure can make its outcome
          // ambiguous. Re-account provider state before releasing admission.
          const accounted = await recordSharedUsage(shared.volume.id, shared.store).then(() => true, () => false);
          if (accounted) await releaseSharedVolumeReservation(reservationId).catch(() => undefined);
          throw error;
        }
      });
      await recordSharedUsage(shared.volume.id, shared.store);
      if (reservationId) await releaseSharedVolumeReservation(reservationId);
      await audit(c.get('auth'), 'shared_volume.file_copy', shared.volume.id, c, body, shared.volume.orgId);
      // S3 CopyObject atomically creates the destination; it does not lock the source.
      return c.json({ ...body, atomic: 'destination-create-only' }, 201);
    } catch (error) {
      return sharedFileError(c, error);
    }
  })

  .post('/:id/files/move', async (c) => {
    const shared = await sharedStorageFor(c);
    if (shared instanceof Response) return shared;
    try {
      const body = z.object({ source_path: z.string(), destination_path: z.string() }).parse(await c.req.json());
      let reservationId: string | undefined;
      await withSharedWriteLease(shared.volume.id, async (guard) => {
        const [usage, source, destination] = await Promise.all([
          shared.store.usage(),
          shared.store.stat(body.source_path),
          shared.store.stat(body.destination_path),
        ]);
        if (!source) throw new SharedVolumeNotFoundError('source object not found');
        // Move is copy then delete. Admit the temporary duplicated object, not
        // merely the final net usage, so a failed source delete cannot leave a
        // volume beyond the direct-API quota.
        const cap = Math.min(shared.volume.sizeGb, sharedVolumeLimits(shared.volume.orgId).sharedVolumeMaxSizeGiB) * DIRECT_UPLOAD_QUOTA_BYTES_PER_GB;
        if (usage.sizeBytes - (destination?.size ?? 0) + source.size > cap) {
          throw new SharedVolumeQuotaError(`move exceeds configured ${shared.volume.sizeGb} GiB volume size during its non-atomic copy phase`);
        }
        if (!destination && usage.objectCount >= DIRECT_UPLOAD_MAX_OBJECTS) throw new SharedVolumeQuotaError(`move exceeds the ${DIRECT_UPLOAD_MAX_OBJECTS} object rollout limit during its non-atomic copy phase`);
        reservationId = await reserveSharedVolumeBytes({ orgId: shared.volume.orgId, volumeId: shared.volume.id, kind: 'copy', bytes: source.size, objectCount: destination ? 0 : 1, driver: reservationDriver(shared.volume) });
        try { await withReservationHeartbeat(reservationId, () => shared.store.move(body.source_path, body.destination_path, guard)); }
        catch (error) {
          // Move is copy+delete, so an interrupted source deletion can leave
          // both objects. Keep that physical duplicate charged before release.
          const accounted = await recordSharedUsage(shared.volume.id, shared.store).then(() => true, () => false);
          if (accounted) await releaseSharedVolumeReservation(reservationId).catch(() => undefined);
          throw error;
        }
      });
      await recordSharedUsage(shared.volume.id, shared.store);
      if (reservationId) await releaseSharedVolumeReservation(reservationId);
      await audit(c.get('auth'), 'shared_volume.file_move', shared.volume.id, c, body, shared.volume.orgId);
      // Atomicity is a property of the backend, so stop asserting one answer
      // for both. The object backend's move is copy + delete and is genuinely
      // non-atomic across paths — unchanged. A Lix move is one
      // `UPDATE lix_file SET path` applied as a single commit: the file is
      // never absent from both paths and never present at both, and the daemon
      // asserts exactly one row was affected. There is no non-atomic Lix move
      // to distinguish it from, because the daemon refuses a DIRECTORY move
      // outright (409 `lix_unsupported_operation`, operation `move_directory`)
      // rather than walking it file by file.
      if (reservationDriver(shared.volume) === 'lix') {
        return c.json({ ...body, atomic: true, atomicity: 'single_statement_rename' }, 200);
      }
      return c.json({ ...body, atomic: false }, 200);
    } catch (error) {
      return sharedFileError(c, error);
    }
  })

  .post('/:id/files/presign', async (c) => {
    const shared = await sharedStorageFor(c);
    if (shared instanceof Response) return shared;
    try {
      const body = z.object({
        path: z.string(),
        operation: z.enum(['upload', 'download']),
        expires_in: z.number().int().min(60).max(3600).default(900),
        content_type: z.string().max(255).optional(),
      }).parse(await c.req.json());
      if (body.operation === 'upload') {
        // A presigned PUT bypasses both the database write barrier and direct
        // quota admission. Refuse it rather than advertising a hard limit we
        // cannot enforce while the host-side FUSE mount is also writable.
        return c.json({ error: 'presigned shared-volume uploads are disabled by the current rollout policy; use the streaming upload API', code: 'shared_presign_upload_disabled' }, 409);
      }
      const url = await shared.store.presign(body.path, 'GET', body.expires_in, body.content_type);
      await audit(c.get('auth'), `shared_volume.presign_${body.operation}`, shared.volume.id, c, {
        path: body.path,
        operation: body.operation,
        expires_in: body.expires_in,
      }, shared.volume.orgId);
      return c.json({ path: body.path, operation: body.operation, url, expires_in: body.expires_in });
    } catch (error) {
      return sharedFileError(c, error);
    }
  })

  // ── Lix-native routes ───────────────────────────────────────────────────
  //
  // These have no equivalent on any other backend and are documented as
  // backend-specific: pointed at a local/object_fuse/juicefs volume they answer
  // 409 `driver_unsupported` rather than inventing a generic response.

  .get('/:id/sync', async (c) => {
    const lix = await lixStorageFor(c);
    if (lix instanceof Response) return lix;
    try {
      return c.json(publicLixSyncStatus(await lix.store.syncStatus()));
    } catch (error) {
      const mapped = lixError(c, error);
      if (mapped) return mapped;
      throw error;
    }
  })

  /**
   * The durability barrier — the ONLY endpoint that may say a commit is safe.
   *
   * A proof is a server-side read-back of that exact commit id. This handler
   * contains no timer and never consults the sync status: an unproven commit is
   * 504 `lix_durability_unproven` with `proven: false`, and a deployment with no
   * Lix server configured is 409 `lix_no_remote_configured` — never a success.
   */
  .post('/:id/sync/barrier', async (c) => {
    const lix = await lixStorageFor(c);
    if (lix instanceof Response) return lix;
    let body: { commit_id?: string; timeout_ms?: number };
    try {
      body = z.object({
        commit_id: z.string().min(1).max(200).optional(),
        timeout_ms: z.number().int().min(1000).max(120_000).default(30_000),
      }).parse(await c.req.json().catch(() => ({})));
    } catch (error) {
      return sharedFileError(c, error);
    }
    try {
      const proof = await lix.store.syncBarrier({ commitId: body.commit_id, timeoutMs: clampBarrierTimeout(body.timeout_ms) });
      // Record the proof, and ONLY a proof. Nothing else in this file writes
      // these two columns.
      await db.update(volumes).set({ lixLastProvenCommitId: proof.commitId, lixLastProvenAt: new Date() })
        .where(eq(volumes.id, lix.volume.id));
      await audit(c.get('auth'), 'lix_volume.sync_barrier', lix.volume.id, c, { commit_id: proof.commitId }, lix.volume.orgId);
      return c.json({
        proven: true, commit_id: proof.commitId, method: proof.method,
        elapsed_ms: proof.elapsedMs, server_url: proof.serverUrl, verified_files: proof.verifiedFiles,
      });
    } catch (error) {
      const mapped = lixError(c, error);
      if (mapped) return mapped;
      throw error;
    }
  })

  .get('/:id/history', async (c) => {
    const lix = await lixStorageFor(c);
    if (lix instanceof Response) return lix;
    const rawLimit = c.req.query('limit');
    const limit = rawLimit === undefined ? 100 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) return c.json({ error: 'limit must be an integer between 1 and 1000' }, 400);
    try {
      const entries = await lix.store.history({ limit, path: c.req.query('path') });
      return c.json({ volume_id: lix.volume.id, entries: entries.map(publicLixHistoryEntry) });
    } catch (error) {
      const mapped = lixError(c, error);
      if (mapped) return mapped;
      return sharedFileError(c, error);
    }
  })

  .get('/:id/branches', async (c) => {
    const lix = await lixStorageFor(c);
    if (lix instanceof Response) return lix;
    try {
      return c.json({ volume_id: lix.volume.id, branches: (await lix.store.branches()).map(publicLixBranch) });
    } catch (error) {
      const mapped = lixError(c, error);
      if (mapped) return mapped;
      throw error;
    }
  })

  .post('/:id/branches', async (c) => {
    const lix = await lixStorageFor(c);
    if (lix instanceof Response) return lix;
    try {
      const body = z.object({ name: z.string().min(1).max(200), from: z.string().min(1).max(200).optional() }).parse(await c.req.json().catch(() => ({})));
      // The daemon answers with the whole branch record, so return it rather
      // than throwing it away and making the caller list branches to see it.
      const created = await lix.store.createBranch(body);
      await audit(c.get('auth'), 'lix_volume.branch_create', lix.volume.id, c, { branch_id: created.branchId }, lix.volume.orgId);
      return c.json({ volume_id: lix.volume.id, branch_id: created.branchId, branch: publicLixBranch(created as Record<string, unknown>) }, 201);
    } catch (error) {
      const mapped = lixError(c, error);
      if (mapped) return mapped;
      return sharedFileError(c, error);
    }
  })

  .post('/:id/branches/:branchId/merge', async (c) => {
    const lix = await lixStorageFor(c);
    if (lix instanceof Response) return lix;
    try {
      const body = z.object({ source_branch_id: z.string().min(1).max(200), preview: z.boolean().optional() }).parse(await c.req.json().catch(() => ({})));
      const receipt = await lix.store.mergeBranch(c.req.param('branchId'), { sourceBranchId: body.source_branch_id, preview: body.preview });
      // A preview must never be mistaken for a merge: the flag the caller sent
      // is echoed back on the receipt.
      if (!body.preview) await audit(c.get('auth'), 'lix_volume.branch_merge', lix.volume.id, c, { branch_id: c.req.param('branchId'), source_branch_id: body.source_branch_id }, lix.volume.orgId);
      // The receipt is an SDK-shaped object the CP does not model field by
      // field; it is snake_cased whole so no camelCase survives anywhere on
      // this surface.
      return c.json({ volume_id: lix.volume.id, branch_id: c.req.param('branchId'), preview: body.preview === true, receipt: snakeCaseKeysDeep(receipt) });
    } catch (error) {
      const mapped = lixError(c, error);
      if (mapped) return mapped;
      return sharedFileError(c, error);
    }
  })

  /** Restore the working tree to a specific commit. Append-only: this writes a
   * NEW commit whose content matches the named one; no history is discarded. */
  .post('/:id/restore', async (c) => {
    const lix = await lixStorageFor(c);
    if (lix instanceof Response) return lix;
    try {
      const body = z.object({ commit_id: z.string().min(1).max(200) }).parse(await c.req.json());
      const restored = await lix.store.restoreCommit(body.commit_id);
      await db.update(volumes).set({
        usageBytes: restored.usage.sizeBytes, objectCount: restored.usage.objectCount,
        usageUpdatedAt: new Date(), lixHeadCommitId: restored.commitId,
      }).where(eq(volumes.id, lix.volume.id));
      await audit(c.get('auth'), 'lix_volume.restore', lix.volume.id, c, { commit_id: body.commit_id }, lix.volume.orgId);
      return c.json({ volume_id: lix.volume.id, commit_id: restored.commitId, restored_files: restored.restoredFiles });
    } catch (error) {
      const mapped = lixError(c, error);
      if (mapped) return mapped;
      return sharedFileError(c, error);
    }
  })

  // Hot-attach a volume to a running sandbox. Both must live on the same
  // host (the volume's backing file is host-local). CH adds a virtio-blk
  // device, guest mounts it, control plane bumps state→attached and stores
  // the assigned device path so /detach can reverse it.
  .post('/:id/attach', async (c) => {
    const auth = c.get('auth');
    const body = z.object({
      sandbox_id: z.string().min(1),
      mount_path: z.string().min(1).max(255).default('/mnt/data'),
      subpath: z.string().default(''),
      mode: z.enum(['rw', 'ro']).default('rw'),
    }).parse(await c.req.json().catch(() => ({})));

    const [v] = await db.select().from(volumes).where(and(
      eq(volumes.id, c.req.param('id')),
      orgScope(auth, volumes),
    )).limit(1);
    if (!v) return c.json({ error: 'volume not found' }, 404);
    if (volumeDriver(v) === 'lix') {
      if (!lixVolumesEnabled(v.orgId, auth.role === 'admin')) return c.json({ error: 'Lix volumes are not enabled for this organization' }, 404);
      // Guest mounting for this backend is delivered by ptlixfs on the host,
      // driven by the host agent. The control plane has no attach/detach path
      // for driver=lix, and will not mint an attachment row that no component
      // will ever act on.
      return c.json({
        error: 'the Lix volume backend cannot perform attach', code: 'lix_unsupported_operation', operation: 'attach',
        reason: 'guest mounting for driver=lix is provided by the ptlixfs host component; the control plane exposes no attachment lifecycle for it yet',
      }, 409);
    }
    if (volumeDriver(v) === 'juicefs') {
      try { validateGuestMountPath(body.mount_path); if (body.subpath) validateRelativePath(body.subpath); }
      catch (error) { return sharedFileError(c, error); }
      let idempotencyKey: string;
      try { idempotencyKey = juicefsOperationKey(c.req.header('idempotency-key')); }
      catch (error) { return juicefsLifecycleError(c, error)!; }
      const attachmentId = stableJuicefsAttachmentId(v.orgId, idempotencyKey);
      // New public attachments always begin at epoch 1.  The epoch is a host
      // receipt fence, so it is part of both idempotency hashing and the
      // command payload; a later relocation/checkpoint re-export mints a new
      // value before any host work is sent.
      const attachEpoch = 1;
      const attachRequest = { attachmentId, volumeId: v.id, sandboxId: body.sandbox_id, mountPath: body.mount_path, subpath: body.subpath, mode: body.mode, volumeGeneration: v.generation, attachEpoch };
      const earlyReplay = await db.transaction((tx) => findJuicefsOperationReplay(tx, { orgId: v.orgId, kind: 'attach', idempotencyKey, request: attachRequest }));
      if (earlyReplay) return c.json(publicJuicefsOperation(earlyReplay), juicefsReplayStatus(earlyReplay));
      if (v.deletedAt) return c.json({ error: 'volume not found' }, 404);
      if (!juicefsVolumesEnabled(v.orgId, auth.role === 'admin')) return c.json({ error: 'JuiceFS volumes are not enabled for this organization' }, 404);
      const namespaceFingerprint = await readyJuicefsConfigFingerprint();
      if (!namespaceFingerprint || v.storageConfigFingerprint !== namespaceFingerprint) {
        return c.json({ error: 'JuiceFS storage configuration does not match the volume namespace', code: 'juicefs_storage_mismatch' }, 503);
      }
      const admitted = await db.transaction(async (tx) => {
        await lockJuicefsVolumeOrgInTransaction(tx, v.orgId);
        const prior = await findJuicefsOperationReplay(tx, {
          orgId: v.orgId, kind: 'attach', idempotencyKey,
          request: attachRequest,
        });
        if (prior) return { kind: 'replay' as const, operation: prior };
        // Do not retain a cancelled operation for a pre-dispatch admission
        // rejection. Throwing rolls back the operation insert too, so an exact
        // retry evaluates the same current precondition and returns the same
        // 404/409 instead of an opaque 202 cancelled operation.
        const reject = (kind: JuicefsAttachmentAdmissionError['kind']): never => {
          throw new JuicefsAttachmentAdmissionError(kind);
        };
        // Lock the lifecycle authority before the sandbox. Delete/checkpoint
        // admission takes org → volume, and an attachment must never be
        // admitted from the tiny window where a create/restore/delete still
        // has its host receipt in flight.
        const locked = await tx.execute(sqlExpr`
          SELECT id, driver, state, deleted_at, deletion_started_at,
                 snapshotting_at, write_locked, juicefs_resize_operation_id, generation, size_gb,
                 inode_quota, storage_config_fingerprint
            FROM ${volumes} WHERE id = ${v.id} FOR UPDATE
        `) as Array<{
          id: string; driver: string | null; state: string; deleted_at: Date | null;
          deletion_started_at: Date | null; snapshotting_at: Date | null;
          write_locked: boolean; juicefs_resize_operation_id: string | null;
          generation: number; size_gb: number;
          // postgres.js returns raw bigint columns as decimal strings. This
          // query intentionally uses execute() for the explicit lock, so the
          // runtime type is wider than Drizzle's bigint(mode:'number') row.
          inode_quota: number | string | null; storage_config_fingerprint: string | null;
        }>;
        const current = locked[0];
        if (!current || current.deleted_at || current.driver !== 'juicefs') reject('deleted');
        const currentInodeQuota = current.inode_quota === null ? null : Number(current.inode_quota);
        if (currentInodeQuota !== null && (!Number.isSafeInteger(currentInodeQuota) || currentInodeQuota <= 0)) reject('lifecycle');
        if (current.state !== 'available' || current.deletion_started_at
          || current.generation !== v.generation || current.size_gb !== v.sizeGb
          || currentInodeQuota !== v.inodeQuota
          || current.storage_config_fingerprint !== namespaceFingerprint) reject('lifecycle');
        // Attach payloads carry quota only as a host hydration/readback hint;
        // the durable attachment identity is generation/epoch/path/mode. Do
        // not race a current resize into a new export with a mixed quota view.
        if (current.juicefs_resize_operation_id) reject('lifecycle');
        const activeIncoming = await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations).where(and(
          or(eq(juicefsVolumeOperations.volumeId, v.id), eq(juicefsVolumeOperations.targetVolumeId, v.id)),
          inArray(juicefsVolumeOperations.kind, ['create', 'restore', 'delete']),
          inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain']),
        )).limit(1).for('update');
        if (activeIncoming.length) reject('lifecycle');
        const lockedSandbox = await tx.execute(sqlExpr`
          SELECT id, state, host_id, deleted_at FROM ${sandboxes}
           WHERE id = ${body.sandbox_id} AND org_id = ${v.orgId} FOR UPDATE
        `) as Array<{ id: string; state: string; host_id: string | null; deleted_at: Date | null }>;
        const sandboxRow = lockedSandbox[0];
        if (!sandboxRow || sandboxRow.deleted_at || sandboxRow.state !== 'running' || !sandboxRow.host_id) {
          throw new JuicefsAttachmentAdmissionError('sandbox');
        }
        const sandboxHostId: string = sandboxRow.host_id;
        const [host] = await tx.select({
          juicefsVolumeV: hosts.juicefsVolumeV, juicefsConfigFingerprint: hosts.juicefsConfigFingerprint,
        }).from(hosts).where(and(eq(hosts.id, sandboxHostId), eq(hosts.state, 'ready'), sqlExpr`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`)).limit(1);
        if (!host || !hostSupportsJuicefs(host, namespaceFingerprint)) reject('host');
        if (await sandboxVolumeCaptureInFlight(tx, body.sandbox_id)) reject('capture_busy');
        // A checkpoint lease fences *all* attachment mutations, including RO
        // exports.  A newly mounted reader during clone is still an attachment
        // state transition that would make the barrier non-deterministic.
        if (current.snapshotting_at || current.write_locked) reject('locked');
        await assertJuicefsAttachLimitsInTransaction(tx, { orgId: v.orgId, volumeId: v.id, sandboxId: body.sandbox_id, mode: body.mode });
        if (await sandboxVolumeMountPathCollision(tx, body.sandbox_id, body.mount_path)) reject('collision');
        const replay = await getOrCreateJuicefsOperation(tx, {
          orgId: v.orgId, kind: 'attach', idempotencyKey,
          request: attachRequest,
          expected: attachRequest,
          volumeId: v.id, hostId: null,
        });
        if (!replay.created) return { kind: 'replay' as const, operation: replay.row };
        const [inserted] = await tx.insert(volumeAttachments).values({
          id: attachmentId, volumeId: v.id, sandboxId: body.sandbox_id, hostId: sandboxHostId,
          mountPath: body.mount_path, subpath: body.subpath, mode: body.mode, driver: 'juicefs', state: 'pending',
        }).returning();
        const commandId = await enqueueHostCommand({
          hostId: sandboxHostId, sandboxId: body.sandbox_id, op: 'volume.juicefs_attach',
          // Host derives every filesystem path from these stable IDs. Quota and
          // generation let a second host verify/hydrate its local durable
          // cache without a fan-out create or any storage coordinate.
          payload: { attachmentId, volumeId: v.id, organizationId: v.orgId, sandboxId: body.sandbox_id, mountPath: body.mount_path, subpath: body.subpath, mode: body.mode, quotaBytes: current.size_gb * JUICEFS_GIB, inodeQuota: currentInodeQuota, volumeGeneration: current.generation, attachEpoch, namespaceFingerprint, operationId: replay.row.id },
        }, tx);
        const [operation] = await tx.update(juicefsVolumeOperations).set({ attachmentId, hostId: sandboxHostId, commandId, state: 'dispatched', updatedAt: new Date() })
          .where(eq(juicefsVolumeOperations.id, replay.row.id)).returning();
        const [attachment] = await tx.update(volumeAttachments).set({ operationCommandId: commandId, updatedAt: new Date() })
          .where(eq(volumeAttachments.id, attachmentId)).returning();
        return { kind: 'ok' as const, operation: operation!, attachment: attachment ?? inserted!, hostId: sandboxHostId };
      }).catch((error) => {
        if (error instanceof JuicefsAttachmentAdmissionError) {
          switch (error.kind) {
            case 'sandbox': return { kind: 'sandbox' as const };
            case 'host': return { kind: 'host' as const };
            case 'capture_busy': return { kind: 'capture_busy' as const };
            case 'deleted': return { kind: 'deleted' as const };
            case 'locked': return { kind: 'locked' as const };
            case 'lifecycle': return { kind: 'lifecycle' as const };
            case 'collision': return { kind: 'collision' as const };
          }
        }
        const response = juicefsLifecycleError(c, error);
        if (response) return { kind: 'error' as const, response };
        throw error;
      });
      if (admitted.kind === 'error') return admitted.response;
      if (admitted.kind === 'replay') return c.json(publicJuicefsOperation(admitted.operation), juicefsReplayStatus(admitted.operation));
      if (admitted.kind === 'sandbox') return c.json({ error: 'sandbox not running' }, 409);
      if (admitted.kind === 'host') return c.json({ error: 'sandbox host lacks a fresh matching JuiceFS capability', code: 'juicefs_host_incompatible' }, 409);
      if (admitted.kind === 'capture_busy') return c.json({ error: 'sandbox snapshot or backup is capturing volume attachment metadata; retry shortly', code: 'attachment_capture_busy' }, 409);
      if (admitted.kind === 'deleted') return c.json({ error: 'volume not found' }, 404);
      if (admitted.kind === 'locked') return c.json({ error: 'JuiceFS checkpoint, restore, or emergency write lock blocks this attachment', code: 'juicefs_write_locked' }, 409);
      if (admitted.kind === 'lifecycle') return c.json({ error: 'wait for the active JuiceFS create, restore, or delete operation before attaching this volume', code: 'juicefs_volume_lifecycle_busy' }, 409);
      if (admitted.kind === 'collision') return c.json({ error: 'mount path is already attached on this sandbox' }, 409);
      wakeHost(admitted.hostId);
      await audit(auth, 'juicefs_volume.attach', v.id, c, { operation_id: admitted.operation.id, mode: body.mode });
      return c.json({ ...publicVolumeAttachment(admitted.attachment), operation_id: admitted.operation.id }, 202);
    }
    if (v.type === 'shared') {
      if (!sharedVolumesEnabled(v.orgId, auth.role === 'admin')) return c.json({ error: 'shared volumes are not enabled for this organization' }, 404);
      const sharedBody = body;
      try { validateGuestMountPath(sharedBody.mount_path); if (sharedBody.subpath) validateRelativePath(sharedBody.subpath); } catch (e) { return sharedFileError(c, e); }
      const [sharedSbx] = await db.select().from(sandboxes).where(and(eq(sandboxes.id, sharedBody.sandbox_id), orgScope(auth, sandboxes))).limit(1);
      if (!sharedSbx || sharedSbx.deletedAt) return c.json({ error: 'sandbox not found' }, 404);
      if (sharedSbx.state !== 'running' || !sharedSbx.hostId) return c.json({ error: 'sandbox not running', state: sharedSbx.state }, 409);
      const namespaceFingerprint = configuredSharedVolumeFingerprint();
      if (!sharedVolumeStorageBindingMatches(v, namespaceFingerprint)) return c.json({ error: 'shared volume storage configuration does not match the volume namespace', code: 'shared_volume_storage_mismatch' }, 503);
      const sharedHostId = sharedSbx.hostId;
      const attachmentId = `vatt_${ulid()}`;
      // Serialize admission with shared deletion. A stale pre-transaction read
      // is not enough: without this row lock a DELETE could tombstone after we
      // read `v`, then we would insert a live attachment and enqueue a mount
      // for a deleted volume.
      const admitted = await db.transaction(async (tx) => {
        // Gateway mutations use org -> volume -> attachment. Establish the
        // same order before taking sandbox/volume row locks or an attach can
        // deadlock with a concurrent reservation.
        await lockSharedVolumeOrgInTransaction(tx, v.orgId);
        const lockedSandbox = await tx.execute(sqlExpr`
          SELECT id, state, host_id, deleted_at
            FROM ${sandboxes}
           WHERE id = ${sharedSbx.id}
           FOR UPDATE
        `) as Array<{ id: string; state: string; host_id: string | null; deleted_at: Date | null }>;
        const sandboxRow = lockedSandbox[0];
        if (!sandboxRow || sandboxRow.deleted_at || sandboxRow.state !== 'running' || !sandboxRow.host_id) {
          return { kind: 'sandbox' as const, state: sandboxRow?.state ?? 'missing' };
        }
        const [hostCapability] = await tx.select({
          sharedVolumeV: hosts.sharedVolumeV,
          sharedVolumeConfigFingerprint: hosts.sharedVolumeConfigFingerprint,
          sharedVolumeWriteGatewayV: hosts.sharedVolumeWriteGatewayV,
          sharedVolumeWriteGatewayFingerprint: hosts.sharedVolumeWriteGatewayFingerprint,
        }).from(hosts).where(eq(hosts.id, sandboxRow.host_id)).limit(1);
        if (!hostSupportsSharedVolumeConfig(hostCapability, namespaceFingerprint)) return { kind: 'host_incompatible' as const };
        if (sharedBody.mode === 'rw' && !hostSupportsSharedVolumeWriteGateway(hostCapability, namespaceFingerprint)) return { kind: 'host_write_gateway_incompatible' as const };
        if (await sandboxVolumeCaptureInFlight(tx, sharedSbx.id)) return { kind: 'capture_busy' as const };
        const locked = await tx.execute(sqlExpr`
          SELECT id, deleted_at, snapshotting_at
            FROM ${volumes}
           WHERE id = ${v.id}
           FOR UPDATE
        `) as Array<{ id: string; deleted_at: Date | null; snapshotting_at: Date | null }>;
        if (!locked[0] || locked[0].deleted_at) return { kind: 'deleted' as const };
        if (locked[0].snapshotting_at && sharedBody.mode === 'rw') return { kind: 'snapshotting' as const };
        await assertSharedAttachLimitsInTransaction(tx, {
          orgId: v.orgId, volumeId: v.id, sandboxId: sharedSbx.id, mode: sharedBody.mode,
        });
        if (await sandboxVolumeMountPathCollision(tx, sharedSbx.id, sharedBody.mount_path)) return { kind: 'collision' as const };
        try {
          const [inserted] = await tx.insert(volumeAttachments).values({ id: attachmentId, volumeId: v.id, sandboxId: sharedSbx.id, hostId: sandboxRow.host_id, mountPath: sharedBody.mount_path, subpath: sharedBody.subpath, mode: sharedBody.mode, state: 'pending' }).returning();
          const commandId = await enqueueHostCommand({ hostId: sandboxRow.host_id, sandboxId: sharedSbx.id, op: 'volume.shared_attach', payload: { attachmentId, volumeId: v.id, organizationId: v.orgId, sandboxId: sharedSbx.id, mountPath: sharedBody.mount_path, subpath: sharedBody.subpath, mode: sharedBody.mode, namespaceFingerprint, ...(sharedBody.mode === 'rw' ? { rwGateway: { capabilityFingerprint: hostCapability.sharedVolumeWriteGatewayFingerprint } } : {}) } }, tx);
          const [attachment] = await tx.update(volumeAttachments).set({ operationCommandId: commandId, updatedAt: new Date() }).where(eq(volumeAttachments.id, attachmentId)).returning();
          return { kind: 'ok' as const, commandId, attachment: attachment ?? inserted! };
        } catch (error: any) {
          // Only the active mount-path indexes are an expected 409. A lost DB
          // connection or any other write fault must stay visible as a real
          // failure, never be misreported as a duplicate attachment.
          if (error?.code === '23505') return { kind: 'collision' as const };
          throw error;
        }
      }).catch((error) => {
        const limited = sharedVolumeLimitResponse(error);
        if (limited) return { kind: 'limit' as const, limited };
        throw error;
      });
      if (admitted.kind === 'limit') return c.json(admitted.limited.body, admitted.limited.status as any);
      if (admitted.kind === 'sandbox') return c.json({ error: 'sandbox not running', state: admitted.state }, 409);
      if (admitted.kind === 'host_incompatible') return c.json({ error: 'sandbox host is not configured for this Shared Volume namespace', code: 'shared_volume_host_incompatible' }, 409);
      if (admitted.kind === 'host_write_gateway_incompatible') return c.json({ error: 'sandbox host does not advertise the exact Shared Volume write gateway capability', code: 'shared_volume_write_gateway_incompatible' }, 409);
      if (admitted.kind === 'capture_busy') return c.json({ error: 'sandbox snapshot or backup is capturing volume attachment metadata; retry shortly', code: 'attachment_capture_busy' }, 409);
      if (admitted.kind === 'deleted') return c.json({ error: 'volume not found' }, 404);
      if (admitted.kind === 'snapshotting') return c.json({ error: 'shared volume is snapshotting; read/write attachments are temporarily blocked' }, 409);
      if (admitted.kind === 'collision') return c.json({ error: 'mount path is already attached on this sandbox' }, 409);
      const cmd = await waitForCommand(admitted.commandId, SHARED_ATTACHMENT_INLINE_WAIT_MS);
      if (!cmd) {
        // Unknown, not failed. The host can complete after this request closes;
        // reconcileSharedVolumeAttachments will make the row terminal from the
        // command's eventual result. Do NOT release the uniqueness lease here.
        return c.json(publicVolumeAttachment(admitted.attachment), 202);
      }
      if (cmd.status === 'failed') {
        // A failed attachment must release both partial unique indexes. Without
        // detached_at a timeout permanently reserved this mount path and every
        // retry returned a misleading 409.
        const closed = await db.update(volumeAttachments).set({ state: 'failed', error: cmd?.errorMessage ?? 'attach failed', detachedAt: new Date(), updatedAt: new Date() }).where(and(eq(volumeAttachments.id, attachmentId), eq(volumeAttachments.operationCommandId, admitted.commandId), eq(volumeAttachments.state, 'pending'), isNull(volumeAttachments.detachedAt))).returning({ id: volumeAttachments.id });
        if (!closed.length) return c.json({ error: 'attachment state changed while attach was completing' }, 409);
        return c.json({ error: 'shared attach failed' }, 500);
      }
      const attached = await db.update(volumeAttachments).set({ state: 'attached', attachedAt: new Date(), error: null, updatedAt: new Date() }).where(and(eq(volumeAttachments.id, attachmentId), eq(volumeAttachments.operationCommandId, admitted.commandId), eq(volumeAttachments.state, 'pending'), isNull(volumeAttachments.detachedAt))).returning();
      if (!attached.length) return c.json({ error: 'attachment state changed while attach was completing' }, 409);
      await audit(auth, 'shared_volume.attach', v.id, c);
      return c.json(publicVolumeAttachment(attached[0]!));
    }
    // A NEW Local attachment is a grant-gated operation. Detach, delete, list
    // and snapshot reads deliberately are not: revoking a grant must never
    // strand an organization's existing data.
    if (!localVolumesEnabled(v.orgId, auth.role === 'admin')) {
      return c.json({ error: 'Local Volumes are not enabled for this organization', code: 'local_volume_creation_disabled' }, 403);
    }
    if (v.state !== 'available') return c.json({ error: 'volume not available', state: v.state, attached_to: v.attachedTo }, 409);
    if (!v.backingPath) return c.json({ error: 'volume has no backing file (was create successful?)' }, 409);

    try { validateGuestMountPath(body.mount_path); }
    catch (error) { return sharedFileError(c, error); }

    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, body.sandbox_id),
      orgScope(auth, sandboxes),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'sandbox not found' }, 404);
    if (sbx.state !== 'running') return c.json({ error: 'sandbox not running', state: sbx.state }, 409);
    if (sbx.hostId !== v.hostId) {
      return c.json({ error: 'volume on different host', volume_host: v.hostId, sandbox_host: sbx.hostId }, 409);
    }

    const attachmentId = `vatt_${ulid()}`;
    const admitted = await db.transaction(async (tx) => {
      const lockedSandbox = await tx.execute(sqlExpr`
        SELECT id, state, host_id, deleted_at
          FROM ${sandboxes}
         WHERE id = ${sbx.id}
         FOR UPDATE
      `) as Array<{ id: string; state: string; host_id: string | null; deleted_at: Date | null }>;
      const sandboxRow = lockedSandbox[0];
      if (!sandboxRow || sandboxRow.deleted_at || sandboxRow.state !== 'running') return 'sandbox' as const;
      if (sandboxRow.host_id !== v.hostId) return 'different_host' as const;
      if (await sandboxVolumeCaptureInFlight(tx, sbx.id)) return 'capture_busy' as const;
      await assertMountedVolumeCountInTransaction(tx, auth.orgId, sbx.id);
      // Local Volumes carry their own, stricter per-sandbox ceiling: each one
      // is a virtio-blk device backed by this host's disk, not a shared object
      // namespace. Enforced on this transaction so the count and the
      // attachment insert are one decision.
      await assertLocalMountedLimitInTransaction(tx, { orgId: v.orgId, sandboxId: sbx.id });
      const locked = await tx.execute(sqlExpr`
        SELECT id, state, deleted_at, snapshotting_at
          FROM ${volumes}
         WHERE id = ${v.id}
         FOR UPDATE
      `) as Array<{ id: string; state: string; deleted_at: Date | null; snapshotting_at: Date | null }>;
      if (!locked[0] || locked[0].deleted_at) return 'deleted' as const;
      if (locked[0].snapshotting_at) return 'snapshotting' as const;
      if (locked[0].state !== 'available') return 'unavailable' as const;
      if (await sandboxVolumeMountPathCollision(tx, sbx.id, body.mount_path)) return 'collision' as const;
      try {
        await tx.insert(volumeAttachments).values({
          id: attachmentId,
          volumeId: v.id,
          sandboxId: sbx.id,
          hostId: sbx.hostId,
          mountPath: body.mount_path,
          subpath: '',
          mode: 'rw',
          state: 'pending',
        });
        // Reserve the legacy Local row under the same row lock. The attachment
        // indexes cannot express "one active attachment iff volume.type=local";
        // this state transition is the exclusive lease that prevents two
        // concurrent sandboxes from both enqueueing a virtio-blk attach.
        await tx.update(volumes).set({
          state: 'attaching',
          attachedTo: sbx.id,
          mountPath: body.mount_path,
          attachedDevicePath: null,
          attachedAt: null,
        }).where(eq(volumes.id, v.id));
      } catch (error: any) {
        if (error?.code === '23505') return 'collision' as const;
        throw error;
      }
      const commandId = await enqueueHostCommand({
        hostId: v.hostId!, sandboxId: body.sandbox_id, op: 'volume.attach',
        payload: { attachmentId, sandboxId: body.sandbox_id, volumeId: v.id, backingPath: v.backingPath, mountPath: body.mount_path },
      }, tx);
      await tx.update(volumeAttachments).set({ operationCommandId: commandId, updatedAt: new Date() }).where(eq(volumeAttachments.id, attachmentId));
      return { kind: 'ok' as const, commandId };
    }).catch((error) => {
      const limited = localVolumeLimitResponse(error);
      if (limited) return { kind: 'limit' as const, limited };
      throw error;
    });
    if (typeof admitted === 'object' && admitted.kind === 'limit') return c.json(admitted.limited.body, admitted.limited.status as any);
    if (admitted === 'sandbox') return c.json({ error: 'sandbox not running' }, 409);
    if (admitted === 'different_host') return c.json({ error: 'volume on different host' }, 409);
    if (admitted === 'capture_busy') return c.json({ error: 'sandbox snapshot or backup is capturing volume attachment metadata; retry shortly', code: 'attachment_capture_busy' }, 409);
    if (admitted === 'deleted') return c.json({ error: 'volume not found' }, 404);
    if (admitted === 'unavailable') return c.json({ error: 'volume not available' }, 409);
    if (admitted === 'snapshotting') return c.json({ error: 'Local Volume snapshot operation is in progress' }, 409);
    if (admitted === 'collision') return c.json({ error: 'mount path is already attached on this sandbox' }, 409);
    // Synchronously wait for the attach (~1s typical: ch-remote + guest mount).
    const cmd = await waitForCommand(admitted.commandId, 30_000);
    if (!cmd) return c.json({ id: v.id, attachment_id: attachmentId, state: 'pending' }, 202);
    if (cmd.status === 'failed') {
      const closed = await db.transaction(async (tx) => {
        const rows = await tx.update(volumeAttachments).set({ state: 'failed', error: cmd.errorMessage ?? 'attach failed', detachedAt: new Date(), updatedAt: new Date() }).where(and(eq(volumeAttachments.id, attachmentId), eq(volumeAttachments.operationCommandId, admitted.commandId), eq(volumeAttachments.state, 'pending'), isNull(volumeAttachments.detachedAt))).returning({ id: volumeAttachments.id });
        if (!rows.length) return false;
        await tx.update(volumes).set({ state: 'available', attachedTo: null, attachedDevicePath: null, attachedAt: null }).where(and(eq(volumes.id, v.id), eq(volumes.state, 'attaching'), eq(volumes.attachedTo, body.sandbox_id)));
        return true;
      });
      if (!closed) return c.json({ error: 'attachment state changed while attach was completing' }, 409);
      return c.json({ error: 'attach failed', detail: cmd.errorMessage }, 500);
    }
    const r = (cmd.result ?? {}) as any;
    const attached = await db.transaction(async (tx) => {
      const rows = await tx.update(volumeAttachments).set({ state: 'attached', attachedAt: new Date(), error: null, updatedAt: new Date() }).where(and(eq(volumeAttachments.id, attachmentId), eq(volumeAttachments.operationCommandId, admitted.commandId), eq(volumeAttachments.state, 'pending'), isNull(volumeAttachments.detachedAt))).returning({ id: volumeAttachments.id });
      if (!rows.length) return false;
      const projected = await tx.update(volumes).set({
        state: 'attached', attachedTo: body.sandbox_id,
        attachedDevicePath: r.device_path ?? null,
        attachedAt: new Date(),
        mountPath: body.mount_path,
      }).where(and(eq(volumes.id, v.id), eq(volumes.state, 'attaching'), eq(volumes.attachedTo, body.sandbox_id))).returning({ id: volumes.id });
      if (!projected.length) throw new Error('stale local volume attachment projection');
      return true;
    });
    if (!attached) return c.json({ error: 'attachment state changed while attach was completing' }, 409);
    await audit(auth, 'volume.attach', v.id, c);
    return c.json({ id: v.id, attachment_id: attachmentId, sandbox_id: body.sandbox_id, mount_path: body.mount_path, device_path: r.device_path });
  })

  .post('/:id/detach', async (c) => {
    const auth = c.get('auth');
    const [v] = await db.select().from(volumes).where(and(
      eq(volumes.id, c.req.param('id')),
      orgScope(auth, volumes),
    )).limit(1);
    if (!v) return c.json({ error: 'volume not found' }, 404);
    if (volumeDriver(v) === 'lix') {
      if (!lixVolumesEnabled(v.orgId, auth.role === 'admin')) return c.json({ error: 'Lix volumes are not enabled for this organization' }, 404);
      // Guest mounting for this backend is delivered by ptlixfs on the host,
      // driven by the host agent. The control plane has no attach/detach path
      // for driver=lix, and will not mint an attachment row that no component
      // will ever act on.
      return c.json({
        error: 'the Lix volume backend cannot perform detach', code: 'lix_unsupported_operation', operation: 'detach',
        reason: 'guest mounting for driver=lix is provided by the ptlixfs host component; the control plane exposes no attachment lifecycle for it yet',
      }, 409);
    }
    if (volumeDriver(v) === 'juicefs') {
      const body = z.object({ sandbox_id: z.string().min(1), mount_path: z.string().min(2) }).parse(await c.req.json().catch(() => ({})));
      let idempotencyKey: string;
      try { idempotencyKey = juicefsOperationKey(c.req.header('idempotency-key')); }
      catch (error) { return juicefsLifecycleError(c, error)!; }
      const detachRequest = { volumeId: v.id, sandboxId: body.sandbox_id, mountPath: body.mount_path };
      let admitted: { kind: 'replay'; operation: typeof juicefsVolumeOperations.$inferSelect }
        | { kind: 'missing' }
        | { kind: 'locked' }
        | { kind: 'host' }
        | { kind: 'ok'; operation: typeof juicefsVolumeOperations.$inferSelect; hostId: string };
      try {
        const earlyReplay = await db.transaction((tx) => findJuicefsOperationReplay(tx, { orgId: v.orgId, kind: 'detach', idempotencyKey, request: detachRequest }));
        if (earlyReplay) return c.json(publicJuicefsOperation(earlyReplay), juicefsReplayStatus(earlyReplay));
        if (v.deletedAt) return c.json({ error: 'volume not found' }, 404);
        // Disablement stops new attachment admission, never a tenant's ability
        // to flush/detach an already-owned writer.
        const namespaceFingerprint = await readyJuicefsConfigFingerprint();
        if (!namespaceFingerprint || v.storageConfigFingerprint !== namespaceFingerprint) return c.json({ error: 'JuiceFS storage configuration does not match the volume namespace', code: 'juicefs_storage_mismatch' }, 503);
        admitted = await db.transaction(async (tx) => {
          // Keep checkpoint's lock order (org → volume → attachment). A public
          // detach is an attachment mutation, so it must not race the durable
          // checkpoint lease that is deciding which pre-existing writer to
          // flush/requeue.
          await lockJuicefsVolumeOrgInTransaction(tx, v.orgId);
          const prior = await findJuicefsOperationReplay(tx, { orgId: v.orgId, kind: 'detach', idempotencyKey, request: detachRequest });
          if (prior) return { kind: 'replay' as const, operation: prior };
          const [lockedVolume] = await tx.select().from(volumes).where(and(eq(volumes.id, v.id), eq(volumes.orgId, v.orgId), eq(volumes.driver, 'juicefs'))).limit(1).for('update');
          if (!lockedVolume || lockedVolume.deletedAt) return { kind: 'missing' as const };
          if (lockedVolume.writeLocked || lockedVolume.snapshottingAt) return { kind: 'locked' as const };
          const [a] = await tx.select().from(volumeAttachments).where(and(eq(volumeAttachments.volumeId, v.id), eq(volumeAttachments.sandboxId, body.sandbox_id), eq(volumeAttachments.mountPath, body.mount_path), eq(volumeAttachments.driver, 'juicefs'), isNull(volumeAttachments.detachedAt))).limit(1).for('update');
          // `failed` with detached_at still NULL is an attachment that failed IN
          // PLACE: the host could not republish its transport into this guest and
          // said so, and the row was kept so the tenant could see it. Detaching
          // it is the documented recovery, so it must be admitted here — a
          // failed attachment the tenant cannot clear is a mount path that stays
          // occupied for ever.
          if (!a || !a.hostId || (a.state !== 'attached' && a.state !== 'failed')) return { kind: 'missing' as const };
          const [host] = await tx.select({ id: hosts.id, juicefsVolumeV: hosts.juicefsVolumeV, juicefsConfigFingerprint: hosts.juicefsConfigFingerprint }).from(hosts).where(and(eq(hosts.id, a.hostId), eq(hosts.state, 'ready'), sqlExpr`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsHostSqlGate(namespaceFingerprint))).limit(1);
          if (!host || !hostSupportsJuicefs(host, namespaceFingerprint)) return { kind: 'host' as const };
          const replay = await getOrCreateJuicefsOperation(tx, { orgId: v.orgId, kind: 'detach', idempotencyKey, request: detachRequest, expected: { ...detachRequest, attachmentId: a.id, volumeGeneration: v.generation, attachEpoch: a.attachEpoch }, volumeId: v.id, attachmentId: a.id, hostId: host.id });
          if (!replay.created) return { kind: 'replay' as const, operation: replay.row };
          const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: a.sandboxId, op: 'volume.juicefs_detach', payload: { attachmentId: a.id, volumeId: v.id, organizationId: v.orgId, sandboxId: a.sandboxId, mountPath: a.mountPath, quotaBytes: v.sizeGb * JUICEFS_GIB, inodeQuota: v.inodeQuota, volumeGeneration: v.generation, attachEpoch: a.attachEpoch, namespaceFingerprint, operationId: replay.row.id } }, tx);
          const [operation] = await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() }).where(eq(juicefsVolumeOperations.id, replay.row.id)).returning();
          await tx.update(volumeAttachments).set({ state: 'detaching', operationCommandId: commandId, error: null, updatedAt: new Date() }).where(and(eq(volumeAttachments.id, a.id), inArray(volumeAttachments.state, ['attached', 'failed']), isNull(volumeAttachments.detachedAt)));
          return { kind: 'ok' as const, operation: operation!, hostId: host.id };
        });
      } catch (error) {
        const r = juicefsLifecycleError(c, error);
        if (r) return r;
        throw error;
      }
      if (admitted.kind === 'missing') return c.json({ error: 'JuiceFS attachment is not attached', code: 'juicefs_attachment_not_attached' }, 409);
      if (admitted.kind === 'locked') return c.json({ error: 'JuiceFS checkpoint, restore, or emergency write lock blocks this attachment mutation', code: 'juicefs_write_locked' }, 409);
      if (admitted.kind === 'host') return c.json({ error: 'attachment host lacks a fresh matching JuiceFS capability', code: 'juicefs_host_incompatible' }, 409);
      if (admitted.kind === 'replay') return c.json(publicJuicefsOperation(admitted.operation), juicefsReplayStatus(admitted.operation));
      wakeHost(admitted.hostId);
      await audit(auth, 'juicefs_volume.detach', v.id, c, { operation_id: admitted.operation.id });
      return c.json(publicJuicefsOperation(admitted.operation), 202);
    }
    if (v.type === 'shared') {
      const body = z.object({ sandbox_id: z.string().min(1), mount_path: z.string().min(2) }).parse(await c.req.json().catch(() => ({})));
      const detachment = await db.transaction(async (tx) => {
        const lockedSandbox = await tx.execute(sqlExpr`
          SELECT id, state, host_id, deleted_at
            FROM ${sandboxes}
           WHERE id = ${body.sandbox_id}
           FOR UPDATE
        `) as Array<{ id: string; state: string; host_id: string | null; deleted_at: Date | null }>;
        const sandboxRow = lockedSandbox[0];
        if (!sandboxRow || sandboxRow.deleted_at || sandboxRow.state !== 'running' || !sandboxRow.host_id) {
          return { kind: 'sandbox' as const, state: sandboxRow?.state ?? 'missing' };
        }
        if (await sandboxVolumeCaptureInFlight(tx, body.sandbox_id)) return { kind: 'capture_busy' as const };
        await tx.select({ id: volumes.id }).from(volumes).where(eq(volumes.id, v.id)).limit(1).for('update');
        const [a] = await tx.select().from(volumeAttachments).where(and(eq(volumeAttachments.volumeId, v.id), eq(volumeAttachments.sandboxId, body.sandbox_id), eq(volumeAttachments.mountPath, body.mount_path), isNull(volumeAttachments.detachedAt))).limit(1).for('update');
        if (!a || !a.hostId) return { kind: 'missing' as const };
        if (a.hostId !== sandboxRow.host_id) return { kind: 'host_changed' as const };
        if (a.state !== 'attached') return { kind: 'busy' as const, attachmentId: a.id, state: a.state };
        const commandId = await enqueueHostCommand({ hostId: a.hostId, sandboxId: a.sandboxId, op: 'volume.shared_detach', payload: { attachmentId: a.id, sandboxId: a.sandboxId, mountPath: a.mountPath } }, tx);
        const [attachment] = await tx.update(volumeAttachments).set({ state: 'detaching', error: null, operationCommandId: commandId, updatedAt: new Date() }).where(and(eq(volumeAttachments.id, a.id), eq(volumeAttachments.state, 'attached'), isNull(volumeAttachments.detachedAt))).returning();
        if (!attachment) return { kind: 'busy' as const, attachmentId: a.id, state: 'attached' };
        return { kind: 'ok' as const, attachment, commandId };
      });
      if (detachment.kind === 'sandbox') return c.json({ error: 'sandbox not running', state: detachment.state }, 409);
      if (detachment.kind === 'capture_busy') return c.json({ error: 'sandbox snapshot or backup is capturing volume attachment metadata; retry shortly', code: 'attachment_capture_busy' }, 409);
      if (detachment.kind === 'host_changed') return c.json({ error: 'sandbox host changed; attachment must be reconciled before detach' }, 409);
      if (detachment.kind === 'missing') return c.json({ error: 'shared attachment not found' }, 404);
      if (detachment.kind === 'busy') return c.json({ error: 'shared attachment is not attached', attachment_id: detachment.attachmentId, state: detachment.state }, 409);
      const a = detachment.attachment;
      const cmd = await waitForCommand(detachment.commandId, SHARED_ATTACHMENT_INLINE_WAIT_MS);
      if (!cmd) return c.json(publicVolumeAttachment(a), 202);
      if (cmd.status === 'failed') {
        const restored = await db.update(volumeAttachments).set({ state: 'attached', error: cmd.errorMessage ?? 'detach failed', updatedAt: new Date() }).where(and(eq(volumeAttachments.id, a.id), eq(volumeAttachments.operationCommandId, detachment.commandId), eq(volumeAttachments.state, 'detaching'), isNull(volumeAttachments.detachedAt))).returning({ id: volumeAttachments.id });
        if (!restored.length) return c.json({ error: 'attachment state changed while detach was completing' }, 409);
        return c.json({ error: 'shared detach failed' }, 500);
      }
      const detached = await db.update(volumeAttachments).set({ state: 'detached', detachedAt: new Date(), error: null, updatedAt: new Date() }).where(and(eq(volumeAttachments.id, a.id), eq(volumeAttachments.operationCommandId, detachment.commandId), eq(volumeAttachments.state, 'detaching'), isNull(volumeAttachments.detachedAt))).returning();
      if (!detached.length) return c.json({ error: 'attachment state changed while detach was completing' }, 409);
      await audit(auth, 'shared_volume.detach', v.id, c);
      return c.json(publicVolumeAttachment(detached[0]!));
    }
    if (!v.attachedTo) return c.json({ error: 'volume is not attached', volume_id: v.id, state: v.state }, 409);
    const expectedSandboxId = v.attachedTo;
    const localDetachment = await db.transaction(async (tx) => {
      const lockedSandbox = await tx.execute(sqlExpr`
        SELECT id, state, host_id, deleted_at
          FROM ${sandboxes}
         WHERE id = ${expectedSandboxId}
         FOR UPDATE
      `) as Array<{ id: string; state: string; host_id: string | null; deleted_at: Date | null }>;
      const sandboxRow = lockedSandbox[0];
      if (!sandboxRow || sandboxRow.deleted_at || sandboxRow.state !== 'running') return { kind: 'sandbox' as const, state: sandboxRow?.state ?? 'missing' };
      if (await sandboxVolumeCaptureInFlight(tx, expectedSandboxId)) return { kind: 'capture_busy' as const };
      const [locked] = await tx.select().from(volumes).where(eq(volumes.id, v.id)).limit(1).for('update');
      if (!locked || locked.deletedAt || locked.attachedTo !== expectedSandboxId || locked.state !== 'attached' || !locked.hostId) {
        return { kind: 'unavailable' as const, state: locked?.state ?? 'missing' };
      }
      if (sandboxRow.host_id !== locked.hostId) return { kind: 'host_changed' as const };
      let [attachment] = await tx.select().from(volumeAttachments).where(and(
        eq(volumeAttachments.volumeId, locked.id),
        eq(volumeAttachments.sandboxId, locked.attachedTo),
        isNull(volumeAttachments.detachedAt),
      )).limit(1).for('update');
      if (!attachment) {
        // Rolling-upgrade repair for an attached legacy row that predates the
        // history table. 0052 backfills these, but this keeps detach usable if
        // an operator applied the pre-fix migration draft to a local database.
        const attachmentId = `vatt_${ulid()}`;
        [attachment] = await tx.insert(volumeAttachments).values({
          id: attachmentId,
          volumeId: locked.id,
          sandboxId: locked.attachedTo,
          hostId: locked.hostId,
          mountPath: locked.mountPath ?? '/mnt/data',
          subpath: '',
          mode: 'rw',
          state: 'attached',
          attachedAt: locked.attachedAt ?? new Date(),
        }).returning();
      }
      if (attachment.state !== 'attached') return { kind: 'unavailable' as const, state: attachment.state };
      await tx.update(volumes).set({ state: 'detaching' }).where(and(eq(volumes.id, locked.id), eq(volumes.state, 'attached')));
      const commandId = await enqueueHostCommand({
        hostId: locked.hostId, sandboxId: locked.attachedTo, op: 'volume.detach',
        payload: { attachmentId: attachment.id, sandboxId: locked.attachedTo, volumeId: locked.id, mountPath: locked.mountPath ?? '/mnt/data', devicePath: locked.attachedDevicePath ?? '' },
      }, tx);
      await tx.update(volumeAttachments).set({ state: 'detaching', error: null, operationCommandId: commandId, updatedAt: new Date() }).where(and(eq(volumeAttachments.id, attachment.id), eq(volumeAttachments.state, 'attached'), isNull(volumeAttachments.detachedAt)));
      return { kind: 'ok' as const, attachment, volume: locked, commandId };
    });
    if (localDetachment.kind === 'sandbox') return c.json({ error: 'sandbox not running', state: localDetachment.state }, 409);
    if (localDetachment.kind === 'capture_busy') return c.json({ error: 'sandbox snapshot or backup is capturing volume attachment metadata; retry shortly', code: 'attachment_capture_busy' }, 409);
    if (localDetachment.kind === 'host_changed') return c.json({ error: 'sandbox host changed; Local Volume attachment must be reconciled before detach' }, 409);
    if (localDetachment.kind === 'unavailable') return c.json({ error: 'volume is not attached', volume_id: v.id, state: localDetachment.state }, 409);
    const localAttachment = localDetachment.attachment;
    const cmd = await waitForCommand(localDetachment.commandId, 30_000);
    if (!cmd) return c.json({ id: v.id, attachment_id: localAttachment.id, state: 'detaching' }, 202);
    if (cmd.status === 'failed') {
      const restored = await db.transaction(async (tx) => {
        const rows = await tx.update(volumeAttachments).set({ state: 'attached', error: cmd.errorMessage ?? 'detach failed', updatedAt: new Date() }).where(and(eq(volumeAttachments.id, localAttachment.id), eq(volumeAttachments.operationCommandId, localDetachment.commandId), eq(volumeAttachments.state, 'detaching'), isNull(volumeAttachments.detachedAt))).returning({ id: volumeAttachments.id });
        if (!rows.length) return false;
        await tx.update(volumes).set({ state: 'attached' }).where(and(eq(volumes.id, v.id), eq(volumes.state, 'detaching'), eq(volumes.attachedTo, localDetachment.volume.attachedTo!)));
        return true;
      });
      if (!restored) return c.json({ error: 'attachment state changed while detach was completing' }, 409);
      return c.json({ error: 'detach failed', detail: cmd.errorMessage }, 500);
    }
    const detached = await db.transaction(async (tx) => {
      const rows = await tx.update(volumeAttachments).set({ state: 'detached', detachedAt: new Date(), error: null, updatedAt: new Date() }).where(and(eq(volumeAttachments.id, localAttachment.id), eq(volumeAttachments.operationCommandId, localDetachment.commandId), eq(volumeAttachments.state, 'detaching'), isNull(volumeAttachments.detachedAt))).returning({ id: volumeAttachments.id });
      if (!rows.length) return false;
      const projected = await tx.update(volumes).set({
        state: 'available', attachedTo: null,
        attachedDevicePath: null, attachedAt: null,
      }).where(and(eq(volumes.id, v.id), eq(volumes.state, 'detaching'), eq(volumes.attachedTo, localDetachment.volume.attachedTo!))).returning({ id: volumes.id });
      if (!projected.length) throw new Error('stale local volume detach projection');
      return true;
    });
    if (!detached) return c.json({ error: 'attachment state changed while detach was completing' }, 409);
    await audit(auth, 'volume.detach', v.id, c);
    return c.json({ id: v.id, state: 'available' });
  })

  .delete('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const [v] = await db.select().from(volumes).where(and(
      eq(volumes.id, id),
      orgScope(auth, volumes),
    )).limit(1);
    if (!v) return c.json({ error: 'not found' }, 404);
    if (volumeDriver(v) === 'lix') {
      if (!lixVolumesEnabled(v.orgId, auth.role === 'admin')) return c.json({ error: 'Lix volumes are not enabled for this organization' }, 404);
      if (v.deletedAt) return c.json({ error: 'not found' }, 404);
      const store = openLixVolumeStorage(v.orgId, v.id);
      if (!store) return lixBackendUnavailable(c);
      const live = await db.select({ id: volumeAttachments.id }).from(volumeAttachments)
        .where(and(eq(volumeAttachments.volumeId, v.id), isNull(volumeAttachments.detachedAt))).limit(1);
      if (live.length) return c.json({ error: 'volume is still attached', code: 'volume_attached' }, 409);
      const startedAt = new Date();
      await db.update(volumes).set({ state: 'deleting', deletedAt: startedAt, deletionStartedAt: v.deletionStartedAt ?? startedAt, deletionError: null })
        .where(and(eq(volumes.id, v.id), isNull(volumes.deletedAt)));
      try {
        // lixvold removes the whole repository in one operation, so this is
        // complete when it returns. There is no asynchronous reaper for the
        // Lix backend and no tombstone left claiming work that nobody does.
        await store.removeVolumePage();
      } catch (error) {
        await db.update(volumes).set({ deletionError: 'lix repository deletion failed' }).where(eq(volumes.id, v.id)).catch(() => undefined);
        const mapped = lixError(c, error);
        if (mapped) return mapped;
        throw error;
      }
      const completedAt = new Date();
      await db.update(volumes).set({ state: 'deleted', deletionCompletedAt: completedAt, deletionError: null }).where(eq(volumes.id, v.id));
      await db.update(volumeSnapshots).set({ state: 'deleted', deletedAt: completedAt })
        .where(and(eq(volumeSnapshots.volumeId, v.id), isNull(volumeSnapshots.deletedAt)));
      await audit(auth, 'lix_volume.delete', v.id, c);
      return c.json({ id: v.id, state: 'deleted' });
    }
    if (volumeDriver(v) === 'juicefs') {
      let idempotencyKey: string;
      try { idempotencyKey = juicefsOperationKey(c.req.header('idempotency-key')); }
      catch (error) { return juicefsLifecycleError(c, error)!; }
      const deleteRequest = { volumeId: v.id, volumeGeneration: v.generation };
      let admitted: { kind: 'replay'; operation: typeof juicefsVolumeOperations.$inferSelect }
        | { kind: 'missing' }
        | { kind: 'lifecycle_busy' }
        | { kind: 'blocked' }
        | { kind: 'ok'; operation: typeof juicefsVolumeOperations.$inferSelect; hostId: string };
      try {
        const earlyReplay = await db.transaction((tx) => findJuicefsOperationReplay(tx, { orgId: v.orgId, kind: 'delete', idempotencyKey, request: deleteRequest }));
        if (earlyReplay) return c.json(publicJuicefsOperation(earlyReplay), juicefsReplayStatus(earlyReplay));
        if (v.deletedAt) return c.json({ error: 'not found' }, 404);
        // This destructive cleanup remains available after admission is
        // disabled; its host/fingerprint and empty-volume fences still apply.
        const namespaceFingerprint = await readyJuicefsConfigFingerprint();
        if (!namespaceFingerprint || v.storageConfigFingerprint !== namespaceFingerprint) {
          await noteJuicefsDeleteRefused(v.id, 'juicefs_storage_mismatch');
          return c.json({ error: 'JuiceFS storage configuration does not match the volume namespace', code: 'juicefs_storage_mismatch' }, 503);
        }
        const [host] = await db.select({ id: hosts.id, juicefsVolumeV: hosts.juicefsVolumeV, juicefsConfigFingerprint: hosts.juicefsConfigFingerprint }).from(hosts).where(and(eq(hosts.state, 'ready'), sqlExpr`${hosts.lastHeartbeat} > NOW() - INTERVAL '60 seconds'`, juicefsHostSqlGate(namespaceFingerprint))).orderBy(desc(hosts.lastHeartbeat)).limit(1);
        if (!host || !hostSupportsJuicefs(host, namespaceFingerprint)) {
          await noteJuicefsDeleteRefused(v.id, 'juicefs_host_incompatible');
          return c.json({ error: 'no fresh host advertises the required JuiceFS filesystem', code: 'juicefs_host_incompatible' }, 503);
        }
        admitted = await db.transaction(async (tx) => {
          // Checkpoint admission takes this exact advisory lock before it locks
          // the volume row. Keep delete in the same order so delete/checkpoint
          // cannot each observe a pre-transition state and both dispatch.
          await lockJuicefsVolumeOrgInTransaction(tx, v.orgId);
          const prior = await findJuicefsOperationReplay(tx, { orgId: v.orgId, kind: 'delete', idempotencyKey, request: deleteRequest });
          if (prior) return { kind: 'replay' as const, operation: prior };
          const [locked] = await tx.select().from(volumes).where(eq(volumes.id, v.id)).limit(1).for('update');
          if (!locked || locked.deletedAt || locked.driver !== 'juicefs') return { kind: 'missing' as const };
          // `failed` is intentionally retained as an operator-cleanup state:
          // a fresh delete still requires the host's positive absence receipt.
          // Pending/restoring/deleting rows are owned by another lifecycle
          // operation and must remain fenced until that operation resolves.
          if (!['available', 'failed'].includes(locked.state) || locked.deletionStartedAt || locked.generation !== v.generation) {
            return { kind: 'lifecycle_busy' as const };
          }
          const activeIncoming = await tx.select({ id: juicefsVolumeOperations.id }).from(juicefsVolumeOperations).where(and(
            or(eq(juicefsVolumeOperations.volumeId, v.id), eq(juicefsVolumeOperations.targetVolumeId, v.id)),
            inArray(juicefsVolumeOperations.kind, ['create', 'restore', 'delete']),
            inArray(juicefsVolumeOperations.state, ['pending', 'dispatched', 'uncertain']),
          )).limit(1).for('update');
          if (activeIncoming.length) return { kind: 'lifecycle_busy' as const };
          const live = await tx.select({ id: volumeAttachments.id }).from(volumeAttachments).where(and(eq(volumeAttachments.volumeId, v.id), eq(volumeAttachments.driver, 'juicefs'), isNull(volumeAttachments.detachedAt))).limit(1);
          const snapshots = await tx.select({ id: volumeSnapshots.id }).from(volumeSnapshots).where(and(eq(volumeSnapshots.volumeId, v.id), eq(volumeSnapshots.driver, 'juicefs'), isNull(volumeSnapshots.deletedAt))).limit(1);
          // A retained branch still owns hidden Git state and may later be
          // inspected/merged. Do not release the volume namespace or quota
          // while any live/retained workspace references it.
          const gitWorkspaces = await tx.select({ id: juicefsGitWorkspaces.id }).from(juicefsGitWorkspaces).where(and(eq(juicefsGitWorkspaces.volumeId, v.id), isNull(juicefsGitWorkspaces.deletedAt))).limit(1);
          if (live.length || snapshots.length || gitWorkspaces.length || locked.snapshottingAt || locked.writeLocked
            || locked.juicefsResizeOperationId || locked.juicefsUsageOperationId) {
            return { kind: 'blocked' as const };
          }
          // Validate destructive preconditions before materializing the durable
          // operation. A retry with the same key then has the identical 409
          // while the volume is non-empty; only an actually dispatchable delete
          // gets a replayable operation/host receipt fence.
          // Claim the volume before materializing a host command. If the
          // compare-and-set loses to an old writer, this transaction has no
          // operation/command to strand or replay as an accepted delete.
          const deleting = await tx.update(volumes).set({ state: 'deleting', deletionStartedAt: new Date(), deletionError: null }).where(and(
            eq(volumes.id, v.id), eq(volumes.driver, 'juicefs'), eq(volumes.state, locked.state),
            eq(volumes.generation, v.generation), isNull(volumes.deletionStartedAt), isNull(volumes.deletedAt),
          )).returning({ id: volumes.id });
          if (!deleting.length) return { kind: 'lifecycle_busy' as const };
          const replay = await getOrCreateJuicefsOperation(tx, {
            orgId: v.orgId, kind: 'delete', idempotencyKey, request: deleteRequest,
            // A failed create/restore may be explicitly cleaned up. Remember
            // that prior state so a proven host-delete failure does not turn the
            // row into a misleading available live volume.
            expected: { ...deleteRequest, priorState: locked.state },
            volumeId: v.id, hostId: host.id,
          });
          if (!replay.created) return { kind: 'replay' as const, operation: replay.row };
          // The durable delete-operation row is also the exclusive delete lease.
          // It is minted here, inside the transaction that holds the org
          // advisory lock and has just compare-and-set the volume into
          // `deleting`, exactly as a checkpoint mints its lease. The host
          // refuses a destructive delete that does not carry it.
          const commandId = await enqueueHostCommand({ hostId: host.id, sandboxId: null, op: 'volume.juicefs_delete', payload: { volumeId: v.id, organizationId: v.orgId, quotaBytes: v.sizeGb * JUICEFS_GIB, inodeQuota: v.inodeQuota, volumeGeneration: v.generation, namespaceFingerprint, deleteLeaseId: replay.row.id, operationId: replay.row.id } }, tx);
          const [operation] = await tx.update(juicefsVolumeOperations).set({ commandId, state: 'dispatched', attempt: 1, updatedAt: new Date() }).where(eq(juicefsVolumeOperations.id, replay.row.id)).returning();
          return { kind: 'ok' as const, operation: operation!, hostId: host.id };
        });
      } catch (error) {
        const r = juicefsLifecycleError(c, error);
        if (r) return r;
        throw error;
      }
      if (admitted.kind === 'missing') return c.json({ error: 'not found' }, 404);
      if (admitted.kind === 'lifecycle_busy') return c.json({ error: 'wait for the active JuiceFS lifecycle operation before deleting this volume', code: 'juicefs_volume_lifecycle_busy' }, 409);
      if (admitted.kind === 'blocked') return c.json({ error: 'delete JuiceFS attachments and checkpoints before deleting the volume', code: 'juicefs_volume_not_empty' }, 409);
      if (admitted.kind === 'replay') return c.json(publicJuicefsOperation(admitted.operation), juicefsReplayStatus(admitted.operation));
      wakeHost(admitted.hostId);
      await audit(auth, 'juicefs_volume.delete_requested', v.id, c, { operation_id: admitted.operation.id });
      return c.json(publicJuicefsOperation(admitted.operation), 202);
    }
    if (v.type === 'shared') {
      // Shared attachments are a separate, many-to-one table; the legacy
      // attached_to projection is intentionally always null for them.
      // No host command is involved: object deletion is asynchronous and is
      // performed by the bounded control-plane reaper from this tombstone.
      // The predicate closes the check→tombstone race with a concurrent attach.
      // Take the same volume-row lock used by shared attach admission. The
      // attachment check and tombstone must be one serial decision; otherwise
      // an attach can slip in between them and mount a deleted volume.
      const tombstoned = await db.transaction(async (tx) => {
        const locked = await tx.execute(sqlExpr`
          SELECT id, deleted_at, snapshotting_at
            FROM ${volumes}
           WHERE id = ${v.id}
           FOR UPDATE
        `) as Array<{ id: string; deleted_at: Date | null; snapshotting_at: Date | null }>;
        if (!locked[0] || locked[0].deleted_at) return 'deleted' as const;
        if (locked[0].snapshotting_at) return 'snapshotting' as const;
        await tx.delete(volumeWriteLeases).where(and(
          eq(volumeWriteLeases.volumeId, v.id),
          sqlExpr`${volumeWriteLeases.expiresAt} <= NOW()`,
        ));
        const activeWrites = await tx.execute(sqlExpr`
          SELECT id FROM ${volumeWriteLeases}
           WHERE volume_id = ${v.id}
             AND expires_at > NOW()
           LIMIT 1
        `) as Array<{ id: string }>;
        if (activeWrites.length) return 'write_active' as const;
        const live = await tx.execute(sqlExpr`
          SELECT count(*)::int AS count
            FROM ${volumeAttachments}
           WHERE volume_id = ${v.id}
             AND detached_at IS NULL
        `) as Array<{ count: number }>;
        if (Number(live[0]?.count ?? 0) > 0) return 'attached' as const;
        // DESTROY(shared-volume-delete-request): a volume row, not a sandbox;
        // the owner requested deletion and the transaction proved it unattached.
        await tx.execute(sqlExpr`
          UPDATE ${volumes}
             SET deleted_at = NOW(),
                 state = 'deleted',
                 deletion_started_at = NOW(),
                 deletion_completed_at = NULL,
                 deletion_error = NULL
           WHERE id = ${v.id}
             AND deleted_at IS NULL
        `);
        return 'ok' as const;
      });
      if (tombstoned === 'deleted') return c.json({ error: 'not found' }, 404);
      if (tombstoned === 'snapshotting') return c.json({ error: 'shared volume snapshot or restore is in progress' }, 409);
      if (tombstoned === 'write_active') return c.json({ error: 'shared volume has an active direct file mutation' }, 409);
      if (tombstoned === 'attached') {
        return c.json({ error: 'shared volume still has active attachments' }, 409);
      }
      await audit(auth, 'shared_volume.delete_requested', id, c);
      return c.json({ id, state: 'deleting' }, 202);
    }
    const localDelete = await db.transaction(async (tx) => {
      const locked = await tx.execute(sqlExpr`
        SELECT id, state, attached_to, deleted_at, snapshotting_at
          FROM ${volumes}
         WHERE id = ${id}
         FOR UPDATE
      `) as Array<{ id: string; state: string; attached_to: string | null; deleted_at: Date | null; snapshotting_at: Date | null }>;
      const row = locked[0];
      if (!row || row.deleted_at) return 'deleted' as const;
      if (row.snapshotting_at) return 'snapshotting' as const;
      const retainedSnapshots = await tx.select({ id: volumeSnapshots.id }).from(volumeSnapshots).where(and(
        eq(volumeSnapshots.volumeId, id),
        isNull(volumeSnapshots.deletedAt),
      )).limit(1);
      if (retainedSnapshots.length) return 'snapshots' as const;
      const live = await tx.execute(sqlExpr`
        SELECT count(*)::int AS count FROM ${volumeAttachments}
         WHERE volume_id = ${id} AND detached_at IS NULL
      `) as Array<{ count: number }>;
      if (row.attached_to || row.state !== 'available' || Number(live[0]?.count ?? 0) > 0) return 'attached' as const;
      await enqueueHostCommand({
        hostId: v.hostId!, sandboxId: null,
        op: 'volume.delete',
        payload: { volumeId: id, backingPath: v.backingPath },
      }, tx);
      // DESTROY(volume-delete): a volume row, not a sandbox; the owner asked.
      await tx.update(volumes).set({ deletedAt: new Date(), state: 'deleted' }).where(eq(volumes.id, id));
      return 'ok' as const;
    });
    if (localDelete === 'deleted') return c.json({ error: 'not found' }, 404);
    if (localDelete === 'snapshotting') return c.json({ error: 'Local Volume snapshot operation is in progress' }, 409);
    if (localDelete === 'snapshots') return c.json({ error: 'delete Local Volume snapshots before deleting the volume', code: 'local_volume_snapshots_retained' }, 409);
    if (localDelete === 'attached') return c.json({ error: 'volume has an active or in-flight attachment', sandbox_id: v.attachedTo }, 409);
    await audit(auth, 'volume.delete', id, c);
    return c.json({ id, state: 'deleted' });
  });

// Thin shim over the central helper so the five call-sites keep their shape.
// sync: volume lifecycle events keep the committed-before-response guarantee.
async function audit(_auth: AuthCtx, action: string, resourceId: string, c: any, metadata?: Record<string, unknown>, orgId?: string) {
  await writeAudit(c, action, { resourceType: 'volume', resourceId, metadata, orgId, sync: true });
}

type SnapshotAdmission = 'ok' | 'missing' | 'busy' | 'attached' | 'rw_attached' | 'write_active' | 'snapshot_missing';
type SharedSnapshotOperation = 'create' | 'restore' | 'delete';
type SharedSnapshotAdmission = { status: Exclude<SnapshotAdmission, 'ok'> } | { status: 'ok'; runId: string; takeover: boolean };
type LocalSnapshotAdmission = 'missing' | 'busy' | 'attached' | 'snapshot_missing' | 'host_missing';

/**
 * Admit an offline Local Volume snapshot operation and its host command in one
 * transaction. The volume row is the mutex shared with attach/delete; the host
 * independently proves that no process still holds the backing inode.
 */
async function beginLocalSnapshot(
  volumeId: string,
  operation: SharedSnapshotOperation,
  snapshotId: string,
  actor?: { userId?: string | null },
): Promise<{ kind: 'ok'; hostId: string } | { kind: LocalSnapshotAdmission }> {
  return db.transaction(async (tx) => {
    const rows = await tx.execute(sqlExpr`
      SELECT id, org_id, type, state, host_id, backing_path, attached_to, size_gb,
             deleted_at, snapshotting_at, snapshot_operation,
             snapshot_operation_id, snapshot_operation_error
        FROM ${volumes}
       WHERE id = ${volumeId}
       FOR UPDATE
    `) as Array<{
      id: string; org_id: string; type: string; state: string; host_id: string | null;
      backing_path: string | null; attached_to: string | null; size_gb: number | null; deleted_at: Date | null;
      snapshotting_at: Date | null; snapshot_operation: SharedSnapshotOperation | null;
      snapshot_operation_id: string | null; snapshot_operation_error: string | null;
    }>;
    const volume = rows[0];
    if (!volume || volume.deleted_at || volume.type !== 'local' || !volume.backing_path) return { kind: 'missing' };
    if (!volume.host_id) return { kind: 'host_missing' };
    if (volume.snapshotting_at) {
      const retryable = operation !== 'create'
        && volume.snapshot_operation === operation
        && volume.snapshot_operation_id === snapshotId
        && volume.snapshot_operation_error !== null;
      if (!retryable) return { kind: 'busy' };
    }
    const live = await tx.execute(sqlExpr`
      SELECT id FROM ${volumeAttachments}
       WHERE volume_id = ${volumeId} AND detached_at IS NULL
       LIMIT 1
    `) as Array<{ id: string }>;
    if (volume.state !== 'available' || volume.attached_to || live.length) return { kind: 'attached' };

    if (operation !== 'create') {
      const ready = await tx.select({ id: volumeSnapshots.id }).from(volumeSnapshots).where(and(
        eq(volumeSnapshots.id, snapshotId),
        eq(volumeSnapshots.volumeId, volumeId),
        eq(volumeSnapshots.type, 'local'),
        operation === 'delete'
          ? inArray(volumeSnapshots.state, ['ready', 'failed'])
          : eq(volumeSnapshots.state, 'ready'),
        isNull(volumeSnapshots.deletedAt),
      )).limit(1);
      if (!ready[0]) return { kind: 'snapshot_missing' };
    }

    if (operation === 'create') {
      // A Local snapshot is a SECOND full-size allocation on this volume's own
      // host. Admit it under the same org and host locks a create takes, then
      // stamp the host and declared size so the row itself carries the
      // capacity and the reaper can release it.
      await assertLocalSnapshotAdmissionInTransaction(tx, {
        orgId: volume.org_id,
        userId: actor?.userId ?? null,
        volumeId,
        hostId: volume.host_id,
        sizeGb: volume.size_gb ?? 0,
      });
      await tx.insert(volumeSnapshots).values({
        id: snapshotId, volumeId, orgId: volume.org_id, type: 'local', driver: 'local', state: 'creating',
        hostId: volume.host_id, sizeGb: volume.size_gb ?? 0,
      });
    }
    await tx.update(volumes).set({
      snapshottingAt: new Date(),
      snapshotOperation: operation,
      snapshotOperationId: snapshotId,
      snapshotOperationRunId: null,
      snapshotOperationError: null,
    }).where(eq(volumes.id, volumeId));
    let hostOp: 'volume.local_snapshot' | 'volume.local_restore' | 'volume.local_snapshot_delete';
    if (operation === 'create') hostOp = 'volume.local_snapshot';
    else if (operation === 'restore') hostOp = 'volume.local_restore';
    else hostOp = 'volume.local_snapshot_delete';
    const commandId = await enqueueHostCommand({
      hostId: volume.host_id,
      sandboxId: null,
      op: hostOp,
      payload: { volumeId, snapshotId, backingPath: volume.backing_path },
    }, tx);
    await tx.update(volumes).set({ snapshotOperationRunId: commandId }).where(and(
      eq(volumes.id, volumeId),
      eq(volumes.snapshotOperation, operation),
      eq(volumes.snapshotOperationId, snapshotId),
    ));
    return { kind: 'ok', hostId: volume.host_id };
  });
}

function localSnapshotAdmissionError(c: any, admitted: LocalSnapshotAdmission): Response {
  if (admitted === 'attached') return c.json({ error: 'Local Volume snapshot operations require the volume to be detached', code: 'local_snapshot_detach_required' }, 409);
  if (admitted === 'busy') return c.json({ error: 'Local Volume snapshot operation is already in progress', code: 'local_snapshot_busy' }, 409);
  if (admitted === 'snapshot_missing') return c.json({ error: 'ready Local Volume snapshot not found' }, 404);
  if (admitted === 'host_missing') return c.json({ error: 'Local Volume host is unavailable' }, 409);
  return c.json({ error: 'volume not found' }, 404);
}

/**
 * Set the DB-backed write barrier before an S3 generation operation. Every
 * Shared rw attach takes the same volume row lock, so a mount cannot start
 * writing after the attachment check but before the barrier becomes visible.
 */
async function beginSharedSnapshot(
  volumeId: string,
  operation: SharedSnapshotOperation,
  snapshotId: string,
  createRow = false,
): Promise<SharedSnapshotAdmission> {
  return db.transaction(async (tx) => {
    const rows = await tx.execute(sqlExpr`
      SELECT id, org_id, type, deleted_at, snapshotting_at,
             snapshot_operation, snapshot_operation_id, snapshot_operation_error
        FROM ${volumes}
       WHERE id = ${volumeId}
       FOR UPDATE
    `) as Array<{
      id: string;
      org_id: string;
      type: string;
      deleted_at: Date | null;
      snapshotting_at: Date | null;
      snapshot_operation: SharedSnapshotOperation | null;
      snapshot_operation_id: string | null;
      snapshot_operation_error: string | null;
    }>;
    const volume = rows[0];
    if (!volume || volume.deleted_at || volume.type !== 'shared') return { status: 'missing' };
    let takeover = false;
    if (volume.snapshotting_at) {
      // A failed restore/delete may have already changed a subset of objects.
      // Only the exact same immutable operation is allowed to resume it.
      const retryable = volume.snapshot_operation === operation
        && volume.snapshot_operation_id === snapshotId
        && volume.snapshot_operation_error !== null
        && operation !== 'create';
      if (!retryable) return { status: 'busy' };
      takeover = true;
    }
    await tx.delete(volumeWriteLeases).where(and(
      eq(volumeWriteLeases.volumeId, volumeId),
      sqlExpr`${volumeWriteLeases.expiresAt} <= NOW()`,
    ));
    const activeWrites = await tx.execute(sqlExpr`
      SELECT count(*)::int AS count
        FROM ${volumeWriteLeases}
       WHERE volume_id = ${volumeId}
         AND expires_at > NOW()
    `) as Array<{ count: number }>;
    if (Number(activeWrites[0]?.count ?? 0) > 0) return { status: 'write_active' };
    const activeAttachments = await tx.execute(sqlExpr`
      SELECT count(*)::int AS count
        FROM ${volumeAttachments}
       WHERE volume_id = ${volumeId}
         AND detached_at IS NULL
         AND (${operation !== 'create'} OR mode = 'rw')
         AND state IN ('pending', 'attached', 'detaching')
    `) as Array<{ count: number }>;
    if (Number(activeAttachments[0]?.count ?? 0) > 0) {
      return { status: operation === 'create' ? 'rw_attached' : 'attached' };
    }
    if (operation !== 'create') {
      const ready = await tx.select({ id: volumeSnapshots.id }).from(volumeSnapshots).where(and(
        eq(volumeSnapshots.id, snapshotId),
        eq(volumeSnapshots.volumeId, volumeId),
        operation === 'delete'
          ? inArray(volumeSnapshots.state, ['ready', 'failed'])
          : eq(volumeSnapshots.state, 'ready'),
        sqlExpr`${volumeSnapshots.deletedAt} is null`,
      )).limit(1);
      if (!ready[0]) return { status: 'snapshot_missing' };
    }
    const runId = `vsop_${ulid()}`;
    await tx.update(volumes).set({
      snapshottingAt: new Date(),
      snapshotOperation: operation,
      snapshotOperationId: snapshotId,
      snapshotOperationRunId: runId,
      snapshotOperationError: null,
    }).where(eq(volumes.id, volumeId));
    if (createRow) await tx.insert(volumeSnapshots).values({
      id: snapshotId,
      volumeId,
      orgId: volume.org_id,
      type: 'shared',
      driver: 'object_fuse',
      state: 'creating',
    });
    return { status: 'ok', runId, takeover };
  });
}

async function failSharedSnapshot(volumeId: string, snapshotId: string, runId: string, error: string): Promise<void> {
  await db.transaction(async (tx) => {
    const owned = await tx.update(volumes).set({
      snapshottingAt: null,
      snapshotOperation: null,
      snapshotOperationId: null,
      snapshotOperationRunId: null,
      snapshotOperationError: null,
    }).where(and(
      eq(volumes.id, volumeId),
      eq(volumes.snapshotOperation, 'create'),
      eq(volumes.snapshotOperationId, snapshotId),
      eq(volumes.snapshotOperationRunId, runId),
    )).returning({ id: volumes.id });
    if (owned.length) await tx.update(volumeSnapshots).set({ state: 'failed', error }).where(eq(volumeSnapshots.id, snapshotId));
  });
}

async function degradeSharedSnapshotOperation(
  volumeId: string,
  operation: SharedSnapshotOperation,
  snapshotId: string,
  runId: string,
  error: string,
): Promise<void> {
  await db.update(volumes).set({
    snapshottingAt: new Date(),
    snapshotOperationError: error,
  }).where(and(
    eq(volumes.id, volumeId),
    eq(volumes.snapshotOperation, operation),
    eq(volumes.snapshotOperationId, snapshotId),
    eq(volumes.snapshotOperationRunId, runId),
  ));
}

async function assertSharedSnapshotOwnership(volumeId: string, operation: SharedSnapshotOperation, snapshotId: string, runId: string): Promise<void> {
  const owned = await db.select({ id: volumes.id }).from(volumes).where(and(
    eq(volumes.id, volumeId),
    eq(volumes.snapshotOperation, operation),
    eq(volumes.snapshotOperationId, snapshotId),
    eq(volumes.snapshotOperationRunId, runId),
    isNull(volumes.snapshotOperationError),
  )).limit(1);
  if (!owned.length) throw new Error('snapshot operation ownership changed');
}

async function withSharedSnapshotHeartbeat<T>(
  volumeId: string,
  operation: SharedSnapshotOperation,
  snapshotId: string,
  runId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const heartbeat = setInterval(() => {
    void db.update(volumes).set({ snapshottingAt: new Date() }).where(and(
      eq(volumes.id, volumeId),
      eq(volumes.snapshotOperation, operation),
      eq(volumes.snapshotOperationId, snapshotId),
      eq(volumes.snapshotOperationRunId, runId),
      isNull(volumes.snapshotOperationError),
    )).catch(() => undefined);
  }, 30_000);
  heartbeat.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
  }
}

function snapshotAdmissionError(c: any, admitted: Exclude<SnapshotAdmission, 'ok'>): Response {
  if (admitted === 'attached') return c.json({ error: 'shared volume restore and snapshot deletion require all attachments to be detached', code: 'shared_snapshot_detach_required' }, 409);
  if (admitted === 'rw_attached') return c.json({ error: 'shared volume snapshot requires all read/write attachments to be detached', code: 'shared_snapshot_rw_attachment' }, 409);
  if (admitted === 'write_active') return c.json({ error: 'shared volume has an active direct file mutation; retry the snapshot after it completes', code: 'shared_snapshot_write_active' }, 409);
  if (admitted === 'busy') return c.json({ error: 'shared volume snapshot or restore is already in progress', code: 'shared_snapshot_busy' }, 409);
  if (admitted === 'snapshot_missing') return c.json({ error: 'ready volume snapshot not found' }, 404);
  return c.json({ error: 'volume not found' }, 404);
}

/**
 * Admit a direct Shared write under the same volume-row lock as snapshot
 * admission, then release the transaction before doing S3 I/O. The expiring
 * lease is refreshed while the request is alive, so a CP crash eventually
 * unwedges snapshot admission without consuming one DB connection per upload.
 */
async function withSharedWriteLease<T>(volumeId: string, fn: (guard: () => Promise<void>) => Promise<T>): Promise<T> {
  const leaseId = `vwlease_${ulid()}`;
  const leaseMs = 30 * 60_000;
  const admitted = await db.transaction(async (tx) => {
    const rows = await tx.execute(sqlExpr`
      SELECT id, deleted_at, snapshotting_at
        FROM ${volumes}
       WHERE id = ${volumeId}
       FOR UPDATE
    `) as Array<{ id: string; deleted_at: Date | null; snapshotting_at: Date | null }>;
    if (!rows[0] || rows[0].deleted_at) throw new SharedVolumeNotFoundError('volume not found');
    if (rows[0].snapshotting_at) throw new SharedVolumeSnapshotBusyError();
    const mountedWriter = await tx.execute(sqlExpr`
      SELECT 1 FROM shared_volume_rw_capabilities
       WHERE volume_id = ${volumeId} AND state IN ('opening', 'open', 'closing')
       LIMIT 1
    `) as Array<{ '?column?': number }>;
    if (mountedWriter.length) throw new SharedVolumeWriteBusyError();
    await tx.delete(volumeWriteLeases).where(and(
      eq(volumeWriteLeases.volumeId, volumeId),
      sqlExpr`${volumeWriteLeases.expiresAt} <= NOW()`,
    ));
    const active = await tx.execute(sqlExpr`
      SELECT id
        FROM ${volumeWriteLeases}
       WHERE volume_id = ${volumeId}
         AND expires_at > NOW()
       LIMIT 1
    `) as Array<{ id: string }>;
    // Direct mutations are deliberately serialized for the rollout. Quota
    // admission reads exact S3 usage inside this lease; allowing two uploads
    // to read the same starting usage lets both independently fit and jointly
    // exceed size_gb. A live mounted writer is mutually exclusive with this
    // lease and reserves through the durable gateway ledger instead.
    if (active.length) throw new SharedVolumeWriteBusyError();
    await tx.insert(volumeWriteLeases).values({
      id: leaseId,
      volumeId,
      expiresAt: new Date(Date.now() + leaseMs),
    });
    return true;
  });
  if (!admitted) throw new SharedVolumeSnapshotBusyError();
  const refresh = setInterval(() => {
    void db.update(volumeWriteLeases).set({ expiresAt: new Date(Date.now() + leaseMs) })
      .where(eq(volumeWriteLeases.id, leaseId))
      .catch((error) => console.error(`[shared-volumes] could not refresh write lease ${leaseId}: ${String(error)}`));
  }, 5 * 60_000);
  refresh.unref?.();
  // Renew under the volume-row lock immediately before each externally visible
  // S3 mutation. Delete/snapshot admission takes this same lock and checks the
  // renewed lease, so a stale worker that resumes after its lease expired can
  // no longer recreate data beneath a completed tombstone or mutate a snapshot.
  const guard = async (): Promise<void> => {
    const owned = await db.transaction(async (tx) => {
      const rows = await tx.execute(sqlExpr`
        SELECT id, deleted_at, snapshotting_at
          FROM ${volumes}
         WHERE id = ${volumeId}
         FOR UPDATE
      `) as Array<{ id: string; deleted_at: Date | null; snapshotting_at: Date | null }>;
      if (!rows[0] || rows[0].deleted_at || rows[0].snapshotting_at) return false;
      const mountedWriter = await tx.execute(sqlExpr`
        SELECT 1 FROM shared_volume_rw_capabilities
         WHERE volume_id = ${volumeId} AND state IN ('opening', 'open', 'closing')
         LIMIT 1
      `) as Array<{ '?column?': number }>;
      if (mountedWriter.length) return false;
      const renewed = await tx.update(volumeWriteLeases)
        .set({ expiresAt: new Date(Date.now() + leaseMs) })
        .where(and(
          eq(volumeWriteLeases.id, leaseId),
          eq(volumeWriteLeases.volumeId, volumeId),
          sqlExpr`${volumeWriteLeases.expiresAt} > NOW()`,
        ))
        .returning({ id: volumeWriteLeases.id });
      return renewed.length === 1;
    });
    if (!owned) throw new SharedVolumeWriteLeaseLostError();
  };
  try {
    return await fn(guard);
  } finally {
    clearInterval(refresh);
    await db.delete(volumeWriteLeases).where(eq(volumeWriteLeases.id, leaseId)).catch((error) => {
      console.error(`[shared-volumes] could not release write lease ${leaseId}: ${String(error)}`);
    });
  }
}

async function recordSharedUsage(volumeId: string, store: VolumeObjectStorage): Promise<{ sizeBytes: number; objectCount: number }> {
  const usage = await store.usage();
  await db.update(volumes).set({ usageBytes: usage.sizeBytes, objectCount: usage.objectCount, usageUpdatedAt: new Date() }).where(eq(volumes.id, volumeId));
  return usage;
}

async function sandboxVolumeCaptureInFlight(tx: any, sandboxId: string): Promise<boolean> {
  const rows = await tx.execute(sqlExpr`
    SELECT id
      FROM ${hostCommands}
     WHERE sandbox_id = ${sandboxId}
       AND finished_at IS NULL
       AND op IN ('sandbox.snapshot', 'sandbox.backup')
     LIMIT 1
  `) as Array<{ id: string }>;
  return rows.length > 0;
}

/** Resolve exactly one authorised shared volume, never an arbitrary S3 key. */
async function sharedStorageFor(c: any): Promise<Response | { volume: typeof volumes.$inferSelect; store: VolumeObjectStorage }> {
  const auth = c.get('auth') as AuthCtx;
  const [volume] = await db.select().from(volumes).where(and(
    eq(volumes.id, c.req.param('id')),
    orgScope(auth, volumes),
  )).limit(1);
  if (!volume || volume.deletedAt) return c.json({ error: 'volume not found' }, 404);
  if (volumeDriver(volume) === 'lix') {
    // Same external file contract, different backend. Everything below this
    // block is S3-specific (fingerprint binding, object namespace) and does not
    // apply to a Lix repository, so the Lix path returns here.
    if (!lixVolumesEnabled(volume.orgId, auth.role === 'admin')) return c.json({ error: 'Lix volumes are not enabled for this organization' }, 404);
    const lixStore = openVolumeStorage(volume.orgId, volume.id, 'lix');
    if (!lixStore) return lixBackendUnavailable(c);
    return { volume, store: lixStore };
  }
  if (volumeDriver(volume) === 'juicefs') {
    // JuiceFS is intentionally attach-only: no direct object API may bypass
    // its per-volume mount confinement or translate a pathname to an S3 key.
    return c.json({ error: 'direct file APIs are unavailable for JuiceFS volumes', code: 'juicefs_direct_file_api_unavailable' }, 409);
  }
  if (!sharedVolumesEnabled(volume.orgId, auth.role === 'admin')) return c.json({ error: 'shared volumes are not enabled for this organization' }, 404);
  if (volume.type !== 'shared') return c.json({ error: 'direct file APIs require a shared volume' }, 409);
  const storageConfigFingerprint = configuredSharedVolumeFingerprint();
  if (!sharedVolumeStorageBindingMatches(volume, storageConfigFingerprint)) return c.json({ error: 'shared volume storage configuration does not match the volume namespace', code: 'shared_volume_storage_mismatch' }, 503);
  // An admin may operate on another org's row; storage identity must remain
  // the row owner's namespace, never the administrator's org.
  const store = openSharedVolumeStorage(volume.orgId, volume.id);
  if (!store) return c.json({ error: 'shared volume object storage is unavailable' }, 503);
  return { volume, store };
}

export function validateGuestMountPath(path: string): void {
  if (!path.startsWith('/') || path === '/' || path.includes('\\') || path.includes('%') || path.includes(' ') || path.includes('\uFFFD') || path !== path.normalize('NFC') || /\p{Cc}/u.test(path)) throw new SharedVolumePathError('mount_path must be a normalized absolute guest path');
  const roundTrip = new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(path));
  if (roundTrip !== path) throw new SharedVolumePathError('mount_path contains malformed Unicode');
  const segments = path.slice(1).split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) throw new SharedVolumePathError('mount_path contains an empty, dot, or traversal segment');
  for (const systemPath of ['/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/proc', '/root', '/run', '/sbin', '/sys', '/usr', '/var']) if (path === systemPath || path.startsWith(`${systemPath}/`)) throw new SharedVolumePathError(`mount_path targets protected guest directory ${systemPath}`);
}

function sharedFileError(c: any, error: unknown): Response {
  // Lix-specific error classes only. Every existing branch below is unchanged
  // and unreachable from here for a local/object_fuse/juicefs volume.
  const lix = lixError(c, error);
  if (lix) return lix;
  const limited = sharedVolumeLimitResponse(error);
  if (limited) return c.json(limited.body, limited.status as any);
  if (error instanceof SharedVolumeNotFoundError) {
    return c.json({ error: error.message }, 404);
  }
  if (error instanceof SharedVolumeDirectoryTooLargeError) {
    return c.json({ error: error.message, code: 'shared_directory_delete_too_large', max_objects: error.maxObjects }, 409);
  }
  if (error instanceof SharedVolumeSnapshotTooLargeError) {
    return c.json({ error: error.message, code: 'shared_snapshot_too_large', max_objects: error.maxObjects, max_manifest_bytes: error.maxManifestBytes }, 409);
  }
  if (error instanceof SharedVolumePathError || error instanceof z.ZodError) {
    return c.json({ error: error.message }, 400);
  }
  if (error instanceof SharedVolumeSnapshotBusyError || error instanceof SharedVolumeQuotaError || error instanceof SharedVolumeWriteBusyError || error instanceof SharedVolumeWriteLeaseLostError) {
    return c.json({ error: error.message }, 409);
  }
  // Do not reflect provider errors: they can contain endpoint details and must
  // never reveal the dedicated storage credentials or bucket policy surface.
  return c.json({ error: 'shared volume storage operation failed' }, 502);
}
