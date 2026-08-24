// Volume API — persistent volumes attached to sandboxes.
// v1: local NVMe sparse file per volume, single-attach.
// Survives sandbox stop/start because the file lives at /var/platinum/data/volumes/<id>.ext4
// and is referenced by the sandbox's host_commands payload at create time.

import { Hono } from 'hono';
import { z } from 'zod';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { volumes, volumeAttachments, hosts, sandboxes } from '../db/schema';
import { audit as writeAudit } from '../audit';
import { eq, and, sql as sqlExpr, desc, isNull } from 'drizzle-orm';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { orgScope, waitForCommand } from './_helpers';
import type { AuthCtx } from '../auth';
import { openSharedVolumeStorage, SharedVolumeNotFoundError, SharedVolumePathError, validateRelativePath } from '../sharedVolumeStorage';
import { sharedVolumesEnabled } from '../config';

// Keep this aligned with hostCommandPolicy's volume.shared_* visibility
// budget. A shorter HTTP wait is not a failure: the command can still finish
// and the attachment reconciler will then converge the persisted state.
const SHARED_ATTACHMENT_INLINE_WAIT_MS = 60_000;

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
  size_gb: z.number().int().min(1).max(500).default(1),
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
      if (!openSharedVolumeStorage(auth.orgId, id)) return c.json({ error: 'shared volume object storage is unavailable' }, 503);
      try {
        await db.insert(volumes).values({ id, orgId: auth.orgId, name, type: 'shared', sizeGb: body.size_gb, state: 'available', backingType: 'shared_s3', mountPath: null });
      } catch (error) {
        if (isDuplicateVolumeName(error)) return c.json({ error: 'a volume with this name already exists', code: 'duplicate_name' }, 409);
        throw error;
      }
      await audit(auth, 'shared_volume.create', id, c);
      return c.json({ id, name, type: 'shared', size_gb: body.size_gb, state: 'available' }, 201);
    }

    try { validateGuestMountPath(body.mount_path); }
    catch (error) { return sharedFileError(c, error); }

    // Resolve target host: explicit host_id > sandbox_id's host > scheduler pick.
    // Either explicit id must belong to this org (admin bypasses).
    let host: { id: string } | undefined;
    if (body.sandbox_id) {
      const [sbx] = await db.select().from(sandboxes).where(and(
        eq(sandboxes.id, body.sandbox_id),
        orgScope(auth, sandboxes),
      )).limit(1);
      if (!sbx) return c.json({ error: 'sandbox not found', sandbox_id: body.sandbox_id }, 404);
      if (!sbx.hostId) return c.json({ error: 'sandbox has no host yet', sandbox_id: body.sandbox_id, state: sbx.state }, 409);
      host = { id: sbx.hostId };
    } else if (body.host_id) {
      const [h] = await db.select().from(hosts).where(and(eq(hosts.id, body.host_id), eq(hosts.state, 'ready'))).limit(1);
      if (!h) return c.json({ error: 'host not ready', host_id: body.host_id }, 409);
      host = { id: h.id };
    } else {
      [host] = await db.select().from(hosts)
        .where(and(eq(hosts.state, 'ready'), sqlExpr`extract(epoch from now() - last_heartbeat) < 30`))
        .limit(1);
    }
    if (!host) return c.json({ error: 'no host' }, 503);

    try {
      await db.insert(volumes).values({
        id, orgId: auth.orgId, hostId: host.id,
        name, type: 'local', sizeGb: body.size_gb, mountPath: body.mount_path,
        state: 'pending',
      });
    } catch (error) {
      if (isDuplicateVolumeName(error)) return c.json({ error: 'a volume with this name already exists', code: 'duplicate_name' }, 409);
      throw error;
    }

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
      await db.delete(volumes).where(eq(volumes.id, id));
      return c.json({ error: 'volume create timed out' }, 504);
    }
    if (cCmd.status === 'failed') {
      await db.delete(volumes).where(eq(volumes.id, id));
      return c.json({ error: 'volume create failed', detail: cCmd.errorMessage }, 500);
    }
    const cResult = (cCmd.result ?? {}) as any;
    const backingPath = cResult.path as string;
    await db.update(volumes).set({ state: 'available', backingPath }).where(eq(volumes.id, id));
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
            return enqueueHostCommand({
              hostId: host.id, sandboxId: body.sandbox_id, op: 'volume.attach',
              payload: { attachmentId, sandboxId: body.sandbox_id, volumeId: id, backingPath, mountPath: body.mount_path },
            }, tx);
          });
        } catch (error: any) {
          const collision = error?.code === '23505';
          const baseResp = { id, name, type: 'local' as const, size_gb: body.size_gb, mount_path: body.mount_path, host_id: host.id, state: 'available' as const };
          return c.json({ ...baseResp, auto_attach: { ok: false, error_code: collision ? 'MOUNT_PATH_COLLISION' : 'ATTACH_DISPATCH_FAILED', detail: collision ? 'mount path is already attached on this sandbox' : 'attach could not be queued; the volume remains available' } }, 207);
        }
        const aCmd = await waitForCommand(attachCmdId, 30_000);
        const baseResp = { id, name, type: 'local' as const, size_gb: body.size_gb, mount_path: body.mount_path, host_id: host.id };
        if (!aCmd) return c.json({ ...baseResp, attachment_id: attachmentId, state: 'attaching', auto_attach: { ok: false, error_code: 'ATTACH_PENDING', detail: 'attach is still completing asynchronously' } }, 202);
        if (aCmd.status === 'failed') {
          const closed = await db.transaction(async (tx) => {
            const rows = await tx.update(volumeAttachments).set({ state: 'failed', error: aCmd.errorMessage ?? 'attach failed', detachedAt: new Date(), updatedAt: new Date() }).where(and(eq(volumeAttachments.id, attachmentId), eq(volumeAttachments.state, 'pending'), isNull(volumeAttachments.detachedAt))).returning({ id: volumeAttachments.id });
            if (!rows.length) return false;
            await tx.update(volumes).set({ state: 'available', attachedTo: null }).where(and(eq(volumes.id, id), eq(volumes.state, 'attaching'), eq(volumes.attachedTo, body.sandbox_id!)));
            return true;
          });
          if (!closed) return c.json({ ...baseResp, state: 'available', auto_attach: { ok: false, error_code: 'ATTACH_STATE_CHANGED', detail: 'attachment state changed while the host command completed' } }, 207);
          return c.json({ ...baseResp, state: 'available', auto_attach: { ok: false, error_code: 'ATTACH_FAILED', detail: aCmd.errorMessage ?? 'unknown' } }, 207);
        }
        const aResult = (aCmd.result ?? {}) as any;
        const attached = await db.transaction(async (tx) => {
          const rows = await tx.update(volumeAttachments).set({ state: 'attached', attachedAt: new Date(), error: null, updatedAt: new Date() }).where(and(eq(volumeAttachments.id, attachmentId), eq(volumeAttachments.state, 'pending'), isNull(volumeAttachments.detachedAt))).returning({ id: volumeAttachments.id });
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
    const scope = orgScope(auth, volumes);
    const where = includeDeleted ? scope : and(scope, sqlExpr`deleted_at IS NULL`)!;
    const rows = await db.select().from(volumes).where(where).orderBy(desc(volumes.createdAt)).limit(200);
    return c.json(rows);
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
    return c.json(rows);
  })

  .get('/:id', async (c) => {
    const auth = c.get('auth');
    const [v] = await db.select().from(volumes).where(and(
      eq(volumes.id, c.req.param('id')),
      orgScope(auth, volumes),
    )).limit(1);
    if (!v) return c.json({ error: 'not found' }, 404);
    return c.json(v);
  })

  .patch('/:id', async (c) => {
    const auth = c.get('auth');
    const { name } = z.object({ name: VolumeName }).parse(await c.req.json());
    const [v] = await db.select().from(volumes).where(and(eq(volumes.id, c.req.param('id')), orgScope(auth, volumes), sqlExpr`deleted_at IS NULL`)).limit(1);
    if (!v) return c.json({ error: 'volume not found' }, 404);
    try {
      await db.update(volumes).set({ name }).where(eq(volumes.id, v.id));
    } catch (error) {
      if (isDuplicateVolumeName(error)) return c.json({ error: 'a volume with this name already exists', code: 'duplicate_name' }, 409);
      throw error;
    }
    await audit(auth, 'volume.rename', v.id, c);
    return c.json({ id: v.id, name, type: v.type });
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
      const written = await shared.store.put(path, new Response(c.req.raw.body, { headers: c.req.raw.headers }), contentType);
      await audit(c.get('auth'), 'shared_volume.file_upload', shared.volume.id, c);
      return c.json({ path, size_bytes: written }, 201);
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
      return new Response(shared.store.file(path).stream(), { headers: {
        'content-type': stat.type || 'application/octet-stream',
        'content-length': String(stat.size),
      } });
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
      return c.json({ path, size_bytes: stat.size, etag: stat.etag, content_type: stat.type, last_modified: stat.lastModified.toISOString() });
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
      return c.json({ path: c.req.query('path') ?? '', entries: page.entries, next_cursor: page.nextCursor ?? null });
    } catch (error) {
      return sharedFileError(c, error);
    }
  })

  .post('/:id/files/mkdir', async (c) => {
    const shared = await sharedStorageFor(c);
    if (shared instanceof Response) return shared;
    try {
      const { path } = z.object({ path: z.string() }).parse(await c.req.json());
      await shared.store.mkdir(path);
      await audit(c.get('auth'), 'shared_volume.mkdir', shared.volume.id, c);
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
      const removed = recursive ? await shared.store.removeDirectory(path) : (await shared.store.remove(path) ? 1 : 0);
      if (removed === 0 && !recursive) return c.json({ error: 'file not found' }, 404);
      await audit(c.get('auth'), recursive ? 'shared_volume.directory_delete' : 'shared_volume.file_delete', shared.volume.id, c);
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
      await shared.store.copy(body.source_path, body.destination_path);
      await audit(c.get('auth'), 'shared_volume.file_copy', shared.volume.id, c);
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
      await shared.store.move(body.source_path, body.destination_path);
      await audit(c.get('auth'), 'shared_volume.file_move', shared.volume.id, c);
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
      const method = body.operation === 'upload' ? 'PUT' : 'GET';
      const url = await shared.store.presign(body.path, method, body.expires_in, body.content_type);
      await audit(c.get('auth'), `shared_volume.presign_${body.operation}`, shared.volume.id, c);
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
      if (!sharedVolumesEnabled(auth.orgId, auth.role === 'admin')) return c.json({ error: 'shared volumes are not enabled for this organization' }, 404);
      const sharedBody = body;
      try { validateGuestMountPath(sharedBody.mount_path); if (sharedBody.subpath) validateRelativePath(sharedBody.subpath); } catch (e) { return sharedFileError(c, e); }
      const [sharedSbx] = await db.select().from(sandboxes).where(and(eq(sandboxes.id, sharedBody.sandbox_id), orgScope(auth, sandboxes))).limit(1);
      if (!sharedSbx || sharedSbx.deletedAt) return c.json({ error: 'sandbox not found' }, 404);
      if (sharedSbx.state !== 'running' || !sharedSbx.hostId) return c.json({ error: 'sandbox not running', state: sharedSbx.state }, 409);
      const sharedHostId = sharedSbx.hostId;
      const attachmentId = `vatt_${ulid()}`;
      // Serialize admission with shared deletion. A stale pre-transaction read
      // is not enough: without this row lock a DELETE could tombstone after we
      // read `v`, then we would insert a live attachment and enqueue a mount
      // for a deleted volume.
      const admitted = await db.transaction(async (tx) => {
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
        const locked = await tx.execute(sqlExpr`
          SELECT id, deleted_at
            FROM ${volumes}
           WHERE id = ${v.id}
           FOR UPDATE
        `) as Array<{ id: string; deleted_at: Date | null }>;
        if (!locked[0] || locked[0].deleted_at) return { kind: 'deleted' as const };
        const localCollision = await tx.select({ id: volumes.id }).from(volumes).where(and(
          eq(volumes.attachedTo, sharedSbx.id),
          eq(volumes.mountPath, sharedBody.mount_path),
          sqlExpr`${volumes.deletedAt} is null`,
        )).limit(1);
        if (localCollision.length > 0) return { kind: 'collision' as const };
        try {
          await tx.insert(volumeAttachments).values({ id: attachmentId, volumeId: v.id, sandboxId: sharedSbx.id, hostId: sandboxRow.host_id, mountPath: sharedBody.mount_path, subpath: sharedBody.subpath, mode: sharedBody.mode, state: 'pending' });
          const commandId = await enqueueHostCommand({ hostId: sandboxRow.host_id, sandboxId: sharedSbx.id, op: 'volume.shared_attach', payload: { attachmentId, volumeId: v.id, organizationId: v.orgId, sandboxId: sharedSbx.id, mountPath: sharedBody.mount_path, subpath: sharedBody.subpath, mode: sharedBody.mode } }, tx);
          return { kind: 'ok' as const, commandId };
        } catch (error: any) {
          // Only the active mount-path indexes are an expected 409. A lost DB
          // connection or any other write fault must stay visible as a real
          // failure, never be misreported as a duplicate attachment.
          if (error?.code === '23505') return { kind: 'collision' as const };
          throw error;
        }
      });
      if (admitted.kind === 'sandbox') return c.json({ error: 'sandbox not running', state: admitted.state }, 409);
      if (admitted.kind === 'deleted') return c.json({ error: 'volume not found' }, 404);
      if (admitted.kind === 'collision') return c.json({ error: 'mount path is already attached on this sandbox' }, 409);
      const cmd = await waitForCommand(admitted.commandId, SHARED_ATTACHMENT_INLINE_WAIT_MS);
      if (!cmd) {
        // Unknown, not failed. The host can complete after this request closes;
        // reconcileSharedVolumeAttachments will make the row terminal from the
        // command's eventual result. Do NOT release the uniqueness lease here.
        return c.json({ id: v.id, attachment_id: attachmentId, sandbox_id: sharedSbx.id, mount_path: sharedBody.mount_path, subpath: sharedBody.subpath, mode: sharedBody.mode, state: 'pending' }, 202);
      }
      if (cmd.status === 'failed') {
        // A failed attachment must release both partial unique indexes. Without
        // detached_at a timeout permanently reserved this mount path and every
        // retry returned a misleading 409.
        const closed = await db.update(volumeAttachments).set({ state: 'failed', error: cmd?.errorMessage ?? 'attach failed', detachedAt: new Date(), updatedAt: new Date() }).where(and(eq(volumeAttachments.id, attachmentId), eq(volumeAttachments.state, 'pending'), isNull(volumeAttachments.detachedAt))).returning({ id: volumeAttachments.id });
        if (!closed.length) return c.json({ error: 'attachment state changed while attach was completing' }, 409);
        return c.json({ error: 'shared attach failed' }, 500);
      }
      const attached = await db.update(volumeAttachments).set({ state: 'attached', attachedAt: new Date(), error: null, updatedAt: new Date() }).where(and(eq(volumeAttachments.id, attachmentId), eq(volumeAttachments.state, 'pending'), isNull(volumeAttachments.detachedAt))).returning({ id: volumeAttachments.id });
      if (!attached.length) return c.json({ error: 'attachment state changed while attach was completing' }, 409);
      await audit(auth, 'shared_volume.attach', v.id, c);
      return c.json({ id: v.id, attachment_id: attachmentId, sandbox_id: sharedSbx.id, mount_path: sharedBody.mount_path, subpath: sharedBody.subpath, mode: sharedBody.mode });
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
      const locked = await tx.execute(sqlExpr`
        SELECT id, state, deleted_at
          FROM ${volumes}
         WHERE id = ${v.id}
         FOR UPDATE
      `) as Array<{ id: string; state: string; deleted_at: Date | null }>;
      if (!locked[0] || locked[0].deleted_at) return 'deleted' as const;
      if (locked[0].state !== 'available') return 'unavailable' as const;
      const legacyCollision = await tx.select({ id: volumes.id }).from(volumes).where(and(
        eq(volumes.attachedTo, sbx.id),
        eq(volumes.mountPath, body.mount_path),
        sqlExpr`${volumes.id} <> ${v.id}`,
        sqlExpr`${volumes.deletedAt} is null`,
      )).limit(1);
      if (legacyCollision.length > 0) return 'collision' as const;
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
      return { kind: 'ok' as const, commandId };
    });
    if (admitted === 'sandbox') return c.json({ error: 'sandbox not running' }, 409);
    if (admitted === 'different_host') return c.json({ error: 'volume on different host' }, 409);
    if (admitted === 'deleted') return c.json({ error: 'volume not found' }, 404);
    if (admitted === 'unavailable') return c.json({ error: 'volume not available' }, 409);
    if (admitted === 'collision') return c.json({ error: 'mount path is already attached on this sandbox' }, 409);
    // Synchronously wait for the attach (~1s typical: ch-remote + guest mount).
    const cmd = await waitForCommand(admitted.commandId, 30_000);
    if (!cmd) return c.json({ id: v.id, attachment_id: attachmentId, state: 'pending' }, 202);
    if (cmd.status === 'failed') {
      const closed = await db.transaction(async (tx) => {
        const rows = await tx.update(volumeAttachments).set({ state: 'failed', error: cmd.errorMessage ?? 'attach failed', detachedAt: new Date(), updatedAt: new Date() }).where(and(eq(volumeAttachments.id, attachmentId), eq(volumeAttachments.state, 'pending'), isNull(volumeAttachments.detachedAt))).returning({ id: volumeAttachments.id });
        if (!rows.length) return false;
        await tx.update(volumes).set({ state: 'available', attachedTo: null, attachedDevicePath: null, attachedAt: null }).where(and(eq(volumes.id, v.id), eq(volumes.state, 'attaching'), eq(volumes.attachedTo, body.sandbox_id)));
        return true;
      });
      if (!closed) return c.json({ error: 'attachment state changed while attach was completing' }, 409);
      return c.json({ error: 'attach failed', detail: cmd.errorMessage }, 500);
    }
    const r = (cmd.result ?? {}) as any;
    const attached = await db.transaction(async (tx) => {
      const rows = await tx.update(volumeAttachments).set({ state: 'attached', attachedAt: new Date(), error: null, updatedAt: new Date() }).where(and(eq(volumeAttachments.id, attachmentId), eq(volumeAttachments.state, 'pending'), isNull(volumeAttachments.detachedAt))).returning({ id: volumeAttachments.id });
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
        await tx.select({ id: volumes.id }).from(volumes).where(eq(volumes.id, v.id)).limit(1).for('update');
        const [a] = await tx.select().from(volumeAttachments).where(and(eq(volumeAttachments.volumeId, v.id), eq(volumeAttachments.sandboxId, body.sandbox_id), eq(volumeAttachments.mountPath, body.mount_path), isNull(volumeAttachments.detachedAt))).limit(1).for('update');
        if (!a || !a.hostId) return { kind: 'missing' as const };
        if (a.hostId !== sandboxRow.host_id) return { kind: 'host_changed' as const };
        if (a.state !== 'attached') return { kind: 'busy' as const, attachmentId: a.id, state: a.state };
        await tx.update(volumeAttachments).set({ state: 'detaching', error: null, updatedAt: new Date() }).where(and(eq(volumeAttachments.id, a.id), eq(volumeAttachments.state, 'attached'), isNull(volumeAttachments.detachedAt)));
        const commandId = await enqueueHostCommand({ hostId: a.hostId, sandboxId: a.sandboxId, op: 'volume.shared_detach', payload: { attachmentId: a.id, sandboxId: a.sandboxId, mountPath: a.mountPath } }, tx);
        return { kind: 'ok' as const, attachment: a, commandId };
      });
      if (detachment.kind === 'sandbox') return c.json({ error: 'sandbox not running', state: detachment.state }, 409);
      if (detachment.kind === 'host_changed') return c.json({ error: 'sandbox host changed; attachment must be reconciled before detach' }, 409);
      if (detachment.kind === 'missing') return c.json({ error: 'shared attachment not found' }, 404);
      if (detachment.kind === 'busy') return c.json({ error: 'shared attachment is not attached', attachment_id: detachment.attachmentId, state: detachment.state }, 409);
      const a = detachment.attachment;
      const cmd = await waitForCommand(detachment.commandId, SHARED_ATTACHMENT_INLINE_WAIT_MS);
      if (!cmd) return c.json({ id: v.id, attachment_id: a.id, state: 'detaching' }, 202);
      if (cmd.status === 'failed') {
        const restored = await db.update(volumeAttachments).set({ state: 'attached', error: cmd.errorMessage ?? 'detach failed', updatedAt: new Date() }).where(and(eq(volumeAttachments.id, a.id), eq(volumeAttachments.state, 'detaching'), isNull(volumeAttachments.detachedAt))).returning({ id: volumeAttachments.id });
        if (!restored.length) return c.json({ error: 'attachment state changed while detach was completing' }, 409);
        return c.json({ error: 'shared detach failed' }, 500);
      }
      const detached = await db.update(volumeAttachments).set({ state: 'detached', detachedAt: new Date(), error: null, updatedAt: new Date() }).where(and(eq(volumeAttachments.id, a.id), eq(volumeAttachments.state, 'detaching'), isNull(volumeAttachments.detachedAt))).returning({ id: volumeAttachments.id });
      if (!detached.length) return c.json({ error: 'attachment state changed while detach was completing' }, 409);
      await audit(auth, 'shared_volume.detach', v.id, c);
      return c.json({ id: v.id, attachment_id: a.id, state: 'detached' });
    }
    const localDetachment = await db.transaction(async (tx) => {
      const [locked] = await tx.select().from(volumes).where(eq(volumes.id, v.id)).limit(1).for('update');
      if (!locked || locked.deletedAt || !locked.attachedTo || locked.state !== 'attached' || !locked.hostId) {
        return { kind: 'unavailable' as const, state: locked?.state ?? 'missing' };
      }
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
      await tx.update(volumeAttachments).set({ state: 'detaching', error: null, updatedAt: new Date() }).where(and(eq(volumeAttachments.id, attachment.id), eq(volumeAttachments.state, 'attached'), isNull(volumeAttachments.detachedAt)));
      const commandId = await enqueueHostCommand({
        hostId: locked.hostId, sandboxId: locked.attachedTo, op: 'volume.detach',
        payload: { attachmentId: attachment.id, sandboxId: locked.attachedTo, volumeId: locked.id, mountPath: locked.mountPath ?? '/mnt/data', devicePath: locked.attachedDevicePath ?? '' },
      }, tx);
      return { kind: 'ok' as const, attachment, volume: locked, commandId };
    });
    if (localDetachment.kind === 'unavailable') return c.json({ error: 'volume is not attached', volume_id: v.id, state: localDetachment.state }, 409);
    const localAttachment = localDetachment.attachment;
    const cmd = await waitForCommand(localDetachment.commandId, 30_000);
    if (!cmd) return c.json({ id: v.id, attachment_id: localAttachment.id, state: 'detaching' }, 202);
    if (cmd.status === 'failed') {
      const restored = await db.transaction(async (tx) => {
        const rows = await tx.update(volumeAttachments).set({ state: 'attached', error: cmd.errorMessage ?? 'detach failed', updatedAt: new Date() }).where(and(eq(volumeAttachments.id, localAttachment.id), eq(volumeAttachments.state, 'detaching'), isNull(volumeAttachments.detachedAt))).returning({ id: volumeAttachments.id });
        if (!rows.length) return false;
        await tx.update(volumes).set({ state: 'attached' }).where(and(eq(volumes.id, v.id), eq(volumes.state, 'detaching'), eq(volumes.attachedTo, localDetachment.volume.attachedTo!)));
        return true;
      });
      if (!restored) return c.json({ error: 'attachment state changed while detach was completing' }, 409);
      return c.json({ error: 'detach failed', detail: cmd.errorMessage }, 500);
    }
    const detached = await db.transaction(async (tx) => {
      const rows = await tx.update(volumeAttachments).set({ state: 'detached', detachedAt: new Date(), error: null, updatedAt: new Date() }).where(and(eq(volumeAttachments.id, localAttachment.id), eq(volumeAttachments.state, 'detaching'), isNull(volumeAttachments.detachedAt))).returning({ id: volumeAttachments.id });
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
          SELECT id, deleted_at
            FROM ${volumes}
           WHERE id = ${v.id}
           FOR UPDATE
        `) as Array<{ id: string; deleted_at: Date | null }>;
        if (!locked[0] || locked[0].deleted_at) return 'deleted' as const;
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
      if (tombstoned === 'attached') {
        return c.json({ error: 'shared volume still has active attachments' }, 409);
      }
      await audit(auth, 'shared_volume.delete_requested', id, c);
      return c.json({ id, state: 'deleting' }, 202);
    }
    const localDelete = await db.transaction(async (tx) => {
      const locked = await tx.execute(sqlExpr`
        SELECT id, state, attached_to, deleted_at
          FROM ${volumes}
         WHERE id = ${id}
         FOR UPDATE
      `) as Array<{ id: string; state: string; attached_to: string | null; deleted_at: Date | null }>;
      const row = locked[0];
      if (!row || row.deleted_at) return 'deleted' as const;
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
    if (localDelete === 'attached') return c.json({ error: 'volume has an active or in-flight attachment', sandbox_id: v.attachedTo }, 409);
    await audit(auth, 'volume.delete', id, c);
    return c.json({ id, state: 'deleted' });
  });

// Thin shim over the central helper so the five call-sites keep their shape.
// sync: volume lifecycle events keep the committed-before-response guarantee.
async function audit(_auth: AuthCtx, action: string, resourceId: string, c: any) {
  await writeAudit(c, action, { resourceType: 'volume', resourceId, sync: true });
}

/** Resolve exactly one authorised shared volume, never an arbitrary S3 key. */
async function sharedStorageFor(c: any): Promise<Response | { volume: typeof volumes.$inferSelect; store: NonNullable<ReturnType<typeof openSharedVolumeStorage>> }> {
  const auth = c.get('auth') as AuthCtx;
  const [volume] = await db.select().from(volumes).where(and(
    eq(volumes.id, c.req.param('id')),
    orgScope(auth, volumes),
  )).limit(1);
  if (!volume || volume.deletedAt) return c.json({ error: 'volume not found' }, 404);
  if (!sharedVolumesEnabled(auth.orgId, auth.role === 'admin')) return c.json({ error: 'shared volumes are not enabled for this organization' }, 404);
  if (volume.type !== 'shared') return c.json({ error: 'direct file APIs require a shared volume' }, 409);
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
  for (const systemPath of ['/bin', '/dev', '/etc', '/lib', '/lib64', '/proc', '/run', '/sbin', '/sys', '/usr', '/var']) if (path === systemPath || path.startsWith(`${systemPath}/`)) throw new SharedVolumePathError(`mount_path targets protected guest directory ${systemPath}`);
}

function sharedFileError(c: any, error: unknown): Response {
  if (error instanceof SharedVolumeNotFoundError) {
    return c.json({ error: error.message }, 404);
  }
  if (error instanceof SharedVolumePathError || error instanceof z.ZodError) {
    return c.json({ error: error.message }, 400);
  }
  // Do not reflect provider errors: they can contain endpoint details and must
  // never reveal the dedicated storage credentials or bucket policy surface.
  return c.json({ error: 'shared volume storage operation failed' }, 502);
}
