import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import { db } from './db/client';
import { retainedSandboxBackups } from './db/schema';
import { openRetainedBackupStorage, type RetainedBackupStorage } from './retainedBackupStorage';

// Deleted rows are durable tombstones: an S3 CopyObject can finish after its
// caller timed out and after an earlier DELETE. Revisiting tombstones removes
// those late objects without reactivating their storage billing.
export function makeRetainedBackupDeletionReconciler(openStorage: () => RetainedBackupStorage | null = openRetainedBackupStorage) {
  let cursor: string | null = null;
  let running = false;
  return async (limit = 25): Promise<{ scanned: number; deleted: number; failed: number }> => {
    const result = { scanned: 0, deleted: 0, failed: 0 };
    if (running) return result;
    const storage = openStorage();
    if (!storage) return result;
    running = true;
    try {
      const rows = await db.select().from(retainedSandboxBackups).where(and(inArray(retainedSandboxBackups.state, ['deleting', 'deleted']), cursor ? gt(retainedSandboxBackups.id, cursor) : undefined)).orderBy(asc(retainedSandboxBackups.id)).limit(Math.max(1, Math.min(100, limit)));
      if (!rows.length) { cursor = null; return result; }
      const deadline = Date.now() + 40_000;
      for (const row of rows) {
        if (Date.now() > deadline) break;
        cursor = row.id;
        result.scanned++;
        try {
          await db.transaction(async (tx) => {
            const lock = await tx.execute(sql`SELECT pg_try_advisory_xact_lock(hashtext(${'retained-backup:' + row.id})) AS acquired`);
            if (!(lock as any)[0]?.acquired) return;
            if (await storage.stat(row.bucket, row.objectKey)) {
              await storage.delete(row.bucket, row.objectKey);
              if (await storage.stat(row.bucket, row.objectKey)) throw new Error('Retained backup deletion not visible');
              result.deleted++;
            }
            // DESTROY(retained-backup-delete-reconcile): only completes a requested copy deletion.
            if (row.state === 'deleting') await tx.update(retainedSandboxBackups).set({ state: 'deleted', deletedAt: new Date() }).where(and(eq(retainedSandboxBackups.id, row.id), eq(retainedSandboxBackups.state, 'deleting')));
          });
        } catch { result.failed++; }
      }
      return result;
    } finally { running = false; }
  };
}
export const reconcileRetainedBackupDeletions = makeRetainedBackupDeletionReconciler();
