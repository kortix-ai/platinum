// Regional L2 cache enrollment and lifecycle against REAL Postgres.
//
// This suite proves the properties that mocks cannot:
//   - a ctok is claimed by one registration transaction under a real race;
//   - the replacement pt_live key is structurally cache-node-bound;
//   - topology remains dark until the first accepted heartbeat;
//   - drain excludes new topology while existing grants may finish;
//   - disable revokes the machine credential and closes the data plane;
//   - capacity and machine-binding checks are database invariants; and
//   - delete removes the node and its enrollment history without resurrecting
//     the revoked credential.
//
// The suite owns a unique org/node/endpoint and removes every row it creates.
// It never reads tenant fixtures and never targets production implicitly.
// Run:
//   DATABASE_URL=postgres://... bun test src/api/cacheNodes.lifecycle.int.test.ts

import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  CACHE_NODE_MAX_CAPACITY_BYTES,
  cacheAgentBinaryPath,
  cacheNodesAdminRoute,
  cacheNodesInternalRoute,
} from './cacheNodes';
import { authenticate, __resetAdminOrgCacheForTests, type AuthCtx } from '../auth';
import { __clearAuthCacheForTests } from '../authCache';
import { resetCacheGrantSignerForTest } from '../cacheGrant';
import { regionalCacheConfigForHost, resetCacheTopologyForTest } from '../cacheTopology';
import { sha256Hex } from '../crypto';
import { cleanupOrg, makeOrg } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';

// The mint route 503s when dist/cache-agent is missing on the CP (fail before
// hardware is touched). This suite runs from a checkout that has no real
// build, so it stands a stub in for the duration and cleans up only what it
// created — leaving a developer's real dist/cache-agent (if any) untouched.
// This file's own stub, not the repo-wide dist/cache-agent: three suites
// created and removed that one path, and run side by side one removed it while
// another was minting (503 "cache-agent binary not ready").
const AGENT_BIN_DIR = mkdtempSync(join(tmpdir(), 'pt-cache-agent-'));
const PRIOR_AGENT_BIN_ENV = process.env.PT_CACHE_AGENT_BINARY;
process.env.PT_CACHE_AGENT_BINARY = join(AGENT_BIN_DIR, 'cache-agent');
const AGENT_BIN_PATH = cacheAgentBinaryPath();
const AGENT_BIN_PREEXISTED = existsSync(AGENT_BIN_PATH);

let pg: ReturnType<typeof postgres> | null = null;
let adminOrgId = '';
let seq = 0;
const ownedNodes: string[] = [];
const uniq = (prefix: string) => `${prefix}_${process.pid}_${Date.now().toString(36)}_${seq++}`;
type AuthApp = Hono<{ Variables: { auth: AuthCtx } }>;

const oldEnv = {
  adminOrgId: process.env.PT_ADMIN_ORG_ID,
  grantKey: process.env.PT_CACHE_GRANT_PRIVATE_KEY,
  grantKid: process.env.PT_CACHE_GRANT_ACTIVE_KID,
  previousGrantKeys: process.env.PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS,
};

function restoreEnv(name: keyof typeof oldEnv, envName: string): void {
  const value = oldEnv[name];
  if (value === undefined) delete process.env[envName];
  else process.env[envName] = value;
}

function appWithAuth(prefix: string, route: any, auth: AuthCtx): AuthApp {
  const app = new Hono<{ Variables: { auth: AuthCtx } }>();
  app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
  app.onError((err: any, c) => c.json({ error: String(err?.message ?? err) }, 500));
  app.route(prefix, route);
  return app;
}

function adminApp(): AuthApp {
  return appWithAuth('/v1/admin', cacheNodesAdminRoute, {
    orgId: adminOrgId,
    apiKeyId: null,
    userId: 'cache-registry-int-test',
    role: 'admin',
  });
}

function internalApp(auth: AuthCtx): AuthApp {
  return appWithAuth('/internal/cache-nodes', cacheNodesInternalRoute, auth);
}

async function json(res: Response): Promise<any> {
  return await res.json() as any;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(20);
  adminOrgId = await makeOrg(pg);
  process.env.PT_ADMIN_ORG_ID = adminOrgId;
  // A deterministic test-only seed makes topology issue the same signed grant
  // shape production uses; no ephemeral fallback is involved.
  process.env.PT_CACHE_GRANT_ACTIVE_KID = 'cache-registry-int';
  process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 73).toString('base64url');
  delete process.env.PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS;
  __resetAdminOrgCacheForTests();
  resetCacheGrantSignerForTest();
  resetCacheTopologyForTest();
  if (!AGENT_BIN_PREEXISTED) {
    mkdirSync(dirname(AGENT_BIN_PATH), { recursive: true });
    writeFileSync(AGENT_BIN_PATH, 'stub cache-agent for cacheNodes.lifecycle.int.test.ts\n');
  }
});

afterAll(async () => {
  resetCacheTopologyForTest();
  __clearAuthCacheForTests();
  rmSync(AGENT_BIN_DIR, { recursive: true, force: true });
  if (PRIOR_AGENT_BIN_ENV === undefined) delete process.env.PT_CACHE_AGENT_BINARY;
  else process.env.PT_CACHE_AGENT_BINARY = PRIOR_AGENT_BIN_ENV;
  if (pg) {
    // Teardown is idempotent so a failed intermediate assertion does not leak
    // rows into a developer's migrated test database.
    for (const id of ownedNodes) {
      await pg`DELETE FROM api_keys WHERE cache_node_id = ${id}`;
      await pg`DELETE FROM cache_node_bootstrap_tokens WHERE node_id = ${id}`;
      await pg`DELETE FROM cache_nodes WHERE id = ${id}`;
    }
    await pg`DELETE FROM audit_events WHERE org_id = ${adminOrgId}`;
    await cleanupOrg(pg, adminOrgId);
    await pg.end();
  }
  restoreEnv('adminOrgId', 'PT_ADMIN_ORG_ID');
  restoreEnv('grantKey', 'PT_CACHE_GRANT_PRIVATE_KEY');
  restoreEnv('grantKid', 'PT_CACHE_GRANT_ACTIVE_KID');
  restoreEnv('previousGrantKeys', 'PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS');
  __resetAdminOrgCacheForTests();
  resetCacheGrantSignerForTest();
});

describe('regional cache-node registry lifecycle', () => {
  dbTest('one-use enrollment, readiness, drain, revoke, capacity and delete are durable invariants', async () => {
    const nodeId = `cache_${uniq('lifecycle')}`;
    const region = `region-${uniq('cache')}`;
    const endpoint = `https://${uniq('cache')}.example.test:8443`;
    const capacity = 8 * 1024 * 1024;
    ownedNodes.push(nodeId);

    const admin = adminApp();
    const unavailableNodeId = `cache_${uniq('signerless')}`;
    delete process.env.PT_CACHE_GRANT_ACTIVE_KID;
    delete process.env.PT_CACHE_GRANT_PRIVATE_KEY;
    delete process.env.PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS;
    resetCacheGrantSignerForTest();
    const unavailableMint = await admin.request('/v1/admin/cache-nodes/bootstrap-tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        node_id: unavailableNodeId,
        label: 'must not be minted without signer',
        region,
        endpoint: `https://${uniq('signerless')}.example.test:8443`,
        capacity_bytes: capacity,
      }),
    });
    expect(unavailableMint.status).toBe(503);
    expect(await json(unavailableMint)).toEqual({ error: 'cache data-plane grant signer is unavailable' });
    const [unavailableTokenCount] = await pg!`
      SELECT count(*)::int AS count FROM cache_node_bootstrap_tokens WHERE node_id = ${unavailableNodeId}`;
    expect(unavailableTokenCount.count).toBe(0);
    process.env.PT_CACHE_GRANT_ACTIVE_KID = 'cache-registry-int';
    process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 73).toString('base64url');
    resetCacheGrantSignerForTest();

    const mint = await admin.request('/v1/admin/cache-nodes/bootstrap-tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        node_id: nodeId,
        label: 'registry integration cache',
        region,
        endpoint,
        capacity_bytes: capacity,
        weight: 125,
      }),
    });
    expect(mint.status).toBe(201);
    const enrollment = await json(mint);
    expect(enrollment.node_id).toBe(nodeId);
    expect(enrollment.token_returned_once).toMatch(/^ctok_[0-9a-hjkmnp-tv-z]{39}$/i);

    // Only the digest is retained. The plaintext must not be recoverable from
    // either the registry row or the audit trail.
    const [tokenRow] = await pg!`
      SELECT token_hash, used_at FROM cache_node_bootstrap_tokens WHERE id = ${enrollment.id}`;
    expect(tokenRow.token_hash).toBe(await sha256Hex(enrollment.token_returned_once));
    expect(tokenRow.token_hash).not.toContain(enrollment.token_returned_once);
    expect(tokenRow.used_at).toBeNull();

    const bootstrapAuth = await authenticate(enrollment.token_returned_once, 'internal');
    expect(bootstrapAuth).toMatchObject({
      role: 'cache',
      cacheNodeId: nodeId,
      apiKeyId: `bootstrap-cache:${enrollment.id}`,
    });

    // Authenticate once, then race two real handler transactions. This models
    // two CP replicas that both accepted the still-unused ctok before either
    // reached the atomic UPDATE ... used_at IS NULL claim.
    const registering = internalApp(bootstrapAuth!);
    const oversizedRegistration = await registering.request('/internal/cache-nodes/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent_version: 'cache-agent/int', storage_kind: 'sata-ssd', filesystem: 'ext4',
        endpoint, capacity_bytes: CACHE_NODE_MAX_CAPACITY_BYTES + 1,
      }),
    });
    expect(oversizedRegistration.status).toBe(400);
    const [unusedAfterOversizedRegistration] = await pg!`
      SELECT used_at FROM cache_node_bootstrap_tokens WHERE id = ${enrollment.id}`;
    expect(unusedAfterOversizedRegistration.used_at).toBeNull();

    for (const mismatch of [
      { endpoint: `https://${uniq('wrong-cache')}.example.test:8443`, capacity_bytes: capacity },
      { endpoint, capacity_bytes: capacity + 1 },
    ]) {
      const rejected = await registering.request('/internal/cache-nodes/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          agent_version: 'cache-agent/int', storage_kind: 'sata-ssd', filesystem: 'ext4', ...mismatch,
        }),
      });
      expect(rejected.status).toBe(409);
      expect(await json(rejected)).toMatchObject({
        error: 'cache node topology does not match enrollment token',
        expected_endpoint: endpoint,
        expected_capacity_bytes: capacity,
      });
      const [stillUnused] = await pg!`
        SELECT used_at FROM cache_node_bootstrap_tokens WHERE id = ${enrollment.id}`;
      expect(stillUnused.used_at).toBeNull();
    }
    const registerRequest = () => registering.request('/internal/cache-nodes/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent_version: 'cache-agent/int', endpoint, capacity_bytes: capacity,
        storage_kind: 'sata-ssd', filesystem: 'ext4',
        // Hosts accept no network endpoint without a pin, so topology ships none.
        spki_pin_sha256: 'cd'.repeat(32),
      }),
    });
    const raced = await Promise.all([registerRequest(), registerRequest()]);
    expect(raced.map((r) => r.status).sort()).toEqual([201, 409]);
    const winner = raced.find((r) => r.status === 201)!;
    const registered = await json(winner);
    const nodeKey = registered.control_plane_api_key_returned_once as string;
    expect(nodeKey).toMatch(/^pt_live_[^_]+_.+$/);
    expect(registered.node.last_heartbeat).toBeNull();

    const [claim] = await pg!`
      SELECT used_at, used_by_cache_node_id
        FROM cache_node_bootstrap_tokens WHERE id = ${enrollment.id}`;
    expect(claim.used_at).not.toBeNull();
    expect(claim.used_by_cache_node_id).toBe(nodeId);
    expect(await authenticate(enrollment.token_returned_once, 'internal')).toBeNull();

    const keys = await pg!`
      SELECT id, host_id, cache_node_id, scopes, revoked_at
        FROM api_keys WHERE cache_node_id = ${nodeId}`;
    expect(keys).toHaveLength(1);
    expect(keys[0].host_id).toBeNull();
    expect(keys[0].cache_node_id).toBe(nodeId);
    expect(keys[0].scopes).toEqual(['cache:*']);
    expect(keys[0].revoked_at).toBeNull();

    const nodeAuth = await authenticate(nodeKey, 'internal');
    expect(nodeAuth).toMatchObject({ role: 'cache', cacheNodeId: nodeId, scopes: ['cache:*'] });

    // The migration's check is the final guard even if future application code
    // accidentally tries to stamp both machine identities on one credential.
    let bindingCode = '';
    try {
      await pg!`
        INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name, host_id, cache_node_id)
        VALUES (${uniq('contradictory_key')}, ${adminOrgId}, ${uniq('pt_live_contradictory')},
                'hash', ${pg!.json(['cache:*'])}, 'invalid', 'host_forbidden', ${nodeId})`;
    } catch (e: any) { bindingCode = String(e?.code ?? ''); }
    expect(bindingCode).toBe('23514');

    // Enrolled is not healthy. A null heartbeat means no endpoint and no grant.
    resetCacheTopologyForTest();
    expect(await regionalCacheConfigForHost('host-int', region)).toEqual({
      version: 1,
      region,
      endpoints: [],
    });

    const heartbeat = internalApp(nodeAuth!);
    const overCapacity = await heartbeat.request(`/internal/cache-nodes/${nodeId}/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ used_bytes: capacity + 1 }),
    });
    expect(overCapacity.status).toBe(400);
    expect((await json(overCapacity)).error).toContain('cannot exceed');
    const [stillDark] = await pg!`SELECT last_heartbeat FROM cache_nodes WHERE id = ${nodeId}`;
    expect(stillDark.last_heartbeat).toBeNull();

    const firstHeartbeat = await heartbeat.request(`/internal/cache-nodes/${nodeId}/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        used_bytes: capacity / 2,
        object_count: 128,
        filesystem_available_bytes: 750_000_000,
        physical_reserved_bytes: 2_000_000,
        disk_healthy: true,
        hit_count: 20,
        miss_count: 4,
        error_count: 2,
        rejected_count: 90,
        put_rejected_slots_count: 61,
        put_rejected_verify_count: 5,
        put_rejected_capacity_count: 3,
        client_abort_count: 7,
        agent_version: 'cache-agent/int.1',
      }),
    });
    expect(firstHeartbeat.status).toBe(200);
    expect(await json(firstHeartbeat)).toMatchObject({
      ok: true,
      serve_data: true,
      grant_keyring: {
        purpose: 'platinum.regional-cache.data.v1',
        active_kid: 'cache-registry-int',
        keys: [{ kid: 'cache-registry-int' }],
      },
    });

    // Write-path counters land in metadata, which is what the admin UI reads.
    // Without them an operator saw "errors 2" while the node was refusing 90
    // writes, mostly for want of a write slot.
    const [beaten] = await pg!`SELECT metadata FROM cache_nodes WHERE id = ${nodeId}`;
    expect(beaten.metadata).toMatchObject({
      error_count: 2,
      rejected_count: 90,
      put_rejected_slots_count: 61,
      put_rejected_verify_count: 5,
      put_rejected_capacity_count: 3,
      client_abort_count: 7,
    });

    // A node that predates those counters keeps beating: the fields are
    // optional, and its last-known values are not erased by the jsonb merge.
    const legacyHeartbeat = await heartbeat.request(`/internal/cache-nodes/${nodeId}/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ used_bytes: capacity / 2, hit_count: 21, miss_count: 4 }),
    });
    expect(legacyHeartbeat.status).toBe(200);
    const [afterLegacy] = await pg!`SELECT metadata FROM cache_nodes WHERE id = ${nodeId}`;
    expect(afterLegacy.metadata).toMatchObject({ hit_count: 21, rejected_count: 90, client_abort_count: 7 });

    resetCacheTopologyForTest();
    const live = await regionalCacheConfigForHost('host-int', region);
    expect(live.endpoints).toEqual([{ url: endpoint, weight: 125, pin: ['cd'.repeat(32)] }]);
    expect(live.grant).toMatch(/^v1\.cache-registry-int\./);
    expect(typeof live.grantExpiresAt).toBe('string');

    // Region, endpoint, capacity, and all other machine identity are fixed by
    // enrollment. Live mutation would let CP discovery diverge from the
    // running agent. Operators must disable and enroll a replacement instead.
    for (const forbidden of [
      { region: `${region}-moved` },
      { endpoint: `https://${uniq('moved')}.example.test:8443` },
      { capacity_bytes: capacity * 2 },
      { agent_version: 'forged-by-admin' },
    ]) {
      const rejected = await admin.request(`/v1/admin/cache-nodes/${nodeId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(forbidden),
      });
      expect(rejected.status).toBe(400);
      expect(await json(rejected)).toMatchObject({
        error: 'cache node identity is immutable after enrollment',
      });
    }
    const [identityAfterRejectedPatch] = await pg!`
      SELECT region, endpoint, capacity_bytes, agent_version FROM cache_nodes WHERE id = ${nodeId}`;
    expect(Number(identityAfterRejectedPatch.capacity_bytes)).toBe(capacity);
    expect(identityAfterRejectedPatch).toMatchObject({
      region,
      endpoint,
      agent_version: 'cache-agent/int.1',
    });

    const drain = await admin.request(`/v1/admin/cache-nodes/${nodeId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'draining' }),
    });
    expect(drain.status).toBe(200);
    expect((await json(drain)).state).toBe('draining');
    resetCacheTopologyForTest();
    expect((await regionalCacheConfigForHost('host-after-drain', region)).endpoints).toEqual([]);

    // A request authenticated before the bounded drain may finish; its
    // heartbeat confirms serving remains on while discovery is off.
    const drainingHeartbeat = await heartbeat.request(`/internal/cache-nodes/${nodeId}/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ used_bytes: capacity / 2 }),
    });
    expect(await json(drainingHeartbeat)).toMatchObject({ ok: true, serve_data: true });

    // The database itself rejects shrinking capacity below used bytes, even if
    // a future handler loses its preflight.
    let capacityCode = '';
    try { await pg!`UPDATE cache_nodes SET capacity_bytes = 1 WHERE id = ${nodeId}`; }
    catch (e: any) { capacityCode = String(e?.code ?? ''); }
    expect(capacityCode).toBe('23514');

    // Warm the auth cache, then prove disable both persists revocation and
    // evicts the in-process verdict immediately.
    expect((await authenticate(nodeKey, 'internal'))?.cacheNodeId).toBe(nodeId);
    const disable = await admin.request(`/v1/admin/cache-nodes/${nodeId}/disable`, { method: 'POST' });
    expect(disable.status).toBe(200);
    expect(await json(disable)).toMatchObject({ state: 'disabled', revoked_api_keys: 1 });
    expect(await authenticate(nodeKey, 'internal')).toBeNull();
    __clearAuthCacheForTests();
    expect(await authenticate(nodeKey, 'internal')).toBeNull();
    // Every OTHER control-plane process is told by a row written in the same
    // transaction as the revoke (authInvalidation.ts).
    const nodeKeyCacheKey = `apikey:${nodeKey.split('_').slice(0, 3).join('_')}`;
    const told = await pg!`SELECT 1 FROM auth_invalidations WHERE cache_key = ${nodeKeyCacheKey}`;
    expect(told.length).toBe(1);
    await pg!`DELETE FROM auth_invalidations WHERE cache_key = ${nodeKeyCacheKey}`;

    // An already-authenticated in-flight heartbeat receives the incident stop.
    const disabledHeartbeat = await heartbeat.request(`/internal/cache-nodes/${nodeId}/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ used_bytes: capacity / 2 }),
    });
    expect(await json(disabledHeartbeat)).toMatchObject({ ok: true, serve_data: false });
    resetCacheTopologyForTest();
    expect((await regionalCacheConfigForHost('host-after-disable', region)).endpoints).toEqual([]);

    const remove = await admin.request(`/v1/admin/cache-nodes/${nodeId}`, { method: 'DELETE' });
    expect(remove.status).toBe(200);
    expect(await json(remove)).toMatchObject({ ok: true, revoked_api_keys: 0 });
    const [counts] = await pg!`
      SELECT
        (SELECT count(*)::int FROM cache_nodes WHERE id = ${nodeId}) AS nodes,
        (SELECT count(*)::int FROM cache_node_bootstrap_tokens WHERE node_id = ${nodeId}) AS tokens,
        (SELECT count(*)::int FROM api_keys WHERE cache_node_id = ${nodeId} AND revoked_at IS NOT NULL) AS revoked_keys`;
    expect(counts).toMatchObject({ nodes: 0, tokens: 0, revoked_keys: 1 });
  });
});
