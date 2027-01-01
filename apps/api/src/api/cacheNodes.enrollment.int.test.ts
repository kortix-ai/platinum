// Managed cache-node onboarding — discovery-mode mint, box inventory,
// admin plan approval, and register — against REAL Postgres.
//
// cacheNodes.lifecycle.int.test.ts already proves the legacy (both-supplied)
// mint -> register -> heartbeat -> drain -> disable -> delete path stays
// byte-identical. This suite proves the NEW discovery path specifically:
//   - discovery mint defers endpoint/capacity_bytes (both NULL until a plan
//     is approved), and a partial (one-but-not-both) mint is refused;
//   - the box's inventory POST is unauthenticated-by-anything-but-the-ctok,
//     does not consume the token, and voids any unapplied plan on re-post;
//   - plan approval is the ONLY place topology gets bound, is single-use,
//     and refuses a device or endpoint the box never actually reported;
//   - GET /cache-nodes synthesizes the right pending state at each step;
//   - register before a plan is approved is a distinct 409 from a topology
//     mismatch AFTER one is approved — the latter (existing, verbatim) check
//     still fires for a discovery-enrolled node exactly as it does today for
//     a legacy one.
//
// The suite owns a unique org/node/endpoint and removes every row it
// creates. Run:
//   DATABASE_URL=postgres://... bun test src/api/cacheNodes.enrollment.int.test.ts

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
import { resetCacheTopologyForTest } from '../cacheTopology';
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
    orgId: adminOrgId, apiKeyId: null, userId: 'cache-enrollment-int-test', role: 'admin',
  });
}

function internalApp(auth: AuthCtx): AuthApp {
  return appWithAuth('/internal/cache-nodes', cacheNodesInternalRoute, auth);
}

async function json(res: Response): Promise<any> { return await res.json() as any; }

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(20);
  adminOrgId = await makeOrg(pg);
  process.env.PT_ADMIN_ORG_ID = adminOrgId;
  process.env.PT_CACHE_GRANT_ACTIVE_KID = 'cache-enrollment-int';
  process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 91).toString('base64url');
  __resetAdminOrgCacheForTests();
  resetCacheGrantSignerForTest();
  resetCacheTopologyForTest();
  if (!AGENT_BIN_PREEXISTED) {
    mkdirSync(dirname(AGENT_BIN_PATH), { recursive: true });
    writeFileSync(AGENT_BIN_PATH, 'stub cache-agent for cacheNodes.enrollment.int.test.ts\n');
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

async function mintDiscovery(admin: AuthApp, nodeId: string, region: string, ttlSeconds?: number) {
  const res = await admin.request('/v1/admin/cache-nodes/bootstrap-tokens', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      node_id: nodeId, label: 'enrollment integration cache', region,
      ...(ttlSeconds !== undefined ? { ttl_seconds: ttlSeconds } : {}),
    }),
  });
  return { res, body: await json(res) };
}

function inventoryBody(address: string) {
  return {
    agent_version: 'cache-agent/int',
    os: 'ubuntu-24.04', kernel: '6.8.0', ram_bytes: 34_359_738_368,
    devices: [{
      name: 'nvme0n1', by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK',
      serial: 'INT_TEST_SERIAL', wwn: '0x5000000000000abc',
      size_bytes: 4_000_787_030_016, model: 'INT-TEST-NVME',
      rotational: false, fstype: '', partition_table: '', mounted_at: '',
      holders: [], removable: false, is_os_disk: false,
    }],
    addresses: [{ iface: 'eth0', address, family: 'inet' as const, private: true }],
  };
}

// A stock cloud box reports several NICs, and the panel offers all of them.
// These suites need more than the single private address inventoryBody
// reports, so the endpoint-class checks can be driven against exactly what a
// real box would have shown the admin.
function inventoryWithAddresses(addresses: string[]) {
  return {
    ...inventoryBody(addresses[0]!),
    addresses: addresses.map((address, i) => ({
      iface: `eth${i}`,
      address,
      family: (address.includes(':') ? 'inet6' : 'inet') as 'inet' | 'inet6',
    })),
  };
}

const DEVICE_PLAN = {
  device_by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK', device_serial: 'INT_TEST_SERIAL',
  device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
  capacity_bytes: 4_000_000_000_000,
};

async function approvePlan(admin: AuthApp, tokenId: string, endpoint: string) {
  return await admin.request(`/v1/admin/cache-nodes/enrollments/${tokenId}/plan`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...DEVICE_PLAN, endpoint }),
  });
}

describe('managed cache-node onboarding — discovery, inventory, plan approval', () => {
  dbTest('discovery mint defers topology; both-or-neither is refused', async () => {
    const nodeId = `cache_${uniq('disco')}`;
    const region = `region-${uniq('disco')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();

    const partial = await admin.request('/v1/admin/cache-nodes/bootstrap-tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ node_id: nodeId, label: 'partial', region, endpoint: 'https://only-endpoint.example.test' }),
    });
    expect(partial.status).toBe(400);

    const { res: mint, body: enrollment } = await mintDiscovery(admin, nodeId, region);
    expect(mint.status).toBe(201);
    expect(enrollment.mode).toBe('discovery');
    expect(typeof enrollment.install_command).toBe('string');
    expect(enrollment.install_command).toContain('/install-cache-node.sh');
    expect(enrollment.install_command).toContain(nodeId);
    expect(enrollment.install_command).not.toContain(enrollment.token_returned_once);

    const [row] = await pg!`SELECT endpoint, capacity_bytes, plan FROM cache_node_bootstrap_tokens WHERE id = ${enrollment.id}`;
    expect(row.endpoint).toBeNull();
    expect(row.capacity_bytes).toBeNull();
    expect(row.plan).toBeNull();

    const list = await admin.request('/v1/admin/cache-nodes');
    const pending = (await json(list)).nodes.find((n: any) => n.token_id === enrollment.id);
    expect(pending).toMatchObject({ kind: 'pending', node_id: nodeId, state: 'awaiting_inventory', endpoint: null });
  });

  dbTest('inventory does not consume the token, a re-post voids an unapplied plan, and plan approval binds topology exactly once', async () => {
    const nodeId = `cache_${uniq('plan')}`;
    const region = `region-${uniq('plan')}`;
    const endpoint = `https://10.77.${(seq % 250) + 1}.9:8443`;
    const endpointHost = new URL(endpoint).hostname;
    ownedNodes.push(nodeId);
    const admin = adminApp();

    const { body: enrollment } = await mintDiscovery(admin, nodeId, region);
    const ctokAuth = await authenticate(enrollment.token_returned_once, 'internal');
    expect(ctokAuth).toMatchObject({ role: 'cache', cacheNodeId: nodeId });
    const enroll = internalApp(ctokAuth!);

    // Endpoint must match a reported NIC / the inventory source IP — before
    // ANY inventory exists, plan approval refuses for lack of inventory.
    const noInventory = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK', device_serial: 'INT_TEST_SERIAL',
        device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
        endpoint, capacity_bytes: 4_000_000_000_000,
      }),
    });
    expect(noInventory.status).toBe(400);
    expect((await json(noInventory)).error).toContain('no inventory');

    const postInventory = await enroll.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(inventoryBody(endpointHost)),
    });
    expect(postInventory.status).toBe(200);
    const [afterInventory] = await pg!`SELECT used_at, inventory_source_ip FROM cache_node_bootstrap_tokens WHERE id = ${enrollment.id}`;
    expect(afterInventory.used_at).toBeNull(); // does NOT consume the token

    const pendingAfterInventory = (await json(await admin.request('/v1/admin/cache-nodes')))
      .nodes.find((n: any) => n.token_id === enrollment.id);
    expect(pendingAfterInventory.state).toBe('awaiting_plan');

    // Wrong device fingerprint (by-id the box never reported).
    const wrongDevice = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_by_id: '/dev/disk/by-id/nvme-DOES_NOT_EXIST', device_serial: 'INT_TEST_SERIAL',
        device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
        endpoint, capacity_bytes: 4_000_000_000_000,
      }),
    });
    expect(wrongDevice.status).toBe(400);
    expect((await json(wrongDevice)).error).toContain('not present in the reported inventory');

    // Endpoint the box never reported (no matching NIC, not the source IP).
    const wrongEndpoint = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK', device_serial: 'INT_TEST_SERIAL',
        device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
        endpoint: 'https://203.0.113.250:8443', capacity_bytes: 4_000_000_000_000,
      }),
    });
    expect(wrongEndpoint.status).toBe(400);
    expect((await json(wrongEndpoint)).error).toContain('endpoint must match');

    // Bare sdX device path is refused by validation, never reaches the DB.
    const bareDevicePath = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_by_id: '/dev/nvme0n1', device_serial: 'INT_TEST_SERIAL',
        device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
        endpoint, capacity_bytes: 4_000_000_000_000,
      }),
    });
    expect(bareDevicePath.status).toBe(400);

    const approve = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK', device_serial: 'INT_TEST_SERIAL',
        device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
        endpoint, capacity_bytes: 4_000_000_000_000, filesystem_label: 'ptcache',
      }),
    });
    expect(approve.status).toBe(200);
    const approved = await json(approve);
    expect(approved).toMatchObject({ ok: true, node_id: nodeId, endpoint, capacity_bytes: 4_000_000_000_000 });
    expect(approved.plan).toMatchObject({ device_by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK', filesystem_label: 'ptcache' });

    // Double approval — same or different body — is refused once plan is set.
    const secondApproval = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK', device_serial: 'INT_TEST_SERIAL',
        device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
        endpoint, capacity_bytes: 4_000_000_000_000,
      }),
    });
    expect(secondApproval.status).toBe(409);
    expect((await json(secondApproval)).error).toContain('already approved');

    // GET .../plan — polled by the box, never carries a secret.
    const planPoll = await enroll.request('/internal/cache-nodes/enrollment/plan');
    const planPollBody = await json(planPoll);
    expect(planPollBody).toMatchObject({ status: 'approved', endpoint, capacity_bytes: 4_000_000_000_000, node_id: nodeId });
    expect(JSON.stringify(planPollBody)).not.toContain('pt_live_');
    expect(JSON.stringify(planPollBody)).not.toContain('ctok_');

    // A re-post of inventory (box re-probing) voids the approved-but-unapplied plan.
    const reInventory = await enroll.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(inventoryBody(endpointHost)),
    });
    expect(reInventory.status).toBe(200);
    const [afterReInventory] = await pg!`SELECT plan FROM cache_node_bootstrap_tokens WHERE id = ${enrollment.id}`;
    expect(afterReInventory.plan).toBeNull();
    expect((await json(await enroll.request('/internal/cache-nodes/enrollment/plan')))).toMatchObject({ status: 'awaiting_plan' });

    // Re-approve after the void, then use stage + register to finish the flow.
    const reapprove = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK', device_serial: 'INT_TEST_SERIAL',
        device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
        endpoint, capacity_bytes: 4_000_000_000_000,
      }),
    });
    expect(reapprove.status).toBe(200);

    const stage = await enroll.request('/internal/cache-nodes/enrollment/stage', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stage: 'formatting /dev/disk/by-id/nvme-INT_TEST_DISK (ext4)' }),
    });
    expect(stage.status).toBe(200);
    const stagedPending = (await json(await admin.request('/v1/admin/cache-nodes')))
      .nodes.find((n: any) => n.token_id === enrollment.id);
    expect(stagedPending.state).toBe('installing');
    expect(stagedPending.install_stage).toContain('formatting');

    // Register with a MISMATCHED endpoint still hits the existing, verbatim
    // topology-mismatch 409 — moving topology binding to plan approval did
    // not touch this check.
    const mismatchedRegister = await enroll.request('/internal/cache-nodes/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent_version: 'cache-agent/int', endpoint: 'https://10.250.1.1:8443', capacity_bytes: 4_000_000_000_000,
      }),
    });
    expect(mismatchedRegister.status).toBe(409);
    expect(await json(mismatchedRegister)).toMatchObject({
      error: 'cache node topology does not match enrollment token',
      expected_endpoint: endpoint,
    });

    // Approval is a ceiling: ext4/md metadata makes an exact raw-device byte
    // count impossible to promise before mkfs. An upward report still cannot
    // consume the token, while a measured lower capacity can register.
    const oversizedRegister = await enroll.request('/internal/cache-nodes/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent_version: 'cache-agent/int', endpoint, capacity_bytes: 4_000_000_000_001,
      }),
    });
    expect(oversizedRegister.status).toBe(409);

    const register = await enroll.request('/internal/cache-nodes/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent_version: 'cache-agent/int', endpoint, capacity_bytes: 3_999_000_000_000,
        spki_pin_sha256: 'AB'.repeat(32).toLowerCase(),
      }),
    });
    expect(register.status).toBe(201);
    const registered = await json(register);
    expect(registered.node.endpoint).toBe(endpoint);
    expect(registered.node.capacity_bytes).toBe(3_999_000_000_000);

    const [nodeRow] = await pg!`SELECT metadata FROM cache_nodes WHERE id = ${nodeId}`;
    expect(nodeRow.metadata.spkiPin).toBe('ab'.repeat(32));
    expect(nodeRow.metadata.approved_capacity_bytes).toBe(4_000_000_000_000);
  });

  dbTest('endpoint collision at plan-approval time is refused', async () => {
    const nodeA = `cache_${uniq('coll-a')}`;
    const nodeB = `cache_${uniq('coll-b')}`;
    const region = `region-${uniq('coll')}`;
    const sharedEndpoint = `https://10.88.${(seq % 250) + 1}.5:8443`;
    const sharedHost = new URL(sharedEndpoint).hostname;
    ownedNodes.push(nodeA, nodeB);
    const admin = adminApp();

    const { body: enrollA } = await mintDiscovery(admin, nodeA, region);
    const enrollAppA = internalApp((await authenticate(enrollA.token_returned_once, 'internal'))!);
    await enrollAppA.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(inventoryBody(sharedHost)),
    });
    const approveA = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollA.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK', device_serial: 'INT_TEST_SERIAL',
        device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
        endpoint: sharedEndpoint, capacity_bytes: 4_000_000_000_000,
      }),
    });
    expect(approveA.status).toBe(200);

    const { body: enrollB } = await mintDiscovery(admin, nodeB, region);
    const enrollAppB = internalApp((await authenticate(enrollB.token_returned_once, 'internal'))!);
    await enrollAppB.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(inventoryBody(sharedHost)),
    });
    const approveB = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollB.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK', device_serial: 'INT_TEST_SERIAL',
        device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
        endpoint: sharedEndpoint, capacity_bytes: 4_000_000_000_000,
      }),
    });
    expect(approveB.status).toBe(409);
    expect((await json(approveB)).error).toContain('endpoint already has an unused enrollment token');
  });

  dbTest('a plan approval is refused within 15 minutes of the token expiring', async () => {
    const nodeId = `cache_${uniq('exp')}`;
    const region = `region-${uniq('exp')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body: enrollment } = await mintDiscovery(admin, nodeId, region, 60); // 1 minute TTL

    const approve = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK', device_serial: 'INT_TEST_SERIAL',
        device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
        endpoint: 'https://10.1.2.3:8443', capacity_bytes: 4_000_000_000_000,
      }),
    });
    expect(approve.status).toBe(400);
    expect((await json(approve)).error).toContain('expires too soon');
  });

  dbTest('register before a plan is approved is a distinct 409, not a null-endpoint topology mismatch', async () => {
    const nodeId = `cache_${uniq('early')}`;
    const region = `region-${uniq('early')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body: enrollment } = await mintDiscovery(admin, nodeId, region);
    const enroll = internalApp((await authenticate(enrollment.token_returned_once, 'internal'))!);

    const register = await enroll.request('/internal/cache-nodes/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent_version: 'cache-agent/int', endpoint: 'https://10.9.9.9:8443', capacity_bytes: 1_000_000_000 }),
    });
    expect(register.status).toBe(409);
    const body = await json(register);
    expect(body.error).toBe('enrollment plan not yet approved');
    expect(body.expected_endpoint).toBeUndefined();

    const [tokenRow] = await pg!`SELECT used_at FROM cache_node_bootstrap_tokens WHERE id = ${enrollment.id}`;
    expect(tokenRow.used_at).toBeNull();
  });

  dbTest('the agent-binary route is ctok-gated and streams the sha256 the CP computed', async () => {
    const nodeId = `cache_${uniq('bin')}`;
    const region = `region-${uniq('bin')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body: enrollment } = await mintDiscovery(admin, nodeId, region);
    const enroll = internalApp((await authenticate(enrollment.token_returned_once, 'internal'))!);

    const unauth = internalApp({ orgId: adminOrgId, apiKeyId: null, role: 'org' } as AuthCtx);
    const denied = await unauth.request('/internal/cache-nodes/enrollment/agent-binary');
    expect(denied.status).toBe(403);

    const res = await enroll.request('/internal/cache-nodes/enrollment/agent-binary');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-platinum-agent-sha256')).toMatch(/^[0-9a-f]{64}$/);
    const bytes = await res.arrayBuffer();
    const onDisk = await Bun.file(AGENT_BIN_PATH).arrayBuffer();
    expect(Buffer.from(bytes).equals(Buffer.from(onDisk))).toBe(true);
  });
});

// Phase 2 refuses a device that already carries a signature — but only after
// the one-time token has been consumed and the plan fetched, and its
// --allow-wipe-signatures escape wants a serial typed at an interactive
// terminal that the systemd oneshot running phase 2 does not have. So the
// operator's outcome was: burned token, node stuck at "installing", re-mint.
// The inventory said so all along.
describe('managed cache-node onboarding — a device that already carries a signature', () => {
  dbTest('is refused at approval, names wipefs, and does not consume the token', async () => {
    const nodeId = `cache_${uniq('signature')}`;
    const region = `region-${uniq('signature')}`;
    const address = `10.37.${(seq % 200) + 1}.8`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body: enrollment } = await mintDiscovery(admin, nodeId, region);
    const enroll = internalApp((await authenticate(enrollment.token_returned_once, 'internal'))!);

    const dirty = inventoryBody(address);
    dirty.devices[0]!.fstype = 'xfs';
    await enroll.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(dirty),
    });

    const refused = await approvePlan(admin, enrollment.id, `https://${address}:8443`);
    expect(refused.status).toBe(400);
    const refusedBody = await json(refused);
    expect(refusedBody.reason).toBe('has_signature');
    expect(refusedBody.detail).toContain('wipefs -a /dev/nvme0n1');
    expect(refusedBody.detail).toContain('mint a fresh token');

    // Nothing was written: no plan, no consumed token. The operator can wipe
    // the device, re-post the inventory, and approve with the SAME token.
    const [row] = await pg!`SELECT plan, used_at FROM cache_node_bootstrap_tokens WHERE id = ${enrollment.id}`;
    expect(row.plan).toBeNull();
    expect(row.used_at).toBeNull();

    await enroll.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(inventoryBody(address)),
    });
    expect((await approvePlan(admin, enrollment.id, `https://${address}:8443`)).status).toBe(200);
  });

  dbTest('a crashed apply of our own is re-adoptable, so approval lets it through', async () => {
    const nodeId = `cache_${uniq('readopt')}`;
    const region = `region-${uniq('readopt')}`;
    const address = `10.38.${(seq % 200) + 1}.8`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body: enrollment } = await mintDiscovery(admin, nodeId, region);
    const enroll = internalApp((await authenticate(enrollment.token_returned_once, 'internal'))!);

    // What a phase 2 that died between mkfs and registration leaves behind:
    // ext4 carrying our own label. is_our_own_prior_format on the box skips
    // mkfs and re-adopts it, so refusing it here would reject a device the
    // installer would have accepted.
    const ours = inventoryBody(address);
    ours.devices[0]!.fstype = 'ext4';
    (ours.devices[0] as any).fs_label = 'ptcache';
    await enroll.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ours),
    });
    expect((await approvePlan(admin, enrollment.id, `https://${address}:8443`)).status).toBe(200);
  });
});

// A re-posted inventory means the box is starting over, so every field that
// describes the previous attempt is stale — not just the plan.
describe('managed cache-node onboarding — a fresh inventory clears the previous attempt', () => {
  dbTest('re-posting inventory clears the plan, the install stage and the failed flag', async () => {
    const nodeId = `cache_${uniq('restage')}`;
    const region = `region-${uniq('restage')}`;
    const address = `10.36.${(seq % 200) + 1}.8`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body: enrollment } = await mintDiscovery(admin, nodeId, region);
    const enroll = internalApp((await authenticate(enrollment.token_returned_once, 'internal'))!);
    await enroll.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(inventoryBody(address)),
    });
    expect((await approvePlan(admin, enrollment.id, `https://${address}:8443`)).status).toBe(200);

    // Phase 2 got as far as TLS generation, then died.
    const stage = await enroll.request('/internal/cache-nodes/enrollment/stage', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stage: `generating tls key · san ${address}`, failed: true }),
    });
    expect(stage.status).toBe(200);
    const failedView = (await json(await admin.request('/v1/admin/cache-nodes')))
      .nodes.find((n: any) => n.token_id === enrollment.id);
    expect(failedView.state).toBe('failed');
    expect(failedView.install_stage).toContain('generating tls key');

    // The operator re-runs phase 1, which re-posts inventory.
    const rePost = await enroll.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(inventoryBody(address)),
    });
    expect(rePost.status).toBe(200);

    const [row] = await pg!`
      SELECT plan, install_stage, install_stage_at, install_failed
      FROM cache_node_bootstrap_tokens WHERE id = ${enrollment.id}`;
    expect(row.plan).toBeNull();
    expect(row.install_stage).toBeNull();
    expect(row.install_stage_at).toBeNull();
    expect(row.install_failed).toBe(false);

    // Without the reset the panel would read `failed` forever (installFailed
    // wins in pendingEnrollmentState) while the box polls for a disk choice.
    const afterView = (await json(await admin.request('/v1/admin/cache-nodes')))
      .nodes.find((n: any) => n.token_id === enrollment.id);
    expect(afterView.state).toBe('awaiting_plan');
    expect(afterView.install_stage).toBeNull();
  });
});

// The approval endpoint must refuse anything the BOX's own installer would
// refuse, because every one of those refusals fires in phase 2 — after the
// cache directory has been created or the disk mkfs'd, or (for the port) after
// /register has already consumed the one-time token and created the node row.
// "The box reported this address" is necessary but nowhere near sufficient: a
// stock cloud box reports its public NIC and its tailnet address too, and both
// are one click away in the panel.
describe('managed cache-node onboarding — the box must be able to bind the approved endpoint', () => {
  async function mintWithAddresses(prefix: string, addresses: string[]) {
    const nodeId = `cache_${uniq(prefix)}`;
    const region = `region-${uniq(prefix)}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body: enrollment } = await mintDiscovery(admin, nodeId, region);
    const enroll = internalApp((await authenticate(enrollment.token_returned_once, 'internal'))!);
    const inv = await enroll.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(inventoryWithAddresses(addresses)),
    });
    expect(inv.status).toBe(200);
    return { admin, enroll, enrollment, nodeId };
  }

  dbTest('a public, carrier-grade-NAT or loopback address the box reported is still refused', async () => {
    const privateAddr = `10.31.${(seq % 200) + 1}.4`;
    const { admin, enrollment } = await mintWithAddresses('bind-class', [
      privateAddr, '203.0.113.7', '100.64.3.9', '127.0.0.1',
    ]);

    // The box's public NIC — validate_listen's catch-all `die`.
    const publicV4 = await approvePlan(admin, enrollment.id, 'https://203.0.113.7:8443');
    expect(publicV4.status).toBe(400);
    expect((await json(publicV4)).error).toContain('RFC1918/ULA private address');

    // 100.64/10 is CGNAT, not RFC1918 — this is the Tailscale address, the
    // one that looks most private and is not.
    const tailscale = await approvePlan(admin, enrollment.id, 'https://100.64.3.9:8443');
    expect(tailscale.status).toBe(400);
    expect((await json(tailscale)).error).toContain('RFC1918/ULA private address');

    // Loopback passes validate_listen and is then refused a line later by
    // enroll_finish_install, specifically for a managed enrollment.
    const loopback = await approvePlan(admin, enrollment.id, 'https://127.0.0.1:8443');
    expect(loopback.status).toBe(400);
    expect((await json(loopback)).error).toContain('loopback');

    // None of the refusals wrote topology or burned the single approval.
    const [row] = await pg!`SELECT plan, endpoint, used_at FROM cache_node_bootstrap_tokens WHERE id = ${enrollment.id}`;
    expect(row.plan).toBeNull();
    expect(row.endpoint).toBeNull();
    expect(row.used_at).toBeNull();

    const ok = await approvePlan(admin, enrollment.id, `https://${privateAddr}:8443`);
    expect(ok.status).toBe(200);
    expect((await json(ok)).endpoint).toBe(`https://${privateAddr}:8443`);
  });

  dbTest('an IPv6 ULA endpoint is accepted, in whatever form the panel wrote it', async () => {
    const group = (seq % 60000) + 1;
    const ula = `fd00:beef:${group}::7`;
    const { admin, enrollment } = await mintWithAddresses('bind-ula', [ula]);

    // Written expanded and upper-cased; normalizeCacheEndpoint canonicalises
    // it to exactly the compressed form the box reported.
    const approve = await approvePlan(admin, enrollment.id, `https://[FD00:BEEF:${group}:0:0:0:0:7]:8443`);
    expect(approve.status).toBe(200);
    expect((await json(approve)).endpoint).toBe(`https://[${ula}]:8443`);
  });

  dbTest('a privileged port — including the 443 an endpoint with no port means — is refused', async () => {
    const privateAddr = `10.32.${(seq % 200) + 1}.4`;
    const { admin, enrollment } = await mintWithAddresses('bind-port', [privateAddr]);

    const explicit443 = await approvePlan(admin, enrollment.id, `https://${privateAddr}:443`);
    expect(explicit443.status).toBe(400);
    expect((await json(explicit443)).error).toContain('443');

    // No port at all: https means 443, which the agent cannot bind either.
    const portless = await approvePlan(admin, enrollment.id, `https://${privateAddr}`);
    expect(portless.status).toBe(400);
    const portlessBody = await json(portless);
    expect(portlessBody.error).toContain('443');
    expect(portlessBody.detail).toContain('CapabilityBoundingSet');

    const [row] = await pg!`SELECT plan FROM cache_node_bootstrap_tokens WHERE id = ${enrollment.id}`;
    expect(row.plan).toBeNull();

    const ok = await approvePlan(admin, enrollment.id, `https://${privateAddr}:8082`);
    expect(ok.status).toBe(200);
    expect((await json(ok)).endpoint).toBe(`https://${privateAddr}:8082`);
  });
});

// "Disable the node, then enroll a replacement" is the product's own recovery
// for changing a node's immutable identity (see PATCH /cache-nodes/:id). A
// replacement gets a NEW node id, so the endpoint has to be releasable by a
// disabled predecessor for that sentence to be true.
describe('managed cache-node onboarding — a disabled node releases its endpoint', () => {
  dbTest('a ready node keeps its endpoint; once disabled, a replacement can claim it and supersedes the row', async () => {
    const original = `cache_${uniq('rep-old')}`;
    const replacement = `cache_${uniq('rep-new')}`;
    const region = `region-${uniq('rep')}`;
    const address = `10.34.${(seq % 200) + 1}.6`;
    const endpoint = `https://${address}:8443`;
    ownedNodes.push(original, replacement);
    const admin = adminApp();

    // Original: full flow through to a registered, ready node.
    const { body: enrollOld } = await mintDiscovery(admin, original, region);
    const oldEnroll = internalApp((await authenticate(enrollOld.token_returned_once, 'internal'))!);
    await oldEnroll.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(inventoryBody(address)),
    });
    expect((await approvePlan(admin, enrollOld.id, endpoint)).status).toBe(200);
    const registerOld = await oldEnroll.request('/internal/cache-nodes/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent_version: 'cache-agent/int', endpoint, capacity_bytes: 4_000_000_000_000 }),
    });
    expect(registerOld.status).toBe(201);
    expect((await json(registerOld)).node.state).toBe('ready');

    // Replacement enrollment, same box, same endpoint.
    const { body: enrollNew } = await mintDiscovery(admin, replacement, region);
    const newEnroll = internalApp((await authenticate(enrollNew.token_returned_once, 'internal'))!);
    await newEnroll.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(inventoryBody(address)),
    });

    // A READY owner still wins the endpoint — nothing about that changed.
    const whileReady = await approvePlan(admin, enrollNew.id, endpoint);
    expect(whileReady.status).toBe(409);
    expect((await json(whileReady)).error).toBe(`endpoint is already owned by ${original}`);

    const disable = await admin.request(`/v1/admin/cache-nodes/${original}/disable`, { method: 'POST' });
    expect(disable.status).toBe(200);

    // Disabled is terminal (PATCH cannot revive it) and its credentials are
    // already revoked, so the replacement may have the endpoint.
    const whileDisabled = await approvePlan(admin, enrollNew.id, endpoint);
    expect(whileDisabled.status).toBe(200);
    // The admin is told, on the decision itself, which node it retires.
    expect(await json(whileDisabled)).toMatchObject({ node_id: replacement, endpoint, supersedes: original });

    const [approvalEvent] = await pg!`
      SELECT metadata FROM audit_events
      WHERE org_id = ${adminOrgId} AND action = 'cache_node.enrollment_plan_approved' AND resource_id = ${replacement}`;
    expect(approvalEvent.metadata.supersedes).toBe(original);

    // …and the approval is honoured end to end: registering must not trip the
    // endpoint unique index on the disabled predecessor, which would fail
    // AFTER the disk was formatted.
    const registerNew = await newEnroll.request('/internal/cache-nodes/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent_version: 'cache-agent/int', endpoint, capacity_bytes: 4_000_000_000_000 }),
    });
    expect(registerNew.status).toBe(201);
    expect((await json(registerNew)).node.id).toBe(replacement);

    const owners = await pg!`SELECT id FROM cache_nodes WHERE endpoint = ${endpoint}`;
    expect(owners.map((r: any) => r.id)).toEqual([replacement]);
    const liveKeys = await pg!`SELECT id FROM api_keys WHERE cache_node_id = ${original} AND revoked_at IS NULL`;
    expect(liveKeys.length).toBe(0);

    // The claiming side records the link…
    const [registeredEvent] = await pg!`
      SELECT metadata FROM audit_events
      WHERE org_id = ${adminOrgId} AND action = 'cache_node.registered' AND resource_id = ${replacement}`;
    expect(registeredEvent.metadata.supersedes).toBe(original);

    // …and so does the retired side, under ITS OWN id. The row is deleted, so
    // this is the only thing left that explains where it went; a query for the
    // old node must not end at cache_node.disabled and then silence.
    const oldNodeEvents = await pg!`
      SELECT action, metadata FROM audit_events
      WHERE org_id = ${adminOrgId} AND resource_id = ${original} ORDER BY created_at`;
    expect(oldNodeEvents.map((e: any) => e.action)).toContain('cache_node.superseded');
    const [supersededEvent] = oldNodeEvents.filter((e: any) => e.action === 'cache_node.superseded');
    expect(supersededEvent.metadata).toMatchObject({ endpoint, superseded_by: replacement });
  });

  dbTest('an ordinary approval reports no casualty', async () => {
    const nodeId = `cache_${uniq('nosup')}`;
    const region = `region-${uniq('nosup')}`;
    const address = `10.37.${(seq % 200) + 1}.6`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body: enrollment } = await mintDiscovery(admin, nodeId, region);
    const enroll = internalApp((await authenticate(enrollment.token_returned_once, 'internal'))!);
    await enroll.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(inventoryBody(address)),
    });
    const approve = await approvePlan(admin, enrollment.id, `https://${address}:8443`);
    expect(approve.status).toBe(200);
    expect((await json(approve)).supersedes).toBeNull();

    const [event] = await pg!`
      SELECT metadata FROM audit_events
      WHERE org_id = ${adminOrgId} AND action = 'cache_node.enrollment_plan_approved' AND resource_id = ${nodeId}`;
    expect(event.metadata.supersedes).toBeUndefined();
  });

  // The panel's discovery flow is not the only way in: a scripted operator
  // mints a PRECONFIGURED token with endpoint + capacity supplied up front,
  // which takes its uniqueness probes at mint time instead of at approval.
  // "Disable, then enroll a replacement" has to work there too.
  dbTest('a preconfigured mint may reuse a disabled node\'s endpoint, but not a ready one\'s', async () => {
    const original = `cache_${uniq('pre-old')}`;
    const replacement = `cache_${uniq('pre-new')}`;
    const region = `region-${uniq('pre')}`;
    const address = `10.38.${(seq % 200) + 1}.6`;
    const endpoint = `https://${address}:8443`;
    ownedNodes.push(original, replacement);
    const admin = adminApp();

    // Original, enrolled the discovery way and registered ready.
    const { body: enrollOld } = await mintDiscovery(admin, original, region);
    const oldEnroll = internalApp((await authenticate(enrollOld.token_returned_once, 'internal'))!);
    await oldEnroll.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(inventoryBody(address)),
    });
    expect((await approvePlan(admin, enrollOld.id, endpoint)).status).toBe(200);
    const registerOld = await oldEnroll.request('/internal/cache-nodes/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent_version: 'cache-agent/int', endpoint, capacity_bytes: 4_000_000_000_000 }),
    });
    expect(registerOld.status).toBe(201);

    const mintPreconfigured = async (nodeId: string) => await admin.request('/v1/admin/cache-nodes/bootstrap-tokens', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        node_id: nodeId, label: 'preconfigured replacement', region,
        endpoint, capacity_bytes: 4_000_000_000_000,
      }),
    });

    const whileReady = await mintPreconfigured(replacement);
    expect(whileReady.status).toBe(409);
    expect((await json(whileReady)).error).toBe(`endpoint is already owned by ${original}`);

    expect((await admin.request(`/v1/admin/cache-nodes/${original}/disable`, { method: 'POST' })).status).toBe(200);

    const whileDisabled = await mintPreconfigured(replacement);
    expect(whileDisabled.status).toBe(201);
    const minted = await json(whileDisabled);
    expect(minted.mode).toBe('preconfigured');

    // And the register-time supersede is mode-agnostic: it retires the
    // predecessor on this path exactly as it does for a discovery enrollment.
    const preEnroll = internalApp((await authenticate(minted.token_returned_once, 'internal'))!);
    const registerNew = await preEnroll.request('/internal/cache-nodes/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent_version: 'cache-agent/int', endpoint, capacity_bytes: 4_000_000_000_000 }),
    });
    expect(registerNew.status).toBe(201);
    const owners = await pg!`SELECT id FROM cache_nodes WHERE endpoint = ${endpoint}`;
    expect(owners.map((r: any) => r.id)).toEqual([replacement]);
    const supersededEvents = await pg!`
      SELECT action FROM audit_events
      WHERE org_id = ${adminOrgId} AND action = 'cache_node.superseded' AND resource_id = ${original}`;
    expect(supersededEvents.length).toBe(1);
  });
});

// "Use existing storage" — contract addendum. Real bare-metal boxes have no
// blank disk (every disk is a RAID1 member carrying the OS), but hundreds of
// GB free on /. Directory-mode plans format nothing: no device fingerprint,
// no mkfs, no mount, no fstab. Everything about locks/binding/expiry/the
// register-time 409 is shared with device mode and already proven above;
// these tests are specifically the new target_kind branch.
function filesystemsInventory(address: string, filesystems: Array<Record<string, unknown>>) {
  return { ...inventoryBody(address), filesystems };
}

function directoryFs(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    mount: '/data', fstype: 'ext4', size_bytes: 900_000_000_000, avail_bytes: 650_000_000_000,
    is_root: false, read_only: false, ...overrides,
  };
}

function directoryPlan(endpoint: string, overrides: Partial<Record<string, unknown>> = {}) {
  return {
    target_kind: 'directory', mount: '/data', data_root: '/data/platinum-cache-l2',
    endpoint, capacity_bytes: 390_000_000_000, // 60% of the 650 GB avail_bytes above
    ...overrides,
  };
}

describe('managed cache-node onboarding — directory-mode ("use existing storage") plan approval', () => {
  async function mintAndInventory(nodeIdPrefix: string, filesystems: Array<Record<string, unknown>>) {
    const nodeId = `cache_${uniq(nodeIdPrefix)}`;
    const region = `region-${uniq(nodeIdPrefix)}`;
    const endpoint = `https://10.66.${(seq % 250) + 1}.9:8443`;
    const endpointHost = new URL(endpoint).hostname;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body: enrollment } = await mintDiscovery(admin, nodeId, region);
    const enroll = internalApp((await authenticate(enrollment.token_returned_once, 'internal'))!);
    const inv = await enroll.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(filesystemsInventory(endpointHost, filesystems)),
    });
    expect(inv.status).toBe(200);
    return { admin, enroll, enrollment, nodeId, endpoint };
  }

  dbTest('directory-mode approval happy path: no device fields, plan persists target_kind + mount + data_root', async () => {
    const { admin, enrollment, endpoint } = await mintAndInventory('dir-ok', [directoryFs()]);
    const approve = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(directoryPlan(endpoint)),
    });
    expect(approve.status).toBe(200);
    const approved = await json(approve);
    expect(approved.plan).toMatchObject({ target_kind: 'directory', mount: '/data', data_root: '/data/platinum-cache-l2' });
    expect(approved.plan.device_by_id).toBeUndefined();
  });

  dbTest('capacity over 70% of the reported available bytes is refused', async () => {
    const { admin, enrollment, endpoint } = await mintAndInventory('dir-cap', [directoryFs()]);
    const approve = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      // 500 GB > 70% of the 650 GB avail_bytes (455 GB).
      body: JSON.stringify(directoryPlan(endpoint, { capacity_bytes: 500_000_000_000 })),
    });
    expect(approve.status).toBe(400);
    expect((await json(approve)).error).toContain('70%');
  });

  dbTest('a mount the box never reported is refused', async () => {
    const { admin, enrollment, endpoint } = await mintAndInventory('dir-mnt', [directoryFs({ mount: '/data' })]);
    const approve = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(directoryPlan(endpoint, { mount: '/srv', data_root: '/srv/platinum-cache-l2' })),
    });
    expect(approve.status).toBe(400);
    expect((await json(approve)).error).toContain('not present in the reported filesystems');
  });

  dbTest('a read-only filesystem is refused', async () => {
    const { admin, enrollment, endpoint } = await mintAndInventory('dir-ro', [directoryFs({ read_only: true })]);
    const approve = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(directoryPlan(endpoint)),
    });
    expect(approve.status).toBe(400);
    expect((await json(approve)).error).toContain('read-only');
  });

  dbTest('a data_root that is exactly a reported mount point is refused', async () => {
    const { admin, enrollment, endpoint } = await mintAndInventory('dir-mp', [
      directoryFs(),
      directoryFs({ mount: '/data/sub', size_bytes: 1_000_000, avail_bytes: 1_000_000 }),
    ]);
    const approve = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(directoryPlan(endpoint, { data_root: '/data/sub' })),
    });
    expect(approve.status).toBe(400);
    expect((await json(approve)).error).toContain('mount point');
  });

  dbTest('a relative or `..`-traversal data_root is refused before it ever reaches the DB', async () => {
    const { admin, enrollment, endpoint } = await mintAndInventory('dir-bad-path', [directoryFs()]);

    const relative = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(directoryPlan(endpoint, { data_root: 'relative/path' })),
    });
    expect(relative.status).toBe(400);

    const traversal = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(directoryPlan(endpoint, { data_root: '/data/../etc' })),
    });
    expect(traversal.status).toBe(400);
  });

  dbTest('a device-mode body with no target_kind still defaults to device and persists exactly as before the addendum', async () => {
    const nodeId = `cache_${uniq('dev-default')}`;
    const region = `region-${uniq('dev-default')}`;
    const endpoint = `https://10.44.${(seq % 250) + 1}.9:8443`;
    const endpointHost = new URL(endpoint).hostname;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body: enrollment } = await mintDiscovery(admin, nodeId, region);
    const enroll = internalApp((await authenticate(enrollment.token_returned_once, 'internal'))!);
    await enroll.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(inventoryBody(endpointHost)),
    });

    // No target_kind field at all — the pre-addendum request shape.
    const approve = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK', device_serial: 'INT_TEST_SERIAL',
        device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
        endpoint, capacity_bytes: 4_000_000_000_000,
      }),
    });
    expect(approve.status).toBe(200);
    const approved = await json(approve);
    expect(approved.plan.target_kind).toBe('device');
    expect(approved.plan.mount).toBeUndefined();
    expect(approved.plan.data_root).toBeUndefined();
    expect(approved.plan.device_by_id).toBe('/dev/disk/by-id/nvme-INT_TEST_DISK');
  });
});

// Approval-time defence in depth for a device plan. The box's own phase-2
// guards remain the authority and are unconditional; what changes is that a
// request naming a disk the box ALREADY said is unusable is refused before it
// is written as an approved plan, instead of after the box has fetched it and
// burned its one-time token.
describe('managed cache-node onboarding — a device the inventory already calls unusable', () => {
  async function planAgainstDevice(prefix: string, device: Record<string, unknown>) {
    const nodeId = `cache_${uniq(prefix)}`;
    const region = `region-${uniq(prefix)}`;
    const endpoint = `https://10.77.${(seq % 250) + 1}.9:8443`;
    const endpointHost = new URL(endpoint).hostname;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body: enrollment } = await mintDiscovery(admin, nodeId, region);
    const enroll = internalApp((await authenticate(enrollment.token_returned_once, 'internal'))!);
    const base = inventoryBody(endpointHost);
    const inv = await enroll.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...base, devices: [{ ...base.devices[0], ...device }] }),
    });
    expect(inv.status).toBe(200);
    return await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        device_by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK', device_serial: 'INT_TEST_SERIAL',
        device_wwn: '0x5000000000000abc', device_size_bytes: 4_000_787_030_016, device_model: 'INT-TEST-NVME',
        endpoint, capacity_bytes: 4_000_000_000_000,
      }),
    });
  }

  dbTest('the OS disk is refused at approval, not on the box', async () => {
    const res = await planAgainstDevice('dev-osdisk', { is_os_disk: true });
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ reason: 'is_os_disk' });
  });

  dbTest('a mounted disk is refused at approval', async () => {
    const res = await planAgainstDevice('dev-mounted', { mounted_at: '/srv/data' });
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ reason: 'mounted' });
  });

  dbTest('a disk with dm/md holders is refused at approval', async () => {
    const res = await planAgainstDevice('dev-holders', { holders: ['md0'] });
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ reason: 'has_holders' });
  });

  dbTest('a genuinely spare disk is still approved', async () => {
    const res = await planAgainstDevice('dev-spare', {});
    expect(res.status).toBe(200);
    expect((await json(res)).plan.target_kind).toBe('device');
  });
});

// An operator's whole md array as a device target. The property device mode
// needs — that the filesystem belongs to the cache alone — is true by
// construction, because the installer formats a device it verified itself.
// What the control plane must get right is identity, and an array's identity
// is its own UUID plus the physical disks its members sit on.
describe('managed cache-node onboarding — an md array as the device target', () => {
  const MD_BY_ID = '/dev/disk/by-id/md-uuid-9d1f2b3c:4e5f6a7b:8c9d0e1f:2a3b4c5d';
  const MD_SIZE = 2_999_000_000_000;

  function mdInventory(address: string) {
    const base = inventoryBody(address);
    return {
      ...base,
      devices: [
        { ...base.devices[0]!, is_os_disk: true },
        {
          name: 'md1', kind: 'md' as const, by_id: MD_BY_ID,
          serial: '', wwn: '', model: '', size_bytes: MD_SIZE,
          rotational: false, fstype: '', partition_table: '', mounted_at: '',
          holders: [], removable: false, is_os_disk: false,
          members: [
            { name: 'nvme0n1p2', parent_disk: 'nvme0n1', parent_serial: 'NVMESERIAL1', id: 'NVMESERIAL1' },
            { name: 'nvme1n1p2', parent_disk: 'nvme1n1', parent_serial: 'NVMESERIAL2', id: 'NVMESERIAL2' },
          ],
        },
      ],
    };
  }

  async function mintWithMd(prefix: string) {
    const nodeId = `cache_${uniq(prefix)}`;
    const region = `region-${uniq(prefix)}`;
    const endpoint = `https://10.88.${(seq % 250) + 1}.9:8443`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body: enrollment } = await mintDiscovery(admin, nodeId, region);
    const enroll = internalApp((await authenticate(enrollment.token_returned_once, 'internal'))!);
    const inv = await enroll.request('/internal/cache-nodes/enrollment/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(mdInventory(new URL(endpoint).hostname)),
    });
    expect(inv.status).toBe(200);
    return { admin, enrollment, endpoint };
  }

  function mdPlan(endpoint: string, overrides: Record<string, unknown> = {}) {
    return {
      target_kind: 'device', device_by_id: MD_BY_ID,
      device_serial: '', device_wwn: '', device_model: '',
      device_size_bytes: MD_SIZE, device_members: ['NVMESERIAL1', 'NVMESERIAL2'],
      endpoint, capacity_bytes: 2_000_000_000_000, ...overrides,
    };
  }

  dbTest('an md array with no serial, WWN or model is approved and persisted with its members', async () => {
    const { admin, enrollment, endpoint } = await mintWithMd('md-ok');
    const approve = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(mdPlan(endpoint)),
    });
    expect(approve.status).toBe(200);
    const approved = await json(approve);
    expect(approved.plan.device_by_id).toBe(MD_BY_ID);
    expect(approved.plan.device_members).toEqual(['NVMESERIAL1', 'NVMESERIAL2']);
    expect(approved.plan.device_serial).toBe('');
  });

  dbTest('a WHOLE DISK with empty identity fields is still refused', async () => {
    const { admin, enrollment, endpoint } = await mintWithMd('md-disk-empty');
    const approve = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(mdPlan(endpoint, {
        device_by_id: '/dev/disk/by-id/nvme-INT_TEST_DISK',
        device_size_bytes: 4_000_787_030_016, device_members: undefined,
      })),
    });
    expect(approve.status).toBe(400);
  });

  dbTest('an md plan naming no members is refused', async () => {
    const { admin, enrollment, endpoint } = await mintWithMd('md-nomembers');
    const approve = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(mdPlan(endpoint, { device_members: [] })),
    });
    expect(approve.status).toBe(400);
  });

  dbTest('an md plan whose members do not match the array the box reported is refused', async () => {
    const { admin, enrollment, endpoint } = await mintWithMd('md-badmembers');
    const approve = await admin.request(`/v1/admin/cache-nodes/enrollments/${enrollment.id}/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(mdPlan(endpoint, { device_members: ['NVMESERIAL1', 'NVMESERIAL9'] })),
    });
    expect(approve.status).toBe(400);
    expect((await json(approve)).error).toContain('not present in the reported inventory');
  });
});
