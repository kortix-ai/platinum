// Durable Shared Volume attachment handoff.
//
// Attachment rows are the control-plane authority.  Lifecycle completion is
// merely a fast path: if it is lost, this bounded dispatcher notices a pending
// row on a live running sandbox and delivers the same stable attachment id.
// Keeping this outside the HTTP route modules also lets host-loss recovery and
// migration move an attachment without minting a second mount-path lease.

import { db } from './db/client';
import { hostCommands, hosts, sandboxes, volumeAttachments, volumes } from './db/schema';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { enqueueHostCommand } from './hostCommandPolicy';
import { wakeHost } from './commandWake';
import { sharedVolumeEnabledOrgIds, sharedVolumeLimits } from './config';
import {
  configuredSharedVolumeFingerprint,
  hostSupportsSharedVolumeConfig,
  hostSupportsSharedVolumeWriteGateway,
  sharedVolumeWriteGatewayFingerprint,
  SHARED_VOLUME_HOST_WIRE_VERSION,
  SHARED_VOLUME_WRITE_GATEWAY_WIRE_VERSION,
} from './sharedVolumeHostCapability';

export const SHARED_ATTACHMENT_DISPATCH_LIMIT = 64;
export const SHARED_ATTACHMENT_REPLAY_REPAIR_LIMIT = 64;
export const SHARED_ATTACHMENT_REPLAY_ERROR = 'sandbox start failed; attachment retained for replay';

type PendingAttachment = {
  id: string;
  volume_id: string;
  sandbox_id: string;
  host_id: string;
  mount_path: string;
  subpath: string;
  mode: 'rw' | 'ro';
  org_id: string;
  gateway_fingerprint: string | null;
};

/**
 * Turn the Shared attachments that belonged to a lifecycle command's previous
 * VM graph back into durable replay work.
 *
 * Both host predicates are load-bearing.  A late completion from a source host
 * must not rearm an attachment after the sandbox and its stable attachment id
 * have moved to a replacement host.  createdBefore is the lifecycle command's
 * admission time, which excludes a hot attachment created after that command
 * began but before its completion callback finished.
 */
export async function rearmAttachedSharedVolumeAttachments(
  tx: any,
  options: {
    sandboxId: string;
    hostId: string;
    createdBefore: Date;
    error: string | null;
  },
): Promise<string[]> {
  const createdBefore = options.createdBefore.toISOString();
  const rows = await tx.execute(sql`
    UPDATE ${volumeAttachments} a
       SET state = 'pending',
           attached_at = NULL,
           operation_command_id = NULL,
           error = ${options.error},
           updated_at = NOW()
      FROM ${volumes} v, ${sandboxes} s
     WHERE a.volume_id = v.id
       AND a.sandbox_id = s.id
       AND a.sandbox_id = ${options.sandboxId}
       AND a.host_id = ${options.hostId}
       AND s.host_id = ${options.hostId}
       AND a.created_at <= ${createdBefore}::timestamptz
       AND a.state = 'attached'
       AND a.detached_at IS NULL
       AND s.deleted_at IS NULL
       AND v.driver = 'object_fuse'
       AND v.deleted_at IS NULL
    RETURNING a.id
  `) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

/** Repair the exact phantom shape emitted before failed-start replay changed
 * `attached` back to `pending`. The optional sandbox filter exists for scoped
 * reconciliation/tests; the fleet pass intentionally omits it. */
export async function repairLegacySharedVolumeReplayAttachments(
  client: any,
  options: { sandboxId?: string; limit?: number } = {},
): Promise<string[]> {
  const limit = Math.max(1, Math.min(
    options.limit ?? SHARED_ATTACHMENT_REPLAY_REPAIR_LIMIT,
    SHARED_ATTACHMENT_REPLAY_REPAIR_LIMIT,
  ));
  const rows = await client.execute(sql`
    WITH repair AS (
      SELECT a.id
        FROM ${volumeAttachments} a
        JOIN ${volumes} v ON v.id = a.volume_id
        JOIN ${sandboxes} s ON s.id = a.sandbox_id
       WHERE a.state = 'attached'
         AND a.error = ${SHARED_ATTACHMENT_REPLAY_ERROR}
         AND a.detached_at IS NULL
         AND a.host_id IS NOT NULL
         AND a.host_id = s.host_id
         AND s.deleted_at IS NULL
         AND v.driver = 'object_fuse'
         AND v.deleted_at IS NULL
         AND (${options.sandboxId ?? null}::text IS NULL OR a.sandbox_id = ${options.sandboxId ?? null})
       ORDER BY a.updated_at ASC, a.id ASC
       LIMIT ${limit}
       FOR UPDATE OF a SKIP LOCKED
    )
    UPDATE ${volumeAttachments} a
       SET state = 'pending',
           attached_at = NULL,
           operation_command_id = NULL,
           updated_at = NOW()
      FROM repair
     WHERE a.id = repair.id
    RETURNING a.id
  `) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

/**
 * Enqueue at most one unfinished attach command for each pending attachment.
 * A command is scoped to the attachment's *current* host: after relocation a
 * late command on the source must never suppress delivery to the target.
 */
export async function dispatchPendingSharedVolumeAttachments(options: {
  hostId?: string;
  sandboxId?: string;
  limit?: number;
} = {}): Promise<number> {
  const limit = Math.max(1, Math.min(options.limit ?? SHARED_ATTACHMENT_DISPATCH_LIMIT, SHARED_ATTACHMENT_DISPATCH_LIMIT));
  const enabledOrgIds = sharedVolumeEnabledOrgIds();
  if (!enabledOrgIds.length) return 0;
  const namespaceFingerprint = configuredSharedVolumeFingerprint();
  if (!namespaceFingerprint) return 0;
  const writeGatewayFingerprint = sharedVolumeWriteGatewayFingerprint(namespaceFingerprint);
  const wake = new Set<string>();
  const queued = await db.transaction(async (tx) => {
    const rows = await tx.execute(sql`
      SELECT a.id, a.volume_id, a.sandbox_id, a.host_id, a.mount_path, a.subpath,
             a.mode, v.org_id,
             h.shared_volume_write_gateway_fingerprint AS gateway_fingerprint
        FROM ${volumeAttachments} a
        JOIN ${volumes} v ON v.id = a.volume_id
        JOIN ${sandboxes} s ON s.id = a.sandbox_id
        JOIN hosts h ON h.id = a.host_id
       WHERE a.state = 'pending'
         AND a.detached_at IS NULL
         AND a.host_id IS NOT NULL
         AND v.driver = 'object_fuse'
         AND v.deleted_at IS NULL
         AND s.host_id = a.host_id
         AND s.state = 'running'
         AND s.deleted_at IS NULL
         AND h.state = 'ready'
         AND h.last_heartbeat > NOW() - INTERVAL '60 seconds'
         AND h.shared_volume_v >= ${SHARED_VOLUME_HOST_WIRE_VERSION}
         AND h.shared_volume_config_fingerprint = ${namespaceFingerprint}
         AND (a.mode <> 'rw' OR (
           h.shared_volume_write_gateway_v = ${SHARED_VOLUME_WRITE_GATEWAY_WIRE_VERSION}
           AND h.shared_volume_write_gateway_fingerprint = ${writeGatewayFingerprint}
         ))
         AND v.storage_config_fingerprint = ${namespaceFingerprint}
         AND v.org_id IN (${sql.join(enabledOrgIds.map((orgId) => sql`${orgId}`), sql`, `)})
         AND (${options.hostId ?? null}::text IS NULL OR a.host_id = ${options.hostId ?? null})
         AND (${options.sandboxId ?? null}::text IS NULL OR a.sandbox_id = ${options.sandboxId ?? null})
       ORDER BY a.created_at ASC
       LIMIT ${limit}
       FOR UPDATE OF a SKIP LOCKED
    `) as PendingAttachment[];
    let count = 0;
    for (const row of rows) {
      if (row.mode === 'rw' && !sharedVolumeLimits(row.org_id).allowRwMount) {
        // Cancel every not-yet-terminal attach while the attachment row is
        // locked by the dispatcher transaction.  The host poll also claims
        // commands with FOR UPDATE, so a still-pending (or picked but not yet
        // committed) command cannot become claimable after detached_at is
        // published.
        const unfinished = await tx.execute(sql`
          SELECT id, status
            FROM ${hostCommands}
           WHERE op = 'volume.shared_attach'
             AND host_id = ${row.host_id}
             AND payload->>'attachmentId' = ${row.id}
             AND finished_at IS NULL
           FOR UPDATE
        `) as Array<{ id: string; status: string }>;
        const commandIds = unfinished.map((command) => command.id);
        if (commandIds.length) {
          await tx.update(hostCommands).set({
            status: 'cancelled',
            finishedAt: new Date(),
            errorMessage: 'read-write Shared Volume mounts are disabled',
          }).where(and(inArray(hostCommands.id, commandIds), isNull(hostCommands.finishedAt)));
        }

        // An in_progress command may already be running on the host even when
        // its completion has not reached the control plane.  Queue an
        // idempotent detach in the same transaction as cancellation and row
        // closure.  The host's attachment-generation lock serializes it with
        // an attach already executing; if the attach never ran, detach is a
        // harmless no-op.
        let cleanupCommandId: string | null = null;
        if (unfinished.some((command) => command.status === 'in_progress')) {
          cleanupCommandId = await enqueueHostCommand({
            hostId: row.host_id,
            sandboxId: row.sandbox_id,
            op: 'volume.shared_detach',
            payload: {
              attachmentId: row.id,
              sandboxId: row.sandbox_id,
              mountPath: row.mount_path,
            },
          }, tx);
          wake.add(row.host_id);
        }
        await tx.update(volumeAttachments).set({
          state: 'failed',
          error: 'read-write Shared Volume mounts are disabled',
          detachedAt: new Date(),
          operationCommandId: cleanupCommandId,
          updatedAt: new Date(),
        }).where(and(eq(volumeAttachments.id, row.id), eq(volumeAttachments.state, 'pending'), isNull(volumeAttachments.detachedAt)));
        continue;
      }
      const existing = await tx.execute(sql`
        SELECT id FROM ${hostCommands}
         WHERE op = 'volume.shared_attach'
           AND host_id = ${row.host_id}
           AND payload->>'attachmentId' = ${row.id}
           AND finished_at IS NULL
         LIMIT 1
      `) as Array<{ id: string }>;
      if (existing.length) continue;
      const commandId = await enqueueHostCommand({
        hostId: row.host_id,
        sandboxId: row.sandbox_id,
        op: 'volume.shared_attach',
        payload: {
          attachmentId: row.id,
          volumeId: row.volume_id,
          organizationId: row.org_id,
          sandboxId: row.sandbox_id,
          mountPath: row.mount_path,
          subpath: row.subpath,
          mode: row.mode,
          namespaceFingerprint,
          ...(row.mode === 'rw' ? { rwGateway: { capabilityFingerprint: row.gateway_fingerprint } } : {}),
        },
      }, tx);
      await tx.update(volumeAttachments).set({ operationCommandId: commandId, updatedAt: new Date() })
        .where(and(eq(volumeAttachments.id, row.id), eq(volumeAttachments.state, 'pending'), isNull(volumeAttachments.detachedAt)));
      wake.add(row.host_id);
      count++;
    }
    return count;
  });
  for (const hostId of wake) wakeHost(hostId);
  return queued;
}

/**
 * Move the desired Shared mounts with a sandbox host move while retaining
 * their stable identities. Call inside the same transaction that changes the
 * sandbox host_id. The target receives a fresh attach; any late source command
 * cannot transition this target-owned row (the reconciler matches host_id).
 */
export async function moveSharedVolumeAttachmentsToHost(
  tx: any,
  sandboxId: string,
  targetHostId: string,
): Promise<string[]> {
  const rows = await tx.execute(sql`
    SELECT a.id, a.state, a.mode, v.snapshotting_at, v.storage_config_fingerprint
      FROM ${volumeAttachments} a
      JOIN ${volumes} v ON v.id = a.volume_id
     WHERE a.sandbox_id = ${sandboxId}
       AND a.detached_at IS NULL
       AND v.driver = 'object_fuse'
       AND v.deleted_at IS NULL
     FOR UPDATE OF a
  `) as Array<{ id: string; state: string; mode: 'ro' | 'rw'; snapshotting_at: Date | null; storage_config_fingerprint: string | null }>;
  if (!rows.length) return [];
  if (rows.some((row) => row.snapshotting_at !== null)) {
    throw new Error('cannot move sandbox while a Shared Volume snapshot operation is in progress');
  }
  const namespaceFingerprint = configuredSharedVolumeFingerprint();
  if (!namespaceFingerprint || rows.some((row) => row.storage_config_fingerprint !== namespaceFingerprint)) {
    throw new Error('cannot move sandbox: Shared Volume storage namespace does not match current control-plane configuration');
  }
  const [targetHost] = await tx.select({
    sharedVolumeV: hosts.sharedVolumeV,
    sharedVolumeConfigFingerprint: hosts.sharedVolumeConfigFingerprint,
    sharedVolumeWriteGatewayV: hosts.sharedVolumeWriteGatewayV,
    sharedVolumeWriteGatewayFingerprint: hosts.sharedVolumeWriteGatewayFingerprint,
  }).from(hosts).where(eq(hosts.id, targetHostId)).limit(1);
  if (!hostSupportsSharedVolumeConfig(targetHost, namespaceFingerprint)) {
    throw new Error('cannot move sandbox: target host is not configured for this Shared Volume namespace');
  }
  if (rows.some((row) => row.mode === 'rw') && !hostSupportsSharedVolumeWriteGateway(targetHost, namespaceFingerprint)) {
    throw new Error('cannot move sandbox: target host does not advertise the exact Shared Volume write gateway capability');
  }
  const transitioning = rows.find((row) => row.state !== 'pending' && row.state !== 'attached');
  if (transitioning) {
    throw new Error(`cannot move sandbox while Shared Volume attachment ${transitioning.id} is ${transitioning.state}`);
  }
  const ids = rows.map((row) => row.id);
  await tx.update(volumeAttachments).set({
    hostId: targetHostId,
    state: 'pending',
    attachedAt: null,
    error: null,
    operationCommandId: null,
    updatedAt: new Date(),
  }).where(and(inArray(volumeAttachments.id, ids), isNull(volumeAttachments.detachedAt)));
  return ids;
}

/**
 * Historical name retained for callers. The manifest is the complete
 * guest-visible shared attachment set, partitioned by immutable driver; it is
 * deliberately not an object-FUSE-only projection.
 */
export async function sharedVolumeAttachmentManifest(tx: any, sandboxId: string) {
  const rows = await tx.execute(sql`
    SELECT a.volume_id, a.mount_path, a.subpath, a.mode, v.driver
      FROM ${volumeAttachments} a
      JOIN ${volumes} v ON v.id = a.volume_id
     WHERE a.sandbox_id = ${sandboxId}
       AND a.detached_at IS NULL
       AND v.driver IN ('object_fuse', 'juicefs')
       AND v.deleted_at IS NULL
     ORDER BY a.mount_path ASC, a.volume_id ASC
     FOR UPDATE OF a
  `) as Array<{ volume_id: string; mount_path: string; subpath: string; mode: 'rw' | 'ro'; driver: 'object_fuse' | 'juicefs' }>;
  return rows.map((row) => ({
    volumeId: row.volume_id,
    type: 'shared' as const,
    driver: row.driver,
    mountPath: row.mount_path,
    subpath: row.subpath,
    mode: row.mode,
  }));
}
