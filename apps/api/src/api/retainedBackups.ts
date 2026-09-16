import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { and, desc, eq, lt, sql } from 'drizzle-orm';
import type { AuthCtx } from '../auth';
import { db } from '../db/client';
import { creditGateBlockReason } from '../billingGate';
import { audit } from '../audit';
import { retainedSandboxBackups, sandboxes } from '../db/schema';
import { orgScope } from './_helpers';
import { MAX_RETAINED_BACKUP_BYTES, normalizedBackupEtag, openRetainedBackupStorage, retainedObjectMatches, type RetainedBackupStorage } from '../retainedBackupStorage';

type Backup = typeof retainedSandboxBackups.$inferSelect;
const publicBackup = (row: Backup) => ({
  id: row.id, sandbox_id: row.sandboxId, name: row.name, size_bytes: row.sizeBytes,
  state: row.state, created_at: row.createdAt, ready_at: row.readyAt, deleted_at: row.deletedAt,
});
const input = z.object({ sandbox_id: z.string().min(1).max(128), name: z.string().trim().min(1).max(200).optional(), idempotency_key: z.string().min(1).max(200) }).strict();

export function buildRetainedBackupsRoute(openStorage: () => RetainedBackupStorage | null = openRetainedBackupStorage) {
  const route = new Hono<{ Variables: { auth: AuthCtx } }>();
  route.use('*', async (c, next) => {
    if (c.get('auth').role === 'host' || c.get('auth').hostId) return c.json({ error: 'forbidden' }, 403);
    await next();
  });
  const find = async (auth: AuthCtx, id: string) => (await db.select().from(retainedSandboxBackups).where(and(eq(retainedSandboxBackups.id, id), orgScope(auth, retainedSandboxBackups))).limit(1))[0];
  // Pending is committed before provider mutation. Replaying after a lost copy
  // response verifies the immutable destination, never the mutable latest pointer.
  const complete = async (auth: AuthCtx, id: string, storage: RetainedBackupStorage): Promise<Backup | undefined> => db.transaction(async (tx) => {
    const lock = await tx.execute(sql`SELECT pg_try_advisory_xact_lock(hashtext(${'retained-backup:' + id})) AS acquired`);
    if (!(lock as any)[0]?.acquired) throw new HTTPException(409, { message: 'Retained backup operation in progress; retry' });
    const [row] = await tx.select().from(retainedSandboxBackups).where(and(eq(retainedSandboxBackups.id, id), orgScope(auth, retainedSandboxBackups))).for('update');
    if (!row || row.state !== 'pending') return row;
    const fail = async () => (await tx.update(retainedSandboxBackups).set({ state: 'failed' }).where(eq(retainedSandboxBackups.id, row.id)).returning())[0];
    const existing = await storage.stat(row.bucket, row.objectKey);
    if (existing && !retainedObjectMatches(existing, row)) return fail();
    if (!existing) {
      const source = await storage.stat(row.bucket, row.sourceKey);
      if (!source || source.etag !== row.sourceEtag || source.size !== row.sizeBytes) return fail();
      const copied = await storage.copy(row.bucket, row.sourceKey, row.objectKey, row.sourceEtag, row.id);
      const proof = await storage.stat(row.bucket, row.objectKey);
      if (!retainedObjectMatches(proof, row) || proof?.etag !== copied.etag) return fail();
    }
    const [ready] = await tx.update(retainedSandboxBackups).set({ state: 'ready', readyAt: new Date() }).where(eq(retainedSandboxBackups.id, row.id)).returning();
    return ready;
  });
  route.get('/', async (c) => {
    const cursor = c.req.query('cursor');
    const rows = await db.select().from(retainedSandboxBackups).where(and(orgScope(c.get('auth'), retainedSandboxBackups), cursor ? lt(retainedSandboxBackups.id, cursor) : undefined)).orderBy(desc(retainedSandboxBackups.id)).limit(101);
    return c.json({ backups: rows.slice(0, 100).map(publicBackup), next_cursor: rows.length > 100 ? rows[99].id : null });
  });
  route.get('/:id', async (c) => {
    const row = await find(c.get('auth'), c.req.param('id'));
    return row ? c.json(publicBackup(row)) : c.json({ error: 'not_found' }, 404);
  });
  route.get('/:id/download', async (c) => {
    const row = await find(c.get('auth'), c.req.param('id'));
    if (!row) return c.json({ error: 'not_found' }, 404);
    if (row.state !== 'ready') return c.json({ error: 'backup_not_ready' }, 409);
    const storage = openStorage();
    if (!storage) return c.json({ error: 'backup_storage_unavailable' }, 503);
    try {
      const response = await storage.read(row.bucket, row.objectKey);
      if (!response.ok || !response.body) return c.json({ error: 'backup_storage_unavailable' }, 503);
      return new Response(response.body, { headers: { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${row.id}.tar.zst"`, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' } });
    } catch { return c.json({ error: 'backup_storage_unavailable' }, 503); }
  });
  route.post('/', async (c) => {
    const parsed = input.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'invalid_body' }, 400);
    const auth = c.get('auth');
    const body = parsed.data;
    const id = 'rb_' + createHash('sha256').update(JSON.stringify([auth.orgId, body.idempotency_key])).digest('hex');
    let row = await find(auth, id);
    if (row && (row.sandboxId !== body.sandbox_id || row.name !== (body.name ?? null))) return c.json({ error: 'idempotency_key_conflict' }, 409);
    if (row && row.state !== 'pending') return c.json(publicBackup(row));
    const storage = openStorage();
    if (!storage) return c.json({ error: 'backup_storage_unavailable' }, 503);
    if (!row) {
      const [sandbox] = await db.select().from(sandboxes).where(and(eq(sandboxes.id, body.sandbox_id), orgScope(auth, sandboxes))).limit(1);
      if (!sandbox || sandbox.deletedAt || sandbox.state === 'deleted') return c.json({ error: 'sandbox_not_found' }, 404);
      const gate = await creditGateBlockReason(sandbox.orgId);
      if (gate) return c.json({ error: gate }, gate === 'org_deleted' ? 410 : gate === 'org_suspended' ? 403 : 402);
      if (sandbox.backupState !== 'completed' || !sandbox.backupS3Key) return c.json({ error: 'completed_backup_required' }, 409);
      const bucket = sandbox.backupS3Bucket || storage.bucket;
      let source;
      try { source = await storage.stat(bucket, sandbox.backupS3Key); } catch { return c.json({ error: 'backup_storage_unavailable' }, 503); }
      if (!source) return c.json({ error: 'backup_missing' }, 409);
      if (sandbox.backupS3Etag && normalizedBackupEtag(sandbox.backupS3Etag) !== source.etag) return c.json({ error: 'backup_changed_retry' }, 409);
      if (source.size > MAX_RETAINED_BACKUP_BYTES) return c.json({ error: 'backup_exceeds_retention_copy_limit', max_bytes: MAX_RETAINED_BACKUP_BYTES }, 413);
      const objectKey = [storage.prefix, 'retained-backups', encodeURIComponent(sandbox.orgId), id].filter(Boolean).join('/');
      await db.insert(retainedSandboxBackups).values({ id, orgId: sandbox.orgId, sandboxId: sandbox.id, name: body.name ?? null, bucket, objectKey, sourceKey: sandbox.backupS3Key, sourceEtag: source.etag, sizeBytes: source.size, state: 'pending' }).onConflictDoNothing();
      row = await find(auth, id);
      if (!row || row.sandboxId !== body.sandbox_id || row.name !== (body.name ?? null)) return c.json({ error: 'idempotency_key_conflict' }, 409);
    }
    const gate = await creditGateBlockReason(row.orgId);
    if (gate) return c.json({ error: gate }, gate === 'org_deleted' ? 410 : gate === 'org_suspended' ? 403 : 402);
    await audit(c, 'retained_backup.retain', { resourceType: 'retained_backup', resourceId: id, orgId: row.orgId });
    try {
      const result = await complete(auth, id, storage);
      return c.json(publicBackup(result!), result?.state === 'ready' ? 201 : result?.state === 'failed' ? 409 : 202);
    } catch { return c.json({ ...publicBackup(row), error: 'retention_pending_retry', retry_url: `/v1/retained-backups/${id}/retry` }, 202); }
  });
  route.post('/:id/retry', async (c) => {
    const row = await find(c.get('auth'), c.req.param('id'));
    if (!row) return c.json({ error: 'not_found' }, 404);
    if (row.state !== 'pending') return c.json(publicBackup(row), row.state === 'ready' ? 200 : 409);
    const gate = await creditGateBlockReason(row.orgId);
    if (gate) return c.json({ error: gate }, gate === 'org_deleted' ? 410 : gate === 'org_suspended' ? 403 : 402);
    const storage = openStorage();
    if (!storage) return c.json({ error: 'backup_storage_unavailable' }, 503);
    await audit(c, 'retained_backup.retry', { resourceType: 'retained_backup', resourceId: row.id, orgId: row.orgId });
    try {
      const result = (await complete(c.get('auth'), row.id, storage))!;
      return c.json(publicBackup(result), result.state === 'failed' ? 409 : 200);
    }
    catch { return c.json({ ...publicBackup(row), error: 'retention_pending_retry' }, 202); }
  });
  route.delete('/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    // Commit the billing stop before touching storage; failures retain a durable
    // deleting row, and DELETE retries the same immutable key.
    const row = await db.transaction(async (tx) => {
      const lock = await tx.execute(sql`SELECT pg_try_advisory_xact_lock(hashtext(${'retained-backup:' + id})) AS acquired`);
      if (!(lock as any)[0]?.acquired) throw new HTTPException(409, { message: 'Retained backup operation in progress; retry' });
      const [found] = await tx.select().from(retainedSandboxBackups).where(and(eq(retainedSandboxBackups.id, id), orgScope(auth, retainedSandboxBackups))).for('update');
      if (!found || found.state === 'deleted' || found.state === 'deleting') return found;
      return (await tx.update(retainedSandboxBackups).set({ state: 'deleting' }).where(eq(retainedSandboxBackups.id, id)).returning())[0];
    });
    if (!row) return c.json({ error: 'not_found' }, 404);
    if (row.state === 'deleted') return c.json(publicBackup(row));
    await audit(c, 'retained_backup.delete', { resourceType: 'retained_backup', resourceId: row.id, orgId: row.orgId });
    const storage = openStorage();
    if (!storage) return c.json({ ...publicBackup(row), error: 'deletion_pending_retry' }, 202);
    try {
      const deleted = await db.transaction(async (tx) => {
        const lock = await tx.execute(sql`SELECT pg_try_advisory_xact_lock(hashtext(${'retained-backup:' + id})) AS acquired`);
        if (!(lock as any)[0]?.acquired) throw new HTTPException(409, { message: 'Retained backup operation in progress; retry' });
        await storage.delete(row.bucket, row.objectKey);
        if (await storage.stat(row.bucket, row.objectKey)) throw new Error('Backup deletion not yet visible');
        // DESTROY(retained-backup-user-delete): this explicit retained copy is confirmed absent.
        return (await tx.update(retainedSandboxBackups).set({ state: 'deleted', deletedAt: new Date() }).where(eq(retainedSandboxBackups.id, id)).returning())[0];
      });
      return c.json(publicBackup(deleted));
    } catch { return c.json({ ...publicBackup(row), error: 'deletion_pending_retry' }, 202); }
  });
  return route;
}
export const retainedBackupsRoute = buildRetainedBackupsRoute();
