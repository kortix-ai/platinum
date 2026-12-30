// Raising a registered cache node's capacity — against REAL Postgres.
//
// Capacity used to be immutable for three separate reasons, and only one of
// them was "we never got round to it":
//   - there was no channel to tell a running agent about a change;
//   - capacity is a registration attestation, exact-matched at /register;
//   - LOWERING is dangerous — the DB check refuses a capacity below
//     used_bytes, and a node whose heartbeats start 400ing fails closed.
//
// This suite proves the raise path opens without weakening any of that: the
// generic PATCH still refuses capacity outright, lowering is still refused,
// and a raise is bounded by the node's own last-reported free space.
//
// The suite owns a unique org/node/endpoint and removes every row it creates.
// Run:
//   DATABASE_URL=postgres://... bun test src/api/cacheNodes.capacity.int.test.ts

import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  cacheAgentBinaryPath,
  cacheNodesAdminRoute,
  cacheNodesInternalRoute,
} from './cacheNodes';
import { authenticate, __resetAdminOrgCacheForTests, type AuthCtx } from '../auth';
import { __clearAuthCacheForTests } from '../authCache';
import { resetCacheGrantSignerForTest } from '../cacheGrant';
import { regionalCacheConfigForHost, resetCacheTopologyForTest } from '../cacheTopology';
import { cleanupOrg, makeOrg } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';

// This file's own stub, not the repo-wide dist/cache-agent: three suites
// created and removed that one path, and run side by side one removed it while
// another was minting (503 "cache-agent binary not ready").
const AGENT_BIN_DIR = mkdtempSync(join(tmpdir(), 'pt-cache-agent-'));
const PRIOR_AGENT_BIN_ENV = process.env.PT_CACHE_AGENT_BINARY;
process.env.PT_CACHE_AGENT_BINARY = join(AGENT_BIN_DIR, 'cache-agent');
const AGENT_BIN_PATH = cacheAgentBinaryPath();
const AGENT_BIN_PREEXISTED = existsSync(AGENT_BIN_PATH);

// 1 GB enrolled on a filesystem reporting 4 GB free. The ceiling is 70% of
// (free + what the cache already holds), so these constants make the maths
// legible: 0.7 * (4_000_000_000 + 100_000_000) = 2_870_000_000.
const ENROLLED_CAPACITY = 1_000_000_000;
const REPORTED_AVAILABLE = 4_000_000_000;
const REPORTED_USED = 100_000_000;
const CEILING = 2_870_000_000;
// The same box's filesystem is 8 GB in total. A node that owns that filesystem
// outright is bounded by this instead — nearly three times the 70%-of-free
// ceiling, all of it real capacity the 70% rule was throwing away.
const REPORTED_FILESYSTEM_TOTAL = 8_000_000_000;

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
    orgId: adminOrgId, apiKeyId: null, userId: 'cache-capacity-int-test', role: 'admin',
  });
}

function internalApp(auth: AuthCtx): AuthApp {
  return appWithAuth('/internal/cache-nodes', cacheNodesInternalRoute, auth);
}

async function json(res: Response): Promise<any> { return await res.json() as any; }

/** Mint -> register a node so each case starts from a real registry row. */
async function enrollNode(storageMode?: 'device' | 'directory'): Promise<{ nodeId: string; nodeAuth: AuthCtx; region: string; endpoint: string }> {
  const nodeId = `cache_${uniq('capacity')}`;
  const endpoint = `https://${uniq('cache')}.example.test:8443`;
  const region = `region-${uniq('cap')}`;
  ownedNodes.push(nodeId);
  const mint = await adminApp().request('/v1/admin/cache-nodes/bootstrap-tokens', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      node_id: nodeId, label: 'capacity raise integration', region,
      endpoint, capacity_bytes: ENROLLED_CAPACITY,
    }),
  });
  expect(mint.status).toBe(201);
  const enrollment = await json(mint);
  const bootstrapAuth = await authenticate(enrollment.token_returned_once, 'internal');
  const registered = await internalApp(bootstrapAuth!).request('/internal/cache-nodes/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      agent_version: 'cache-agent/int', endpoint, capacity_bytes: ENROLLED_CAPACITY,
      storage_kind: 'nvme', filesystem: 'ext4',
      // Hosts accept no network endpoint without a pin, so topology ships none.
      spki_pin_sha256: 'cd'.repeat(32),
      ...(storageMode ? { storage_mode: storageMode } : {}),
    }),
  });
  expect(registered.status).toBe(201);
  const nodeAuth = await authenticate((await json(registered)).control_plane_api_key_returned_once, 'internal');
  return { nodeId, nodeAuth: nodeAuth!, region, endpoint };
}

async function heartbeat(nodeId: string, nodeAuth: AuthCtx, body: Record<string, unknown>): Promise<Response> {
  return internalApp(nodeAuth).request(`/internal/cache-nodes/${nodeId}/heartbeat`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

/** The telemetry a healthy node reports, which every raise is validated against. */
async function reportTelemetry(nodeId: string, nodeAuth: AuthCtx, extra: Record<string, unknown> = {}): Promise<Response> {
  return heartbeat(nodeId, nodeAuth, {
    used_bytes: REPORTED_USED, filesystem_available_bytes: REPORTED_AVAILABLE, ...extra,
  });
}

async function raise(nodeId: string, capacityBytes: number): Promise<Response> {
  return adminApp().request(`/v1/admin/cache-nodes/${nodeId}/capacity`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ capacity_bytes: capacityBytes }),
  });
}

async function topologyEndpoints(region: string): Promise<string[]> {
  resetCacheTopologyForTest();
  const config = await regionalCacheConfigForHost(`host_${uniq('topology')}`, region);
  return config.endpoints.map(({ url }) => url);
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(10);
  adminOrgId = await makeOrg(pg);
  process.env.PT_ADMIN_ORG_ID = adminOrgId;
  process.env.PT_CACHE_GRANT_ACTIVE_KID = 'cache-capacity-int';
  process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 91).toString('base64url');
  __resetAdminOrgCacheForTests();
  resetCacheGrantSignerForTest();
  resetCacheTopologyForTest();
  if (!AGENT_BIN_PREEXISTED) {
    mkdirSync(dirname(AGENT_BIN_PATH), { recursive: true });
    writeFileSync(AGENT_BIN_PATH, 'stub cache-agent for cacheNodes.capacity.int.test.ts\n');
  }
});

afterAll(async () => {
  resetCacheTopologyForTest();
  __clearAuthCacheForTests();
  rmSync(AGENT_BIN_DIR, { recursive: true, force: true });
  if (PRIOR_AGENT_BIN_ENV === undefined) delete process.env.PT_CACHE_AGENT_BINARY;
  else process.env.PT_CACHE_AGENT_BINARY = PRIOR_AGENT_BIN_ENV;
  if (pg) {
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
  __resetAdminOrgCacheForTests();
  resetCacheGrantSignerForTest();
});

describe('cache-node capacity raise', () => {
  dbTest('a raise within the node-reported ceiling updates the row and is audited', async () => {
    const { nodeId, nodeAuth } = await enrollNode();
    expect((await reportTelemetry(nodeId, nodeAuth, { capacity_bytes: ENROLLED_CAPACITY })).status).toBe(200);

    const raised = await raise(nodeId, 2_000_000_000);
    expect(raised.status).toBe(200);
    const view = await json(raised);
    expect(view.capacity_bytes).toBe(2_000_000_000);
    // The node already reports its effective capacity, so there is no pending
    // adoption to warn about.
    expect(view.note).toBeUndefined();

    const [row] = await pg!`SELECT capacity_bytes FROM cache_nodes WHERE id = ${nodeId}`;
    expect(Number(row.capacity_bytes)).toBe(2_000_000_000);

    const [event] = await pg!`
      SELECT action, resource_type, resource_id, metadata FROM audit_events
       WHERE resource_id = ${nodeId} AND action = 'cache_node.capacity_raised'`;
    expect(event).toMatchObject({ resource_type: 'cache_node', resource_id: nodeId });
    expect(event.metadata).toMatchObject({
      from_bytes: ENROLLED_CAPACITY, to_bytes: 2_000_000_000, ceiling_bytes: CEILING,
    });

    // Exactly the ceiling is allowed; one byte past it is not.
    expect((await raise(nodeId, CEILING)).status).toBe(200);
    const past = await raise(nodeId, CEILING + 1);
    expect(past.status).toBe(400);
    expect(await json(past)).toMatchObject({
      error: 'capacity_bytes exceeds 70% of the reported available bytes on that filesystem',
      ceiling_bytes: CEILING,
    });
  });

  dbTest('an agent that cannot yet adopt still gets the raise, with a pending note', async () => {
    const { nodeId, nodeAuth } = await enrollNode();
    // No capacity_bytes in the beat — an agent that predates capacity adoption.
    expect((await reportTelemetry(nodeId, nodeAuth)).status).toBe(200);
    const raised = await raise(nodeId, 2_000_000_000);
    expect(raised.status).toBe(200);
    expect((await json(raised)).note)
      .toBe('node agent predates dynamic capacity; the raise takes effect after the agent is updated');
    const [row] = await pg!`SELECT capacity_bytes FROM cache_nodes WHERE id = ${nodeId}`;
    expect(Number(row.capacity_bytes)).toBe(2_000_000_000);
  });

  dbTest('lowering stays refused, at the route and in the database', async () => {
    const { nodeId, nodeAuth } = await enrollNode();
    expect((await reportTelemetry(nodeId, nodeAuth)).status).toBe(200);

    for (const attempt of [ENROLLED_CAPACITY - 1, ENROLLED_CAPACITY]) {
      const lowered = await raise(nodeId, attempt);
      expect(lowered.status).toBe(400);
      expect(await json(lowered)).toMatchObject({
        error: 'capacity can be raised but not lowered; lowering would force mass eviction and invalidate used_bytes accounting — re-enroll to shrink',
        current_capacity_bytes: ENROLLED_CAPACITY,
      });
    }
    // The database check is the final guard even if a future handler loses
    // its preflight: a capacity below used_bytes cannot be written at all.
    let code = '';
    try { await pg!`UPDATE cache_nodes SET capacity_bytes = 1 WHERE id = ${nodeId}`; }
    catch (e: any) { code = String(e?.code ?? ''); }
    expect(code).toBe('23514');

    const [row] = await pg!`SELECT capacity_bytes FROM cache_nodes WHERE id = ${nodeId}`;
    expect(Number(row.capacity_bytes)).toBe(ENROLLED_CAPACITY);
  });

  dbTest('a raise needs fresh, complete telemetry to validate against', async () => {
    const { nodeId, nodeAuth } = await enrollNode();

    // Never heartbeated: no telemetry at all.
    const neverBeat = await raise(nodeId, 2_000_000_000);
    expect(neverBeat.status).toBe(409);
    expect((await json(neverBeat)).error).toBe('node telemetry is stale; cannot validate the new capacity');

    // Heartbeating, but without filesystem_available_bytes there is nothing
    // to bound the raise with.
    expect((await heartbeat(nodeId, nodeAuth, { used_bytes: REPORTED_USED })).status).toBe(200);
    const noFilesystem = await raise(nodeId, 2_000_000_000);
    expect(noFilesystem.status).toBe(409);
    expect((await json(noFilesystem)).error).toBe('node telemetry is stale; cannot validate the new capacity');

    // Complete but old numbers describe a box that may since have filled up.
    expect((await reportTelemetry(nodeId, nodeAuth)).status).toBe(200);
    await pg!`UPDATE cache_nodes SET last_heartbeat = now() - interval '10 minutes' WHERE id = ${nodeId}`;
    const stale = await raise(nodeId, 2_000_000_000);
    expect(stale.status).toBe(409);
    expect(await json(stale)).toMatchObject({
      error: 'node telemetry is stale; cannot validate the new capacity',
      heartbeat_age_seconds: 600,
    });

    const [row] = await pg!`SELECT capacity_bytes FROM cache_nodes WHERE id = ${nodeId}`;
    expect(Number(row.capacity_bytes)).toBe(ENROLLED_CAPACITY);
  });

  dbTest('a disabled node cannot be resized, and an unknown one 404s', async () => {
    const { nodeId, nodeAuth } = await enrollNode();
    expect((await reportTelemetry(nodeId, nodeAuth)).status).toBe(200);
    expect((await adminApp().request(`/v1/admin/cache-nodes/${nodeId}/disable`, { method: 'POST' })).status).toBe(200);

    const disabled = await raise(nodeId, 2_000_000_000);
    expect(disabled.status).toBe(409);
    expect((await json(disabled)).error)
      .toBe('a disabled node has revoked credentials; mint a new enrollment token instead');

    expect((await raise(`cache_${uniq('absent')}`, 2_000_000_000)).status).toBe(404);
    const [row] = await pg!`SELECT capacity_bytes FROM cache_nodes WHERE id = ${nodeId}`;
    expect(Number(row.capacity_bytes)).toBe(ENROLLED_CAPACITY);
  });

  dbTest('the generic PATCH still refuses capacity_bytes outright', async () => {
    const { nodeId, nodeAuth } = await enrollNode();
    expect((await reportTelemetry(nodeId, nodeAuth)).status).toBe(200);
    const patched = await adminApp().request(`/v1/admin/cache-nodes/${nodeId}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ capacity_bytes: 2_000_000_000 }),
    });
    expect(patched.status).toBe(400);
    expect(await json(patched)).toMatchObject({
      error: 'cache node identity is immutable after enrollment',
      forbidden_fields: ['capacity_bytes'],
    });
    const [row] = await pg!`SELECT capacity_bytes FROM cache_nodes WHERE id = ${nodeId}`;
    expect(Number(row.capacity_bytes)).toBe(ENROLLED_CAPACITY);
  });

  dbTest('the heartbeat carries capacity both ways', async () => {
    const { nodeId, nodeAuth } = await enrollNode();

    // An agent that predates the feature omits capacity_bytes and is answered
    // exactly as before, plus the new field it will simply ignore.
    const oldAgent = await heartbeat(nodeId, nodeAuth, { used_bytes: REPORTED_USED });
    expect(oldAgent.status).toBe(200);
    expect(await json(oldAgent)).toMatchObject({ ok: true, serve_data: true, capacity_bytes: ENROLLED_CAPACITY });
    const [beforeAdoption] = await pg!`SELECT metadata FROM cache_nodes WHERE id = ${nodeId}`;
    expect(beforeAdoption.metadata.node_capacity_bytes).toBeUndefined();

    // A new agent reports what it is actually running at, which is retained so
    // that drift between the row and node reality is observable.
    expect((await reportTelemetry(nodeId, nodeAuth, { capacity_bytes: ENROLLED_CAPACITY })).status).toBe(200);
    const raised = await raise(nodeId, 2_000_000_000);
    expect(raised.status).toBe(200);

    // The next beat is the propagation: the response pushes the new number,
    // and the node's own value has not caught up yet.
    const pushing = await reportTelemetry(nodeId, nodeAuth, { capacity_bytes: ENROLLED_CAPACITY });
    expect(await json(pushing)).toMatchObject({ capacity_bytes: 2_000_000_000 });
    const [drifting] = await pg!`SELECT metadata FROM cache_nodes WHERE id = ${nodeId}`;
    expect(drifting.metadata.node_capacity_bytes).toBe(ENROLLED_CAPACITY);

    // ... and convergence is visible once the agent has adopted it.
    expect((await reportTelemetry(nodeId, nodeAuth, { capacity_bytes: 2_000_000_000 })).status).toBe(200);
    const [converged] = await pg!`SELECT metadata FROM cache_nodes WHERE id = ${nodeId}`;
    expect(converged.metadata.node_capacity_bytes).toBe(2_000_000_000);
  });

  dbTest('the heartbeat carries the inode counters and the free-space floor', async () => {
    const { nodeId, nodeAuth } = await enrollNode();

    // An agent that predates them omits all three and is accepted unchanged —
    // the schema stays non-strict and every new field stays optional, or a
    // fleet mid-roll turns dark on a 400.
    expect((await reportTelemetry(nodeId, nodeAuth)).status).toBe(200);
    const [absent] = await pg!`SELECT metadata FROM cache_nodes WHERE id = ${nodeId}`;
    expect(absent.metadata.filesystem_free_inodes).toBeUndefined();
    expect(absent.metadata.min_free_bytes).toBeUndefined();

    expect((await reportTelemetry(nodeId, nodeAuth, {
      filesystem_free_inodes: 4_000_000,
      filesystem_total_inodes: 120_000_000,
      min_free_bytes: 8_589_934_592,
    })).status).toBe(200);
    const [reported] = await pg!`SELECT metadata FROM cache_nodes WHERE id = ${nodeId}`;
    expect(reported.metadata.filesystem_free_inodes).toBe(4_000_000);
    expect(reported.metadata.filesystem_total_inodes).toBe(120_000_000);
    expect(reported.metadata.min_free_bytes).toBe(8_589_934_592);

    // A filesystem that does not account inodes reports 0/0. That is "unknown",
    // and it must be storable — a schema that rejected it would take out every
    // btrfs-backed node in the fleet.
    expect((await reportTelemetry(nodeId, nodeAuth, {
      filesystem_free_inodes: 0, filesystem_total_inodes: 0,
    })).status).toBe(200);
    const [unknown] = await pg!`SELECT metadata FROM cache_nodes WHERE id = ${nodeId}`;
    expect(unknown.metadata.filesystem_free_inodes).toBe(0);
  });

  dbTest('three faulted beats depool the node and three clean ones bring it back', async () => {
    const { nodeId, nodeAuth } = await enrollNode();
    const depooled = async (): Promise<boolean> => {
      const [row] = await pg!`SELECT metadata FROM cache_nodes WHERE id = ${nodeId}`;
      return row.metadata.topology_depooled === true;
    };

    // A node that has never said anything about its disk is pooled.
    expect((await reportTelemetry(nodeId, nodeAuth)).status).toBe(200);
    expect(await depooled()).toBe(false);

    // One and two faults are not enough — disk_healthy flips on a single EIO.
    expect((await reportTelemetry(nodeId, nodeAuth, { disk_healthy: false })).status).toBe(200);
    expect(await depooled()).toBe(false);
    expect((await reportTelemetry(nodeId, nodeAuth, { disk_healthy: false })).status).toBe(200);
    expect(await depooled()).toBe(false);

    expect((await reportTelemetry(nodeId, nodeAuth, { disk_healthy: false })).status).toBe(200);
    expect(await depooled()).toBe(true);
    const [reason] = await pg!`SELECT metadata FROM cache_nodes WHERE id = ${nodeId}`;
    expect(reason.metadata.depool_reason).toBe('disk_unhealthy');

    // And back, on the same three-beat terms in the other direction.
    for (let i = 0; i < 2; i++) {
      expect((await reportTelemetry(nodeId, nodeAuth, { disk_healthy: true })).status).toBe(200);
      expect(await depooled()).toBe(true);
    }
    expect((await reportTelemetry(nodeId, nodeAuth, { disk_healthy: true })).status).toBe(200);
    expect(await depooled()).toBe(false);
  });

  // A node that owns its whole filesystem — a device the installer formatted
  // for the cache — is bounded by that filesystem's size. 70% of free space is
  // the rule for a cache sharing a disk with the OS, and on a disk the cache
  // already owns it just refuses capacity that exists.
  dbTest('a device node raises to its real filesystem size', async () => {
    const { nodeId, nodeAuth } = await enrollNode('device');
    expect((await reportTelemetry(nodeId, nodeAuth, {
      filesystem_total_bytes: REPORTED_FILESYSTEM_TOTAL, capacity_bytes: ENROLLED_CAPACITY,
    })).status).toBe(200);

    // Past the old 70%-of-free ceiling, which is what makes this the point.
    const raised = await raise(nodeId, REPORTED_FILESYSTEM_TOTAL);
    expect(raised.status).toBe(200);
    expect((await json(raised)).capacity_bytes).toBe(REPORTED_FILESYSTEM_TOTAL);

    const past = await raise(nodeId, REPORTED_FILESYSTEM_TOTAL + 1);
    expect(past.status).toBe(400);
    expect(await json(past)).toMatchObject({
      error: 'capacity_bytes exceeds the size of the filesystem this node owns',
      ceiling_bytes: REPORTED_FILESYSTEM_TOTAL,
    });

    const [event] = await pg!`
      SELECT metadata FROM audit_events
       WHERE resource_id = ${nodeId} AND action = 'cache_node.capacity_raised'`;
    expect(event.metadata).toMatchObject({ ceiling_basis: 'filesystem_size' });
  });

  dbTest('a shared-directory node keeps the 70%-of-free ceiling even when it reports a filesystem size', async () => {
    const { nodeId, nodeAuth } = await enrollNode('directory');
    expect((await reportTelemetry(nodeId, nodeAuth, {
      filesystem_total_bytes: REPORTED_FILESYSTEM_TOTAL, capacity_bytes: ENROLLED_CAPACITY,
    })).status).toBe(200);
    expect((await raise(nodeId, CEILING)).status).toBe(200);
    const past = await raise(nodeId, CEILING + 1);
    expect(past.status).toBe(400);
    expect(await json(past)).toMatchObject({
      error: 'capacity_bytes exceeds 70% of the reported available bytes on that filesystem',
      ceiling_bytes: CEILING,
    });
  });

  dbTest('an agent that never reports a filesystem size keeps the 70% ceiling and heartbeats normally', async () => {
    const { nodeId, nodeAuth } = await enrollNode('device');
    // No filesystem_total_bytes at all — the pre-existing heartbeat shape.
    expect((await reportTelemetry(nodeId, nodeAuth)).status).toBe(200);
    const past = await raise(nodeId, CEILING + 1);
    expect(past.status).toBe(400);
    expect(await json(past)).toMatchObject({ ceiling_bytes: CEILING });

    // And the field is accepted, stored, and changes the answer once sent.
    expect((await reportTelemetry(nodeId, nodeAuth, {
      filesystem_total_bytes: REPORTED_FILESYSTEM_TOTAL,
    })).status).toBe(200);
    const [row] = await pg!`SELECT metadata FROM cache_nodes WHERE id = ${nodeId}`;
    expect(row.metadata).toMatchObject({
      filesystem_total_bytes: REPORTED_FILESYSTEM_TOTAL, storage_mode: 'device',
    });
    expect((await raise(nodeId, REPORTED_FILESYSTEM_TOTAL)).status).toBe(200);
  });

  // A whole-filesystem node must be re-proving, on every heartbeat, that the
  // filesystem under it is still its own. Deleting one line from
  // /etc/platinum/cache-agent.env disarms that check silently, and the node
  // keeps its whole-filesystem capacity — so the control plane refuses to let
  // it serve when the beat carries no storage_guard_mount at all.
  dbTest('a device node whose beat carries no storage guard is told not to serve', async () => {
    const { nodeId, nodeAuth } = await enrollNode('device');
    const disarmed = await reportTelemetry(nodeId, nodeAuth, {
      filesystem_total_bytes: REPORTED_FILESYSTEM_TOTAL,
    });
    expect(disarmed.status).toBe(200);
    const view = await json(disarmed);
    expect(view.serve_data).toBe(false);
    expect(view.storage_guard_error).toContain('not armed');

    // Armed and passing: it serves, and the mount is recorded so an operator
    // can see WHICH filesystem is being re-proved.
    const armed = await reportTelemetry(nodeId, nodeAuth, {
      filesystem_total_bytes: REPORTED_FILESYSTEM_TOTAL,
      storage_guard_mount: '/var/platinum/cache',
    });
    expect(armed.status).toBe(200);
    expect(await json(armed)).toMatchObject({ serve_data: true });
    const [row] = await pg!`SELECT metadata FROM cache_nodes WHERE id = ${nodeId}`;
    expect(row.metadata).toMatchObject({ storage_guard_mount: '/var/platinum/cache', storage_guard_error: null });

    // A reported failure stops it serving and is surfaced verbatim.
    const failing = await reportTelemetry(nodeId, nodeAuth, {
      storage_guard_mount: '/var/platinum/cache',
      storage_guard_error: '/srv resolves to the same filesystem',
    });
    expect(await json(failing)).toMatchObject({
      serve_data: false, storage_guard_error: '/srv resolves to the same filesystem',
    });
  });

  dbTest('a beat turns metadata that became an array back into an object, pin included', async () => {
    const { nodeId, nodeAuth, region, endpoint } = await enrollNode();
    await pg!`UPDATE cache_nodes SET metadata = metadata || '"a beat stored as a string"'::jsonb WHERE id = ${nodeId}`;
    const [broken] = await pg!`SELECT jsonb_typeof(metadata) AS type FROM cache_nodes WHERE id = ${nodeId}`;
    expect(broken.type).toBe('array');
    expect((await reportTelemetry(nodeId, nodeAuth, {})).status).toBe(200);
    const [row] = await pg!`SELECT metadata FROM cache_nodes WHERE id = ${nodeId}`;
    expect(row.metadata).toMatchObject({ spkiPin: 'cd'.repeat(32), storage_kind: 'nvme', consecutive_good_beats: 1 });
    expect(await topologyEndpoints(region)).toContain(endpoint);
  });

  dbTest('three missing device guards depool a node and three armed beats repool it', async () => {
    const { nodeId, nodeAuth, region, endpoint } = await enrollNode('device');

    // The derived "guard not armed" failure, rather than only an explicitly
    // reported error, must be what enters #714's stateful hysteresis. Before
    // the third beat the endpoint remains available; on the third it leaves
    // the real host topology query.
    for (let beat = 1; beat <= 3; beat++) {
      const response = await reportTelemetry(nodeId, nodeAuth, {
        filesystem_total_bytes: REPORTED_FILESYSTEM_TOTAL,
      });
      expect(await json(response)).toMatchObject({ serve_data: false, storage_guard_error: expect.stringContaining('not armed') });
      const [row] = await pg!`SELECT metadata FROM cache_nodes WHERE id = ${nodeId}`;
      expect(row.metadata).toMatchObject({
        storage_guard_error: expect.stringContaining('not armed'),
        consecutive_bad_beats: beat,
        consecutive_good_beats: 0,
        topology_depooled: beat === 3,
      });
      if (beat < 3) expect(await topologyEndpoints(region)).toContain(endpoint);
    }
    expect(await topologyEndpoints(region)).not.toContain(endpoint);

    // Supplying the guard proves the device path again. The prior derived
    // error must clear immediately, but hosts see the node only after three
    // clean beats so a flapping guard cannot flap regional topology.
    for (let beat = 1; beat <= 3; beat++) {
      const response = await reportTelemetry(nodeId, nodeAuth, {
        filesystem_total_bytes: REPORTED_FILESYSTEM_TOTAL,
        storage_guard_mount: '/var/platinum/cache',
      });
      expect(await json(response)).toMatchObject({ serve_data: true });
      const [row] = await pg!`SELECT metadata FROM cache_nodes WHERE id = ${nodeId}`;
      expect(row.metadata).toMatchObject({
        storage_guard_mount: '/var/platinum/cache',
        storage_guard_error: null,
        consecutive_bad_beats: 0,
        consecutive_good_beats: beat,
        topology_depooled: beat !== 3,
      });
      if (beat < 3) expect(await topologyEndpoints(region)).not.toContain(endpoint);
    }
    expect(await topologyEndpoints(region)).toContain(endpoint);
  });

  // A shared-directory node never claimed a whole filesystem, arms nothing,
  // and is untouched by any of it.
  dbTest('a shared-directory node serves with no storage guard at all', async () => {
    const { nodeId, nodeAuth } = await enrollNode('directory');
    const beat = await reportTelemetry(nodeId, nodeAuth);
    expect(beat.status).toBe(200);
    const view = await json(beat);
    expect(view.serve_data).toBe(true);
    expect(view.storage_guard_error).toBeUndefined();
  });
});
