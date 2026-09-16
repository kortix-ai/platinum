import { Hono } from 'hono';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from './db/client';
import { sandboxes, snapshots } from './db/schema';
import { orgScope } from './api/_helpers';
import { creditGateBlockReason } from './billingGate';
import { audit } from './audit';

// Existing snapshots predate explicit retention attribution. An owner may opt
// one in without recapturing it; ordinary stop/fork recovery snapshots remain
// included. Deleting the snapshot, rather than unmarking it, ends retention.
export const snapshotRetentionRoute = new Hono<{ Variables: { auth: any } }>()
  .post('/:id/snapshots/:snapId/retain', async (c) => {
    const auth = c.get('auth');
    if (auth.role === 'host' || auth.hostId) return c.json({ error: 'forbidden' }, 403);
    const id = c.req.param('id');
    const snapId = c.req.param('snapId');
    const retained = await db.transaction(async (tx) => {
      const [sandbox] = await tx.select().from(sandboxes).where(and(
        eq(sandboxes.id, id), orgScope(auth, sandboxes), isNull(sandboxes.deletedAt),
      )).limit(1).for('update');
      if (!sandbox) return { status: 404, code: 'sandbox_not_found' } as const;
      const [snapshot] = await tx.select().from(snapshots).where(and(
        eq(snapshots.id, snapId), eq(snapshots.sandboxId, id),
      )).limit(1).for('update');
      if (!snapshot) return { status: 404, code: 'snapshot_not_found' } as const;
      if (!snapshot.billingRetained) {
        const block = await creditGateBlockReason(sandbox.orgId);
        if (block) return { status: block === 'org_deleted' ? 410 : block === 'org_suspended' ? 403 : 402, code: block } as const;
        await tx.update(snapshots).set({ billingRetained: true }).where(eq(snapshots.id, snapId));
      }
      return { status: 200, snapshot: { ...snapshot, billingRetained: true } } as const;
    });
    if ('code' in retained) return c.json({ error: retained.code, code: retained.code }, retained.status as 402 | 403 | 404 | 410);
    await audit(c, 'snapshot.retain', { resourceType: 'snapshot', resourceId: snapId });
    return c.json(retained.snapshot);
  });
