// Regional L2 CAS cache-node registry and machine enrollment.
//
// Security boundaries:
//   - cache nodes are NOT compute hosts and can never be scheduler candidates;
//   - ctok_ enrollment credentials are single-use and stored only as SHA-256;
//   - the returned pt_live_ credential is node-scoped and is accepted only by
//     cacheConfinement's register/heartbeat allow-list;
//   - that node credential is NOT the data-plane bearer used by compute hosts;
//   - no S3 credential, installer command containing a secret, or query-string
//     secret is produced by these routes.

import { Hono } from 'hono';
import { z } from 'zod';
import { ulid } from 'ulid';
import { isIP } from 'node:net';
import { and, desc, eq, gt, isNull, ne, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { apiKeys, cacheNodeBootstrapTokens, cacheNodes } from '../db/schema';
import { b32, sha256Hex } from '../crypto';
import { getAdminOrgId, type AuthCtx } from '../auth';
import { audit } from '../audit';
import { authCacheKey, evict } from '../authCache';
import { CACHE_GRANT_PURPOSE, cacheGrantPublicKeys } from '../cacheGrant';

const TOKEN_TTL_S = 24 * 60 * 60;
const TOKEN_MAX_TTL_S = 7 * 24 * 60 * 60;
// One explicit product ceiling shared with cache-agent's
// regionalcache.MaxSupportedCapacityBytes and the installer. This admits the
// current 7.68 TB class while rejecting impossible enrollment claims before a
// one-time token can be minted or consumed.
export const CACHE_NODE_MAX_CAPACITY_BYTES = 32_000_000_000_000;
export const CACHE_NODE_CAPACITY_SCHEMA = z.number().int().positive().max(CACHE_NODE_MAX_CAPACITY_BYTES);

function requireAdmin(c: any) {
  const auth = c.get('auth') as AuthCtx | undefined;
  return auth?.role === 'admin' ? null : c.json({ error: 'super-admin only' }, 403);
}

/**
 * Canonicalise and validate the cache data endpoint operators pre-authorise.
 * HTTPS is valid everywhere. Plain HTTP is restricted to the local process:
 * RFC1918 and provider-private networks are still networks, where enrollment
 * identities and short-lived grants can be observed or modified. Credentials,
 * query and fragment are rejected because an endpoint is configuration, never
 * a secret container.
 */
export function normalizeCacheEndpoint(raw: string): string {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error('endpoint must be an absolute http(s) URL'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('endpoint must use http or https');
  if (u.username || u.password) throw new Error('endpoint must not contain credentials');
  if (u.search || u.hash) throw new Error('endpoint must not contain query parameters or a fragment');
  if (u.pathname !== '/' && u.pathname !== '') throw new Error('endpoint must not contain a path');
  if (u.protocol === 'http:') {
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const literalLoopback = (isIP(host) === 4 && host.startsWith('127.')) || (isIP(host) === 6 && host === '::1');
    if (!literalLoopback) {
      throw new Error('plain HTTP cache endpoints are allowed only on a literal loopback IP');
    }
  }
  return `${u.protocol}//${u.host}`;
}

/**
 * Public verifier material pinned by a cache node during authenticated
 * enrollment. Production deliberately has no process-local fallback: if the
 * stable signing seed is absent or malformed, registration must remain
 * retryable and must not consume the one-time enrollment credential.
 */
export function cacheGrantEnrollmentIdentity(): {
  data_plane_grant_public_key: string;
  data_plane_grant_active_kid: string;
  data_plane_grant_public_keys: Array<{ kid: string; public_key: string }>;
  data_plane_grant_purpose: typeof CACHE_GRANT_PURPOSE;
} | null {
  const publicKeys = cacheGrantPublicKeys();
  const active = publicKeys[0];
  if (!active) return null;
  return {
    // The singular field is retained for an orderly agent rollout. New agents
    // pin the versioned keyring; old agents continue to pin the active key.
    data_plane_grant_public_key: active.public_key,
    data_plane_grant_active_kid: active.kid,
    data_plane_grant_public_keys: publicKeys,
    data_plane_grant_purpose: CACHE_GRANT_PURPOSE,
  };
}

/**
 * Enrollment records the operator's intended ready state, but it is not proof
 * that the cache service is reachable yet. Topology only admits ready nodes
 * with a fresh heartbeat, so a null heartbeat keeps a half-installed node out
 * of discovery until its agent completes the first real health report.
 */
export function cacheNodeEnrollmentReadiness(): {
  state: 'ready';
  lastHeartbeat: null;
} {
  return { state: 'ready', lastHeartbeat: null };
}

/**
 * Draining removes a node from new topology, but does not tear down requests
 * whose at-most-45-second grant was already issued. Disabled is the immediate
 * security/incident stop and must close the data plane on the next heartbeat.
 */
export function cacheNodeShouldServeData(state: string): boolean {
  return state === 'ready' || state === 'draining';
}

function nodeView(row: typeof cacheNodes.$inferSelect) {
  const age = row.lastHeartbeat ? Math.max(0, (Date.now() - row.lastHeartbeat.getTime()) / 1000) : null;
  return {
    id: row.id,
    label: row.label,
    region: row.region,
    endpoint: row.endpoint,
    state: row.state,
    capacity_bytes: row.capacityBytes,
    used_bytes: row.usedBytes,
    weight: row.weight,
    last_heartbeat: row.lastHeartbeat?.toISOString() ?? null,
    heartbeat_age_seconds: age === null ? null : Math.round(age),
    healthy: row.state === 'ready' && age !== null && age < 30,
    agent_version: row.agentVersion,
    metadata: row.metadata,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

const TokenBody = z.object({
  node_id: z.string().regex(/^cache_[A-Za-z0-9_-]{8,80}$/).optional(),
  label: z.string().trim().min(1).max(120),
  region: z.string().trim().min(1).max(64),
  endpoint: z.string().trim().min(1).max(512),
  capacity_bytes: CACHE_NODE_CAPACITY_SCHEMA,
  weight: z.number().int().min(1).max(10_000).default(100),
  ttl_seconds: z.number().int().min(60).max(TOKEN_MAX_TTL_S).default(TOKEN_TTL_S),
});

const PatchBody = z.object({
  label: z.string().trim().min(1).max(120).optional(),
  weight: z.number().int().min(1).max(10_000).optional(),
  state: z.enum(['ready', 'draining']).optional(),
}).strict();

const CACHE_NODE_STATIC_PATCH_FIELDS = new Set([
  'id', 'node_id', 'region', 'endpoint', 'capacity_bytes', 'used_bytes',
  'agent_version', 'metadata', 'last_heartbeat',
]);

export const cacheNodesAdminRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .get('/cache-nodes', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const rows = await db.select().from(cacheNodes).orderBy(desc(cacheNodes.createdAt));
    return c.json({ nodes: rows.map(nodeView) });
  })

  // Mint an enrollment token. The response intentionally returns no shell
  // command: callers feed token_returned_once to the installer over stdin or a
  // protected environment channel, never a URL, argv or process listing.
  .post('/cache-nodes/bootstrap-tokens', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    let body: z.infer<typeof TokenBody>;
    try { body = TokenBody.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    let endpoint: string;
    try { endpoint = normalizeCacheEndpoint(body.endpoint); }
    catch (e: any) { return c.json({ error: e.message }, 400); }

    // Refuse before creating a live one-time credential when registration cannot
    // possibly finish. This keeps an operator from provisioning hardware only to
    // discover the missing signer at the final enrollment request.
    let grantIdentity: ReturnType<typeof cacheGrantEnrollmentIdentity>;
    try { grantIdentity = cacheGrantEnrollmentIdentity(); }
    catch { grantIdentity = null; }
    if (!grantIdentity) {
      return c.json({ error: 'cache data-plane grant signer is unavailable' }, 503);
    }

    const nodeId = body.node_id ?? `cache_${ulid()}`;
    const now = new Date();
    const id = `ctok_${ulid()}`;
    const plaintext = `ctok_${b32(24).toLowerCase()}`;
    const expiresAt = new Date(now.getTime() + body.ttl_seconds * 1000);
    const auth = c.get('auth');
    const tokenHash = await sha256Hex(plaintext);
    const conflict = await db.transaction(async (tx) => {
      // Two CP replicas can receive the same admin request concurrently. Lock
      // both identities before checking so the one-time-token invariant is a
      // database property of this mutation, not a best-effort preflight.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`cache-enroll:${nodeId}`}))`);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`cache-endpoint:${endpoint}`}))`);
      const [existingNode] = await tx.select().from(cacheNodes).where(eq(cacheNodes.id, nodeId)).limit(1);
      if (existingNode && existingNode.state !== 'disabled') {
        return `cache node ${nodeId} already exists and must be disabled before re-enrollment`;
      }
      const [endpointOwner] = await tx.select({ id: cacheNodes.id }).from(cacheNodes)
        .where(and(eq(cacheNodes.endpoint, endpoint), ne(cacheNodes.id, nodeId))).limit(1);
      if (endpointOwner) return `endpoint is already owned by ${endpointOwner.id}`;
      const [pendingNode] = await tx.select({ id: cacheNodeBootstrapTokens.id }).from(cacheNodeBootstrapTokens)
        .where(and(eq(cacheNodeBootstrapTokens.nodeId, nodeId), isNull(cacheNodeBootstrapTokens.usedAt), gt(cacheNodeBootstrapTokens.expiresAt, now))).limit(1);
      if (pendingNode) return `cache node ${nodeId} already has an unused enrollment token`;
      const [pendingEndpoint] = await tx.select({ id: cacheNodeBootstrapTokens.id }).from(cacheNodeBootstrapTokens)
        .where(and(eq(cacheNodeBootstrapTokens.endpoint, endpoint), ne(cacheNodeBootstrapTokens.nodeId, nodeId),
          isNull(cacheNodeBootstrapTokens.usedAt), gt(cacheNodeBootstrapTokens.expiresAt, now))).limit(1);
      if (pendingEndpoint) return 'endpoint already has an unused enrollment token';
      await tx.insert(cacheNodeBootstrapTokens).values({
        id, tokenHash, nodeId, label: body.label, region: body.region, endpoint,
        capacityBytes: body.capacity_bytes, weight: body.weight,
        createdBy: auth.userId ?? 'admin-token', expiresAt,
      });
      return null;
    });
    if (conflict) return c.json({ error: conflict }, 409);
    await audit(c, 'cache_node.bootstrap_token_created', {
      sync: true, resourceType: 'cache_node', resourceId: nodeId,
      metadata: { token_id: id, region: body.region, endpoint, capacity_bytes: body.capacity_bytes, weight: body.weight, expires_at: expiresAt.toISOString() },
    });
    return c.json({
      id,
      node_id: nodeId,
      expires_at: expiresAt.toISOString(),
      token_returned_once: plaintext,
      enrollment: {
        method: 'POST',
        path: '/internal/cache-nodes/register',
        transport: 'Authorization: Bearer (installer reads token from stdin or a protected environment file; never URL/argv)',
      },
    }, 201);
  })

  .get('/cache-nodes/bootstrap-tokens', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const rows = await db.select({
      id: cacheNodeBootstrapTokens.id,
      nodeId: cacheNodeBootstrapTokens.nodeId,
      label: cacheNodeBootstrapTokens.label,
      region: cacheNodeBootstrapTokens.region,
      endpoint: cacheNodeBootstrapTokens.endpoint,
      capacityBytes: cacheNodeBootstrapTokens.capacityBytes,
      weight: cacheNodeBootstrapTokens.weight,
      createdBy: cacheNodeBootstrapTokens.createdBy,
      expiresAt: cacheNodeBootstrapTokens.expiresAt,
      usedAt: cacheNodeBootstrapTokens.usedAt,
      usedByCacheNodeId: cacheNodeBootstrapTokens.usedByCacheNodeId,
      createdAt: cacheNodeBootstrapTokens.createdAt,
    }).from(cacheNodeBootstrapTokens).orderBy(desc(cacheNodeBootstrapTokens.createdAt)).limit(100);
    return c.json(rows.map((r) => ({
      id: r.id, node_id: r.nodeId, label: r.label, region: r.region, endpoint: r.endpoint,
      capacity_bytes: r.capacityBytes, weight: r.weight, created_by: r.createdBy,
      expires_at: r.expiresAt.toISOString(), used_at: r.usedAt?.toISOString() ?? null,
      used_by_cache_node_id: r.usedByCacheNodeId, created_at: r.createdAt.toISOString(),
    })));
  })

  .delete('/cache-nodes/bootstrap-tokens/:id', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const id = c.req.param('id');
    const [row] = await db.delete(cacheNodeBootstrapTokens).where(eq(cacheNodeBootstrapTokens.id, id))
      .returning({ id: cacheNodeBootstrapTokens.id, nodeId: cacheNodeBootstrapTokens.nodeId });
    if (!row) return c.json({ error: 'token not found' }, 404);
    await audit(c, 'cache_node.bootstrap_token_deleted', { sync: true, resourceType: 'cache_node', resourceId: row.nodeId, metadata: { token_id: id } });
    return c.json({ ok: true });
  })

  .patch('/cache-nodes/:id', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    let rawBody: unknown;
    try { rawBody = await c.req.json(); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: String(e) }, 400); }
    if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
      const forbidden = Object.keys(rawBody as Record<string, unknown>)
        .filter((field) => CACHE_NODE_STATIC_PATCH_FIELDS.has(field));
      if (forbidden.length) {
        return c.json({
          error: 'cache node identity is immutable after enrollment',
          detail: 'disable this node, then create a new bootstrap token and re-enroll a replacement to change region, endpoint, capacity, or other agent identity',
          forbidden_fields: forbidden,
        }, 400);
      }
    }
    let body: z.infer<typeof PatchBody>;
    try { body = PatchBody.parse(rawBody); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    if (!Object.keys(body).length) return c.json({ error: 'no fields to update' }, 400);
    const id = c.req.param('id');
    const [current] = await db.select().from(cacheNodes).where(eq(cacheNodes.id, id)).limit(1);
    if (!current) return c.json({ error: 'cache node not found' }, 404);
    if (current.state === 'disabled') {
      return c.json({ error: 'a disabled node has revoked credentials; mint a new enrollment token instead' }, 409);
    }
    const updates: Partial<typeof cacheNodes.$inferInsert> = { updatedAt: new Date() };
    if (body.label !== undefined) updates.label = body.label;
    if (body.weight !== undefined) updates.weight = body.weight;
    if (body.state !== undefined) updates.state = body.state;
    try {
      const [row] = await db.update(cacheNodes).set(updates).where(eq(cacheNodes.id, id)).returning();
      await audit(c, 'cache_node.updated', { sync: true, resourceType: 'cache_node', resourceId: id,
        metadata: { fields: Object.keys(body) } });
      return c.json(nodeView(row));
    } catch (e: any) {
      if (String(e?.code) === '23505') return c.json({ error: 'endpoint already registered' }, 409);
      throw e;
    }
  })

  // Disable is credential revocation, not only a UI flag. Revocation and
  // state transition commit atomically; cache entries are evicted afterwards.
  .post('/cache-nodes/:id/disable', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const id = c.req.param('id');
    const outcome = await db.transaction(async (tx) => {
      const [node] = await tx.update(cacheNodes).set({ state: 'disabled', weight: 1, updatedAt: new Date() })
        .where(eq(cacheNodes.id, id)).returning({ id: cacheNodes.id });
      if (!node) return null;
      const keys = await tx.update(apiKeys).set({ revokedAt: new Date() }).where(and(
        eq(apiKeys.cacheNodeId, id), isNull(apiKeys.revokedAt),
      )).returning({ prefix: apiKeys.prefix });
      return keys.map((k) => k.prefix);
    });
    if (!outcome) return c.json({ error: 'cache node not found' }, 404);
    for (const prefix of outcome) evict(authCacheKey.apiKey(prefix));
    await audit(c, 'cache_node.disabled', { sync: true, resourceType: 'cache_node', resourceId: id,
      metadata: { revoked_api_keys: outcome.length } });
    return c.json({ ok: true, id, state: 'disabled', revoked_api_keys: outcome.length });
  })

  .delete('/cache-nodes/:id', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const id = c.req.param('id');
    const outcome = await db.transaction(async (tx) => {
      const [node] = await tx.delete(cacheNodes).where(eq(cacheNodes.id, id)).returning({ id: cacheNodes.id });
      if (!node) return null;
      const keys = await tx.update(apiKeys).set({ revokedAt: new Date() }).where(and(
        eq(apiKeys.cacheNodeId, id), isNull(apiKeys.revokedAt),
      )).returning({ prefix: apiKeys.prefix });
      await tx.delete(cacheNodeBootstrapTokens).where(eq(cacheNodeBootstrapTokens.nodeId, id));
      return keys.map((k) => k.prefix);
    });
    if (!outcome) return c.json({ error: 'cache node not found' }, 404);
    for (const prefix of outcome) evict(authCacheKey.apiKey(prefix));
    await audit(c, 'cache_node.deleted', { sync: true, resourceType: 'cache_node', resourceId: id,
      metadata: { revoked_api_keys: outcome.length } });
    return c.json({ ok: true, id, revoked_api_keys: outcome.length });
  });

const RegisterBody = z.object({
  agent_version: z.string().trim().min(1).max(120),
  endpoint: z.string().trim().min(1).max(512),
  capacity_bytes: CACHE_NODE_CAPACITY_SCHEMA,
  storage_kind: z.enum(['hdd', 'sata-ssd', 'nvme', 'network']).optional(),
  filesystem: z.string().trim().max(64).optional(),
}).strict();

const HeartbeatBody = z.object({
  used_bytes: z.number().int().nonnegative().max(CACHE_NODE_MAX_CAPACITY_BYTES),
  object_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  hit_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  miss_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  eviction_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  error_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  filesystem_available_bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  physical_reserved_bytes: z.number().int().nonnegative().max(CACHE_NODE_MAX_CAPACITY_BYTES).optional(),
  disk_healthy: z.boolean().optional(),
  last_disk_error: z.string().max(500).optional(),
  agent_version: z.string().trim().min(1).max(120).optional(),
});

export const cacheNodesInternalRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .post('/register', async (c) => {
    const auth = c.get('auth');
    const tokenId = auth?.role === 'cache' && auth.apiKeyId?.startsWith('bootstrap-cache:')
      ? auth.apiKeyId.slice('bootstrap-cache:'.length) : null;
    if (!tokenId || !auth.cacheNodeId) return c.json({ error: 'one-time cache enrollment credential required' }, 403);
    let body: z.infer<typeof RegisterBody>;
    try { body = RegisterBody.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    let attestedEndpoint: string;
    try { attestedEndpoint = normalizeCacheEndpoint(body.endpoint); }
    catch (e: any) { return c.json({ error: e.message }, 400); }

    // Resolve the verifier before claiming the ctok or minting a node key. In
    // production cacheGrantPublicKey() returns null when the stable signing
    // seed is absent, and throws when it is malformed. Both cases fail closed
    // while leaving the one-time credential unused so enrollment can be
    // retried after configuration is repaired.
    let grantIdentity: ReturnType<typeof cacheGrantEnrollmentIdentity>;
    try { grantIdentity = cacheGrantEnrollmentIdentity(); }
    catch { grantIdentity = null; }
    if (!grantIdentity) {
      return c.json({ error: 'cache data-plane grant signer is unavailable' }, 503);
    }

    const nodeKeyId = `key_${ulid()}`;
    const pub = b32(8).toLowerCase();
    const plaintext = `pt_live_${pub}_${b32(32).toLowerCase()}`;
    const prefix = `pt_live_${pub}`;
    const orgId = await getAdminOrgId();
    try {
      const outcome = await db.transaction(async (tx) => {
        // Inspect the immutable enrollment claim before consuming it. The
        // subsequent UPDATE repeats the endpoint/capacity predicates, so two
        // CP replicas cannot race a mismatched installation into the registry.
        const [configured] = await tx.select({
          endpoint: cacheNodeBootstrapTokens.endpoint,
          capacityBytes: cacheNodeBootstrapTokens.capacityBytes,
        }).from(cacheNodeBootstrapTokens).where(and(
          eq(cacheNodeBootstrapTokens.id, tokenId),
          eq(cacheNodeBootstrapTokens.nodeId, auth.cacheNodeId!),
          isNull(cacheNodeBootstrapTokens.usedAt),
          gt(cacheNodeBootstrapTokens.expiresAt, new Date()),
        )).limit(1);
        if (!configured) return { kind: 'unavailable' as const };
        if (configured.endpoint !== attestedEndpoint || configured.capacityBytes !== body.capacity_bytes) {
          return {
            kind: 'topology-mismatch' as const,
            expectedEndpoint: configured.endpoint,
            expectedCapacityBytes: configured.capacityBytes,
          };
        }
        const [claim] = await tx.update(cacheNodeBootstrapTokens).set({
          usedAt: new Date(), usedByCacheNodeId: auth.cacheNodeId!,
        }).where(and(
          eq(cacheNodeBootstrapTokens.id, tokenId),
          eq(cacheNodeBootstrapTokens.nodeId, auth.cacheNodeId!),
          eq(cacheNodeBootstrapTokens.endpoint, attestedEndpoint),
          eq(cacheNodeBootstrapTokens.capacityBytes, body.capacity_bytes),
          isNull(cacheNodeBootstrapTokens.usedAt),
          gt(cacheNodeBootstrapTokens.expiresAt, new Date()),
        )).returning();
        if (!claim) return { kind: 'unavailable' as const };
        const metadata = {
          ...(body.storage_kind ? { storage_kind: body.storage_kind } : {}),
          ...(body.filesystem ? { filesystem: body.filesystem } : {}),
        };
        const [node] = await tx.insert(cacheNodes).values({
          id: claim.nodeId, label: claim.label, region: claim.region, endpoint: claim.endpoint,
          ...cacheNodeEnrollmentReadiness(),
          capacityBytes: claim.capacityBytes, usedBytes: 0, weight: claim.weight,
          agentVersion: body.agent_version, metadata,
        }).onConflictDoUpdate({
          target: cacheNodes.id,
          set: {
            label: claim.label, region: claim.region, endpoint: claim.endpoint,
            ...cacheNodeEnrollmentReadiness(),
            capacityBytes: claim.capacityBytes, usedBytes: 0, weight: claim.weight,
            agentVersion: body.agent_version, metadata, updatedAt: new Date(),
          },
        }).returning();
        await tx.insert(apiKeys).values({
          id: nodeKeyId, orgId, userId: null, prefix, hash: await sha256Hex(plaintext),
          scopes: ['cache:*'], name: `cache:${claim.nodeId}`, cacheNodeId: claim.nodeId,
        });
        return { kind: 'registered' as const, node };
      });
      if (outcome.kind === 'unavailable') return c.json({ error: 'enrollment token was already used or expired' }, 409);
      if (outcome.kind === 'topology-mismatch') {
        return c.json({
          error: 'cache node topology does not match enrollment token',
          detail: 'the installer listener endpoint and capacity must exactly match the bootstrap token; mint a replacement token if the intended topology changed',
          expected_endpoint: outcome.expectedEndpoint,
          expected_capacity_bytes: outcome.expectedCapacityBytes,
        }, 409);
      }
      const registered = outcome.node;
      await audit(c, 'cache_node.registered', { sync: true, resourceType: 'cache_node', resourceId: registered.id,
        metadata: { region: registered.region, endpoint: registered.endpoint, capacity_bytes: registered.capacityBytes } });
      return c.json({
        node: nodeView(registered),
        control_plane_api_key_returned_once: plaintext,
        credential_use: 'CP registration and heartbeat only; never expose this key on the cache data endpoint or copy it to compute hosts',
        ...grantIdentity,
      }, 201);
    } catch (e: any) {
      if (String(e?.code) === '23505') return c.json({ error: 'cache endpoint or node credential already registered' }, 409);
      throw e;
    }
  })

  .post('/:id/heartbeat', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    if (auth?.role !== 'cache' || !auth.cacheNodeId || auth.cacheNodeId !== id || auth.apiKeyId?.startsWith('bootstrap-cache:')) {
      return c.json({ error: 'cache credential not authorized for this node' }, 403);
    }
    let body: z.infer<typeof HeartbeatBody>;
    try { body = HeartbeatBody.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    let grantIdentity: ReturnType<typeof cacheGrantEnrollmentIdentity>;
    try { grantIdentity = cacheGrantEnrollmentIdentity(); }
    catch { grantIdentity = null; }
    if (!grantIdentity) {
      return c.json({ error: 'cache data-plane grant signer is unavailable' }, 503);
    }
    const [current] = await db.select({ capacityBytes: cacheNodes.capacityBytes }).from(cacheNodes)
      .where(eq(cacheNodes.id, id)).limit(1);
    if (!current) return c.json({ error: 'cache node is not registered' }, 404);
    if (body.used_bytes > current.capacityBytes) {
      return c.json({ error: 'used_bytes cannot exceed the node capacity_bytes' }, 400);
    }
    const metadata = {
      ...(body.object_count !== undefined ? { object_count: body.object_count } : {}),
      ...(body.hit_count !== undefined ? { hit_count: body.hit_count } : {}),
      ...(body.miss_count !== undefined ? { miss_count: body.miss_count } : {}),
      ...(body.eviction_count !== undefined ? { eviction_count: body.eviction_count } : {}),
      ...(body.error_count !== undefined ? { error_count: body.error_count } : {}),
      ...(body.filesystem_available_bytes !== undefined ? { filesystem_available_bytes: body.filesystem_available_bytes } : {}),
      ...(body.physical_reserved_bytes !== undefined ? { physical_reserved_bytes: body.physical_reserved_bytes } : {}),
      ...(body.disk_healthy !== undefined ? { disk_healthy: body.disk_healthy } : {}),
      ...(body.last_disk_error !== undefined ? { last_disk_error: body.last_disk_error } : {}),
    };
    const [row] = await db.update(cacheNodes).set({
      usedBytes: body.used_bytes,
      lastHeartbeat: new Date(),
      ...(body.agent_version ? { agentVersion: body.agent_version } : {}),
      metadata: sql`${cacheNodes.metadata} || ${JSON.stringify(metadata)}::jsonb`,
      updatedAt: new Date(),
    }).where(eq(cacheNodes.id, id)).returning();
    if (!row) return c.json({ error: 'cache node is not registered' }, 404);
    return c.json({
      ok: true,
      node: nodeView(row),
      serve_data: cacheNodeShouldServeData(row.state),
      grant_keyring: {
        purpose: grantIdentity.data_plane_grant_purpose,
        active_kid: grantIdentity.data_plane_grant_active_kid,
        keys: grantIdentity.data_plane_grant_public_keys,
      },
    });
  });
