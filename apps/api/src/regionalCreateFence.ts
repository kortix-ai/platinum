// Internal protocol foundation only. Global admission/closure recovery and
// HTTP create integration are deliberately not enabled by these primitives.
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { DbTx } from './db/global';
import type { db } from './db/client';
import { regionalCreateGenerations as fences } from './db/schema';

export type RegionalCreateIdentity = { orgId: string; operationId: string; generation: bigint };
type FenceTx = Pick<DbTx, 'select' | 'insert' | 'update'>;
const where = (id: RegionalCreateIdentity) => and(eq(fences.orgId, id.orgId),
  eq(fences.operationId, id.operationId), eq(fences.generation, id.generation));

/** Initialization never reopens a tombstone, including when close arrived first. */
export async function initializeRegionalCreate(regionalDb: typeof db, id: RegionalCreateIdentity): Promise<boolean> {
  return regionalDb.transaction(async tx => {
    await tx.insert(fences).values(id).onConflictDoNothing();
    const [row] = await tx.select().from(fences).where(where(id)).for('update');
    return !!row && row.closedAt === null;
  });
}

/** Await BEFORE any resource effects. Keep this same tx through terminal COMMIT.
 * Missing means uninitialized, never permission to manufacture an open fence.
 * A resource pointer means recover, never re-run creation (even if deleted).
 */
export async function lockRegionalCreate(tx: FenceTx, id: RegionalCreateIdentity): Promise<{ resourceId: string | null }> {
  const [row] = await tx.select().from(fences).where(where(id)).for('update');
  if (!row) throw new Error('regional create generation not initialized');
  if (row.closedAt !== null) throw new Error('regional create generation closed');
  return { resourceId: row.resourceId };
}

/** Record on the resource's own transaction BEFORE its COMMIT, never in a tail.
 * The guarded UPDATE also serializes against close and refuses pointer overwrite.
 */
export async function recordRegionalCreate(tx: FenceTx, id: RegionalCreateIdentity, resourceId: string): Promise<void> {
  if (!resourceId) throw new Error('regional create resource identity is required');
  const rows = await tx.update(fences).set({ resourceId }).where(and(where(id),
    isNull(fences.closedAt), isNull(fences.resourceId))).returning({ resourceId: fences.resourceId });
  if (rows.length !== 1) throw new Error('regional create generation is missing, closed or already committed');
}

/** Same regional lock as create: waits through COMMIT/rollback, preserving its
 * resource pointer. Upsert creates a CLOSED tombstone if initialization is late.
 * Only a resolved transaction is closure proof; an error/timeout/lost reply is
 * unknown and must be reconciled by retrying this exact identity, not takeover.
 */
export async function closeRegionalCreate(regionalDb: typeof db, id: RegionalCreateIdentity): Promise<{ resourceId: string | null }> {
  return regionalDb.transaction(async tx => {
    const [row] = await tx.insert(fences).values({ ...id, closedAt: sql`clock_timestamp()` })
      .onConflictDoUpdate({ target: [fences.orgId, fences.operationId, fences.generation],
        set: { closedAt: sql`COALESCE(${fences.closedAt}, clock_timestamp())` } })
      .returning({ resourceId: fences.resourceId });
    if (!row) throw new Error('regional create closure returned no fence');
    return row;
  });
}
