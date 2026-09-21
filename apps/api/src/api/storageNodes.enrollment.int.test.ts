// Storage-node enrollment and lifecycle against REAL Postgres.
//
// Everything here is a property the pure tests cannot prove, because each one
// is a property of a TRANSACTION or of a database constraint:
//
//   - a one-time token is consumed exactly once, and a replay loses;
//   - an expired token authenticates as nobody at all;
//   - plan approval is single-use and refuses a device, an endpoint or a
//     capacity the box never reported;
//   - register refuses a topology or a service kind that does not match the
//     approved plan, and leaves the token unconsumed when it does;
//   - the api_keys three-way machine binding is enforced by the database, not
//     only by authenticate();
//   - the state machine holds across the real routes, not just in isolation;
//   - a heartbeat carrying a field this CP has never heard of is ACCEPTED, and
//     a node that is warm can still be drained and deleted without ceremony —
//     the two ADR-002 properties that are only observable end to end.
//
// The suite owns a unique org/node/endpoint and removes every row it creates.
// Run:
//   DATABASE_URL=postgres://... bun test src/api/storageNodes.enrollment.int.test.ts

import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { storageNodesAdminRoute, storageNodesInternalRoute } from './storageNodes';
import { authenticate, __resetAdminOrgCacheForTests, type AuthCtx } from '../auth';
import { __clearAuthCacheForTests } from '../authCache';
import { K, resetConfig, setConfig } from '../config';
import { resetStorageTopologyForTest } from '../storageNodeTopology';
import { cleanupOrg, makeOrg } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';

let pg: ReturnType<typeof postgres> | null = null;
let adminOrgId = '';
let seq = 0;
const ownedNodes: string[] = [];
const uniq = (prefix: string) => `${prefix}_${process.pid}_${Date.now().toString(36)}_${seq++}`;
type AuthApp = Hono<{ Variables: { auth: AuthCtx } }>;

const oldAdminOrgId = process.env.PT_ADMIN_ORG_ID;
// The credential a node is issued to read the bucket through. Register refuses
// with a 503 when the control plane has none — deliberately, because it
// consumes the one-time token and a box that got that far has already prepared
// a disk. The suite therefore configures a fake scoped pair, which is also the
// posture production is expected to run in.
const oldUpstreamAccess = process.env.PT_STORAGE_NODE_UPSTREAM_ACCESS_KEY;
const oldUpstreamSecret = process.env.PT_STORAGE_NODE_UPSTREAM_SECRET_KEY;
const FAKE_UPSTREAM = { access_key: 'SCWFIXTUREACCESSKEY0', secret_key: 'fixture-secret-not-a-real-key' };

function appWithAuth(prefix: string, route: any, auth: AuthCtx): AuthApp {
  const app = new Hono<{ Variables: { auth: AuthCtx } }>();
  app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
  app.onError((err: any, c) => c.json({ error: String(err?.message ?? err) }, 500));
  app.route(prefix, route);
  return app;
}

function adminApp(): AuthApp {
  return appWithAuth('/v1/admin', storageNodesAdminRoute, {
    orgId: adminOrgId, apiKeyId: null, userId: 'storage-enrollment-int-test', role: 'admin',
  });
}

function internalApp(auth: AuthCtx): AuthApp {
  return appWithAuth('/internal/storage-nodes', storageNodesInternalRoute, auth);
}

async function json(res: Response): Promise<any> { return await res.json() as any; }

/** Authenticate a minted plaintext exactly as the middleware would. */
async function authFor(token: string): Promise<AuthCtx> {
  const auth = await authenticate(token, 'internal');
  if (!auth) throw new Error('token did not authenticate');
  return auth;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(20);
  adminOrgId = await makeOrg(pg);
  process.env.PT_ADMIN_ORG_ID = adminOrgId;
  __resetAdminOrgCacheForTests();
  resetStorageTopologyForTest();
  process.env.PT_STORAGE_NODE_UPSTREAM_ACCESS_KEY = FAKE_UPSTREAM.access_key;
  process.env.PT_STORAGE_NODE_UPSTREAM_SECRET_KEY = FAKE_UPSTREAM.secret_key;
  await setConfig(K.STORAGE_NODES_ENABLED, true, 'storageNodes.enrollment.int');
});

afterAll(async () => {
  if (!DB_READY) return;
  resetStorageTopologyForTest();
  if (oldUpstreamAccess === undefined) delete process.env.PT_STORAGE_NODE_UPSTREAM_ACCESS_KEY;
  else process.env.PT_STORAGE_NODE_UPSTREAM_ACCESS_KEY = oldUpstreamAccess;
  if (oldUpstreamSecret === undefined) delete process.env.PT_STORAGE_NODE_UPSTREAM_SECRET_KEY;
  else process.env.PT_STORAGE_NODE_UPSTREAM_SECRET_KEY = oldUpstreamSecret;
  __clearAuthCacheForTests();
  await resetConfig(K.STORAGE_NODES_ENABLED, 'storageNodes.enrollment.int').catch(() => {});
  if (pg) {
    for (const id of ownedNodes) {
      await pg`DELETE FROM api_keys WHERE storage_node_id = ${id}`;
      await pg`DELETE FROM storage_node_bootstrap_tokens WHERE node_id = ${id}`;
      await pg`DELETE FROM storage_nodes WHERE id = ${id}`;
    }
    await pg`DELETE FROM audit_events WHERE org_id = ${adminOrgId}`;
    await cleanupOrg(pg, adminOrgId);
    await pg.end();
  }
  if (oldAdminOrgId === undefined) delete process.env.PT_ADMIN_ORG_ID;
  else process.env.PT_ADMIN_ORG_ID = oldAdminOrgId;
  __resetAdminOrgCacheForTests();
});

// ── fixtures ─────────────────────────────────────────────────────────────

const DEVICE = {
  name: 'nvme0n1', by_id: '/dev/disk/by-id/nvme-SNODE_INT_DISK',
  serial: 'SNODE_INT_SERIAL', wwn: '0x5000000000000fed',
  size_bytes: 8_001_563_222_016, model: 'SNODE-INT-NVME',
  rotational: false, fstype: '', partition_table: '', mounted_at: '',
  holders: [], removable: false, is_os_disk: false,
};

const DEVICE_PLAN = {
  device_by_id: DEVICE.by_id, device_serial: DEVICE.serial, device_wwn: DEVICE.wwn,
  device_size_bytes: DEVICE.size_bytes, device_model: DEVICE.model,
  capacity_bytes: 8_000_000_000_000,
  reserved_bytes: 100_000_000_000,
  service_kind: 'readcache',
  failure_domain: 'rack-int-1',
  zone: 'z1',
  // These fixtures approve 10.42.x.x endpoints, which is a LAN and not the
  // tailnet, so they carry the acknowledgement the route now requires. The
  // gate itself is covered below and in storageNodes.test.ts.
  allow_lan_endpoint: true,
};

function inventoryBody(addresses: string[], devices: any[] = [DEVICE]) {
  return {
    agent_version: 'storage-agent/int',
    os: 'ubuntu-24.04', kernel: '6.8.0', ram_bytes: 68_719_476_736,
    devices,
    addresses: addresses.map((address, i) => ({
      iface: `eth${i}`, address,
      family: (address.includes(':') ? 'inet6' : 'inet') as 'inet' | 'inet6',
    })),
    filesystems: [
      { mount: '/', fstype: 'ext4', size_bytes: 500_000_000_000, avail_bytes: 400_000_000_000, is_root: true, read_only: false },
      { mount: '/srv', fstype: 'ext4', size_bytes: 2_000_000_000_000, avail_bytes: 1_000_000_000_000, is_root: false, read_only: false },
    ],
  };
}

async function mintDiscovery(admin: AuthApp, nodeId: string, region: string, ttlSeconds?: number) {
  const res = await admin.request('/v1/admin/storage-nodes/bootstrap-tokens', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      node_id: nodeId, label: 'storage enrollment int', region,
      ...(ttlSeconds !== undefined ? { ttl_seconds: ttlSeconds } : {}),
    }),
  });
  return { res, body: await json(res) };
}

async function reportInventory(token: string, addresses: string[], devices?: any[]) {
  const box = internalApp(await authFor(token));
  return await box.request('/internal/storage-nodes/enrollment/inventory', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(inventoryBody(addresses, devices)),
  });
}

async function approvePlan(admin: AuthApp, tokenId: string, endpoint: string, over: Record<string, unknown> = {}) {
  return await admin.request(`/v1/admin/storage-nodes/enrollments/${tokenId}/plan`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...DEVICE_PLAN, endpoint, ...over }),
  });
}

async function register(token: string, endpoint: string, over: Record<string, unknown> = {}) {
  const box = internalApp(await authFor(token));
  return await box.request('/internal/storage-nodes/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      agent_version: 'storage-agent/int', endpoint,
      capacity_bytes: DEVICE_PLAN.capacity_bytes, service_kind: DEVICE_PLAN.service_kind,
      service_version: 'readcache/1.0', storage_mode: 'device',
      ...over,
    }),
  });
}

/** Mint -> inventory -> approve -> register, the whole happy path. */
async function enrollNode(nodeId: string, region: string, address: string) {
  const admin = adminApp();
  ownedNodes.push(nodeId);
  const { body: enrollment } = await mintDiscovery(admin, nodeId, region);
  const endpoint = `https://${address}:9443`;
  expect((await reportInventory(enrollment.token_returned_once, [address])).status).toBe(200);
  expect((await approvePlan(admin, enrollment.id, endpoint)).status).toBe(200);
  const res = await register(enrollment.token_returned_once, endpoint);
  expect(res.status).toBe(201);
  return { admin, endpoint, enrollment, registered: await json(res) };
}

// ── suites ───────────────────────────────────────────────────────────────

describe('storage-node enrollment tokens', () => {
  dbTest('discovery mint defers topology, and one-without-the-other is refused', async () => {
    const nodeId = `snode_${uniq('disco')}`;
    const region = `region-${uniq('disco')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();

    const partial = await admin.request('/v1/admin/storage-nodes/bootstrap-tokens', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ node_id: nodeId, label: 'partial', region, endpoint: 'https://10.9.9.9:9443' }),
    });
    expect(partial.status).toBe(400);

    const { res: mint, body } = await mintDiscovery(admin, nodeId, region);
    expect(mint.status).toBe(201);
    expect(body.mode).toBe('discovery');
    expect(body.node_id).toBe(nodeId);
    expect(body.token_returned_once).toMatch(/^stok_[0-9a-z]{39}$/);

    // The install command is built server-side and returned verbatim, and the
    // token is NOT in it — it travels on stdin, never argv or a URL.
    expect(body.install_command).toContain('/install-storage-node.sh');
    expect(body.install_command).toContain(nodeId);
    expect(body.install_command).toContain('--token-stdin');
    expect(body.install_command).not.toContain(body.token_returned_once);
    // The listen port comes from config, is unprivileged, and is never the
    // vsock-RPC port — see storage.node_listen_port.
    expect(body.suggested_listen_port).toBeGreaterThanOrEqual(1024);
    expect(body.suggested_listen_port).not.toBe(18048);
    expect(body.install_command).toContain(`--listen-port ${body.suggested_listen_port}`);

    const [row] = await pg!`SELECT token_hash, endpoint, capacity_bytes, plan
                              FROM storage_node_bootstrap_tokens WHERE id = ${body.id}`;
    expect(row.endpoint).toBeNull();
    expect(row.capacity_bytes).toBeNull();
    expect(row.plan).toBeNull();
    // Only the hash is persisted.
    expect(row.token_hash).not.toBe(body.token_returned_once);
    expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  dbTest('a second unused token for the same node is refused', async () => {
    const nodeId = `snode_${uniq('dup')}`;
    const region = `region-${uniq('dup')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    expect((await mintDiscovery(admin, nodeId, region)).res.status).toBe(201);
    const second = await mintDiscovery(admin, nodeId, region);
    expect(second.res.status).toBe(409);
    expect(second.body.error).toContain('already has an unused enrollment token');
  });

  dbTest('an expired token authenticates as nobody at all', async () => {
    const nodeId = `snode_${uniq('exp')}`;
    const region = `region-${uniq('exp')}`;
    ownedNodes.push(nodeId);
    const { body } = await mintDiscovery(adminApp(), nodeId, region, 60);
    // Age it past its TTL in the database rather than sleeping.
    await pg!`UPDATE storage_node_bootstrap_tokens SET expires_at = now() - interval '1 minute' WHERE id = ${body.id}`;
    expect(await authenticate(body.token_returned_once, 'internal')).toBeNull();
  });

  dbTest('a malformed stok_ never reaches the database', async () => {
    // The shape check exists so attacker-controlled input is rejected before a
    // hash and a query. Its observable effect is the same 401, so this asserts
    // the inputs that must not authenticate rather than the query count.
    for (const bad of ['stok_', 'stok_short', `stok_${'x'.repeat(200)}`, 'stok_uuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuu']) {
      expect(await authenticate(bad, 'internal')).toBeNull();
    }
  });

  dbTest('a token authenticates as role storage, bound to its node, and confined', async () => {
    const nodeId = `snode_${uniq('role')}`;
    const region = `region-${uniq('role')}`;
    ownedNodes.push(nodeId);
    const { body } = await mintDiscovery(adminApp(), nodeId, region);
    const auth = await authFor(body.token_returned_once);
    expect(auth.role).toBe('storage');
    expect(auth.storageNodeId).toBe(nodeId);
    expect(auth.scopes).toEqual(['storage:*']);
    expect(auth.apiKeyId).toBe(`bootstrap-storage:${body.id}`);
    // It is NOT an operator and carries no compute/cache identity.
    expect(auth.hostId).toBeUndefined();
    expect(auth.cacheNodeId).toBeUndefined();
  });

  dbTest('deleting a token revokes it', async () => {
    const nodeId = `snode_${uniq('del')}`;
    const region = `region-${uniq('del')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body } = await mintDiscovery(admin, nodeId, region);
    const del = await admin.request(`/v1/admin/storage-nodes/bootstrap-tokens/${body.id}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect(await authenticate(body.token_returned_once, 'internal')).toBeNull();
    expect((await admin.request(`/v1/admin/storage-nodes/bootstrap-tokens/${body.id}`, { method: 'DELETE' })).status).toBe(404);
  });
});

describe('plan approval guards', () => {
  dbTest('refuses before any inventory has been reported', async () => {
    const nodeId = `snode_${uniq('noinv')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body } = await mintDiscovery(admin, nodeId, `region-${uniq('noinv')}`);
    const res = await approvePlan(admin, body.id, 'https://10.42.0.11:9443');
    expect(res.status).toBe(400);
    expect((await json(res)).error).toContain('no inventory reported yet');
  });

  dbTest('refuses a device the box never reported', async () => {
    const nodeId = `snode_${uniq('nodev')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body } = await mintDiscovery(admin, nodeId, `region-${uniq('nodev')}`);
    await reportInventory(body.token_returned_once, ['10.42.0.12']);
    const res = await approvePlan(admin, body.id, 'https://10.42.0.12:9443', {
      device_by_id: '/dev/disk/by-id/nvme-SOMETHING_ELSE',
    });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toContain('not present in the reported inventory');
  });

  dbTest('refuses a device the inventory itself says is unusable', async () => {
    const nodeId = `snode_${uniq('osdisk')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body } = await mintDiscovery(admin, nodeId, `region-${uniq('osdisk')}`);
    await reportInventory(body.token_returned_once, ['10.42.0.13'], [{ ...DEVICE, is_os_disk: true }]);
    const res = await approvePlan(admin, body.id, 'https://10.42.0.13:9443');
    expect(res.status).toBe(400);
    expect((await json(res)).reason).toBe('is_os_disk');
  });

  dbTest('refuses an endpoint the box never reported', async () => {
    const nodeId = `snode_${uniq('ep')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body } = await mintDiscovery(admin, nodeId, `region-${uniq('ep')}`);
    await reportInventory(body.token_returned_once, ['10.42.0.14']);
    const res = await approvePlan(admin, body.id, 'https://10.42.0.99:9443');
    expect(res.status).toBe(400);
    expect((await json(res)).error).toContain('reported NIC address');
  });

  dbTest('refuses a reported NIC the installer will not bind', async () => {
    const nodeId = `snode_${uniq('pub')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body } = await mintDiscovery(admin, nodeId, `region-${uniq('pub')}`);
    // A stock cloud box: public NIC, tailnet NIC, private NIC. The panel offers
    // all three; the installer binds the last two and never the first.
    await reportInventory(body.token_returned_once, ['51.159.203.248', '100.85.91.114', '10.42.0.15']);
    const pub = await approvePlan(admin, body.id, 'https://51.159.203.248:9443');
    expect(pub.status).toBe(400);
    expect((await json(pub)).error).toContain('private address');
    // The private one is fine.
    expect((await approvePlan(admin, body.id, 'https://10.42.0.15:9443')).status).toBe(200);
  });

  // The tailnet address is the one this fleet actually reaches each other on,
  // and it is what the installer picks with no --listen at all. It was refused
  // here, which made every managed enrollment on a tailnet-only fleet
  // unapprovable — the box sat at awaiting_plan with no endpoint an admin
  // could pick.
  dbTest('approves the tailnet NIC, which is the one the installer prefers', async () => {
    const nodeId = `snode_${uniq('tailnet')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body } = await mintDiscovery(admin, nodeId, `region-${uniq('tailnet')}`);
    await reportInventory(body.token_returned_once, ['51.159.203.248', '100.110.106.21']);
    const approved = await approvePlan(admin, body.id, 'https://100.110.106.21:18450');
    expect(approved.status).toBe(200);
    expect((await json(approved)).endpoint).toBe('https://100.110.106.21:18450');
  });

  // The endpoint is frozen at approval: the installer bakes it into the node
  // certificate's SAN and PATCH refuses to change it. A node approved at an
  // address no other host can route to therefore costs a re-enrollment, so the
  // LAN case has to be acknowledged rather than assumed.
  dbTest('refuses a LAN endpoint unless the plan acknowledges it', async () => {
    const nodeId = `snode_${uniq('lan')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body } = await mintDiscovery(admin, nodeId, `region-${uniq('lan')}`);
    await reportInventory(body.token_returned_once, ['10.42.7.7', '100.110.106.22']);
    const refused = await approvePlan(admin, body.id, 'https://10.42.7.7:9443', { allow_lan_endpoint: false });
    expect(refused.status).toBe(400);
    const refusal = await json(refused);
    expect(refusal.error).toContain('tailnet');
    expect(refusal.detail).toContain('allow_lan_endpoint');
    // The tailnet NIC needs no acknowledgement at all.
    expect((await approvePlan(admin, body.id, 'https://100.110.106.22:18450', { allow_lan_endpoint: false })).status).toBe(200);
  });

  dbTest('refuses a privileged port the unprivileged agent cannot bind', async () => {
    const nodeId = `snode_${uniq('port')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body } = await mintDiscovery(admin, nodeId, `region-${uniq('port')}`);
    await reportInventory(body.token_returned_once, ['10.42.0.16']);
    // No explicit port means 443, which is privileged.
    const res = await approvePlan(admin, body.id, 'https://10.42.0.16');
    expect(res.status).toBe(400);
    expect((await json(res)).error).toContain('privileged');
  });

  dbTest('refuses a token that expires too soon to safely prepare a disk', async () => {
    const nodeId = `snode_${uniq('soon')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body } = await mintDiscovery(admin, nodeId, `region-${uniq('soon')}`);
    await reportInventory(body.token_returned_once, ['10.42.0.17']);
    await pg!`UPDATE storage_node_bootstrap_tokens SET expires_at = now() + interval '2 minutes' WHERE id = ${body.id}`;
    const res = await approvePlan(admin, body.id, 'https://10.42.0.17:9443');
    expect(res.status).toBe(400);
    expect((await json(res)).error).toContain('expires too soon');
  });

  dbTest('refuses a reservation that is the whole budget', async () => {
    const nodeId = `snode_${uniq('resv')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body } = await mintDiscovery(admin, nodeId, `region-${uniq('resv')}`);
    await reportInventory(body.token_returned_once, ['10.42.0.18']);
    const res = await approvePlan(admin, body.id, 'https://10.42.0.18:9443', {
      reserved_bytes: DEVICE_PLAN.capacity_bytes,
    });
    expect(res.status).toBe(400);
  });

  dbTest('approval is single-use, and re-reported inventory voids it', async () => {
    const nodeId = `snode_${uniq('once')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body } = await mintDiscovery(admin, nodeId, `region-${uniq('once')}`);
    await reportInventory(body.token_returned_once, ['10.42.0.19']);
    expect((await approvePlan(admin, body.id, 'https://10.42.0.19:9443')).status).toBe(200);
    const second = await approvePlan(admin, body.id, 'https://10.42.0.19:9443');
    expect(second.status).toBe(409);
    expect((await json(second)).error).toContain('already approved');

    // A re-post of the inventory voids the plan: it was pinned to a fingerprint
    // from the PREVIOUS inventory, and applying it against different hardware is
    // exactly what the disk guards exist to make impossible.
    await reportInventory(body.token_returned_once, ['10.42.0.19']);
    const [row] = await pg!`SELECT plan, plan_approved_at, install_failed FROM storage_node_bootstrap_tokens WHERE id = ${body.id}`;
    expect(row.plan).toBeNull();
    expect(row.plan_approved_at).toBeNull();
    expect(row.install_failed).toBe(false);
    // ...and a fresh approval is accepted again.
    expect((await approvePlan(admin, body.id, 'https://10.42.0.19:9443')).status).toBe(200);
  });

  dbTest('the merged list reports the right pending stage at each step', async () => {
    const nodeId = `snode_${uniq('stage')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body } = await mintDiscovery(admin, nodeId, `region-${uniq('stage')}`);
    const stageOf = async () => {
      const list = await json(await admin.request('/v1/admin/storage-nodes'));
      return list.nodes.find((n: any) => n.node_id === nodeId || n.id === nodeId);
    };
    expect((await stageOf()).state).toBe('awaiting_inventory');
    await reportInventory(body.token_returned_once, ['10.42.0.20']);
    expect((await stageOf()).state).toBe('awaiting_plan');
    await approvePlan(admin, body.id, 'https://10.42.0.20:9443');
    expect((await stageOf()).state).toBe('installing');

    const box = internalApp(await authFor(body.token_returned_once));
    const failed = await box.request('/internal/storage-nodes/enrollment/stage', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stage: 'formatting', failed: true, detail: 'mkfs refused a non-blank disk' }),
    });
    expect(failed.status).toBe(200);
    const after = await stageOf();
    expect(after.state).toBe('failed');
    expect(after.install_stage).toContain('mkfs refused');
  });
});

describe('register', () => {
  dbTest('refuses before a plan is approved, and does not consume the token', async () => {
    const nodeId = `snode_${uniq('noplan')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body } = await mintDiscovery(admin, nodeId, `region-${uniq('noplan')}`);
    await reportInventory(body.token_returned_once, ['10.42.1.10']);
    const res = await register(body.token_returned_once, 'https://10.42.1.10:9443');
    expect(res.status).toBe(409);
    expect((await json(res)).error).toContain('plan not yet approved');
    const [row] = await pg!`SELECT used_at FROM storage_node_bootstrap_tokens WHERE id = ${body.id}`;
    expect(row.used_at).toBeNull();
  });

  dbTest('refuses a topology that does not match the approved plan', async () => {
    const nodeId = `snode_${uniq('mismatch')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body } = await mintDiscovery(admin, nodeId, `region-${uniq('mismatch')}`);
    await reportInventory(body.token_returned_once, ['10.42.1.11', '10.42.1.12']);
    expect((await approvePlan(admin, body.id, 'https://10.42.1.11:9443')).status).toBe(200);

    // A different endpoint the box also reported is still not the approved one.
    const wrongEndpoint = await register(body.token_returned_once, 'https://10.42.1.12:9443');
    expect(wrongEndpoint.status).toBe(409);
    expect((await json(wrongEndpoint)).expected_endpoint).toBe('https://10.42.1.11:9443');

    // MORE capacity than approved is refused; the approval is a ceiling.
    const tooBig = await register(body.token_returned_once, 'https://10.42.1.11:9443', {
      capacity_bytes: DEVICE_PLAN.capacity_bytes + 1,
    });
    expect(tooBig.status).toBe(409);

    // A different service kind is refused exactly, not approximately.
    const wrongKind = await register(body.token_returned_once, 'https://10.42.1.11:9443', {
      service_kind: 'prefetcher',
    });
    expect(wrongKind.status).toBe(409);
    expect((await json(wrongKind)).expected_service_kind).toBe('readcache');

    // None of those consumed the token.
    const [row] = await pg!`SELECT used_at FROM storage_node_bootstrap_tokens WHERE id = ${body.id}`;
    expect(row.used_at).toBeNull();

    // LESS capacity than approved is fine — a filesystem cannot reproduce an
    // exact raw-device byte count, and demanding equality would burn a token
    // after the disk had already been prepared.
    const ok = await register(body.token_returned_once, 'https://10.42.1.11:9443', {
      capacity_bytes: DEVICE_PLAN.capacity_bytes - 5_000_000,
    });
    expect(ok.status).toBe(201);
  });

  dbTest('consumes the token exactly once; a replay loses', async () => {
    const nodeId = `snode_${uniq('replay')}`;
    const { enrollment, endpoint } = await enrollNode(nodeId, `region-${uniq('replay')}`, '10.42.1.13');
    const [row] = await pg!`SELECT used_at, used_by_storage_node_id FROM storage_node_bootstrap_tokens WHERE id = ${enrollment.id}`;
    expect(row.used_at).not.toBeNull();
    expect(row.used_by_storage_node_id).toBe(nodeId);
    // The credential no longer authenticates at all, so the replay cannot even
    // reach the handler that would refuse it.
    expect(await authenticate(enrollment.token_returned_once, 'internal')).toBeNull();
    // ...and a handler reached with a still-valid-looking ctx refuses anyway.
    const stale = internalApp({
      orgId: adminOrgId, apiKeyId: `bootstrap-storage:${enrollment.id}`,
      role: 'storage', scopes: ['storage:*'], storageNodeId: nodeId,
    });
    const replay = await stale.request('/internal/storage-nodes/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent_version: 'storage-agent/int', endpoint,
        capacity_bytes: DEVICE_PLAN.capacity_bytes, service_kind: DEVICE_PLAN.service_kind,
      }),
    });
    expect(replay.status).toBe(409);
  });

  dbTest('registration lands in joining and mints a node-scoped storage credential', async () => {
    const nodeId = `snode_${uniq('joined')}`;
    const { registered } = await enrollNode(nodeId, `region-${uniq('joined')}`, '10.42.1.14');

    // JOINING, not ready: enrollment is intent, not evidence it can serve.
    expect(registered.node.state).toBe('joining');
    expect(registered.node.last_heartbeat).toBeNull();
    // Placement inputs come from the APPROVED PLAN, not the register body.
    expect(registered.node.service_kind).toBe('readcache');
    expect(registered.node.failure_domain).toBe('rack-int-1');
    expect(registered.node.reserved_bytes).toBe(DEVICE_PLAN.reserved_bytes);
    expect(registered.node.usable_bytes).toBe(DEVICE_PLAN.capacity_bytes - DEVICE_PLAN.reserved_bytes);

    const key = registered.control_plane_api_key_returned_once;
    expect(key).toMatch(/^pt_live_/);
    const auth = await authFor(key);
    expect(auth.role).toBe('storage');
    expect(auth.storageNodeId).toBe(nodeId);
    expect(auth.scopes).toEqual(['storage:*']);
    const [row] = await pg!`SELECT scopes, storage_node_id, host_id, cache_node_id
                              FROM api_keys WHERE storage_node_id = ${nodeId}`;
    expect(row.scopes).toEqual(['storage:*']);
    expect(row.host_id).toBeNull();
    expect(row.cache_node_id).toBeNull();
  });

  dbTest('every mutating step is audited under storage_node.*', async () => {
    const nodeId = `snode_${uniq('audit')}`;
    await enrollNode(nodeId, `region-${uniq('audit')}`, '10.42.1.15');
    const rows = await pg!`SELECT action, resource_type, actor_type FROM audit_events
                            WHERE resource_id = ${nodeId} ORDER BY created_at`;
    const actions = rows.map((r: any) => r.action);
    expect(actions).toContain('storage_node.bootstrap_token_created');
    expect(actions).toContain('storage_node.enrollment_inventory_reported');
    expect(actions).toContain('storage_node.enrollment_plan_approved');
    expect(actions).toContain('storage_node.registered');
    expect(rows.every((r: any) => r.resource_type === 'storage_node')).toBe(true);
    // The machine channels attribute to 'system', not to a user.
    const inv = rows.find((r: any) => r.action === 'storage_node.enrollment_inventory_reported');
    expect(inv!.actor_type).toBe('system');
  });
});

describe('api_keys machine binding', () => {
  dbTest('the database refuses a credential bound to two machines', async () => {
    const nodeId = `snode_${uniq('bind')}`;
    ownedNodes.push(nodeId);
    const keyId = `key_${uniq('bind')}`;
    const attempt = (cols: { host?: string | null; cache?: string | null; storage?: string | null }) =>
      pg!`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, host_id, cache_node_id, storage_node_id)
          VALUES (${keyId}, ${adminOrgId}, ${`pt_live_${keyId}`}, 'x', ${pg!.json(['storage:*'])},
                  ${cols.host ?? null}, ${cols.cache ?? null}, ${cols.storage ?? null})`;

    for (const pair of [
      { host: 'h1', storage: nodeId },
      { cache: 'c1', storage: nodeId },
      { host: 'h1', cache: 'c1' },
      { host: 'h1', cache: 'c1', storage: nodeId },
    ]) {
      let threw = false;
      try { await attempt(pair); } catch (e: any) { threw = true; expect(String(e?.message)).toContain('api_keys_one_machine_binding_ck'); }
      expect(threw).toBe(true);
    }
    // Exactly one binding, or none at all, is fine.
    await attempt({ storage: nodeId });
    await pg!`DELETE FROM api_keys WHERE id = ${keyId}`;
    await attempt({});
    await pg!`DELETE FROM api_keys WHERE id = ${keyId}`;
  });

  dbTest('a storage binding without the storage scope authenticates as nobody', async () => {
    // The CHECK cannot describe a half-written row; authenticate() fails closed
    // on it independently.
    const nodeId = `snode_${uniq('scope')}`;
    ownedNodes.push(nodeId);
    const keyId = `key_${uniq('scope')}`;
    const prefix = `pt_live_${uniq('sc')}`;
    const plaintext = `${prefix}_secret`;
    const hash = new Bun.CryptoHasher('sha256').update(plaintext).digest('hex');
    await pg!`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, storage_node_id)
              VALUES (${keyId}, ${adminOrgId}, ${prefix}, ${hash}, ${pg!.json(['sandboxes:*'])}, ${nodeId})`;
    __clearAuthCacheForTests();
    expect(await authenticate(plaintext, 'internal')).toBeNull();
    await pg!`DELETE FROM api_keys WHERE id = ${keyId}`;
    __clearAuthCacheForTests();
  });
});

describe('heartbeat and lifecycle', () => {
  dbTest('the first healthy beat promotes joining to ready and opens the data plane', async () => {
    const nodeId = `snode_${uniq('beat')}`;
    const { registered } = await enrollNode(nodeId, `region-${uniq('beat')}`, '10.42.2.10');
    const node = internalApp(await authFor(registered.control_plane_api_key_returned_once));
    const beat = async (over: Record<string, unknown> = {}) => {
      const res = await node.request(`/internal/storage-nodes/${nodeId}/heartbeat`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          used_bytes: 1_000_000, disk_healthy: true, service_healthy: true,
          filesystem_total_bytes: DEVICE.size_bytes, filesystem_available_bytes: 7_000_000_000_000,
          ...over,
        }),
      });
      return { res, body: await json(res) };
    };
    const first = await beat();
    expect(first.res.status).toBe(200);
    expect(first.body.node.state).toBe('ready');
    expect(first.body.serve_data).toBe(true);
    expect(first.body.drain).toBe(false);
    // The response is the control channel: it carries the budget the node
    // should be running at.
    expect(first.body.capacity_bytes).toBe(DEVICE_PLAN.capacity_bytes);
    expect(first.body.reserved_bytes).toBe(DEVICE_PLAN.reserved_bytes);

    // Three consecutive faulted beats, and only the third degrades it.
    expect((await beat({ disk_healthy: false })).body.node.state).toBe('ready');
    expect((await beat({ disk_healthy: false })).body.node.state).toBe('ready');
    const degraded = await beat({ disk_healthy: false });
    expect(degraded.body.node.state).toBe('degraded');
    expect(degraded.body.serve_data).toBe(false);
    expect(degraded.body.depool_reason).toBe('disk_unhealthy');

    // ...and three clean ones to come back.
    expect((await beat()).body.node.state).toBe('degraded');
    expect((await beat()).body.node.state).toBe('degraded');
    expect((await beat()).body.node.state).toBe('ready');
  });

  // ── The heartbeat contract, captured for the agent that consumes it ──────
  //
  // The agent's applyDirective REQUIRED `cache_generation` and this control
  // plane had never sent it, so every beat in the fleet failed its own decode,
  // returned before applying drain or capacity, and left the cache permanently
  // bypassed. Both sides had a test for the heartbeat. Both tests hand-wrote
  // the JSON, and the two hand-writings disagreed — which is exactly how a
  // contract drifts while it looks covered.
  //
  // So neither side hand-writes it any more. This test drives the REAL route
  // and records what it actually answered; the agent's
  // TestControlPlaneHeartbeatResponseIsUnderstood reads the same file and
  // feeds it to the real decoder. A change on either side fails one of them,
  // and the fixture is a file a human can read in a diff.
  //
  // Regenerate deliberately: PT_WRITE_HEARTBEAT_FIXTURE=1 bun test <this file>
  dbTest('the real heartbeat response is recorded for the agent that decodes it', async () => {
    const nodeId = `snode_${uniq('contract')}`;
    const { admin, registered } = await enrollNode(nodeId, `region-${uniq('contract')}`, '10.42.2.20');
    const node = internalApp(await authFor(registered.control_plane_api_key_returned_once));
    const beat = async () => json(await node.request(`/internal/storage-nodes/${nodeId}/heartbeat`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        used_bytes: 1_000_000, disk_healthy: true, service_healthy: true,
        cache_generation: 1,
        filesystem_total_bytes: DEVICE.size_bytes, filesystem_available_bytes: 7_000_000_000_000,
      }),
    }));

    const healthy = await beat();
    // The three directives the agent acts on. Asserted here as well as in the
    // fixture so a regenerated fixture cannot silently bless a missing one.
    expect(healthy.cache_generation).toBe(1);
    expect(healthy.capacity_bytes).toBe(DEVICE_PLAN.capacity_bytes);
    expect(healthy.drain).toBe(false);

    // A bump has to be visible to the node, or the mechanism that makes a
    // metadata restore safe does not exist.
    const bumped = await admin.request(`/v1/admin/storage-nodes/${nodeId}/cache-generation`, { method: 'POST' });
    expect(bumped.status).toBe(200);
    expect((await json(bumped)).node.cache_generation).toBe(2);
    expect((await beat()).cache_generation).toBe(2);

    // ...and so does a drain.
    expect((await admin.request(`/v1/admin/storage-nodes/${nodeId}/drain`, { method: 'POST' })).status).toBe(200);
    const draining = await beat();
    expect(draining.drain).toBe(true);

    // Volatile identity is normalised so the fixture is a statement about the
    // SHAPE and the directives, not about which node happened to run it.
    const normalise = (payload: any) => ({
      ...payload,
      node: {
        ...payload.node,
        id: 'stor_fixture', label: 'fixture', region: 'fixture-region',
        endpoint: 'https://100.64.0.1:18450',
        last_heartbeat: '2026-01-01T00:00:00.000Z',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        heartbeat_age_seconds: 0,
        // Minted fresh on every register, so it is identity and not shape.
        metadata: { ...payload.node.metadata, local_access_key_id: 'PTSTORFIXTURE' },
      },
    });
    const captured = { healthy: normalise(healthy), draining: normalise(draining) };
    const fixturePath = resolve(import.meta.dir, '..', '..', '..', '..',
      'hosts', 'host-agent', 'cmd', 'storage-agent', 'testdata', 'control-plane-heartbeat.json');
    const rendered = `${JSON.stringify(captured, null, 2)}\n`;
    if (process.env.PT_WRITE_HEARTBEAT_FIXTURE === '1') {
      mkdirSync(dirname(fixturePath), { recursive: true });
      writeFileSync(fixturePath, rendered);
    }
    expect(readFileSync(fixturePath, 'utf8'), 
      'the heartbeat response changed shape; re-run with PT_WRITE_HEARTBEAT_FIXTURE=1 and check the agent still decodes it',
    ).toBe(rendered);
  });

  dbTest('a beat cannot claim more than the node capacity, and cannot cancel a drain', async () => {
    const nodeId = `snode_${uniq('drain')}`;
    const { admin, registered } = await enrollNode(nodeId, `region-${uniq('drain')}`, '10.42.2.11');
    const node = internalApp(await authFor(registered.control_plane_api_key_returned_once));
    const beat = (over: Record<string, unknown> = {}) => node.request(`/internal/storage-nodes/${nodeId}/heartbeat`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ used_bytes: 1_000_000, disk_healthy: true, ...over }),
    });
    expect((await beat()).status).toBe(200);
    const over = await beat({ used_bytes: DEVICE_PLAN.capacity_bytes + 1 });
    expect(over.status).toBe(400);

    const drain = await admin.request(`/v1/admin/storage-nodes/${nodeId}/drain`, { method: 'POST' });
    expect(drain.status).toBe(200);
    expect((await json(drain)).state).toBe('draining');
    // A node mid-drain beats exactly as often as any other; the beat must not
    // write `ready` over the operator's decision.
    const during = await json(await beat());
    expect(during.node.state).toBe('draining');
    expect(during.drain).toBe(true);
    expect(during.serve_data).toBe(true);        // it still serves what it holds
  });

  dbTest("one node's credential cannot beat as another", async () => {
    const a = `snode_${uniq('ka')}`;
    const b = `snode_${uniq('kb')}`;
    const { registered } = await enrollNode(a, `region-${uniq('ka')}`, '10.42.2.12');
    await enrollNode(b, `region-${uniq('kb')}`, '10.42.2.13');
    const node = internalApp(await authFor(registered.control_plane_api_key_returned_once));
    const res = await node.request(`/internal/storage-nodes/${b}/heartbeat`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ used_bytes: 0 }),
    });
    expect(res.status).toBe(403);
  });

  dbTest('a one-time enrollment credential cannot heartbeat', async () => {
    // It is a bearer that lives on disk on an unattended box before the node
    // exists; the node key that replaces it is what is bound to this id.
    const nodeId = `snode_${uniq('stokbeat')}`;
    ownedNodes.push(nodeId);
    const admin = adminApp();
    const { body } = await mintDiscovery(admin, nodeId, `region-${uniq('stokbeat')}`);
    const box = internalApp(await authFor(body.token_returned_once));
    const res = await box.request(`/internal/storage-nodes/${nodeId}/heartbeat`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ used_bytes: 0 }),
    });
    expect(res.status).toBe(403);
  });

  dbTest('PATCH enforces the state machine and refuses identity edits', async () => {
    const nodeId = `snode_${uniq('patch')}`;
    const { admin } = await enrollNode(nodeId, `region-${uniq('patch')}`, '10.42.2.14');
    const patch = (body: Record<string, unknown>) => admin.request(`/v1/admin/storage-nodes/${nodeId}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    // Identity is immutable after enrollment — a replacement is a re-enrollment.
    for (const field of ['endpoint', 'region', 'capacity_bytes', 'service_kind', 'failure_domain']) {
      const res = await patch({ [field]: 'x' });
      expect(res.status).toBe(400);
      expect((await json(res)).forbidden_fields).toContain(field);
    }
    // joining -> ready is a legal edge; joining -> offline is too.
    expect((await patch({ label: 'renamed', weight: 50 })).status).toBe(200);
    expect((await json(await patch({ state: 'ready' }))).state).toBe('ready');
    // ready -> joining is not.
    const illegal = await patch({ state: 'joining' });
    expect(illegal.status).toBe(400);      // 'joining' is not even admin-settable
    expect((await json(await patch({ state: 'offline' }))).state).toBe('offline');
    // offline -> ready must go through joining, so PATCH refuses it.
    const back = await patch({ state: 'ready' });
    expect(back.status).toBe(409);
    expect((await json(back)).current_state).toBe('offline');
  });

  dbTest('capacity is raised against the node telemetry and never lowered', async () => {
    const nodeId = `snode_${uniq('cap')}`;
    const { admin, registered } = await enrollNode(nodeId, `region-${uniq('cap')}`, '10.42.2.15');
    const capacity = (body: Record<string, unknown>) => admin.request(`/v1/admin/storage-nodes/${nodeId}/capacity`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    // No heartbeat yet: the telemetry cannot support a ceiling, so a raise is
    // refused rather than approved on numbers of unknown age.
    const stale = await capacity({ capacity_bytes: DEVICE_PLAN.capacity_bytes + 1_000_000 });
    expect(stale.status).toBe(409);
    expect((await json(stale)).error).toContain('telemetry is stale');

    const node = internalApp(await authFor(registered.control_plane_api_key_returned_once));
    await node.request(`/internal/storage-nodes/${nodeId}/heartbeat`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        used_bytes: 1_000_000, disk_healthy: true, capacity_bytes: DEVICE_PLAN.capacity_bytes,
        filesystem_total_bytes: DEVICE.size_bytes, min_free_bytes: 1_000_000_000,
      }),
    });
    // A node that owns its filesystem is bounded by its SIZE, less the floor.
    const tooBig = await capacity({ capacity_bytes: DEVICE.size_bytes });
    expect(tooBig.status).toBe(400);
    const ok = await capacity({ capacity_bytes: DEVICE_PLAN.capacity_bytes + 1_000_000 });
    expect(ok.status).toBe(200);
    expect((await json(ok)).capacity_bytes).toBe(DEVICE_PLAN.capacity_bytes + 1_000_000);
    // Lowering is refused outright.
    const lower = await capacity({ capacity_bytes: DEVICE_PLAN.capacity_bytes });
    expect(lower.status).toBe(400);
    expect((await json(lower)).error).toContain('raised but not lowered');
    // Headroom moves in both directions, and usable bytes follow it.
    const reserved = await json(await capacity({ reserved_bytes: 0 }));
    expect(reserved.reserved_bytes).toBe(0);
    expect(reserved.usable_bytes).toBe(reserved.capacity_bytes - reserved.used_bytes);
  });

  dbTest('disable revokes the node credential atomically with the state change', async () => {
    const nodeId = `snode_${uniq('disable')}`;
    const { admin, registered } = await enrollNode(nodeId, `region-${uniq('disable')}`, '10.42.2.16');
    const key = registered.control_plane_api_key_returned_once;
    expect(await authenticate(key, 'internal')).not.toBeNull();

    const res = await admin.request(`/v1/admin/storage-nodes/${nodeId}/disable`, { method: 'POST' });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.state).toBe('disabled');
    expect(body.revoked_api_keys).toBe(1);
    // Revocation is real, not a flag: the credential stops authenticating.
    expect(await authenticate(key, 'internal')).toBeNull();

    // A disabled node cannot be PATCHed back into service.
    const revive = await admin.request(`/v1/admin/storage-nodes/${nodeId}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ state: 'ready' }),
    });
    expect(revive.status).toBe(409);
    // ...and cannot be drained either.
    expect((await admin.request(`/v1/admin/storage-nodes/${nodeId}/drain`, { method: 'POST' })).status).toBe(409);
  });

  dbTest('a replacement may reclaim a disabled node endpoint, and the retirement is auditable from both ends', async () => {
    const region = `region-${uniq('supersede')}`;
    const address = '10.42.2.17';
    const first = `snode_${uniq('old')}`;
    const { admin } = await enrollNode(first, region, address);
    expect((await admin.request(`/v1/admin/storage-nodes/${first}/disable`, { method: 'POST' })).status).toBe(200);

    const second = `snode_${uniq('new')}`;
    const { registered } = await enrollNode(second, region, address);
    expect(registered.node.id).toBe(second);
    // The predecessor's row is gone — otherwise the unique endpoint index would
    // have turned the approval into a 23505 at the END of the install.
    const rows = await pg!`SELECT id FROM storage_nodes WHERE id = ${first}`;
    expect(rows).toHaveLength(0);

    const events = await pg!`SELECT action, resource_id FROM audit_events
                              WHERE resource_id IN (${first}, ${second}) AND action LIKE 'storage_node.%'`;
    const superseded = events.find((e: any) => e.action === 'storage_node.superseded');
    expect(superseded?.resource_id).toBe(first);
    const registeredEvent = events.filter((e: any) => e.action === 'storage_node.registered' && e.resource_id === second);
    expect(registeredEvent).toHaveLength(1);
  });

  dbTest('delete removes the node, its tokens and its credentials', async () => {
    const nodeId = `snode_${uniq('gone')}`;
    const { admin, registered } = await enrollNode(nodeId, `region-${uniq('gone')}`, '10.42.2.18');
    const key = registered.control_plane_api_key_returned_once;
    const res = await admin.request(`/v1/admin/storage-nodes/${nodeId}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect((await json(res)).revoked_api_keys).toBe(1);
    expect(await authenticate(key, 'internal')).toBeNull();
    expect(await pg!`SELECT id FROM storage_nodes WHERE id = ${nodeId}`).toHaveLength(0);
    expect(await pg!`SELECT id FROM storage_node_bootstrap_tokens WHERE node_id = ${nodeId}`).toHaveLength(0);
    expect((await admin.request(`/v1/admin/storage-nodes/${nodeId}`, { method: 'DELETE' })).status).toBe(404);
  });
});

describe('a node is disposable, end to end', () => {
  dbTest('a heartbeat from a newer agent is accepted, not 400ed', async () => {
    // The deployment-ordering property. The control plane ships before the
    // agents do, and agents roll for days after; a strict schema would turn the
    // newer side's extra field into a 400, and a heartbeat that 400s is a node
    // that goes dark. On every node at once, on the deploy that added it.
    const nodeId = `snode_${uniq('tolerant')}`;
    const { registered } = await enrollNode(nodeId, `region-${uniq('tolerant')}`, '10.42.4.10');
    const node = internalApp(await authFor(registered.control_plane_api_key_returned_once));
    const beat = (body: Record<string, unknown>) => node.request(`/internal/storage-nodes/${nodeId}/heartbeat`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    // A field from a future agent.
    const future = await beat({
      used_bytes: 5, disk_healthy: true,
      prefetch_queue_depth: 12, tier_hit_ratio: 0.93, some_future_field: { nested: true },
    });
    expect(future.status).toBe(200);
    expect((await json(future)).node.state).toBe('ready');
    // And the minimum an agent can possibly send: used_bytes and nothing else.
    // A missing optional field means "this agent does not report that", never
    // "the answer is zero/false" — so it must not read as a fault.
    const minimal = await beat({ used_bytes: 6 });
    expect(minimal.status).toBe(200);
    const body = await json(minimal);
    expect(body.node.state).toBe('ready');
    expect(body.serve_data).toBe(true);
    expect(body.node.used_bytes).toBe(6);
  });

  dbTest('a warm node drains and is deleted with nothing owed and nothing waited for', async () => {
    // ADR-002 in one test. Object storage is authoritative for every byte the
    // node was serving, so a drain has nothing to flush and a delete has nothing
    // to refuse over. Neither route consults used_bytes, and used_bytes stays
    // exactly where it was through the drain — there is no emptying phase.
    const nodeId = `snode_${uniq('warm')}`;
    const { admin, registered } = await enrollNode(nodeId, `region-${uniq('warm')}`, '10.42.4.11');
    const node = internalApp(await authFor(registered.control_plane_api_key_returned_once));
    const warmBytes = 4_000_000_000_000;
    await node.request(`/internal/storage-nodes/${nodeId}/heartbeat`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ used_bytes: warmBytes, disk_healthy: true }),
    });

    const drained = await json(await admin.request(`/v1/admin/storage-nodes/${nodeId}/drain`, { method: 'POST' }));
    expect(drained.state).toBe('draining');
    // Complete the moment it is recorded: still full, and that is fine.
    expect(drained.used_bytes).toBe(warmBytes);
    const [audited] = await pg!`SELECT metadata FROM audit_events
                                 WHERE resource_id = ${nodeId} AND action = 'storage_node.drained'`;
    // `dropped_bytes`, not `pending_bytes`: warm cache the node will discard,
    // not work it owes anybody.
    expect(audited.metadata.dropped_bytes).toBe(warmBytes);
    expect(audited.metadata.pending_bytes).toBeUndefined();

    // Deleting a node that is still holding four terabytes is unconditional.
    const del = await admin.request(`/v1/admin/storage-nodes/${nodeId}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect((await json(del)).revoked_api_keys).toBe(1);
    expect(await pg!`SELECT id FROM storage_nodes WHERE id = ${nodeId}`).toHaveLength(0);
  });

  dbTest('retiring a node orphans nothing, because nothing referenced it', async () => {
    // The database-level proof: after a delete, no row anywhere mentions the id.
    // If that ever stops being true, this node was somebody's only copy.
    const nodeId = `snode_${uniq('orphan')}`;
    const { admin } = await enrollNode(nodeId, `region-${uniq('orphan')}`, '10.42.4.12');
    expect((await admin.request(`/v1/admin/storage-nodes/${nodeId}`, { method: 'DELETE' })).status).toBe(200);
    expect(await pg!`SELECT id FROM storage_nodes WHERE id = ${nodeId}`).toHaveLength(0);
    expect(await pg!`SELECT id FROM storage_node_bootstrap_tokens WHERE node_id = ${nodeId}`).toHaveLength(0);
    // The node's credential survives as a REVOKED row on purpose — an audit
    // trail has to still resolve the key that acted — and it is the only trace.
    const keys = await pg!`SELECT revoked_at FROM api_keys WHERE storage_node_id = ${nodeId}`;
    expect(keys).toHaveLength(1);
    expect(keys[0]!.revoked_at).not.toBeNull();
  });
});

describe('the master flag', () => {
  dbTest('OFF closes enrollment but never traps a fleet', async () => {
    const nodeId = `snode_${uniq('flag')}`;
    const { admin } = await enrollNode(nodeId, `region-${uniq('flag')}`, '10.42.3.10');
    await setConfig(K.STORAGE_NODES_ENABLED, false, 'storageNodes.enrollment.int');
    try {
      const mint = await mintDiscovery(admin, `snode_${uniq('blocked')}`, `region-${uniq('blocked')}`);
      expect(mint.res.status).toBe(503);
      expect(mint.body.code).toBe('storage_nodes_disabled');
      // Winding a fleet DOWN has to keep working while the flag is off.
      expect((await admin.request('/v1/admin/storage-nodes')).status).toBe(200);
      expect((await admin.request(`/v1/admin/storage-nodes/${nodeId}/drain`, { method: 'POST' })).status).toBe(200);
      expect((await admin.request(`/v1/admin/storage-nodes/${nodeId}/disable`, { method: 'POST' })).status).toBe(200);
      expect((await admin.request(`/v1/admin/storage-nodes/${nodeId}`, { method: 'DELETE' })).status).toBe(200);
    } finally {
      await setConfig(K.STORAGE_NODES_ENABLED, true, 'storageNodes.enrollment.int');
    }
  });
});
