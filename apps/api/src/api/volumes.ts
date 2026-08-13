// Volume API — persistent volumes attached to sandboxes.
// v1: local NVMe sparse file per volume, single-attach.
// Survives sandbox stop/start because the file lives at /var/platinum/data/volumes/<id>.ext4
// and is referenced by the sandbox's host_commands payload at create time.

import { Hono } from 'hono';
import { z } from 'zod';
import { ulid } from 'ulid';
import { db } from '../db/client';
import { volumes, hosts, sandboxes } from '../db/schema';
import { audit as writeAudit } from '../audit';
import { eq, and, sql as sqlExpr, desc } from 'drizzle-orm';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { orgScope, waitForCommand } from './_helpers';
import type { AuthCtx } from '../auth';

const CreateBody = z.object({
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

    await db.insert(volumes).values({
      id, orgId: auth.orgId, hostId: host.id,
      sizeGb: body.size_gb, mountPath: body.mount_path,
      state: 'pending',
    });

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
        const attachCmdId = await enqueueHostCommand({
          hostId: host.id, sandboxId: body.sandbox_id, op: 'volume.attach',
          payload: { sandboxId: body.sandbox_id, volumeId: id, backingPath, mountPath: body.mount_path },
        });
        const aCmd = await waitForCommand(attachCmdId, 30_000);
        const baseResp = { id, size_gb: body.size_gb, mount_path: body.mount_path, host_id: host.id };
        if (!aCmd) return c.json({ ...baseResp, state: 'available', auto_attach: { ok: false, error_code: 'ATTACH_TIMEOUT', detail: 'attach did not complete within 30s' } }, 207);
        if (aCmd.status === 'failed') return c.json({ ...baseResp, state: 'available', auto_attach: { ok: false, error_code: 'ATTACH_FAILED', detail: aCmd.errorMessage ?? 'unknown' } }, 207);
        const aResult = (aCmd.result ?? {}) as any;
        await db.update(volumes).set({
          state: 'attached', attachedTo: body.sandbox_id,
          attachedDevicePath: aResult.device_path ?? null,
          attachedAt: new Date(),
        }).where(eq(volumes.id, id));
        await audit(auth, 'volume.attach', id, c);
        return c.json({ ...baseResp, state: 'attached', attached_to: body.sandbox_id, device_path: aResult.device_path, auto_attach: { ok: true } });
      }
      // Sandbox provided but not eligible (deleted, wrong host, not running).
      // Volume is still created; caller can use /attach when ready.
      return c.json({
        id, size_gb: body.size_gb, state: 'available',
        mount_path: body.mount_path, host_id: host.id,
        auto_attach: { ok: false, error_code: 'SANDBOX_NOT_ELIGIBLE',
          detail: sbx ? `sandbox state=${sbx.state} host=${sbx.hostId} (expected running on ${host.id})` : 'sandbox not found' },
      }, 207);
    }
    return c.json({ id, size_gb: body.size_gb, state: 'available', mount_path: body.mount_path, host_id: host.id });
  })

  .get('/', async (c) => {
    const auth = c.get('auth');
    const includeDeleted = c.req.query('include_deleted') === 'true';
    const scope = orgScope(auth, volumes);
    const where = includeDeleted ? scope : and(scope, sqlExpr`deleted_at IS NULL`)!;
    const rows = await db.select().from(volumes).where(where).orderBy(desc(volumes.createdAt)).limit(200);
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

  // Hot-attach a volume to a running sandbox. Both must live on the same
  // host (the volume's backing file is host-local). CH adds a virtio-blk
  // device, guest mounts it, control plane bumps state→attached and stores
  // the assigned device path so /detach can reverse it.
  .post('/:id/attach', async (c) => {
    const auth = c.get('auth');
    const body = z.object({
      sandbox_id: z.string().min(1),
      mount_path: z.string().min(1).max(255).default('/mnt/data'),
    }).parse(await c.req.json().catch(() => ({})));

    const [v] = await db.select().from(volumes).where(and(
      eq(volumes.id, c.req.param('id')),
      orgScope(auth, volumes),
    )).limit(1);
    if (!v || v.deletedAt) return c.json({ error: 'volume not found' }, 404);
    if (v.state !== 'available') return c.json({ error: 'volume not available', state: v.state, attached_to: v.attachedTo }, 409);
    if (!v.backingPath) return c.json({ error: 'volume has no backing file (was create successful?)' }, 409);

    const [sbx] = await db.select().from(sandboxes).where(and(
      eq(sandboxes.id, body.sandbox_id),
      orgScope(auth, sandboxes),
    )).limit(1);
    if (!sbx || sbx.deletedAt) return c.json({ error: 'sandbox not found' }, 404);
    if (sbx.state !== 'running') return c.json({ error: 'sandbox not running', state: sbx.state }, 409);
    if (sbx.hostId !== v.hostId) {
      return c.json({ error: 'volume on different host', volume_host: v.hostId, sandbox_host: sbx.hostId }, 409);
    }

    const cmdId = await enqueueHostCommand({
      hostId: v.hostId!, sandboxId: body.sandbox_id, op: 'volume.attach',
      payload: { sandboxId: body.sandbox_id, volumeId: v.id, backingPath: v.backingPath, mountPath: body.mount_path },
    });
    // Synchronously wait for the attach (~1s typical: ch-remote + guest mount).
    const cmd = await waitForCommand(cmdId, 30_000);
    if (!cmd) return c.json({ error: 'attach timed out (host agent not responding)' }, 504);
    if (cmd.status === 'failed') return c.json({ error: 'attach failed', detail: cmd.errorMessage }, 500);
    const r = (cmd.result ?? {}) as any;
    await db.update(volumes).set({
      state: 'attached', attachedTo: body.sandbox_id,
      attachedDevicePath: r.device_path ?? null,
      attachedAt: new Date(),
      mountPath: body.mount_path,
    }).where(eq(volumes.id, v.id));
    await audit(auth, 'volume.attach', v.id, c);
    return c.json({ id: v.id, sandbox_id: body.sandbox_id, mount_path: body.mount_path, device_path: r.device_path });
  })

  .post('/:id/detach', async (c) => {
    const auth = c.get('auth');
    const [v] = await db.select().from(volumes).where(and(
      eq(volumes.id, c.req.param('id')),
      orgScope(auth, volumes),
    )).limit(1);
    if (!v) return c.json({ error: 'volume not found' }, 404);
    if (!v.attachedTo) return c.json({ error: 'not attached', volume_id: v.id }, 409);

    const cmdId = await enqueueHostCommand({
      hostId: v.hostId!, sandboxId: v.attachedTo, op: 'volume.detach',
      payload: { sandboxId: v.attachedTo, volumeId: v.id, mountPath: v.mountPath ?? '/mnt/data', devicePath: v.attachedDevicePath ?? '' },
    });
    const cmd = await waitForCommand(cmdId, 30_000);
    if (!cmd) return c.json({ error: 'detach timed out' }, 504);
    if (cmd.status === 'failed') return c.json({ error: 'detach failed', detail: cmd.errorMessage }, 500);
    await db.update(volumes).set({
      state: 'available', attachedTo: null,
      attachedDevicePath: null, attachedAt: null,
    }).where(eq(volumes.id, v.id));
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
    if (v.attachedTo) return c.json({ error: 'volume attached to sandbox', sandbox_id: v.attachedTo }, 409);
    await enqueueHostCommand({
      hostId: v.hostId!, sandboxId: null,
      op: 'volume.delete',
      payload: { volumeId: id, backingPath: v.backingPath },
    });
    // DESTROY(volume-delete): a volume row, not a sandbox; the owner asked.
    await db.update(volumes).set({ deletedAt: new Date(), state: 'deleted' }).where(eq(volumes.id, id));
    await audit(auth, 'volume.delete', id, c);
    return c.json({ id, state: 'deleted' });
  });

// Thin shim over the central helper so the five call-sites keep their shape.
// sync: volume lifecycle events keep the committed-before-response guarantee.
async function audit(_auth: AuthCtx, action: string, resourceId: string, c: any) {
  await writeAudit(c, action, { resourceType: 'volume', resourceId, sync: true });
}
