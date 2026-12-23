// First public route consumer: preparation-free native creates only. Existing
// coordinator keys never fall back to actor-local creation, even after disable.
import type { Context } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import { db } from './db/client';
import { dbGlobal } from './db/global';
import { sandboxes, sandboxIdempotencyKeys, webhookCreateReceipts as receipts } from './db/schema';
import { regionalCreateIdempotencyEnabled, orgMayUseRegion } from './config';
import { globalCreateReceipt, createKeyReused, lockGlobalCreate } from './globalCreateReceipt';
import { admitGlobalRegionalCreate, completeGlobalRegionalCreate, type GlobalRegionalIdentity } from './globalRegionalCreate';
import { initializeRegionalCreate } from './regionalCreateFence';
import { closeRegionalCreateAtOwner } from './regionalCreateClosure';
import { canonicalJson, sha256hex, idemKeyInvalid } from './idempotency';
import { PT_REGION } from './cpRegion';
import { normalizeToPublicRegion, apiOriginForRegion, landingRegionFor } from './regions';
import { servedHere, forwardCreateToRegion, PROXY_HEADER } from './crossRegionProxy';
import { lookupFreshTemplate } from './templateLookup';
import { internalAuth } from './internalRequest';
import { confinementRoots } from './sandboxScope';
import { scopeAllows } from './scopes';
import type { AuthCtx } from './auth';
import { audit } from './audit';
import { markCreateSent } from './createCommit';
import { readTextCapped, JsonBodyTooLargeError } from './jsonBodyCap';

const contexts = new WeakMap<Request, GlobalRegionalIdentity>();
export const fencedNativeIdentity = (req: Request) => contexts.get(req);
export const fencedNativeActor = (id: GlobalRegionalIdentity) => `regional:${id.operationId}:${id.generation}`;
const ownerHere = (owner: string) => owner === (PT_REGION || 'single');
const fields = new Set(['template', 'cpu', 'ram_mb', 'disk_gb', 'name', 'region', 'runtime', 'wait']);
const reconciliation = () => Response.json({ error: 'this create key requires reconciliation; use a new key', code: 'idempotency_reconciliation_required' }, { status: 409 });

async function recover(c: Context, auth: AuthCtx, id: GlobalRegionalIdentity): Promise<Response | null> {
  // The regional pointer and original response commit with the sandbox/command.
  // An unlocked read is only recovery, never permission to create or reuse.
  const [result] = await db.select({ sandboxId: sandboxIdempotencyKeys.sandboxId, response: sandboxIdempotencyKeys.response })
    .from(sandboxIdempotencyKeys).where(and(eq(sandboxIdempotencyKeys.orgId, id.orgId),
      eq(sandboxIdempotencyKeys.actorKey, fencedNativeActor(id)), eq(sandboxIdempotencyKeys.key, id.key)));
  if (!result?.response) return null;
  const [resource] = await db.select({ id: sandboxes.id, deletedAt: sandboxes.deletedAt }).from(sandboxes)
    .where(and(eq(sandboxes.id, result.sandboxId), eq(sandboxes.orgId, auth.orgId)));
  if (!resource || resource.deletedAt) return Response.json({ error: 'the original sandbox is gone', code: 'idempotency_replay_gone' }, { status: 409 });
  // Once the regional receipt exists, finalization failure cannot turn the
  // request into another create. The next retry can finish the same identity.
  let finalized = false;
  try {
    finalized = await completeGlobalRegionalCreate(dbGlobal, id, { resourceId: result.sandboxId, status: 201, response: result.response });
  } catch {
    console.warn('[regional-create] global finalization acknowledgement unavailable; checking authoritative identity');
  }
  if (!finalized) {
    // Lost acknowledgement is unknown, never permission to answer through a
    // concurrent closure/expiry. A failed authoritative read also fails closed.
    const current = await globalCreateReceipt(dbGlobal, id.orgId, id.key);
    if (current?.operationId !== id.operationId || current.generation !== id.generation || current.ownerRegion !== id.ownerRegion
      || (current.phase !== 'active' && current.phase !== 'complete')
      || current.createdAt.getTime() <= Date.now() - 86_400_000) return reconciliation();
  }
  await audit(c, 'sandbox.create.replayed', { resourceType: 'sandbox', resourceId: result.sandboxId });
  return Response.json(result.response, { status: 201 });
}

/** Compat has no durable preparation/adapter receipt yet. Under this canary a
 * keyed compat call is refused before svc.createSandbox, including E2B cleanup.
 */
export async function unfencedCompatCreateRefused(auth: AuthCtx, key: string | undefined): Promise<boolean> {
  if (!key) return false;
  if (regionalCreateIdempotencyEnabled(auth.orgId)) return true;
  return !!(await globalCreateReceipt(dbGlobal, auth.orgId, key.trim()))?.operationId;
}

export async function withFencedNativeCreate(c: Context, inner: () => Promise<Response>): Promise<Response> {
  const auth = c.get('auth') as AuthCtx;
  const key = c.req.header('idempotency-key')?.trim();
  // In-process callers have their own ownership/recovery contracts. No HTTP
  // header can opt into this bypass: __auth is an in-process dispatcher binding.
  if (!key || idemKeyInvalid(key) || !auth?.orgId || internalAuth(c.req.raw)
    || (c.env as { __auth?: unknown } | undefined)?.__auth) return inner();
  const enabled = regionalCreateIdempotencyEnabled(auth.orgId);
  const prior = await globalCreateReceipt(dbGlobal, auth.orgId, key);
  if (!enabled && !prior?.operationId) return inner();
  c.header('Cache-Control', 'no-store');
  // Only callers with org-wide sandbox authority can replay across actors.
  if (auth.role !== 'org' || confinementRoots(auth).length
    || (auth.scopes !== undefined && !scopeAllows(auth.scopes, 'sandboxes', 'write'))) {
    return Response.json({ error: 'org-wide sandbox create authority is required', code: 'insufficient_scope' }, { status: 403 });
  }
  // Read the original once. A capped clone would tee and retain the entire
  // body for the unread original branch, defeating this memory bound.
  const request = c.req;
  if (Object.keys(request.bodyCache).length === 0) Object.assign(request.bodyCache, { text: readTextCapped(request.raw, 1024 * 1024) });
  if (Buffer.byteLength(await request.text()) > 1024 * 1024) throw new JsonBodyTooLargeError(1024 * 1024);
  const raw: unknown = await request.json();
  const hash = sha256hex(canonicalJson({ b: raw, q: new URL(c.req.url).search }));
  if (prior && (prior.operation !== 'sandbox' || prior.requestHash !== hash)) return Response.json(createKeyReused.response, { status: createKeyReused.status });
  if (prior?.operationId && (prior.phase === 'closing' || prior.phase === 'closed'
    || prior.createdAt.getTime() <= Date.now() - 86_400_000)) return reconciliation();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return Response.json({ error: 'expected create object', code: 'bad_request' }, { status: 400 });
  const body = Object.fromEntries(Object.entries(raw));
  if (Object.keys(body).some(k => !fields.has(k)) || typeof body.template !== 'string' || !body.template.startsWith('tpl_')
    || (body.runtime !== undefined && body.runtime !== 'microvm') || (body.wait !== undefined && body.wait !== false)
    || new URL(c.req.url).search !== '') {
    return Response.json({ error: 'regional create canary requires an explicit ready template and a non-waiting plain microVM create', code: 'regional_create_unsupported' }, { status: 400 });
  }
  // Resolve template placement before admission. No inline/default build,
  // profile expansion, cache leasing or volume preparation is permitted here.
  const tpl = prior?.operationId ? null : await lookupFreshTemplate(body.template, auth);
  if (!prior?.operationId && (!tpl || tpl.id !== body.template || tpl.state !== 'ready')) return Response.json({ error: 'ready template not found', code: 'not_found' }, { status: 404 });
  const requested = typeof body.region === 'string' ? normalizeToPublicRegion(body.region) : null;
  if (body.region !== undefined && !requested) return Response.json({ error: 'unknown region', code: 'bad_request' }, { status: 400 });
  const landing = landingRegionFor(requested ?? normalizeToPublicRegion(tpl?.region), PT_REGION);
  const owner = prior?.ownerRegion ?? (PT_REGION ? landing : 'single');
  if (!owner) return reconciliation();
  if (owner !== 'single' && !orgMayUseRegion(auth.orgId, owner)) return Response.json({ error: 'region is not enabled for this organization', code: 'region_not_enabled' }, { status: 403 });
  if (!ownerHere(owner)) {
    if (owner === 'single' || servedHere(owner) || c.req.header(PROXY_HEADER) === '1') return reconciliation();
    return forwardCreateToRegion(c, apiOriginForRegion(owner), owner);
  }
  if (!prior?.operationId) {
    // Cutover also requires old keyed writers paused/drained fleet-wide for
    // 24 hours (runbook). A local legacy hit is never silently re-admitted.
    const [legacy] = await db.select({ key: sandboxIdempotencyKeys.key }).from(sandboxIdempotencyKeys)
      .where(and(eq(sandboxIdempotencyKeys.orgId, auth.orgId), eq(sandboxIdempotencyKeys.key, key),
        sql`${sandboxIdempotencyKeys.actorKey} NOT LIKE 'regional:%'`,
        sql`${sandboxIdempotencyKeys.createdAt} > clock_timestamp() - interval '24 hours'`)).limit(1);
    if (legacy) return reconciliation();
  }
  // Mark before sending admission too: its global COMMIT acknowledgement can
  // be lost after the durable reservation has landed.
  markCreateSent(c);
  const admitted = await admitGlobalRegionalCreate(dbGlobal, { orgId: auth.orgId, key, operation: 'sandbox', requestHash: hash, ownerRegion: owner });
  if (admitted.kind === 'conflict') return Response.json(createKeyReused.response, { status: 422 });
  if (admitted.kind === 'archived') return Response.json({ error: 'organization is archived', code: 'org_archived' }, { status: 403 });
  if (admitted.kind === 'reconcile' || !ownerHere(admitted.identity.ownerRegion)) return reconciliation();
  const id = admitted.identity;
  const existing = await recover(c, auth, id);
  if (existing) return existing;
  if (admitted.kind === 'replay') return reconciliation();
  if (!await initializeRegionalCreate(db, id)) return reconciliation();
  contexts.set(c.req.raw, id);
  try {
    let answer: Response | undefined;
    let failure: unknown;
    try { answer = await inner(); } catch (e) { failure = e; }
    // Includes an actual terminal COMMIT whose application-return ack was lost.
    // If global finalization failed, return the same durable regional receipt.
    const recovered = await recover(c, auth, id);
    if (recovered) return recovered;
    if (failure) throw failure;
    if (answer) return answer.ok ? reconciliation() : answer;
    throw new Error('fenced native create returned no result');
  } finally { contexts.delete(c.req.raw); }
}

/** Erasure prerequisite, NOT an ordinary best-effort erasure step. Each owner
 * closes its own generations; home may scrub receipts only once ALL are closed.
 * Archived admission is serialized under the same global org lock.
 */
export async function closeNativeCreatesForErasure(orgId: string, home: boolean): Promise<void> {
  const selected = await dbGlobal.transaction(async tx => {
    await lockGlobalCreate(tx, orgId);
    const [archived] = await tx.execute(sql`SELECT 1 FROM org_tombstones WHERE org_id=${orgId}`);
    if (!archived) throw new Error('create erasure barrier requires archived org');
    const rows = await tx.select().from(receipts).where(and(eq(receipts.orgId, orgId), sql`${receipts.operationId} IS NOT NULL`));
    for (const row of rows) if (row.phase !== 'closed' && (home || ownerHere(row.ownerRegion ?? ''))) {
      await tx.update(receipts).set({ phase: 'closing' }).where(and(eq(receipts.orgId, orgId), eq(receipts.key, row.key), eq(receipts.operationId, row.operationId ?? '')));
    }
    return rows;
  });
  for (const row of selected) {
    if (row.phase === 'closed' || (!home && !ownerHere(row.ownerRegion ?? ''))) continue;
    if (row.operation !== 'sandbox') throw new Error('regional erasure has no preparation-retirement protocol for this operation');
    if (!row.operationId || !row.generation || !row.ownerRegion) throw new Error('incomplete regional erasure identity');
    // Home resolves a foreign owner through the authenticated owner CP; a local
    // owner closes its own database. A failed/lost acknowledgement aborts the
    // pass and stays closing, never closed-empty or eligible for reuse.
    const closed = await closeRegionalCreateAtOwner({ orgId, operationId: row.operationId,
      generation: row.generation, ownerRegion: row.ownerRegion });
    // Never accept a 200 from an owner that reports no fence or another pointer
    // for a create whose committed resource this receipt already recorded.
    if (row.webhookId && closed.resourceId !== row.webhookId)
      throw new Error('owner closure does not match the recorded create resource');
    await dbGlobal.update(receipts).set({ phase: 'closed' })
      .where(and(eq(receipts.orgId, orgId), eq(receipts.key, row.key),
      eq(receipts.operationId, row.operationId), eq(receipts.generation, row.generation), eq(receipts.phase, 'closing')));
  }
  if (home) {
    const [open] = await dbGlobal.select({ key: receipts.key }).from(receipts).where(and(eq(receipts.orgId, orgId),
      sql`${receipts.operationId} IS NOT NULL AND ${receipts.phase} <> 'closed'`)).limit(1);
    if (open) throw new Error('regional create erasure is waiting for owning region closure');
  }
}
