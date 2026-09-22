// /v2/volumes — persistent, shared volumes backed by JuiceFS.
//
// One kind of volume, addressed by id (vol_…) or by name. A mutation answers
// with the resource once it is done, or 202 with the same resource in a
// transitional status when it has not finished within the inline wait; the
// caller then polls the resource. Every failure is one of ten codes
// (volumeErrors.ts). The file and upload routes stream through the host file
// gateway (volumeGateway.ts); nothing is buffered in the control plane.

import { Hono } from 'hono';
import { z } from 'zod';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../../db/client';
import { volumeSnapshots, volumes } from '../../db/schema';
import type { AuthCtx } from '../../auth';
import { audit as writeAudit } from '../../audit';
import { volumesEntitlement } from '../../volumesEntitlement';
import {
  callVolumeGateway, driveGatewayOp, gatewayFailure, METADATA_TIMEOUT_MS, TRANSFER_TIMEOUT_MS, v2Namespace, waitFor, withV2WriteLease,
  type Volume,
} from '../../volumeGateway';
import { toV2Error, v2, v2ErrorResponse } from './volumeErrors';
import {
  publicV2Mount, publicV2Snapshot, publicV2Volume, SNAPSHOT_ID, SNAPSHOT_NAME, v2MountPath, v2Path, v2SizeGib, v2VolumeName, VOLUME_NAME,
} from './volumeModels';
import {
  admitCreate, admitDelete, admitMount, admitResize, admitRestore, admitSnapshot, admitSnapshotDelete, admitUnmount, findLiveMounts,
  assertVolumesEnabled, reloadMount, reloadSnapshot, reloadVolume, renameVolume, resolveVolumeRef,
} from './volumeLifecycle';
import { volumeUploadsRoute } from './volumeUploads';

type Env = { Variables: { auth: AuthCtx; volume: Volume } };

async function audit(c: any, action: string, volumeId: string, metadata: Record<string, unknown> = {}, orgId?: string): Promise<void> {
  await writeAudit(c, action, { resourceType: 'volume', resourceId: volumeId, metadata, orgId, sync: true });
}

/** Run a handler; any throw becomes its one public error. */
function handle(fn: (c: any) => Promise<Response>) {
  return async (c: any) => {
    try {
      return await fn(c);
    } catch (error) {
      return v2ErrorResponse(c, toV2Error(error));
    }
  };
}

/** Resolve :ref to one of the caller's live volumes, or 404. */
function resolveRef(c: any): Promise<Volume> {
  return resolveVolumeRef(c.get('auth') as AuthCtx, c.req.param('ref') ?? '');
}

async function json(c: any): Promise<Record<string, unknown>> {
  const text = await c.req.text();
  if (!text.trim()) return {};
  const body = JSON.parse(text);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw v2.invalid('request body must be a JSON object');
  return body;
}

/** A file operation needs the volume ready; a snapshot does not block reads. */
function assertUsable(volume: Volume): void {
  if (volume.state !== 'available' || volume.deletionStartedAt) throw v2.busy('the volume is not ready');
}

const CreateBody = z.object({
  name: z.string(),
  size_gib: z.number().optional(),
  from_snapshot: z.string().optional(),
  if_exists: z.enum(['error', 'return']).default('error'),
}).strict();

const PatchBody = z.object({ name: z.string().optional(), size_gib: z.number().optional() }).strict();
const MountBody = z.object({
  sandbox_id: z.string().min(1).max(128),
  mount_path: z.string(),
  read_only: z.boolean().default(false),
  sub_path: z.string().default(''),
}).strict();
const CopyBody = z.object({
  src_paths: z.array(z.string()).min(1).max(1000),
  dst: z.string(),
  recursive: z.boolean().default(false),
}).strict();
const SnapshotBody = z.object({ name: z.string().optional() }).strict();

/** Answer a create/resize with the volume, 202 while it is still in motion. */
function volumeAnswer(c: any, volume: Volume | null, doneStatus: 200 | 201): Response {
  if (!volume) throw v2.notFound();
  const body = publicV2Volume(volume);
  if (body.status === 'failed') throw v2.internal('the volume could not be created; delete it and try again');
  return c.json(body, body.status === 'ready' ? doneStatus : 202);
}

export const volumesV2Route = new Hono<Env>()

  // 1. Create (empty, or from a snapshot).
  .post('/', handle(async (c) => {
    const auth = c.get('auth') as AuthCtx;
    assertVolumesEnabled(auth);
    const body = CreateBody.parse(await json(c));
    const name = v2VolumeName(body.name);
    const ifExists = body.if_exists === 'return';
    if (body.from_snapshot !== undefined) {
      if (!SNAPSHOT_ID.test(body.from_snapshot)) throw v2.notFound('snapshot');
      const sizeGib = body.size_gib === undefined ? undefined : v2SizeGib(body.size_gib);
      const { volume, created } = await admitRestore(auth, { name, snapshotId: body.from_snapshot, sizeGib, ifExists });
      if (!created) return c.json(publicV2Volume(volume), 200);
      await audit(c, 'volume.create', volume.id, { name, size_gib: volume.sizeGb, from_snapshot: body.from_snapshot, api: 'v2' });
      const settled = await waitFor(() => reloadVolume(volume.id), (v) => !v || v.state === 'available' || v.state === 'failed');
      return volumeAnswer(c, settled, 201);
    }
    const sizeGib = body.size_gib === undefined ? volumesEntitlement(auth.orgId).default_size_gib : v2SizeGib(body.size_gib);
    const { volume, created } = await admitCreate(auth, { name, sizeGib, ifExists });
    if (!created) return c.json(publicV2Volume(volume), 200);
    await audit(c, 'volume.create', volume.id, { name, size_gib: sizeGib, api: 'v2' });
    const outcome = await driveGatewayOp(volume.id);
    if (outcome.state === 'failed') throw outcome.error;
    return volumeAnswer(c, outcome.volume, 201);
  }))

  // 2. List (optionally one name).
  .get('/', handle(async (c) => {
    const auth = c.get('auth') as AuthCtx;
    assertVolumesEnabled(auth);
    const name = c.req.query('name');
    if (name !== undefined && !VOLUME_NAME.test(name)) return c.json({ volumes: [] });
    const rows = await db.select().from(volumes).where(and(
      eq(volumes.orgId, auth.orgId), eq(volumes.driver, 'juicefs'), isNull(volumes.deletedAt),
      name !== undefined ? sql`lower(${volumes.name}) = lower(${name})` : undefined,
    )).orderBy(asc(volumes.createdAt)).limit(1000);
    return c.json({ volumes: rows.map(publicV2Volume) });
  }))

  // 3. Get.
  .get('/:ref', handle(async (c) => c.json(publicV2Volume(await resolveRef(c)))))

  // 4. Rename and/or resize.
  .patch('/:ref', handle(async (c) => {
    const volume = await resolveRef(c);
    const body = PatchBody.parse(await json(c));
    if (body.name === undefined && body.size_gib === undefined) throw v2.invalid('set name, size_gib, or both');
    if (body.name !== undefined) {
      const name = v2VolumeName(body.name);
      if (name !== volume.name) {
        await renameVolume(volume, name);
        await audit(c, 'volume.rename', volume.id, { name, api: 'v2' });
      }
    }
    if (body.size_gib !== undefined) {
      const sizeGib = v2SizeGib(body.size_gib);
      if (await admitResize(volume, sizeGib)) {
        await audit(c, 'volume.resize', volume.id, { previous_size_gib: volume.sizeGb, size_gib: sizeGib, api: 'v2' });
        const outcome = await driveGatewayOp(volume.id);
        if (outcome.state === 'failed') throw outcome.error;
        if (outcome.state === 'pending') return c.json(publicV2Volume(outcome.volume ?? volume), 202);
      }
    }
    return c.json(publicV2Volume((await reloadVolume(volume.id)) ?? volume), 200);
  }))

  // 5. Delete (its snapshots go with it).
  .delete('/:ref', handle(async (c) => {
    const volume = await resolveRef(c);
    await admitDelete(volume);
    await audit(c, 'volume.delete', volume.id, { api: 'v2' });
    const outcome = await driveGatewayOp(volume.id);
    if (outcome.state === 'done') return c.body(null, 204);
    return c.json(publicV2Volume(outcome.volume ?? volume), 202);
  }))

  // 6. Mounts.
  .get('/:ref/mounts', handle(async (c) => {
    const volume = await resolveRef(c);
    return c.json({ mounts: (await findLiveMounts(volume.id)).map(publicV2Mount) });
  }))

  // 7. Mount into a running sandbox.
  .post('/:ref/mounts', handle(async (c) => {
    const volume = await resolveRef(c);
    const body = MountBody.parse(await json(c));
    const mountPath = v2MountPath(body.mount_path);
    const subPath = v2Path(body.sub_path, true, 'sub_path');
    const { mount, created } = await admitMount(volume, { sandboxId: body.sandbox_id, mountPath, readOnly: body.read_only, subPath });
    if (created) await audit(c, 'volume.mount', volume.id, { sandbox_id: body.sandbox_id, mount_path: mountPath, read_only: body.read_only, api: 'v2' });
    const settled = await waitFor(() => reloadMount(mount.id), (m) => !m || m.state !== 'pending' || !!m.detachedAt);
    if (!settled) throw v2.internal();
    if (settled.detachedAt || settled.state === 'failed') throw v2.internal('the volume could not be mounted in the sandbox');
    return c.json(publicV2Mount(settled), settled.state === 'attached' ? 200 : 202);
  }))

  // 8. Unmount.
  .delete('/:ref/mounts/:sandboxId', handle(async (c) => {
    const volume = await resolveRef(c);
    const rawPath = c.req.query('mount_path');
    const mountPath = rawPath === undefined ? undefined : v2MountPath(rawPath);
    const mounts = await findLiveMounts(volume.id, c.req.param('sandboxId'), mountPath);
    if (!mounts.length) throw v2.notFound('mount');
    if (mounts.length > 1) throw v2.invalid('the volume is mounted at several paths in this sandbox; set mount_path');
    const started = await admitUnmount(volume, mounts[0]!);
    await audit(c, 'volume.unmount', volume.id, { sandbox_id: started.sandboxId, mount_path: started.mountPath, api: 'v2' });
    const settled = await waitFor(() => reloadMount(started.id), (m) => !m || !!m.detachedAt || m.state === 'attached');
    if (!settled || settled.detachedAt) return c.body(null, 204);
    if (settled.state === 'attached') throw v2.internal('the volume could not be unmounted; retry');
    return c.json(publicV2Mount(settled), 202);
  }))

  // 9. List a directory (recursively) or stat one path.
  .get('/:ref/files', handle(async (c) => {
    const volume = await resolveRef(c);
    assertUsable(volume);
    const path = v2Path(c.req.query('path'), true);
    const recursive = c.req.query('recursive') === 'true' || c.req.query('recursive') === '1';
    const fingerprint = await v2Namespace(volume);
    const { res } = await callVolumeGateway(volume, fingerprint, {
      op: 'ls', method: 'GET', query: { path, recursive: recursive ? '1' : undefined }, timeoutMs: METADATA_TIMEOUT_MS,
    });
    if (res.status !== 200) throw await gatewayFailure(res);
    const out = await res.json() as { entries: Array<{ path: string; type: string; size: number; mtime_ms: number }> };
    return c.json({
      entries: out.entries.map((e) => ({ path: e.path, type: e.type, size: e.size, mtime: new Date(e.mtime_ms).toISOString() })),
    });
  }))

  // 10. Read a file: streamed, ranged, with a strong ETag.
  .get('/:ref/files/content', handle(async (c) => {
    const volume = await resolveRef(c);
    assertUsable(volume);
    const path = v2Path(c.req.query('path'), false);
    const fingerprint = await v2Namespace(volume);
    const headers: Record<string, string> = {};
    for (const h of ['range', 'if-match']) {
      const value = c.req.header(h);
      if (value) headers[h] = value;
    }
    const { res } = await callVolumeGateway(volume, fingerprint, {
      op: 'read', method: 'GET', query: { path }, headers, timeoutMs: TRANSFER_TIMEOUT_MS,
    });
    if (res.status !== 200 && res.status !== 206) {
      const etag = res.headers.get('etag');
      const range = res.headers.get('content-range');
      const failure = await gatewayFailure(res);
      if (etag) c.header('ETag', etag);
      if (range) c.header('Content-Range', range);
      throw failure;
    }
    const out = new Headers({
      'content-type': 'application/octet-stream',
      'accept-ranges': 'bytes',
      'content-security-policy': "sandbox; default-src 'none'",
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    });
    for (const h of ['content-length', 'content-range', 'etag', 'x-pt-size']) {
      const value = res.headers.get(h);
      if (value) out.set(h, value);
    }
    const mtime = Number(res.headers.get('x-pt-mtime-ms'));
    if (Number.isFinite(mtime)) out.set('last-modified', new Date(mtime).toUTCString());
    return new Response(res.body, { status: res.status, headers: out });
  }))

  // 11. Remove a file or directory.
  .delete('/:ref/files', handle(async (c) => {
    const volume = await resolveRef(c);
    assertUsable(volume);
    const path = v2Path(c.req.query('path'), false);
    const recursive = c.req.query('recursive') === 'true' || c.req.query('recursive') === '1';
    const fingerprint = await v2Namespace(volume);
    await withV2WriteLease(volume, async () => {
      const { res } = await callVolumeGateway(volume, fingerprint, {
        op: 'rm', method: 'DELETE', query: { path, recursive: recursive ? '1' : undefined }, timeoutMs: TRANSFER_TIMEOUT_MS,
      });
      if (res.status !== 200) throw await gatewayFailure(res);
      await res.body?.cancel().catch(() => undefined);
    });
    await audit(c, 'volume.file_remove', volume.id, { path, recursive, api: 'v2' });
    return c.body(null, 204);
  }))

  // 12. Copy within the volume, on the host.
  .post('/:ref/files/copy', handle(async (c) => {
    const volume = await resolveRef(c);
    assertUsable(volume);
    const body = CopyBody.parse(await json(c));
    const sources = body.src_paths.map((p) => v2Path(p, false, 'src_paths[]'));
    const destination = v2Path(body.dst, true, 'dst');
    const fingerprint = await v2Namespace(volume);
    const payload = new TextEncoder().encode(JSON.stringify({ sources, destination, recursive: body.recursive }));
    await withV2WriteLease(volume, async () => {
      const { res } = await callVolumeGateway(volume, fingerprint, {
        op: 'cp', method: 'POST', body: new Blob([payload]).stream(), contentLength: payload.byteLength, contentType: 'application/json',
        timeoutMs: TRANSFER_TIMEOUT_MS,
      });
      if (res.status !== 200) throw await gatewayFailure(res);
      await res.body?.cancel().catch(() => undefined);
    });
    await audit(c, 'volume.file_copy', volume.id, { src_paths: sources.slice(0, 20), dst: destination, recursive: body.recursive, api: 'v2' });
    return c.body(null, 204);
  }))

  // 19. Snapshot.
  .post('/:ref/snapshots', handle(async (c) => {
    const volume = await resolveRef(c);
    const body = SnapshotBody.parse(await json(c));
    if (body.name !== undefined && !SNAPSHOT_NAME.test(body.name)) throw v2.invalid('name must be 1-64 characters of A-Z a-z 0-9 . _ -');
    const { snapshot, created } = await admitSnapshot(volume, body.name ?? null);
    if (!created) return c.json(publicV2Snapshot(snapshot), 200);
    await audit(c, 'volume.snapshot_create', volume.id, { snapshot_id: snapshot.id, name: body.name ?? null, api: 'v2' });
    const settled = await waitFor(() => reloadSnapshot(snapshot.id), (s) => !s || s.state !== 'creating');
    if (!settled) throw v2.internal();
    if (settled.state === 'failed') throw v2.internal('the snapshot could not be taken; delete it and try again');
    return c.json(publicV2Snapshot(settled), settled.state === 'ready' ? 201 : 202);
  }))

  // 20. Snapshots of a volume.
  .get('/:ref/snapshots', handle(async (c) => {
    const volume = await resolveRef(c);
    const rows = await db.select().from(volumeSnapshots).where(and(eq(volumeSnapshots.volumeId, volume.id), isNull(volumeSnapshots.deletedAt)))
      .orderBy(asc(volumeSnapshots.createdAt)).limit(1000);
    return c.json({ snapshots: rows.map(publicV2Snapshot) });
  }))

  // 21. Delete a snapshot.
  .delete('/:ref/snapshots/:snapshotId', handle(async (c) => {
    const volume = await resolveRef(c);
    const snapshotId = c.req.param('snapshotId');
    if (!SNAPSHOT_ID.test(snapshotId)) throw v2.notFound('snapshot');
    const [snapshot] = await db.select().from(volumeSnapshots).where(and(
      eq(volumeSnapshots.id, snapshotId), eq(volumeSnapshots.volumeId, volume.id), isNull(volumeSnapshots.deletedAt),
    )).limit(1);
    if (!snapshot) throw v2.notFound('snapshot');
    await admitSnapshotDelete(volume, snapshot);
    await audit(c, 'volume.snapshot_delete', volume.id, { snapshot_id: snapshot.id, api: 'v2' });
    const settled = await waitFor(() => reloadSnapshot(snapshot.id), (s) => !s || !!s.deletedAt || s.state !== 'deleting');
    if (!settled || settled.deletedAt) return c.body(null, 204);
    if (settled.state === 'failed') throw v2.internal('the snapshot could not be deleted; retry');
    return c.json(publicV2Snapshot(settled), 202);
  }))

  // 13-18. Batch uploads.
  .route('/:ref/uploads', volumeUploadsRoute);

/** The v2 route table, for the tenant isolation test. */
export const V2_VOLUME_ROUTES = volumesV2Route.routes;
