// Volume API — persistent volumes attached to sandboxes.
// v1: local NVMe sparse file per volume, single-attach.
// Survives sandbox stop/start because the file lives at /var/platinum/data/volumes/<id>.ext4
// and is referenced by the sandbox's host_commands payload at create time.

import { Hono } from 'hono';
import { z } from 'zod';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { volumes, volumeAttachments, volumeSnapshots, volumeWriteLeases, hostCommands, hosts, sandboxes } from '../db/schema';
import { audit as writeAudit } from '../audit';
import { eq, and, sql as sqlExpr, desc, inArray, isNull, getTableColumns } from 'drizzle-orm';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { orgScope, waitForCommand } from './_helpers';
import type { AuthCtx } from '../auth';
import { openSharedVolumeStorage, SharedVolumeDirectoryTooLargeError, SharedVolumeNotFoundError, SharedVolumePathError, SharedVolumeSnapshotTooLargeError, validateRelativePath } from '../sharedVolumeStorage';
import { sharedVolumesEnabled, sharedVolumeLimits, localVolumesEnabled } from '../config';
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
  const candidate = error as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  const code = candidate?.code ?? candidate?.cause?.code;
  const constraint = candidate?.constraint ?? candidate?.cause?.constraint;
  return code === '23505' && constraint === 'volumes_org_live_name_ci_uq';
}

export function resolveVolumeCreateName(id: string, type: 'local' | 'shared', name?: string): string {
  if (name) return name;
  if (type === 'shared') throw new Error('name_required');
  // Stable, collision-free compatibility name for pre-named-volume clients.
  // Rename changes only this row; backing keys and Local paths continue to use
  // the immutable volume id.
  return `local-${id}`;
}

const CreateBody = z.object({
  // Optional only for the legacy Local Volume writer. New callers should
  // always provide a name; Shared Volume creation rejects omission.
  name: VolumeName.optional(),
  type: z.enum(['local', 'shared']).default('local'),
  size_gb: z.number().int().min(1).max(8192).default(1),
  mount_path: z.string().default('/mnt/data'),
  // Pin the volume to a specific host. Two ways: pass a sandbox_id (we look
  // up its host) or a host_id directly. Both optional — omit for scheduler
  // pick. Pinning to a sandbox is the common case: the volume only matters
  // if it can attach somewhere, and v1 volumes are host-local.
  sandbox_id: z.string().optional(),
  host_id:    z.string().optional(),
});

export const volumesRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  .post('/', async (c) => {
    const auth = c.get('auth');
    const body = CreateBody.parse(await c.req.json());
    const id = `vol_${ulid()}`;
    let name: string;
    try { name = resolveVolumeCreateName(id, body.type, body.name); }
    catch { return c.json({ error: 'name is required for Shared Volumes', code: 'name_required' }, 400); }
    if (!body.name) {
      c.header('Deprecation', 'true');
      c.header('Warning', '299 - "Local Volume creation without name is deprecated; provide name explicitly"');
    }

    if (body.type === 'shared') {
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
      return c.json({ id, name, type: 'shared', size_gb: body.size_gb, state: 'available' }, 201);
    }

    try { validateGuestMountPath(body.mount_path); }
    catch (error) { return sharedFileError(c, error); }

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
              name, type: 'local', sizeGb: body.size_gb, mountPath: body.mount_path,
              state: 'pending',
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
            if (await sandboxVolumeMountPathCollision(tx, sandboxRow.id, body.mount_path)) {
              throw new Error('volume_mount_path_collision');
            }
            // The same ceiling the explicit /attach route takes. Without it,
            // create-with-sandbox_id was a way to mount past the per-sandbox
            // limit simply by creating volumes attached rather than attaching
            // them afterwards.
            await assertLocalMountedLimitInTransaction(tx, { orgId: auth.orgId, sandboxId: sandboxRow.id });
            await tx.update(volumes).set({
              state: 'attaching', attachedTo: body.sandbox_id, mountPath: body.mount_path,
            }).where(and(eq(volumes.id, id), eq(volumes.state, 'available')));
            await tx.insert(volumeAttachments).values({
              id: attachmentId,
              volumeId: id,
              sandboxId: body.sandbox_id!,
              hostId: host.id,
              mountPath: body.mount_path,
              subpath: '',
              mode: 'rw',
              state: 'pending',
            });
            const operationCommandId = await enqueueHostCommand({
              hostId: host.id, sandboxId: body.sandbox_id, op: 'volume.attach',
              payload: { attachmentId, sandboxId: body.sandbox_id, volumeId: id, backingPath, mountPath: body.mount_path },
            }, tx);
            await tx.update(volumeAttachments).set({ operationCommandId, updatedAt: new Date() })
              .where(and(eq(volumeAttachments.id, attachmentId), eq(volumeAttachments.state, 'pending')));
            return operationCommandId;
          });
        } catch (error: any) {
          const collision = error?.code === '23505' || error?.message === 'volume_mount_path_collision';
          const baseResp = { id, name, type: 'local' as const, size_gb: body.size_gb, mount_path: body.mount_path, host_id: host.id, state: 'available' as const };
          // The volume itself was created; only the chained attach was refused.
          // Report the real reason instead of a generic dispatch failure.
          const limited = localVolumeLimitResponse(error);
          if (limited) return c.json({ ...baseResp, auto_attach: { ok: false, error_code: limited.body.code.toUpperCase(), detail: limited.body.error } }, 207);
          return c.json({ ...baseResp, auto_attach: { ok: false, error_code: collision ? 'MOUNT_PATH_COLLISION' : 'ATTACH_DISPATCH_FAILED', detail: collision ? 'mount path is already attached on this sandbox' : 'attach could not be queued; the volume remains available' } }, 207);
        }
        const aCmd = await waitForCommand(attachCmdId, 30_000);
        const baseResp = { id, name, type: 'local' as const, size_gb: body.size_gb, mount_path: body.mount_path, host_id: host.id };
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
        mount_path: body.mount_path, host_id: host.id,
        auto_attach: { ok: false, error_code: 'SANDBOX_NOT_ELIGIBLE',
          detail: sbx ? `sandbox state=${sbx.state} host=${sbx.hostId} (expected running on ${host.id})` : 'sandbox not found' },
      }, 207);
    }
    return c.json({ id, name, type: 'local', size_gb: body.size_gb, state: 'available', mount_path: body.mount_path, host_id: host.id });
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
      activeAttachmentCount: sqlExpr<number>`(
        SELECT count(*)::int FROM ${volumeAttachments} a
         WHERE a.volume_id = ${volumes.id} AND a.detached_at IS NULL
      )`,
    }).from(volumes).where(where).orderBy(desc(volumes.createdAt)).limit(200);
    // A Shared Volume private-beta grant is per owning organization. This is
    // intentionally applied after the org-scoped lookup rather than relying on
    // a request-role bypass: an administrator listing multiple organizations
    // must not discover or operate a beta-off org's Shared Volume surface.
    return c.json(rows
      .filter((row) => row.type !== 'shared' || sharedVolumesEnabled(row.orgId, auth.role === 'admin'))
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
      activeAttachmentCount: sqlExpr<number>`(
        SELECT count(*)::int FROM ${volumeAttachments} a
         WHERE a.volume_id = ${volumes.id} AND a.detached_at IS NULL
      )`,
    }).from(volumes).where(and(
      sqlExpr`LOWER(${volumes.name}) = LOWER(${name})`,
      orgScope(auth, volumes),
      sqlExpr`${volumes.deletedAt} IS NULL`,
    )).limit(1);
    if (!row || (row.type === 'shared' && !sharedVolumesEnabled(row.orgId, auth.role === 'admin'))) {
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
    if (!v || v.deletedAt) return c.json({ error: 'volume not found' }, 404);
    if (v.type === 'shared' && !sharedVolumesEnabled(v.orgId, auth.role === 'admin')) return c.json({ error: 'shared volumes are not enabled for this organization' }, 404);
    const includeDetached = c.req.query('include_detached') === 'true';
    const rows = await db.select().from(volumeAttachments).where(and(
      eq(volumeAttachments.volumeId, v.id),
      ...(includeDetached ? [] : [sqlExpr`${volumeAttachments.detachedAt} is null`]),
    )).orderBy(desc(volumeAttachments.createdAt)).limit(200);
    return c.json(rows.map(publicVolumeAttachment));
  })

  .get('/:id', async (c) => {
    const auth = c.get('auth');
    const [v] = await db.select().from(volumes).where(and(
      eq(volumes.id, c.req.param('id')),
      orgScope(auth, volumes),
    )).limit(1);
    if (!v || v.deletedAt || (v.type === 'shared' && !sharedVolumesEnabled(v.orgId, auth.role === 'admin'))) {
      return c.json({ error: 'not found' }, 404);
    }
    return c.json(publicVolume(v));
  })

  .patch('/:id', async (c) => {
    const auth = c.get('auth');
    const { name } = z.object({ name: VolumeName }).parse(await c.req.json());
    const [v] = await db.select().from(volumes).where(and(eq(volumes.id, c.req.param('id')), orgScope(auth, volumes), sqlExpr`deleted_at IS NULL`)).limit(1);
    if (!v) return c.json({ error: 'volume not found' }, 404);
    if (v.type === 'shared' && !sharedVolumesEnabled(v.orgId, auth.role === 'admin')) return c.json({ error: 'shared volumes are not enabled for this organization' }, 404);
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
    if (!v || v.deletedAt) return c.json({ error: 'volume not found' }, 404);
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

  // Explicit volume snapshots are deliberately separate from sandbox
  // snapshots. They never smuggle mutable volume contents into a sandbox
  // checkpoint. Shared snapshots are quiesced S3 generations; Local snapshots
  // fail closed until the host can prove an offline ext4 capture.
  .get('/:id/snapshots', async (c) => {
    const auth = c.get('auth');
    const [v] = await db.select().from(volumes).where(and(
      eq(volumes.id, c.req.param('id')),
      orgScope(auth, volumes),
    )).limit(1);
    if (!v || v.deletedAt) return c.json({ error: 'volume not found' }, 404);
    if (v.type === 'shared' && !sharedVolumesEnabled(v.orgId, auth.role === 'admin')) return c.json({ error: 'shared volumes are not enabled for this organization' }, 404);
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
    if (!v || v.deletedAt) return c.json({ error: 'volume not found' }, 404);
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
    if (!v || v.deletedAt) return c.json({ error: 'volume not found' }, 404);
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
    if (!v || v.deletedAt) return c.json({ error: 'volume not found' }, 404);
    const snapshotId = c.req.param('snapshotId');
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
      // a misleading 500 instead of the explicit private-beta upload limit.
      if (contentLength > MAX_REQUEST_BODY_BYTES) {
        return c.json({ error: 'direct shared upload exceeds the control-plane request limit', code: 'payload_too_large', max_bytes: MAX_REQUEST_BODY_BYTES }, 413);
      }
      let reservationId: string | undefined;
      const written = await withSharedWriteLease(shared.volume.id, async (guard) => {
        const [usage, old] = await Promise.all([shared.store.usage(), shared.store.stat(path)]);
        const projected = usage.sizeBytes - (old?.size ?? 0) + contentLength;
        const cap = Math.min(shared.volume.sizeGb, sharedVolumeLimits(shared.volume.orgId).sharedVolumeMaxSizeGiB) * DIRECT_UPLOAD_QUOTA_BYTES_PER_GB;
        if (projected > cap) throw new SharedVolumeQuotaError(`direct upload exceeds configured ${shared.volume.sizeGb} GiB volume size`);
        if (!old && usage.objectCount >= DIRECT_UPLOAD_MAX_OBJECTS) throw new SharedVolumeQuotaError(`direct upload exceeds the ${DIRECT_UPLOAD_MAX_OBJECTS} object private-beta limit`);
        await recordSharedUsage(shared.volume.id, shared.store);
        const finalGrowth = Math.max(0, contentLength - (old?.size ?? 0));
        reservationId = await reserveSharedVolumeBytes({ orgId: shared.volume.orgId, volumeId: shared.volume.id, kind: 'upload', bytes: contentLength + finalGrowth, volumeBytes: finalGrowth, objectCount: old ? 0 : 1, ttlSeconds: 24 * 3600 });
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
      return new Response(shared.store.file(path).stream(), { headers: sharedVolumeDownloadHeaders(path, stat) });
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
      const reservationId = await reserveSharedVolumeBytes({ orgId: shared.volume.orgId, volumeId: shared.volume.id, kind: 'upload', bytes: 0, objectCount: 1 });
      try {
        await withSharedWriteLease(shared.volume.id, async (guard) => {
          const [usage, existing] = await Promise.all([shared.store.usage(), shared.store.stat(path)]);
          if (!existing && usage.objectCount >= DIRECT_UPLOAD_MAX_OBJECTS) throw new SharedVolumeQuotaError(`mkdir exceeds the ${DIRECT_UPLOAD_MAX_OBJECTS} object private-beta limit`);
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
        if (!destination && usage.objectCount >= DIRECT_UPLOAD_MAX_OBJECTS) throw new SharedVolumeQuotaError(`copy exceeds the ${DIRECT_UPLOAD_MAX_OBJECTS} object private-beta limit`);
        const growth = Math.max(0, source.size - (destination?.size ?? 0));
        await recordSharedUsage(shared.volume.id, shared.store);
        reservationId = await reserveSharedVolumeBytes({ orgId: shared.volume.orgId, volumeId: shared.volume.id, kind: 'copy', bytes: growth, volumeBytes: growth, objectCount: destination ? 0 : 1, ttlSeconds: 24 * 3600 });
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
        if (!destination && usage.objectCount >= DIRECT_UPLOAD_MAX_OBJECTS) throw new SharedVolumeQuotaError(`move exceeds the ${DIRECT_UPLOAD_MAX_OBJECTS} object private-beta limit during its non-atomic copy phase`);
        reservationId = await reserveSharedVolumeBytes({ orgId: shared.volume.orgId, volumeId: shared.volume.id, kind: 'copy', bytes: source.size, objectCount: destination ? 0 : 1 });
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
      // Move is copy + delete and is explicitly non-atomic across paths.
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
        return c.json({ error: 'presigned shared-volume uploads are disabled during private beta; use the streaming upload API', code: 'shared_presign_upload_disabled' }, 409);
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
    if (!v || v.deletedAt) return c.json({ error: 'volume not found' }, 404);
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
    if (!v || v.deletedAt) return c.json({ error: 'not found' }, 404);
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
        id: snapshotId, volumeId, orgId: volume.org_id, type: 'local', state: 'creating',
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
    // Direct mutations are deliberately serialized for private beta. Quota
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

async function recordSharedUsage(volumeId: string, store: NonNullable<ReturnType<typeof openSharedVolumeStorage>>): Promise<{ sizeBytes: number; objectCount: number }> {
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
async function sharedStorageFor(c: any): Promise<Response | { volume: typeof volumes.$inferSelect; store: NonNullable<ReturnType<typeof openSharedVolumeStorage>> }> {
  const auth = c.get('auth') as AuthCtx;
  const [volume] = await db.select().from(volumes).where(and(
    eq(volumes.id, c.req.param('id')),
    orgScope(auth, volumes),
  )).limit(1);
  if (!volume || volume.deletedAt) return c.json({ error: 'volume not found' }, 404);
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
