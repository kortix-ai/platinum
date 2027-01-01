// Global coordinator, consumed by the restricted native create canary.
// Never retain a global transaction while invoking a regional database.
import { and, eq, or, sql } from 'drizzle-orm';
import { dbGlobal } from './db/global';
import type { db } from './db/client';
import { webhookCreateReceipts as receipts } from './db/schema';
import { lockGlobalCreate } from './globalCreateReceipt';
import { closeRegionalCreate, type RegionalCreateIdentity } from './regionalCreateFence';

type GlobalDb = typeof dbGlobal;
export type GlobalRegionalIdentity = RegionalCreateIdentity & { key: string; ownerRegion: string };
type Request = { orgId: string; key: string; operation: 'sandbox' | 'daytona' | 'e2b'; requestHash: string; ownerRegion: string };
const where = (id: GlobalRegionalIdentity) => and(eq(receipts.orgId, id.orgId), eq(receipts.key, id.key),
  eq(receipts.operationId, id.operationId), eq(receipts.generation, id.generation), eq(receipts.ownerRegion, id.ownerRegion));
function identity(row: typeof receipts.$inferSelect): GlobalRegionalIdentity {
  if (!row.operationId || !row.generation || !row.ownerRegion) throw new Error('incomplete regional create coordinator identity');
  return { orgId: row.orgId, key: row.key, operationId: row.operationId, generation: row.generation, ownerRegion: row.ownerRegion };
}

/** A short admission, not permission to repeat preparation or resource effects.
 * The owning region must initialize and lock the regional fence before effects.
 * Closed committed generations require recovery/reconciliation, not auto-reuse.
 */
export async function admitGlobalRegionalCreate(globalDb: GlobalDb, request: Request) {
  if (!request.orgId || !request.key || !request.requestHash || !request.ownerRegion) throw new Error('create admission identity is required');
  return globalDb.transaction(async tx => {
    await lockGlobalCreate(tx, request.orgId);
    // Authoritative writer read, serialized with the erasure admission barrier.
    const [archived] = await tx.execute(sql`SELECT 1 FROM org_tombstones WHERE org_id = ${request.orgId}`);
    if (archived) return { kind: 'archived' as const };
    const [prior] = await tx.select({ row: receipts,
      expired: sql<boolean>`${receipts.createdAt} <= clock_timestamp() - interval '24 hours'`,
    }).from(receipts).where(and(eq(receipts.orgId, request.orgId), eq(receipts.key, request.key)));
    if (prior) {
      const row = prior.row;
      if (row.operationId) {
        const id = identity(row);
        if (!prior.expired || row.phase !== 'closed' || row.webhookId !== '') {
          if (prior.expired || row.phase === 'closing' || row.phase === 'closed') return { kind: 'reconcile' as const, identity: id, resourceId: row.webhookId || null };
          if (row.operation !== request.operation || row.requestHash !== request.requestHash) return { kind: 'conflict' as const };
          if (row.phase === 'complete') return { kind: 'replay' as const, identity: id, status: row.responseStatus, response: row.response };
          return { kind: 'pending' as const, identity: id };
        }
      } else if (!prior.expired) return { kind: 'conflict' as const };
    }
    const generation = prior?.row.generation ? prior.row.generation + 1n : 1n;
    const id = { orgId: request.orgId, key: request.key, operationId: crypto.randomUUID(), generation, ownerRegion: request.ownerRegion };
    // Legacy NOT NULL columns remain compatible with deployed secret/webhook
    // writers; these empty values are never a completed outward response.
    const values = { ...request, ...id, phase: 'active' as const, webhookId: '', response: {}, responseStatus: null, createdAt: sql`clock_timestamp()` };
    await tx.insert(receipts).values(values).onConflictDoUpdate({ target: [receipts.orgId, receipts.key], set: values });
    return { kind: 'admitted' as const, identity: id };
  });
}

/** Finalization is immutable, including when a COMMIT acknowledgement is lost.
 * Only safe public projections belong here, never bearer tokens or plaintext credentials.
 */
export async function completeGlobalRegionalCreate(globalDb: GlobalDb, id: GlobalRegionalIdentity,
  result: { resourceId: string; status: number; response: Record<string, unknown> }): Promise<boolean> {
  if (!result.resourceId || !Number.isInteger(result.status) || result.status < 200 || result.status > 599) throw new Error('invalid create result');
  const rows = await globalDb.update(receipts).set({ phase: 'complete', webhookId: result.resourceId,
    responseStatus: result.status, response: result.response }).where(and(where(id), eq(receipts.phase, 'active'),
      sql`${receipts.createdAt} > clock_timestamp() - interval '24 hours'`)).returning({ key: receipts.key });
  return rows.length === 1;
}

/** Mark closing globally, COMMIT, then wait on the owning regional resource lock.
 * selectRegion must resolve the authoritative database for the stored owner, never
 * ingress/replica fallback. A rejection (including lost acknowledgement) cannot
 * publish closed or authorize another generation. Retrying this exact id is safe.
 */
export async function closeGlobalRegionalCreate(globalDb: GlobalDb, id: GlobalRegionalIdentity,
  selectRegion: (ownerRegion: string) => Promise<typeof db>,
  retirePreparation: (identity: GlobalRegionalIdentity) => Promise<void>): Promise<{ resourceId: string | null } | null> {
  const selected = await globalDb.transaction(async tx => {
    await lockGlobalCreate(tx, id.orgId);
    const rows = await tx.update(receipts).set({ phase: 'closing' }).where(where(id)).returning({ key: receipts.key });
    return rows.length === 1;
  });
  if (!selected) return null;
  const closed = await closeRegionalCreate(await selectRegion(id.ownerRegion), id);
  // Closing an empty resource fence is not proof that runner/cache/build/root
  // preparation is retired. Its durable recovery barrier must acknowledge too.
  if (!closed.resourceId) await retirePreparation(id);
  const rows = await globalDb.update(receipts).set({ phase: 'closed',
    // Never discard previously finalized evidence if the owner database is
    // misconfigured or its fence was unexpectedly absent.
    webhookId: closed.resourceId ?? sql`${receipts.webhookId}`,
    response: sql`CASE WHEN ${receipts.createdAt} <= clock_timestamp() - interval '24 hours' THEN '{}'::jsonb ELSE ${receipts.response} END`,
    responseStatus: sql`CASE WHEN ${receipts.createdAt} <= clock_timestamp() - interval '24 hours' THEN NULL ELSE ${receipts.responseStatus} END` })
    .where(and(where(id), eq(receipts.phase, 'closing'),
      closed.resourceId ? or(eq(receipts.webhookId, ''), eq(receipts.webhookId, closed.resourceId)) : undefined))
    .returning({ resourceId: receipts.webhookId });
  return rows.length === 1 ? { resourceId: rows[0]?.resourceId || null } : null;
}
