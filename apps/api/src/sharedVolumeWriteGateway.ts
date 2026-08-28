// Control-plane half of the host-local Shared Volume write gateway.
//
// This module intentionally never receives object bytes, credentials or signed
// S3 headers.  It admits a mutation before the host proxy sends it upstream and
// records only durable accounting facts needed to safely resolve a retry.

import { ulid } from 'ulid';
import { sql } from 'drizzle-orm';
import { createHash, createHmac } from 'node:crypto';
import { db } from './db/client';
import { sharedVolumeLimits } from './config';
import { GIB, SharedVolumeLimitError } from './sharedVolumeQuota';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export const SHARED_VOLUME_WRITE_GATEWAY_VERSION = 1;
export const SHARED_VOLUME_OBJECT_LIMIT = 100_000;
const GATEWAY_MUTATIONS_PER_MINUTE = 1_200;

// Intentionally process-local and label-free: each CP worker exposes its own
// monotonic counters and the monitoring backend aggregates them. Object names,
// ids, credentials and tenant information must never become metric labels.
const gatewayMetrics = {
  reservations: 0,
  commits: 0,
  aborts: 0,
  ambiguous: 0,
  rejected: new Map<string, number>(),
};
const METRIC_REJECTION_CODES = new Set([
  'shared_volume_rw_mount_disabled',
  'shared_volume_emergency_write_lock',
  'shared_volume_gateway_mutation_rate',
  'shared_volume_volume_quota',
  'shared_volume_aggregate_quota',
  'shared_volume_object_limit',
  'shared_volume_gateway_target_ambiguous',
  'shared_volume_gateway_stale_capability',
]);

export function sharedVolumeWriteGatewayMetricSnapshot(): { reservations: number; commits: number; aborts: number; ambiguous: number; rejected: Record<string, number> } {
  return { ...gatewayMetrics, rejected: Object.fromEntries(gatewayMetrics.rejected) };
}

/** Test/support hook. Production observability is monotonically cumulative. */
export function resetSharedVolumeWriteGatewayMetricsForTest(): void {
  gatewayMetrics.reservations = 0;
  gatewayMetrics.commits = 0;
  gatewayMetrics.aborts = 0;
  gatewayMetrics.ambiguous = 0;
  gatewayMetrics.rejected.clear();
}

export type GatewayIdentity = {
  hostId: string;
  organizationId: string;
  volumeId: string;
  sandboxId: string;
  subpath: string;
  attachmentId: string;
  capabilityGeneration: string;
  sessionId: string;
};
export type GatewayMutationKind = 'put' | 'copy' | 'delete' | 'multipart_create' | 'multipart_upload_part' | 'multipart_complete' | 'multipart_abort';
type CompletionPart = { partNumber: number; etag: string };

function canonicalCompletionManifest(parts: CompletionPart[] | undefined): CompletionPart[] | null {
  if (!parts) return null;
  return [...parts]
    // PostgreSQL jsonb canonicalises object keys lexicographically. Construct
    // the same stable representation before comparing an idempotent retry.
    .map((part) => ({ etag: part.etag, partNumber: part.partNumber }))
    .sort((a, b) => a.partNumber - b.partNumber);
}

function sameCompletionManifest(stored: unknown, expected: CompletionPart[] | null): boolean {
  if (!expected) return stored == null;
  let decoded = stored;
  if (typeof stored === 'string') {
    try { decoded = JSON.parse(stored); }
    catch { return false; }
  }
  return JSON.stringify(decoded) === JSON.stringify(expected);
}

function fail(code: string, message: string, status: 409 | 413 | 429 | 503 = 409): never {
  if (METRIC_REJECTION_CODES.has(code)) gatewayMetrics.rejected.set(code, (gatewayMetrics.rejected.get(code) ?? 0) + 1);
  throw new SharedVolumeLimitError(code, message, status);
}
function validOpaque(value: string, label: string, max = 160): void {
  if (!value || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) fail('shared_volume_gateway_invalid_identity', `invalid ${label}`, 413);
}
function canonicalKey(value: string, label: string): void {
  validOpaque(value, label, 1024);
  let decoded: string;
  try { decoded = decodeURIComponent(value); }
  catch { fail('shared_volume_gateway_invalid_path', `invalid ${label}`, 413); }
  validOpaque(decoded, label, 1024);
  // The gateway receives a logical S3 key, but every hop must treat it as a
  // confined relative path.  Reject both raw and percent-decoded separators
  // and dot segments; accepting %2e%2e here would make CP admission disagree
  // with an HTTP implementation that decodes before canonicalising.
  if (value.startsWith('/') || value.includes('\\') || decoded.startsWith('/') || decoded.includes('\\')
    || value.split('/').some((p) => !p || p === '.' || p === '..')
    || decoded.split('/').some((p) => !p || p === '.' || p === '..')) {
    fail('shared_volume_gateway_invalid_path', `invalid ${label}`, 413);
  }
}
// The ledger needs idempotency identity, not a tenant's filename.  A keyed
// digest keeps DB backups/metrics from becoming an object-name disclosure path.
function objectHashKeyVersion(key: string): string {
  return createHash('sha256').update('platinum-shared-volume-object-identity-v1\0').update(key).digest('hex');
}
function objectHashKeyring(): Map<string, string> {
  // This key is deliberately independent from authentication material. It
  // must survive BAUTH rotations so target fences retain their identity.
  const active = process.env.PT_GATEWAY_OBJECT_HASH_KEY;
  if (!active) fail('shared_volume_gateway_hash_key_unavailable', 'gateway object-identity key is unavailable', 503);
  const keys = [active];
  const rawPrevious = process.env.PT_GATEWAY_OBJECT_HASH_PREVIOUS_KEYS;
  if (rawPrevious) {
    try {
      const previous = JSON.parse(rawPrevious);
      if (!Array.isArray(previous) || previous.length > 4 || previous.some((key) => typeof key !== 'string' || !key)) throw new Error('invalid keyring');
      keys.push(...previous);
    } catch {
      fail('shared_volume_gateway_hash_key_unavailable', 'gateway object-identity previous-key ring is invalid', 503);
    }
  }
  return new Map(keys.map((key) => [objectHashKeyVersion(key), key]));
}
function activeObjectHashKeyVersion(): string {
  const active = process.env.PT_GATEWAY_OBJECT_HASH_KEY;
  if (!active) fail('shared_volume_gateway_hash_key_unavailable', 'gateway object-identity key is unavailable', 503);
  return objectHashKeyVersion(active);
}
function objectIdentity(input: { objectKey: string }, version: string): string {
  const key = objectHashKeyring().get(version);
  if (!key) fail('shared_volume_gateway_hash_key_version_unavailable', 'gateway object-identity key version is unavailable on this control-plane replica', 503);
  // Every mutation kind for the same canonical destination must share one
  // fence. Including kind/upload/part would let a delete or copy obscure an
  // ambiguous multipart result at the same path.
  return createHmac('sha256', key).update(input.objectKey).digest('hex');
}
async function lockOrg(tx: Tx, orgId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'shared-volume-quota:' + orgId}, 0))`);
}

type BoundCapability = {
  capability_id: string; generation: string; capability_state: string;
  object_hash_key_version: string;
  org_id: string; volume_id: string; sandbox_id: string;
  volume_usage_bytes: number; volume_object_count: number; size_gb: number;
};

/** Locks in canonical order: org advisory lock, volume row, attachment+capability.
 * The query derives every identity fact from live CP rows, so a host cannot
 * substitute a neighboring org/volume/sandbox or revive a stale generation. */
async function lockBoundCapability(
  tx: Tx,
  identity: GatewayIdentity,
  states: string[] = ['open'],
  options: { lifecycleCleanup?: boolean; sandboxStates?: string[] } = {},
): Promise<BoundCapability> {
  // The only client-selected identity is its own attachment id. Derive the
  // organization before taking the org lock; the later locked join repeats
  // every predicate, so a detach/move cannot race this preliminary lookup.
  const preliminary = await tx.execute(sql`
    SELECT v.org_id FROM volume_attachments a JOIN volumes v ON v.id = a.volume_id
     WHERE a.id = ${identity.attachmentId} AND a.host_id = ${identity.hostId}
  `) as unknown as Array<{ org_id: string }>;
  if (!preliminary[0]) fail('shared_volume_gateway_stale_capability', 'attachment is not owned by this host');
  await lockOrg(tx, preliminary[0].org_id);
  // Keep this order explicit.  The quota API and every gateway transition take
  // the org advisory lock first, then the volume row, then attachment/session
  // rows.  Relying on a join's planner-selected lock order is a deadlock risk.
  const volume = await tx.execute(sql`
    SELECT id FROM volumes
     WHERE id = (SELECT volume_id FROM volume_attachments WHERE id = ${identity.attachmentId})
       AND org_id = ${preliminary[0].org_id} AND driver = 'object_fuse' AND deletion_completed_at IS NULL
     FOR UPDATE
  `) as unknown as Array<{ id: string }>;
  if (!volume[0]) fail('shared_volume_gateway_stale_capability', 'Shared Volume no longer exists');
  const rows = await tx.execute(sql`
    SELECT c.id AS capability_id, c.generation, c.state AS capability_state, c.object_hash_key_version,
           c.org_id, c.volume_id, c.sandbox_id,
           v.usage_bytes AS volume_usage_bytes, v.object_count AS volume_object_count,
           v.size_gb
      FROM shared_volume_rw_capabilities c
      JOIN volumes v ON v.id = c.volume_id
      JOIN volume_attachments a ON a.id = c.attachment_id
      JOIN sandboxes s ON s.id = c.sandbox_id
      JOIN hosts h ON h.id = c.host_id
     WHERE c.id = ${identity.sessionId} AND c.host_id = ${identity.hostId}
       AND c.attachment_id = ${identity.attachmentId} AND c.generation = ${identity.capabilityGeneration}
       AND c.org_id = ${identity.organizationId} AND c.volume_id = ${identity.volumeId}
       AND c.sandbox_id = ${identity.sandboxId}
       AND a.host_id = ${identity.hostId} AND a.mode = 'rw'
       AND a.volume_id = ${identity.volumeId} AND a.sandbox_id = ${identity.sandboxId}
       AND a.subpath = ${identity.subpath}
       -- A capability is valid only for the attachment's *current* fenced
       -- delivery.  Replaying an old host command after move/detach/retry
       -- must not regain authority over a later attachment generation.
       AND a.gateway_session_id = c.id
       AND a.gateway_generation::text = c.generation
       AND a.detached_at IS NULL AND a.state IN ('pending', 'attached', 'detaching')
       AND s.host_id = ${identity.hostId} AND s.org_id = c.org_id
       AND ${options.lifecycleCleanup ? sql`true` : sql`
         s.state = ANY(${`{${(options.sandboxStates ?? ['running']).join(',')}}`}::text[])
         AND s.deleted_at IS NULL
       `}
       AND v.org_id = c.org_id AND v.driver = 'object_fuse' AND v.deletion_completed_at IS NULL
       AND ${options.lifecycleCleanup ? sql`true` : sql`
         h.shared_volume_v >= ${1} AND h.shared_volume_write_gateway_v = ${SHARED_VOLUME_WRITE_GATEWAY_VERSION}
         AND h.state = 'ready'
         AND COALESCE(h.metadata->>'cordoned', 'false') <> 'true'
         AND h.last_heartbeat > NOW() - INTERVAL '30 seconds'
         AND h.shared_volume_config_fingerprint = v.storage_config_fingerprint
         AND c.gateway_fingerprint = h.shared_volume_write_gateway_fingerprint
       `}
       AND c.state = ANY(${`{${states.join(',')}}`}::text[])
     FOR UPDATE OF a, c, h
  `) as unknown as BoundCapability[];
  if (!rows[0]) fail('shared_volume_gateway_stale_capability', 'read-write attachment capability is stale, closed, or not owned by this host', 409);
  return rows[0];
}

async function gatewayRate(tx: Tx, orgId: string): Promise<void> {
  const rows = await tx.execute(sql`
    SELECT count(*)::int AS count FROM shared_volume_rate_events
     WHERE org_id = ${orgId} AND action = 'gateway_mutation'
       AND created_at >= NOW() - INTERVAL '1 minute'
  `) as unknown as Array<{ count: number }>;
  if (Number(rows[0]?.count ?? 0) >= GATEWAY_MUTATIONS_PER_MINUTE) {
    fail('shared_volume_gateway_mutation_rate', 'Shared Volume mutation rate limit exceeded', 429);
  }
  await tx.execute(sql`INSERT INTO shared_volume_rate_events (id, org_id, action) VALUES (${`svrate_${ulid()}`}, ${orgId}, 'gateway_mutation')`);
}

async function pendingVolume(tx: Tx, volumeId: string): Promise<{ bytes: number; objects: number }> {
  const rows = await tx.execute(sql`
    SELECT COALESCE(SUM(volume_bytes), 0)::bigint AS bytes,
           COALESCE(SUM(object_count), 0)::int AS objects
      FROM shared_volume_quota_reservations
     WHERE volume_id = ${volumeId}
       AND ((durable AND state IN ('active', 'ambiguous'))
         OR (NOT durable AND state = 'active' AND expires_at > NOW()))
  `) as unknown as Array<{ bytes: number; objects: number }>;
  return { bytes: Number(rows[0]?.bytes ?? 0), objects: Number(rows[0]?.objects ?? 0) };
}

export async function openSharedVolumeWriteGateway(input: { hostId: string; organizationId: string; volumeId: string; sandboxId: string; subpath: string; attachmentId: string; capabilityFingerprint: string }): Promise<{ capabilityId: string; generation: string; capabilityFingerprint: string }> {
  for (const [value, label] of [[input.hostId, 'host id'], [input.attachmentId, 'attachment id'], [input.capabilityFingerprint, 'capability fingerprint']] as const) validOpaque(value, label);
  if (!/^[0-9a-f]{64}$/.test(input.capabilityFingerprint)) fail('shared_volume_gateway_invalid_fingerprint', 'invalid gateway capability fingerprint', 413);
  return db.transaction(async (tx) => {
    const preliminary = await tx.execute(sql`
      SELECT v.org_id, v.id AS volume_id FROM volume_attachments a JOIN volumes v ON v.id = a.volume_id
       WHERE a.id = ${input.attachmentId} AND a.host_id = ${input.hostId}
         AND a.volume_id = ${input.volumeId} AND a.sandbox_id = ${input.sandboxId}
         AND a.subpath = ${input.subpath} AND v.org_id = ${input.organizationId}
    `) as unknown as Array<{ org_id: string; volume_id: string }>;
    if (!preliminary[0]) fail('shared_volume_gateway_host_ineligible', 'attachment is not owned by this host', 503);
    await lockOrg(tx, preliminary[0].org_id);
    const writerBarrier = await tx.execute(sql`
      SELECT v.snapshotting_at,
             EXISTS (SELECT 1 FROM volume_write_leases w
                      WHERE w.volume_id = v.id AND w.expires_at > NOW()) AS direct_write_active
        FROM volumes v WHERE v.id = ${preliminary[0].volume_id} FOR UPDATE
    `) as unknown as Array<{ snapshotting_at: Date | null; direct_write_active: boolean }>;
    if (!writerBarrier[0] || writerBarrier[0].snapshotting_at || writerBarrier[0].direct_write_active) {
      fail('shared_volume_gateway_write_barrier_active', 'snapshot or direct file mutation is active on this volume', 503);
    }
    const limits = sharedVolumeLimits(preliminary[0].org_id);
    if (limits.emergencyWriteLock || !limits.allowRwMount || limits.sharedVolumeMaxRwAttachments <= 0) {
      fail('shared_volume_rw_mount_disabled', 'read-write Shared Volume mounts are disabled; use a read-only mount or direct API writes', 503);
    }
    const rows = await tx.execute(sql`
      SELECT v.storage_config_fingerprint, v.id AS volume_id, v.org_id, a.id AS attachment_id,
             a.sandbox_id, s.state AS sandbox_state, a.gateway_session_id, a.gateway_generation
        FROM volume_attachments a
        JOIN volumes v ON v.id = a.volume_id
        JOIN sandboxes s ON s.id = a.sandbox_id
        JOIN hosts h ON h.id = a.host_id
       WHERE a.id = ${input.attachmentId} AND a.host_id = ${input.hostId}
         AND a.volume_id = ${input.volumeId} AND a.sandbox_id = ${input.sandboxId}
         AND a.subpath = ${input.subpath} AND v.org_id = ${input.organizationId}
         AND a.mode = 'rw' AND a.detached_at IS NULL AND a.state IN ('pending', 'attached')
         AND v.org_id = ${preliminary[0].org_id} AND v.driver = 'object_fuse' AND v.deletion_completed_at IS NULL
         AND s.org_id = v.org_id AND s.host_id = ${input.hostId}
         AND s.state IN ('running', 'starting', 'resuming', 'restoring') AND s.deleted_at IS NULL
         AND h.shared_volume_v >= ${1} AND h.shared_volume_write_gateway_v = ${SHARED_VOLUME_WRITE_GATEWAY_VERSION}
         AND h.state = 'ready'
         AND COALESCE(h.metadata->>'cordoned', 'false') <> 'true'
         AND h.last_heartbeat > NOW() - INTERVAL '30 seconds'
         AND h.shared_volume_config_fingerprint = v.storage_config_fingerprint
         AND h.shared_volume_write_gateway_fingerprint = ${input.capabilityFingerprint}
       FOR UPDATE OF a, h
    `) as unknown as Array<{ storage_config_fingerprint: string; volume_id: string; org_id: string; attachment_id: string; sandbox_id: string; sandbox_state: string; gateway_session_id: string | null; gateway_generation: number }>;
    if (!rows[0]) fail('shared_volume_gateway_host_ineligible', 'host, attachment, or capability is not eligible for read-write Shared Volume access', 503);
    // Opening is CP-issued. The host cannot select a session or generation; a
    // replayed command therefore cannot recreate authority after a close.
    if (rows[0].gateway_session_id) {
      const prior = await tx.execute(sql`
        SELECT id, generation, gateway_fingerprint, state FROM shared_volume_rw_capabilities
         WHERE id = ${rows[0].gateway_session_id} FOR UPDATE
      `) as unknown as Array<{ id: string; generation: string; gateway_fingerprint: string; state: string }>;
      if (prior[0] && ['opening', 'open'].includes(prior[0].state) && prior[0].gateway_fingerprint === input.capabilityFingerprint) {
        return { capabilityId: prior[0].id, generation: prior[0].generation, capabilityFingerprint: prior[0].gateway_fingerprint };
      }
      if (prior[0]) fail('shared_volume_gateway_session_replay', 'attachment already has a closed or incompatible gateway epoch');
    }
    // Non-running lifecycle states may replay only an already-bound v1 epoch.
    // They cannot mint fresh authority before sandbox admission completes.
    if (rows[0].sandbox_state !== 'running') {
      fail('shared_volume_gateway_host_ineligible', 'a new write gateway epoch requires a running sandbox', 503);
    }
    const generation = String(Number(rows[0].gateway_generation) + 1);
    const capabilityId = `svrwcap_${ulid()}`;
    const objectHashVersion = activeObjectHashKeyVersion();
    try {
      await tx.execute(sql`
        INSERT INTO shared_volume_rw_capabilities
          (id, host_id, org_id, volume_id, attachment_id, sandbox_id, generation, storage_config_fingerprint, gateway_fingerprint, object_hash_key_version, state)
        VALUES (${capabilityId}, ${input.hostId}, ${rows[0].org_id}, ${rows[0].volume_id}, ${input.attachmentId}, ${rows[0].sandbox_id}, ${generation}, ${rows[0].storage_config_fingerprint}, ${input.capabilityFingerprint}, ${objectHashVersion}, 'opening')
      `);
      await tx.execute(sql`UPDATE volume_attachments SET gateway_session_id = ${capabilityId}, gateway_generation = ${generation}::bigint, updated_at = NOW() WHERE id = ${input.attachmentId}`);
    } catch (error: any) {
      if (error?.code === '23505') fail('shared_volume_rw_attachment_limit', 'volume already has an active read-write attachment');
      throw error;
    }
    return { capabilityId, generation, capabilityFingerprint: input.capabilityFingerprint };
  });
}

/** The host activates only after its root-only state and bounded loopback
 * datapath are durable. Reservation admission requires state=open, so an
 * opening epoch cannot accept bytes after a crash halfway through attach. */
export async function activateSharedVolumeWriteGateway(input: GatewayIdentity): Promise<{ activated: boolean }> {
  return db.transaction(async (tx) => {
    const cap = await lockBoundCapability(tx, input, ['opening', 'open'], {
      sandboxStates: ['running', 'starting', 'resuming', 'restoring'],
    });
    if (cap.capability_state === 'open') return { activated: true };
    // Open and direct-file admission share the volume row lock, and direct
    // leases treat opening as exclusive. Recheck here as defense in depth for
    // a lease created by an older CP replica between open and activation.
    const barrier = await tx.execute(sql`
      SELECT snapshotting_at,
             EXISTS (SELECT 1 FROM volume_write_leases w
                       WHERE w.volume_id = ${cap.volume_id} AND w.expires_at > NOW()) AS direct_write_active
        FROM volumes WHERE id = ${cap.volume_id}
    `) as unknown as Array<{ snapshotting_at: Date | null; direct_write_active: boolean }>;
    if (!barrier[0] || barrier[0].snapshotting_at || barrier[0].direct_write_active) {
      fail('shared_volume_gateway_write_barrier_active', 'snapshot or direct file mutation became active before gateway activation', 503);
    }
    const operations = await tx.execute(sql`SELECT 1 FROM shared_volume_rw_operations WHERE capability_id = ${cap.capability_id} LIMIT 1`) as unknown as unknown[];
    if (operations.length) fail('shared_volume_gateway_opening_has_operations', 'an unactivated capability cannot own mutations', 503);
    await tx.execute(sql`UPDATE shared_volume_rw_capabilities SET state = 'open', updated_at = NOW() WHERE id = ${cap.capability_id} AND state = 'opening'`);
    return { activated: true };
  });
}

/** Revoke only zero-operation opening epochs whose attachment is already
 * terminal or no longer bound to them. Live pending/attached attempts remain
 * replayable after a host crash. */
export async function revokeOrphanedOpeningSharedVolumeGateways(): Promise<number> {
  return db.transaction(async (tx) => {
    const revoked = await tx.execute(sql`
      WITH candidates AS (
        SELECT c.id, c.attachment_id
          FROM shared_volume_rw_capabilities c
          LEFT JOIN volume_attachments a ON a.id = c.attachment_id
         WHERE c.state = 'opening'
           AND NOT EXISTS (SELECT 1 FROM shared_volume_rw_operations o WHERE o.capability_id = c.id)
           AND (a.id IS NULL OR a.gateway_session_id IS DISTINCT FROM c.id
             OR a.detached_at IS NOT NULL OR a.state NOT IN ('pending', 'attached'))
         FOR UPDATE OF c
      )
      UPDATE shared_volume_rw_capabilities c
         SET state = 'revoked', closed_at = NOW(), updated_at = NOW()
        FROM candidates x WHERE c.id = x.id
      RETURNING c.id, c.attachment_id
    `) as unknown as Array<{ id: string; attachment_id: string }>;
    for (const row of revoked) await tx.execute(sql`
      UPDATE volume_attachments SET gateway_session_id = NULL, updated_at = NOW()
       WHERE id = ${row.attachment_id} AND gateway_session_id = ${row.id}
    `);
    return revoked.length;
  });
}

export async function reserveSharedVolumeGatewayMutation(input: GatewayIdentity & {
  // Both values come from the root-only WAL before the proxy touches S3.
  // Neither is derived from an HTTP method/path/body, which would collapse two
  // real same-path writes into one accounting operation.
  spoolId: string; hostRequestId: string; kind: GatewayMutationKind; objectKey: string; sourceKey?: string;
  requestedBytes: number; requestedObjectDelta: number; virtualUploadId?: string; partNumber?: number; providerInflight?: boolean;
  completionParts?: CompletionPart[];
  existingBytes?: number; existingObject?: boolean;
}): Promise<{ operationId: string; reservationId: string | null; reservedBytes: number; state: string; virtualUploadId?: string }> {
  validOpaque(input.spoolId, 'spool id'); validOpaque(input.hostRequestId, 'host request id'); canonicalKey(input.objectKey, 'object key');
  if (input.sourceKey) canonicalKey(input.sourceKey, 'copy source key');
  if (!Number.isSafeInteger(input.requestedBytes) || input.requestedBytes < 0 || !Number.isSafeInteger(input.requestedObjectDelta) || input.requestedObjectDelta < 0) fail('shared_volume_gateway_invalid_reservation', 'invalid requested mutation delta', 413);
  if (input.kind === 'delete' && (input.requestedBytes !== 0 || input.requestedObjectDelta !== 0)) fail('shared_volume_gateway_invalid_delete', 'delete must not reserve positive growth', 413);
  if (input.kind === 'multipart_upload_part' && (!input.virtualUploadId || !Number.isInteger(input.partNumber) || input.partNumber! < 1 || input.partNumber! > 10_000)) fail('shared_volume_gateway_invalid_multipart', 'invalid virtual multipart part identity', 413);
  if (input.kind === 'multipart_create' && (!Number.isSafeInteger(input.existingBytes ?? 0) || (input.existingBytes ?? 0) < 0 || input.existingObject === undefined || input.requestedBytes !== 0 || input.requestedObjectDelta !== (input.existingObject ? 0 : 1))) fail('shared_volume_gateway_invalid_multipart', 'multipart create requires exact object reservation and provider preflight old size', 413);
  if ((input.kind === 'multipart_complete' || input.kind === 'multipart_abort') && (!input.virtualUploadId || input.requestedBytes !== 0 || input.requestedObjectDelta !== 0)) fail('shared_volume_gateway_invalid_multipart', 'multipart complete/abort requires a virtual upload id and no direct growth reservation', 413);
  if (input.kind === 'multipart_complete' && (!input.completionParts?.length || new Set(input.completionParts.map((part) => part.partNumber)).size !== input.completionParts.length)) fail('shared_volume_gateway_invalid_multipart', 'multipart completion requires a unique selected-part manifest', 413);
  if (input.kind === 'multipart_complete') for (const part of input.completionParts!) validOpaque(part.etag, 'multipart completion ETag', 256);
  return db.transaction(async (tx) => {
    const cap = await lockBoundCapability(tx, input);
    const orgId = cap.org_id; const volumeId = cap.volume_id; const sandboxId = cap.sandbox_id; const generation = cap.generation;
    const operationKey = input.spoolId;
    const identityHash = objectIdentity(input, cap.object_hash_key_version);
    // CP owns this stable virtual id. Provider upload ids remain host-internal
    // and are never returned to rclone or accepted as its authority token.
    let internalUploadKey = input.kind === 'multipart_create' ? `svrwup_${ulid()}` : input.virtualUploadId;
    let multipartUpload: { upload_key: string; target_hash: string; create_operation_id: string; state: string } | undefined;
    if (input.kind !== 'multipart_create' && input.virtualUploadId) {
      const mapped = await tx.execute(sql`
        SELECT upload_key, target_hash, create_operation_id, state FROM shared_volume_rw_multipart_uploads
         WHERE capability_id = ${cap.capability_id} AND upload_key = ${input.virtualUploadId}
           AND state IN ('open', 'creating', 'completing', 'aborting') FOR UPDATE
      `) as unknown as Array<{ upload_key: string; target_hash: string; create_operation_id: string; state: string }>;
      if (!mapped[0]) fail('shared_volume_gateway_unknown_multipart_upload', 'provider multipart upload is unknown or stale');
      internalUploadKey = mapped[0].upload_key;
      multipartUpload = mapped[0];
    }
    if (input.kind === 'multipart_abort') {
      const abortable = await tx.execute(sql`
        SELECT state FROM shared_volume_rw_multipart_uploads
         WHERE capability_id = ${cap.capability_id} AND upload_key = ${internalUploadKey!}
         FOR UPDATE
      `) as unknown as Array<{ state: string }>;
      if (!abortable[0] || !['creating', 'open'].includes(abortable[0].state)) fail('shared_volume_gateway_multipart_ambiguous', 'multipart completion must be recovered before abort', 503);
    }
    const priorPart = input.kind === 'multipart_upload_part' ? await tx.execute(sql`
      SELECT attempt, size_bytes, reservation_id FROM shared_volume_rw_multipart_parts
       WHERE capability_id = ${cap.capability_id} AND upload_key = ${internalUploadKey!}
         AND part_number = ${input.partNumber!} AND is_current
       FOR UPDATE
    `) as unknown as Array<{ attempt: number; size_bytes: number; reservation_id: string | null }> : [];
    if (input.kind === 'multipart_upload_part') {
      const upload = await tx.execute(sql`
        SELECT state FROM shared_volume_rw_multipart_uploads
         WHERE capability_id = ${cap.capability_id} AND upload_key = ${internalUploadKey!}
           AND state IN ('open', 'creating') FOR UPDATE
      `) as unknown as Array<{ state: string }>;
      if (!upload[0]) fail('shared_volume_gateway_unknown_multipart_upload', 'multipart upload is absent, closed, or stale');
    }
    if (input.kind === 'multipart_complete') {
      const selected = await tx.execute(sql`
        SELECT part_number FROM shared_volume_rw_multipart_parts
         WHERE capability_id = ${cap.capability_id} AND upload_key = ${internalUploadKey!}
           AND is_current AND state = 'complete' ORDER BY part_number
      `) as unknown as Array<{ part_number: number }>;
      const requested = input.completionParts!.map((part) => part.partNumber).sort((a, b) => a - b);
      if (selected.length !== requested.length || selected.some((part, index) => part.part_number !== requested[index])) fail('shared_volume_gateway_invalid_multipart_complete', 'completion manifest does not match the centrally reserved current parts', 413);
    }
    // A replacement reserves only its positive delta while the old current
    // part remains accounted.  This preserves the full new-part reservation
    // invariant without double-charging (or releasing the old part early).
    const reservedBytes = input.kind === 'multipart_upload_part'
      ? Math.max(0, input.requestedBytes - Number(priorPart[0]?.size_bytes ?? 0))
      : input.requestedBytes;
    const existing = await tx.execute(sql`
      SELECT id, reservation_id, requested_bytes, requested_object_delta, kind, object_key, upload_key, state, completion_manifest FROM shared_volume_rw_operations
       WHERE attachment_id = ${input.attachmentId} AND generation = ${generation} AND operation_key = ${operationKey}
       FOR UPDATE
    `) as unknown as Array<{ id: string; reservation_id: string | null; requested_bytes: number; requested_object_delta: number; kind: string; object_key: string; upload_key: string | null; state: string; completion_manifest: unknown }>;
    const completionManifest = canonicalCompletionManifest(input.completionParts);
    if (existing[0]) {
      if (existing[0].kind !== input.kind || existing[0].object_key !== identityHash || existing[0].upload_key !== (internalUploadKey ?? null) || Number(existing[0].requested_bytes) !== input.requestedBytes || Number(existing[0].requested_object_delta) !== input.requestedObjectDelta || !sameCompletionManifest(existing[0].completion_manifest, completionManifest)) {
        fail('shared_volume_gateway_idempotency_mismatch', 'operation key was replayed with a different mutation');
      }
      if (input.providerInflight && existing[0].state === 'reserved') {
        await tx.execute(sql`UPDATE shared_volume_rw_operations SET state = 'provider_inflight', updated_at = NOW() WHERE id = ${existing[0].id}`);
        if (existing[0].reservation_id) await tx.execute(sql`UPDATE shared_volume_quota_reservations SET state = 'ambiguous' WHERE id = ${existing[0].reservation_id}`);
        if (input.kind !== 'multipart_create') await tx.execute(sql`UPDATE shared_volume_rw_targets SET state = 'provider_inflight', updated_at = NOW() WHERE operation_id = ${existing[0].id}`);
        if (multipartUpload && (input.kind === 'multipart_complete' || input.kind === 'multipart_abort')) {
          await tx.execute(sql`
            UPDATE shared_volume_rw_targets SET state = 'provider_inflight', updated_at = NOW()
             WHERE volume_id = ${volumeId} AND target_hash = ${identityHash} AND operation_id = ${multipartUpload.create_operation_id}
          `);
          await tx.execute(sql`
            UPDATE shared_volume_rw_multipart_uploads
               SET state = ${input.kind === 'multipart_complete' ? 'completing' : 'aborting'}, updated_at = NOW()
             WHERE capability_id = ${cap.capability_id} AND upload_key = ${internalUploadKey!}
          `);
        }
        const existingUpload = input.kind === 'multipart_create' ? await tx.execute(sql`SELECT upload_key FROM shared_volume_rw_multipart_uploads WHERE create_operation_id = ${existing[0].id}`) as unknown as Array<{ upload_key: string }> : [];
        return { operationId: existing[0].id, reservationId: existing[0].reservation_id, reservedBytes: Number(existing[0].requested_bytes), state: 'provider_inflight', virtualUploadId: existingUpload[0]?.upload_key };
      }
      const existingUpload = input.kind === 'multipart_create' ? await tx.execute(sql`SELECT upload_key FROM shared_volume_rw_multipart_uploads WHERE create_operation_id = ${existing[0].id}`) as unknown as Array<{ upload_key: string }> : [];
      return { operationId: existing[0].id, reservationId: existing[0].reservation_id, reservedBytes: Number(existing[0].requested_bytes), state: existing[0].state, virtualUploadId: existingUpload[0]?.upload_key };
    }
    // Never let a later same-target write obscure provider evidence for an
    // unresolved operation. Delete bypasses quota/lock policy, never ordering.
    const ownsTarget = ['put', 'copy', 'delete', 'multipart_create'].includes(input.kind);
    if (ownsTarget) {
      const target = await tx.execute(sql`
        SELECT operation_id, state FROM shared_volume_rw_targets
         WHERE volume_id = ${volumeId} AND target_hash = ${identityHash} FOR UPDATE
      `) as unknown as Array<{ operation_id: string; state: string }>;
      if (target[0] && !['committed', 'released'].includes(target[0].state)) {
        fail('shared_volume_gateway_target_ambiguous', 'an earlier mutation for this target must be recovered before another write', 503);
      }
    }
    if (multipartUpload) {
      // Every phase of an upload must name the exact destination admitted at
      // virtual initiation.  A host cannot use a valid upload id to mutate a
      // neighbouring key, and no later direct mutation can overtake it.
      if (multipartUpload.target_hash !== identityHash) fail('shared_volume_gateway_multipart_target_mismatch', 'multipart upload does not own this object key', 413);
      const target = await tx.execute(sql`
        SELECT operation_id, state FROM shared_volume_rw_targets
         WHERE volume_id = ${volumeId} AND target_hash = ${identityHash} FOR UPDATE
      `) as unknown as Array<{ operation_id: string; state: string }>;
      if (!target[0] || target[0].operation_id !== multipartUpload.create_operation_id || !['reserved', 'provider_inflight'].includes(target[0].state)) {
        fail('shared_volume_gateway_target_ambiguous', 'multipart destination is no longer exclusively recoverable', 503);
      }
    }
    // Deletes are deliberately admitted while over quota or emergency-locked;
    // they still require a live capability and are durably committed only after
    // the proxy confirms the provider result.
    // Delete and a provider abort are cleanup operations. They stay available
    // through a feature/config shutdown so a previously admitted writer can
    // reduce usage; all growth remains fail-closed.
    if (input.kind !== 'delete' && input.kind !== 'multipart_abort') {
      const limits = sharedVolumeLimits(orgId);
      if (limits.emergencyWriteLock || !limits.allowRwMount || limits.sharedVolumeMaxRwAttachments <= 0) fail('shared_volume_emergency_write_lock', 'Shared Volume growth is disabled', 503);
      await gatewayRate(tx, orgId);
      const pending = await pendingVolume(tx, volumeId);
      const volumeMax = Math.min(cap.size_gb, limits.sharedVolumeMaxSizeGiB) * GIB;
      if (Number(cap.volume_usage_bytes) + pending.bytes + reservedBytes > volumeMax) fail('shared_volume_volume_quota', 'volume quota would be exceeded', 413);
      const aggregate = await tx.execute(sql`
        SELECT COALESCE((SELECT SUM(usage_bytes) FROM volumes WHERE org_id = ${orgId} AND driver = 'object_fuse' AND deletion_completed_at IS NULL), 0)::bigint
          + COALESCE((SELECT SUM(physical_bytes) FROM volume_snapshots WHERE org_id = ${orgId} AND driver = 'object_fuse' AND deleted_at IS NULL), 0)::bigint
          + COALESCE((SELECT SUM(bytes) FROM shared_volume_quota_reservations WHERE org_id = ${orgId}
              AND ((durable AND state IN ('active', 'ambiguous'))
                OR (NOT durable AND state = 'active' AND expires_at > NOW()))), 0)::bigint AS total
      `) as unknown as Array<{ total: number }>;
      if (Number(aggregate[0]?.total ?? 0) + reservedBytes > limits.sharedVolumeMaxTotalGiB * GIB) fail('shared_volume_aggregate_quota', 'organization aggregate Shared Volume quota would be exceeded', 413);
      if (Number(cap.volume_object_count) + pending.objects + input.requestedObjectDelta > SHARED_VOLUME_OBJECT_LIMIT) fail('shared_volume_object_limit', `volume object limit of ${SHARED_VOLUME_OBJECT_LIMIT} would be exceeded`, 413);
    }
    const operationId = `svrwop_${ulid()}`;
    const reservationId = input.kind === 'delete' ? null : `svres_${ulid()}`;
    if (reservationId) await tx.execute(sql`
      INSERT INTO shared_volume_quota_reservations
        (id, org_id, volume_id, kind, bytes, volume_bytes, object_count, durable, attachment_id, capability_generation, operation_key, state, expires_at)
      VALUES (${reservationId}, ${orgId}, ${volumeId}, ${input.kind === 'copy' ? 'copy' : 'upload'}, ${reservedBytes}, ${reservedBytes}, ${input.requestedObjectDelta}, true, ${input.attachmentId}, ${generation}, ${operationKey}, 'active', 'infinity'::timestamptz)
    `);
    await tx.execute(sql`
      INSERT INTO shared_volume_rw_operations
        (id, capability_id, host_id, org_id, volume_id, attachment_id, sandbox_id, generation, operation_key, kind, object_key, upload_key, state, reservation_id, requested_bytes, requested_object_delta, completion_manifest)
      -- Initial admission is deliberately reserved.  The proxy advances the
      -- same idempotency key to provider_inflight immediately before sending
      -- S3, so a crash boundary is explicit and recoverable.
      VALUES (${operationId}, ${cap.capability_id}, ${input.hostId}, ${orgId}, ${volumeId}, ${input.attachmentId}, ${sandboxId}, ${generation}, ${operationKey}, ${input.kind}, ${identityHash}, ${internalUploadKey ?? null}, 'reserved', ${reservationId}, ${input.requestedBytes}, ${input.requestedObjectDelta}, ${completionManifest === null ? null : JSON.stringify(completionManifest)}::jsonb)
    `);
    if (ownsTarget) await tx.execute(sql`
      INSERT INTO shared_volume_rw_targets (volume_id, target_hash, operation_id, attachment_id, generation, state)
      VALUES (${volumeId}, ${identityHash}, ${operationId}, ${input.attachmentId}, ${generation}, 'reserved')
      ON CONFLICT (volume_id, target_hash) DO UPDATE SET
        operation_id = EXCLUDED.operation_id, attachment_id = EXCLUDED.attachment_id,
        generation = EXCLUDED.generation, state = 'reserved', updated_at = NOW()
      WHERE shared_volume_rw_targets.state IN ('committed', 'released')
    `);
    if (input.kind === 'multipart_create') await tx.execute(sql`
      INSERT INTO shared_volume_rw_multipart_uploads
        (capability_id, upload_key, target_hash, old_size_bytes, old_object_exists, state, create_operation_id)
      VALUES (${cap.capability_id}, ${internalUploadKey!}, ${identityHash}, ${input.existingBytes ?? 0}, ${input.existingObject ?? false}, 'creating', ${operationId})
      ON CONFLICT (capability_id, upload_key) DO NOTHING
    `);
    if (input.kind === 'multipart_upload_part') await tx.execute(sql`
      INSERT INTO shared_volume_rw_multipart_parts (capability_id, upload_key, part_number, attempt, is_current, operation_id, reservation_id, size_bytes, state)
      VALUES (${cap.capability_id}, ${internalUploadKey!}, ${input.partNumber!}, ${Number(priorPart[0]?.attempt ?? 0) + 1}, false, ${operationId}, ${reservationId}, ${input.requestedBytes}, 'reserved')
    `);
    gatewayMetrics.reservations++;
    if (input.providerInflight) {
      await tx.execute(sql`UPDATE shared_volume_rw_operations SET state = 'provider_inflight', updated_at = NOW() WHERE id = ${operationId}`);
      if (ownsTarget && input.kind !== 'multipart_create') await tx.execute(sql`UPDATE shared_volume_rw_targets SET state = 'provider_inflight', updated_at = NOW() WHERE volume_id = ${volumeId} AND target_hash = ${identityHash} AND operation_id = ${operationId}`);
      if (multipartUpload && (input.kind === 'multipart_complete' || input.kind === 'multipart_abort')) await tx.execute(sql`
        UPDATE shared_volume_rw_targets SET state = 'provider_inflight', updated_at = NOW()
         WHERE volume_id = ${volumeId} AND target_hash = ${identityHash} AND operation_id = ${multipartUpload.create_operation_id}
      `);
      if (multipartUpload && (input.kind === 'multipart_complete' || input.kind === 'multipart_abort')) await tx.execute(sql`
        UPDATE shared_volume_rw_multipart_uploads
           SET state = ${input.kind === 'multipart_complete' ? 'completing' : 'aborting'}, updated_at = NOW()
         WHERE capability_id = ${cap.capability_id} AND upload_key = ${internalUploadKey!}
      `);
      if (reservationId) await tx.execute(sql`UPDATE shared_volume_quota_reservations SET state = 'ambiguous' WHERE id = ${reservationId}`);
      return { operationId, reservationId, reservedBytes, state: 'provider_inflight', virtualUploadId: input.kind === 'multipart_create' ? internalUploadKey : undefined };
    }
    return { operationId, reservationId, reservedBytes, state: 'reserved', virtualUploadId: input.kind === 'multipart_create' ? internalUploadKey : undefined };
  });
}

export async function commitSharedVolumeGatewayMutation(input: GatewayIdentity & { spoolId: string; hostRequestId: string; operationId: string; reservationId?: string | null; actualBytesDelta: number; actualObjectDelta: number; providerRequestId?: string; providerEvidence?: boolean; virtualUploadId?: string }): Promise<{ operationId: string; state: string; actualBytesDelta: number; actualObjectDelta: number }> {
  validOpaque(input.spoolId, 'spool id'); validOpaque(input.hostRequestId, 'host request id'); validOpaque(input.operationId, 'operation id');
  if (!Number.isSafeInteger(input.actualBytesDelta) || !Number.isSafeInteger(input.actualObjectDelta)) fail('shared_volume_gateway_invalid_commit', 'invalid actual mutation delta', 413);
  return db.transaction(async (tx) => {
    const cap = await lockBoundCapability(tx, input, ['open', 'closing'], { lifecycleCleanup: true });
    const operationKey = input.spoolId;
    const rows = await tx.execute(sql`
      SELECT id, capability_id, reservation_id, state, volume_id, kind, object_key, upload_key,
             actual_bytes_delta, actual_object_delta
        FROM shared_volume_rw_operations
       WHERE id = ${input.operationId} AND capability_id = ${cap.capability_id}
         AND attachment_id = ${input.attachmentId} AND generation = ${cap.generation}
         AND operation_key = ${operationKey}
       FOR UPDATE
    `) as unknown as Array<{ id: string; capability_id: string; reservation_id: string | null; state: string; volume_id: string; kind: GatewayMutationKind; object_key: string; upload_key: string | null; actual_bytes_delta: number | null; actual_object_delta: number | null }>;
    const op = rows[0];
    if (!op) fail('shared_volume_gateway_unknown_operation', 'unknown gateway operation');
    if ((op.kind === 'multipart_complete' || op.kind === 'multipart_abort') && op.upload_key !== input.virtualUploadId) {
      fail('shared_volume_gateway_multipart_binding_mismatch', 'multipart operation does not own this virtual upload id', 413);
    }
    if (op.state === 'committed') {
      // The ledger is authoritative on replay. Multipart completion deltas are
      // deliberately derived in the control plane, and a caller must never be
      // able to make an idempotent retry report different accounting evidence.
      return {
        operationId: op.id,
        state: op.state,
        actualBytesDelta: Number(op.actual_bytes_delta ?? 0),
        actualObjectDelta: Number(op.actual_object_delta ?? 0),
      };
    }
    const localOnlyCommit = op.kind === 'multipart_create' || op.kind === 'multipart_upload_part';
    if ((!localOnlyCommit && op.state !== 'provider_inflight' && op.state !== 'ambiguous')
      || (localOnlyCommit && op.state !== 'reserved' && op.state !== 'provider_inflight' && op.state !== 'ambiguous')) {
      fail('shared_volume_gateway_invalid_commit_state', 'mutation success must follow its durable reservation transition', 503);
    }
    if (!input.providerEvidence) fail('shared_volume_gateway_provider_evidence_required', 'provider-confirmed evidence is required before commit', 503);
    if (input.reservationId !== undefined && input.reservationId !== op.reservation_id) fail('shared_volume_gateway_reservation_mismatch', 'reservation does not belong to operation');
    let actualBytesDelta = input.actualBytesDelta;
    let actualObjectDelta = input.actualObjectDelta;
    let internalUploadKey: string | undefined;
    if (op.kind === 'multipart_create') {
      // Virtual CreateMultipartUpload is deliberately CP-only. The host fsyncs
      // this returned id before it returns it to rclone; provider initiation is
      // deferred until a durable part/complete dispatch and must never be a
      // prerequisite for the virtual initiation response.
      if (input.actualBytesDelta !== 0 || input.actualObjectDelta !== 0) fail('shared_volume_gateway_invalid_multipart_create', 'virtual multipart create cannot change live usage', 413);
      // The create operation has completed locally, but it retains the
      // destination target until CompleteMultipartUpload or a provider-proven
      // abort.  Do not let another write leap over a live virtual upload.
      await tx.execute(sql`UPDATE shared_volume_rw_targets SET state = 'reserved', updated_at = NOW() WHERE volume_id = ${op.volume_id} AND operation_id = ${op.id}`);
    }
    if (op.kind === 'multipart_complete') {
      if (!input.virtualUploadId || input.actualBytesDelta !== 0 || input.actualObjectDelta !== 0) fail('shared_volume_gateway_invalid_multipart_complete', 'multipart completion must identify its virtual upload and leave final accounting to the control plane', 413);
      const upload = await tx.execute(sql`
        SELECT upload_key, old_size_bytes, old_object_exists, state FROM shared_volume_rw_multipart_uploads
         WHERE capability_id = (SELECT capability_id FROM shared_volume_rw_operations WHERE id = ${op.id})
           AND upload_key = ${input.virtualUploadId} FOR UPDATE
      `) as unknown as Array<{ upload_key: string; old_size_bytes: number; old_object_exists: boolean; state: string }>;
      if (!upload[0] || !['open', 'creating', 'completing'].includes(upload[0].state)) fail('shared_volume_gateway_unknown_multipart_upload', 'multipart upload is absent or cannot be completed');
      internalUploadKey = upload[0].upload_key;
      const parts = await tx.execute(sql`
        SELECT COALESCE(SUM(size_bytes), 0)::bigint AS bytes, count(*)::int AS count
          FROM shared_volume_rw_multipart_parts
         WHERE capability_id = (SELECT capability_id FROM shared_volume_rw_operations WHERE id = ${op.id})
           AND upload_key = ${internalUploadKey} AND is_current AND state = 'complete'
      `) as unknown as Array<{ bytes: number; count: number }>;
      if (Number(parts[0]?.count ?? 0) === 0) fail('shared_volume_gateway_invalid_multipart_complete', 'multipart completion has no confirmed current parts', 413);
      actualBytesDelta = Number(parts[0]?.bytes ?? 0) - Number(upload[0].old_size_bytes);
      actualObjectDelta = upload[0].old_object_exists ? 0 : 1;
      await tx.execute(sql`UPDATE shared_volume_rw_multipart_uploads SET state = 'completing', updated_at = NOW() WHERE capability_id = ${op.capability_id} AND upload_key = ${internalUploadKey}`);
    }
    if (op.kind === 'multipart_upload_part' && (actualBytesDelta !== 0 || actualObjectDelta !== 0)) {
      fail('shared_volume_gateway_invalid_multipart_commit', 'multipart part commit must not change live volume usage', 413);
    }
    if (op.kind === 'multipart_abort' && (input.actualBytesDelta !== 0 || input.actualObjectDelta !== 0 || !input.virtualUploadId)) {
      fail('shared_volume_gateway_invalid_multipart_abort', 'multipart abort must identify its upload and cannot change live usage', 413);
    }
    const reserved = op.reservation_id ? await tx.execute(sql`SELECT bytes, object_count FROM shared_volume_quota_reservations WHERE id = ${op.reservation_id} FOR UPDATE`) as unknown as Array<{ bytes: number; object_count: number }> : [];
    const multipartReserved = op.kind === 'multipart_complete' && input.virtualUploadId ? await tx.execute(sql`
      SELECT COALESCE(SUM(r.bytes), 0)::bigint AS bytes
        FROM shared_volume_rw_multipart_parts p
        JOIN shared_volume_quota_reservations r ON r.id = p.reservation_id
       WHERE p.capability_id = ${op.capability_id}
         AND p.upload_key = ${internalUploadKey!} AND p.is_current
         AND r.state IN ('active', 'ambiguous')
    `) as unknown as Array<{ bytes: number }> : [];
    const multipartObjectReserved = op.kind === 'multipart_complete' && input.virtualUploadId ? await tx.execute(sql`
      SELECT COALESCE(r.object_count, 0)::int AS objects
        FROM shared_volume_rw_multipart_uploads u
        JOIN shared_volume_rw_operations create_op ON create_op.id = u.create_operation_id
        LEFT JOIN shared_volume_quota_reservations r ON r.id = create_op.reservation_id
       WHERE u.capability_id = ${op.capability_id} AND u.upload_key = ${internalUploadKey!}
         AND r.state IN ('active', 'ambiguous')
       FOR UPDATE OF r
    `) as unknown as Array<{ objects: number }> : [];
    const admittedBytes = Number(reserved[0]?.bytes ?? 0) + Number(multipartReserved[0]?.bytes ?? 0);
    if (actualBytesDelta > 0 && actualBytesDelta > admittedBytes) {
      fail('shared_volume_gateway_commit_exceeds_reservation', 'provider result exceeds the pre-mutation reservation', 503);
    }
    const admittedObjects = Number(reserved[0]?.object_count ?? 0) + Number(multipartObjectReserved[0]?.objects ?? 0);
    if (actualObjectDelta > 0 && actualObjectDelta > admittedObjects) {
      fail('shared_volume_gateway_commit_exceeds_reservation', 'provider result exceeds the pre-mutation object reservation', 503);
    }
    // Provider success is the only caller of this path.  Apply deltas and drop
    // the durable admission atomically; a lost response makes the host retry
    // this exact idempotency key rather than creating a second accounting row.
    await tx.execute(sql`
      UPDATE volumes
         SET usage_bytes = GREATEST(0, usage_bytes + ${actualBytesDelta}),
             object_count = GREATEST(0, object_count + ${actualObjectDelta}),
             usage_updated_at = NOW()
       WHERE id = ${op.volume_id}
    `);
    if (op.reservation_id && op.kind !== 'multipart_upload_part' && op.kind !== 'multipart_create') await tx.execute(sql`UPDATE shared_volume_quota_reservations SET state = 'committed' WHERE id = ${op.reservation_id}`);
    if (op.kind === 'multipart_upload_part') {
      const candidate = await tx.execute(sql`
      SELECT capability_id, upload_key, part_number, attempt, reservation_id, size_bytes
          FROM shared_volume_rw_multipart_parts WHERE operation_id = ${op.id} FOR UPDATE
      `) as unknown as Array<{ capability_id: string; upload_key: string; part_number: number; attempt: number; reservation_id: string | null; size_bytes: number }>;
      if (!candidate[0]) fail('shared_volume_gateway_unknown_multipart_part', 'multipart part candidate is missing');
      // The prior current part stays reserved until this provider-confirmed
      // replacement.  Now atomically demote it, release its reservation, and
      // promote this candidate; replacement retries cannot double-count.
      const old = await tx.execute(sql`
        SELECT reservation_id FROM shared_volume_rw_multipart_parts
         WHERE capability_id = ${candidate[0].capability_id} AND upload_key = ${candidate[0].upload_key}
           AND part_number = ${candidate[0].part_number} AND is_current
         FOR UPDATE
      `) as unknown as Array<{ reservation_id: string | null }>;
      // The candidate initially held only positive growth above the old part.
      // Once the provider confirms replacement, promote it to the full current
      // part reservation in the same transaction that releases the old one:
      // net accounting changes by exactly new-old, never double-counts.
      if (candidate[0].reservation_id) await tx.execute(sql`
        UPDATE shared_volume_quota_reservations
           SET bytes = ${candidate[0].size_bytes}, volume_bytes = ${candidate[0].size_bytes}
         WHERE id = ${candidate[0].reservation_id}
      `);
      if (old[0]?.reservation_id) await tx.execute(sql`UPDATE shared_volume_quota_reservations SET state = 'released' WHERE id = ${old[0].reservation_id}`);
      await tx.execute(sql`
        UPDATE shared_volume_rw_multipart_parts SET is_current = false, state = 'released', updated_at = NOW()
         WHERE capability_id = ${candidate[0].capability_id} AND upload_key = ${candidate[0].upload_key}
           AND part_number = ${candidate[0].part_number} AND is_current
      `);
      await tx.execute(sql`UPDATE shared_volume_rw_multipart_parts SET is_current = true, state = 'complete', updated_at = NOW() WHERE operation_id = ${op.id}`);
    }
    if (op.kind === 'multipart_create') {
      await tx.execute(sql`UPDATE shared_volume_rw_multipart_uploads SET state = 'open', updated_at = NOW() WHERE create_operation_id = ${op.id}`);
    }
    if (op.kind === 'multipart_abort' && input.virtualUploadId) {
      // A provider-confirmed abort proves every uploaded part is no longer
      // materializable. Release both current and superseded part reservations
      // atomically; retaining either would permanently consume quota after the
      // object store has discarded the upload.
      const upload = await tx.execute(sql`
        SELECT upload_key FROM shared_volume_rw_multipart_uploads
         WHERE capability_id = ${op.capability_id} AND upload_key = ${input.virtualUploadId}
           AND state IN ('creating', 'open', 'completing', 'aborting')
         FOR UPDATE
      `) as unknown as Array<{ upload_key: string }>;
      if (!upload[0]) fail('shared_volume_gateway_unknown_multipart_upload', 'multipart upload is absent, complete, or stale');
      await tx.execute(sql`
        UPDATE shared_volume_quota_reservations SET state = 'released'
         WHERE id IN (
           SELECT reservation_id FROM shared_volume_rw_multipart_parts
            WHERE capability_id = ${op.capability_id} AND upload_key = ${upload[0].upload_key}
              AND reservation_id IS NOT NULL
         ) AND state IN ('active', 'ambiguous')
      `);
      await tx.execute(sql`
        UPDATE shared_volume_rw_operations SET state = 'released', resolved_at = NOW(), updated_at = NOW()
         WHERE id IN (
           SELECT operation_id FROM shared_volume_rw_multipart_parts
            WHERE capability_id = ${op.capability_id} AND upload_key = ${upload[0].upload_key}
         ) AND state IN ('reserved', 'provider_inflight', 'ambiguous')
      `);
      await tx.execute(sql`
        UPDATE shared_volume_rw_multipart_parts
           SET is_current = false, state = 'released', updated_at = NOW()
         WHERE capability_id = ${op.capability_id} AND upload_key = ${upload[0].upload_key}
      `);
      await tx.execute(sql`
        UPDATE shared_volume_quota_reservations SET state = 'released'
         WHERE id = (SELECT reservation_id FROM shared_volume_rw_operations WHERE id = ${op.id})
           AND state IN ('active', 'ambiguous')
      `);
      // Virtual create reserves the prospective object slot until a terminal
      // provider result. A confirmed abort must release that create-held slot
      // as well as every part and abort-operation reservation.
      await tx.execute(sql`
        UPDATE shared_volume_quota_reservations SET state = 'released'
         WHERE id = (
           SELECT create_op.reservation_id
             FROM shared_volume_rw_multipart_uploads u
             JOIN shared_volume_rw_operations create_op ON create_op.id = u.create_operation_id
            WHERE u.capability_id = ${op.capability_id} AND u.upload_key = ${upload[0].upload_key}
         ) AND state IN ('active', 'ambiguous')
      `);
      await tx.execute(sql`
        UPDATE shared_volume_rw_multipart_uploads SET state = 'aborted', updated_at = NOW()
         WHERE capability_id = ${op.capability_id} AND upload_key = ${upload[0].upload_key}
      `);
      await tx.execute(sql`
        UPDATE shared_volume_rw_targets SET state = 'released', updated_at = NOW()
         WHERE volume_id = ${op.volume_id} AND operation_id = (
           SELECT create_operation_id FROM shared_volume_rw_multipart_uploads
            WHERE capability_id = ${op.capability_id} AND upload_key = ${upload[0].upload_key}
         )
      `);
    }
    if (op.kind === 'multipart_complete' && input.virtualUploadId) {
      // Completion moves all current part reservations into live-volume usage
      // (the caller supplies the provider-confirmed final logical delta).
      await tx.execute(sql`
        UPDATE shared_volume_quota_reservations r SET state = 'committed'
         WHERE r.id IN (
           SELECT reservation_id FROM shared_volume_rw_multipart_parts
            WHERE capability_id = ${op.capability_id}
              AND upload_key = ${internalUploadKey!} AND is_current AND reservation_id IS NOT NULL
         )
      `);
      // The create reservation held the prospective object slot from Create
      // through Complete. It becomes live only now; a failed/aborted upload
      // releases it instead of consuming a phantom object quota slot.
      await tx.execute(sql`
        UPDATE shared_volume_quota_reservations SET state = 'committed'
         WHERE id = (
           SELECT create_op.reservation_id
             FROM shared_volume_rw_multipart_uploads u
             JOIN shared_volume_rw_operations create_op ON create_op.id = u.create_operation_id
            WHERE u.capability_id = ${op.capability_id} AND u.upload_key = ${internalUploadKey!}
         ) AND state IN ('active', 'ambiguous')
      `);
      await tx.execute(sql`UPDATE shared_volume_rw_multipart_uploads SET state = 'complete', updated_at = NOW() WHERE capability_id = ${op.capability_id} AND upload_key = ${internalUploadKey!}`);
      await tx.execute(sql`
        UPDATE shared_volume_rw_targets SET state = 'committed', updated_at = NOW()
         WHERE volume_id = ${op.volume_id} AND operation_id = (
           SELECT create_operation_id FROM shared_volume_rw_multipart_uploads
            WHERE capability_id = ${op.capability_id} AND upload_key = ${internalUploadKey!}
         )
      `);
    }
    await tx.execute(sql`
      UPDATE shared_volume_rw_operations SET state = 'committed', actual_bytes_delta = ${actualBytesDelta}, actual_object_delta = ${actualObjectDelta}, provider_request_id = ${input.providerRequestId ?? null}, resolved_at = NOW(), updated_at = NOW()
       WHERE id = ${op.id}
    `);
    // Direct operations own their target themselves. Multipart create retains
    // it, and complete/abort resolve the create-owned target above.
    if (['put', 'copy', 'delete'].includes(op.kind)) {
      await tx.execute(sql`UPDATE shared_volume_rw_targets SET state = 'committed', updated_at = NOW() WHERE volume_id = ${op.volume_id} AND operation_id = ${op.id}`);
    }
    gatewayMetrics.commits++;
    return { operationId: op.id, state: 'committed', actualBytesDelta, actualObjectDelta };
  });
}

/** Abort only an operation that the host positively knows never reached S3.
 * `ambiguous=true` is intentionally a one-way state that keeps the reservation. */
export async function abortSharedVolumeGatewayMutation(input: GatewayIdentity & { spoolId: string; hostRequestId: string; operationId: string; reservationId?: string | null; ambiguous?: boolean; providerNotApplied?: boolean }): Promise<{ operationId: string; state: string; reservationHeld: boolean }> {
  validOpaque(input.spoolId, 'spool id'); validOpaque(input.hostRequestId, 'host request id'); validOpaque(input.operationId, 'operation id');
  return db.transaction(async (tx) => {
    const cap = await lockBoundCapability(tx, input, ['open', 'closing'], { lifecycleCleanup: true });
    const operationKey = input.spoolId;
    const rows = await tx.execute(sql`
      SELECT id, reservation_id, state, kind, upload_key FROM shared_volume_rw_operations
       WHERE id = ${input.operationId} AND capability_id = ${cap.capability_id}
         AND attachment_id = ${input.attachmentId} AND generation = ${cap.generation}
         AND operation_key = ${operationKey} FOR UPDATE
    `) as unknown as Array<{ id: string; reservation_id: string | null; state: string; kind: GatewayMutationKind; upload_key: string | null }>;
    const op = rows[0]; if (!op) fail('shared_volume_gateway_unknown_operation', 'unknown gateway operation');
    if (input.reservationId !== undefined && input.reservationId !== op.reservation_id) fail('shared_volume_gateway_reservation_mismatch', 'reservation does not belong to operation');
    if (op.state === 'committed') return { operationId: op.id, state: op.state, reservationHeld: false };
    // A provider-inflight operation is ambiguous unless the proxy has direct
    // evidence that no mutation was applied (for example a pre-send failure).
    const ambiguous = input.ambiguous || op.state === 'ambiguous' || (op.state === 'provider_inflight' && !input.providerNotApplied);
    if (op.reservation_id) await tx.execute(sql`UPDATE shared_volume_quota_reservations SET state = ${ambiguous ? 'ambiguous' : 'released'} WHERE id = ${op.reservation_id}`);
    await tx.execute(sql`UPDATE shared_volume_rw_operations SET state = ${ambiguous ? 'ambiguous' : 'released'}, resolved_at = ${ambiguous ? null : sql`NOW()`}, updated_at = NOW() WHERE id = ${op.id}`);
    await tx.execute(sql`UPDATE shared_volume_rw_targets SET state = ${ambiguous ? 'ambiguous' : 'released'}, updated_at = NOW() WHERE operation_id = ${op.id}`);
    if ((op.kind === 'multipart_complete' || op.kind === 'multipart_abort') && op.upload_key) {
      // Complete/abort do not own a target row themselves.  If their provider
      // outcome is unknown, keep the create-owned destination fenced; if a
      // pre-send failure is known, leave the upload open for a retry.
      const upload = await tx.execute(sql`
        SELECT create_operation_id FROM shared_volume_rw_multipart_uploads
         WHERE capability_id = ${cap.capability_id} AND upload_key = ${op.upload_key}
         FOR UPDATE
      `) as unknown as Array<{ create_operation_id: string }>;
      if (upload[0] && ambiguous) await tx.execute(sql`
        UPDATE shared_volume_rw_targets SET state = 'ambiguous', updated_at = NOW()
         WHERE operation_id = ${upload[0].create_operation_id}
      `);
    }
    gatewayMetrics.aborts++;
    if (ambiguous) gatewayMetrics.ambiguous++;
    return { operationId: op.id, state: ambiguous ? 'ambiguous' : 'released', reservationHeld: ambiguous };
  });
}

export async function recoverSharedVolumeGatewayMutation(input: GatewayIdentity & { spoolId?: string }): Promise<Array<{ operationId: string; spoolId: string; state: string; reservationId: string | null; reservedBytes: number }>> {
  return db.transaction(async (tx) => {
    const cap = await lockBoundCapability(tx, input, ['opening', 'open', 'closing'], { lifecycleCleanup: true });
    const rows = await tx.execute(sql`
      SELECT id, operation_key, state, reservation_id, requested_bytes
        FROM shared_volume_rw_operations
       WHERE capability_id = ${cap.capability_id}
         AND state IN ('reserved', 'provider_inflight', 'ambiguous')
         ${input.spoolId ? sql`AND operation_key = ${input.spoolId}` : sql``}
       ORDER BY created_at ASC
       LIMIT 256
    `) as unknown as Array<{ id: string; operation_key: string; state: string; reservation_id: string | null; requested_bytes: number }>;
    return rows.map((row) => ({ operationId: row.id, spoolId: row.operation_key, state: row.state, reservationId: row.reservation_id, reservedBytes: Number(row.requested_bytes) }));
  });
}

export async function closeSharedVolumeWriteGateway(input: GatewayIdentity): Promise<{ closed: boolean; outstanding: number }> {
  return db.transaction(async (tx) => {
    // A host can lose the HTTP response after this transaction commits.  Keep
    // the exact attachment/session/generation fence while accepting that
    // replay: a second close must converge to the already-closed capability,
    // never manufacture a new writer or leave an otherwise-dead backend
    // attached merely because its first acknowledgement was lost.
    const cap = await lockBoundCapability(tx, input, ['opening', 'open', 'closing', 'closed'], { lifecycleCleanup: true });
    if (cap.capability_state === 'closed') return { closed: true, outstanding: 0 };
    const outstandingRows = await tx.execute(sql`
      SELECT count(*)::int AS count FROM shared_volume_rw_operations
       WHERE capability_id = ${cap.capability_id} AND state IN ('reserved', 'provider_inflight', 'ambiguous')
    `) as unknown as Array<{ count: number }>;
    const outstanding = Number(outstandingRows[0]?.count ?? 0);
    // Closing prevents new reservations.  Ambiguous work remains durable and
    // recoverable after a host restart; it is never silently "cleaned up".
    if (outstanding > 0) {
      await tx.execute(sql`UPDATE shared_volume_rw_capabilities SET state = 'closing', updated_at = NOW() WHERE id = ${cap.capability_id}`);
      return { closed: false, outstanding };
    }
    await tx.execute(sql`UPDATE shared_volume_rw_capabilities SET state = 'closed', closed_at = NOW(), updated_at = NOW() WHERE id = ${cap.capability_id}`);
    return { closed: true, outstanding };
  });
}
