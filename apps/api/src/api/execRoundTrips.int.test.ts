// SEQUENTIAL DATABASE ROUND TRIPS OF THE FIRST POST /v1/sandboxes/:id/exec
// AFTER A SANDBOX COMES UP, and flags.exec_route_prime (api/sandboxes.ts
// armExecRoutePrime).
//
// The shape a burst produces (prod 2026-12-07: 100 creates, each followed at
// once by one exec; exec p50 403 ms against ~60 ms alone): the exec finds every
// per-sandbox cache cold and waits for three reads in a row before it dials the
// host, on a pool every request is queueing for:
//
//   d=1  the host region   (sandboxRegionRouter, a region-scoped control plane)
//   d=2  the row           (loadSbxCached)
//   d=3  the host address  (vsockProxyURLFor)
//
// With the setting on for the org, the host's running report (the real
// completion handler) returns the row and its host from the transition UPDATE
// itself and stores them: the same exec then waits for none.
//
// A stand-in host agent answers the vsock RPC, so the whole direct path runs.
// Real Postgres; owns its fixtures.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { hostA_CERT, hostA_KEY } from '../orgSecrets/testCerts';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.PT_REGION = 'eu-west';
const dir = mkdtempSync(join(tmpdir(), 'exec-rt-'));
writeFileSync(join(dir, 'ca.pem'), hostA_CERT);
let rpcs = 0;
const reply = (o: unknown) => {
  const body = Buffer.from(JSON.stringify(o));
  const head = Buffer.alloc(4); head.writeUInt32BE(body.length, 0);
  return new Response(Buffer.concat([head, body]), { headers: { 'content-type': 'application/octet-stream' } });
};
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, tls: { cert: hostA_CERT, key: hostA_KEY }, fetch() {
  rpcs++; return reply({ ok: true, stdout: 'ok\n', stderr: '', exit_code: 0 });
} });
process.env.PT_VSOCK_PROXY_PORT = String(server.port);
process.env.PT_VSOCK_PROXY_CA = join(dir, 'ca.pem');
const { sandboxesRoute, armExecRoutePrime, invalidateSbx, __sbxCachedForTests } = await import('./sandboxes');
const { hostsRoute } = await import('./hosts');
const { sandboxRegionRouter, prefetchSandboxRegion, __resetProxyDecisionCacheForTests } = await import('../crossRegionProxy');
const { __setConfigValueForTest } = await import('../config');
const { DB_READY, dbTest, intPg } = await import('../test/integration');
const { makeOrg, makeHost, makeTemplate, makeSandbox, makeHostCommand, cleanupOrg } = await import('../test/factories');
const { roundTrips } = await import('../test/roundTrips');

const pg = intPg();
let org = '', host = '', tpl = '';
const ids: string[] = [];

// The org's side: auth, then the region router in front of the routes, as server.ts mounts them.
const app = new Hono();
app.use('/v1/*', async (c, next) => {
  c.set('auth' as never, { role: 'org', orgId: org, scopes: ['*'] } as never);
  prefetchSandboxRegion(c.req.raw);
  await next();
});
app.use('/v1/sandboxes/:id/*', sandboxRegionRouter);
app.route('/v1/sandboxes', sandboxesRoute);
// The host's side: its completion report.
app.use('/h/*', async (c, next) => {
  c.set('auth' as never, { role: 'host', hostId: host, apiKeyId: 'key_exec_rt', orgId: 'org_admin' } as never);
  await next();
});
app.route('/h', hostsRoute);

const exec = (id: string) => app.request(`/v1/sandboxes/${id}/exec`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cmd: ['echo', 'ok'] }),
});

/** A sandbox `starting` on the host, then the host reporting its sandbox.start done: running. */
async function cameUp(): Promise<string> {
  const id = await makeSandbox(pg, { orgId: org, hostId: host, templateId: tpl }, { state: 'starting' });
  ids.push(id);
  const commandId = await makeHostCommand(pg, { hostId: host, sandboxId: id }, { op: 'sandbox.start', status: 'in_progress' });
  const res = await app.request(`/h/${host}/commands/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ commandId, status: 'done', sandboxStateUpdate: { sandboxId: id, state: 'running', internalIp: '10.9.0.2' } }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  const [row] = await pg`SELECT state FROM sandboxes WHERE id = ${id}`;
  expect(row.state).toBe('running');
  return id;
}

async function firstExec(id: string) {
  const before = rpcs;
  const { result: res, rt, stmts } = await roundTrips(async () => exec(id), 40);
  const body = await res.json() as any;
  expect(res.status, JSON.stringify(body)).toBe(200);
  expect(body.result.stdout).toBe('ok\n');
  expect(rpcs).toBe(before + 1);
  return { rt, trace: stmts.filter(s => !s.sql.includes('pg_catalog')).map(s => `d=${s.depth} ${s.sql}`).join('\n') };
}

const primeFor = (on: boolean | undefined) =>
  __setConfigValueForTest('limits.org_overrides', on === undefined ? {} : { [org]: { execRoutePrime: on } });

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  host = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  tpl = await makeTemplate(pg);
  await pg`UPDATE hosts SET public_ip='127.0.0.1', internal_ip=NULL, last_heartbeat=now(), cpu_total=64, ram_total_mb=262144, disk_total_gb=4000 WHERE id=${host}`;
  __setConfigValueForTest('flags.exec_route_prime', undefined);
});
afterAll(async () => {
  __setConfigValueForTest('limits.org_overrides', {});
  __setConfigValueForTest('flags.billing_enforced', undefined);
  __resetSandboxPoolForTests();
  if (DB_READY) {
    for (const id of ids) {
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
      await pg`DELETE FROM host_commands WHERE sandbox_id=${id}`;
      await pg`DELETE FROM sandboxes WHERE id=${id}`;
    }
    await pg`DELETE FROM host_commands WHERE host_id=${host}`;
    await pg`DELETE FROM host_events WHERE host_id=${host}`;
    await pg`DELETE FROM audit_events WHERE org_id=${org}`;
    await pg`DELETE FROM templates WHERE id=${tpl}`; await pg`DELETE FROM hosts WHERE id=${host}`;
    await cleanupOrg(pg, org);
  }
  await pg.end(); server.stop(true); rmSync(dir, { recursive: true, force: true });
});

dbTest('off (the default): the first exec after the host reports running waits for three reads in a row', async () => {
  primeFor(undefined);
  const id = await cameUp();
  const { rt, trace } = await firstExec(id);
  expect(trace).toContain('host_region');            // d=1 the region router
  expect(trace).toContain('select "id", "name", "org_id"');  // the row
  expect(trace).toContain('SELECT h.public_ip');     // the host address
  expect(rt, trace).toBe(3);
});

dbTest('execRoutePrime on: the same exec dials the host without waiting for the database', async () => {
  primeFor(true);
  const id = await cameUp();
  const { rt, trace } = await firstExec(id);
  // Only the detached last_activity_at bump may run; nothing is waited for before the RPC.
  expect(trace).not.toContain('host_region');
  expect(trace).not.toContain('SELECT h.public_ip');
  expect(rt, trace).toBe(0);
});

dbTest('execRoutePrime false for the org wins over the flag', async () => {
  __setConfigValueForTest('flags.exec_route_prime', true);
  primeFor(false);
  try {
    const id = await cameUp();
    expect((await firstExec(id)).rt).toBe(3);
  } finally { __setConfigValueForTest('flags.exec_route_prime', undefined); }
});

dbTest('a primed sandbox that is deleted answers 404 at once, never the primed row', async () => {
  primeFor(true);
  const id = await cameUp();
  const del = await app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' });
  expect(del.status).toBeLessThan(300);
  const before = rpcs;
  const r = await exec(id);
  expect(r.status).toBe(404);
  expect(((await r.json()) as any).code).toBe('sandbox_not_found');
  expect(rpcs).toBe(before);
});

dbTest('a primed sandbox its host reports stopped answers 409 at once, never the primed row', async () => {
  primeFor(true);
  const id = await cameUp();
  // The host says the VM is gone (a crash, an out-of-memory kill): the row moves
  // to stopped without any route's lifecycle write running invalidateSbx.
  await pg`UPDATE sandboxes SET state='stopping' WHERE id=${id}`;
  const stop = await makeHostCommand(pg, { hostId: host, sandboxId: id }, { op: 'sandbox.stop', status: 'in_progress' });
  const res = await app.request(`/h/${host}/commands/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ commandId: stop, status: 'done', sandboxStateUpdate: { sandboxId: id, state: 'stopped' } }),
  });
  expect(res.status).toBe(200);
  const before = rpcs;
  const r = await exec(id);
  expect(r.status).toBe(409);
  expect(((await r.json()) as any).state).toBe('stopped');
  expect(rpcs).toBe(before);
});

dbTest('a lifecycle write between the UPDATE and its COMMIT wins: the prime stores nothing', async () => {
  primeFor(true);
  const id = await makeSandbox(pg, { orgId: org, hostId: host, templateId: tpl });
  ids.push(id);
  await pg`UPDATE sandboxes SET internal_ip='10.9.0.3' WHERE id=${id}`;
  const [row] = await pg`SELECT * FROM sandboxes WHERE id=${id}`;
  const settle = armExecRoutePrime(id);
  // A DELETE commits and invalidates while the host's transaction is in flight.
  await pg`UPDATE sandboxes SET deleted_at=now() WHERE id=${id}`;
  invalidateSbx(id);
  settle({ row: { ...camel(row), state: 'running', deletedAt: null } as any, route: null });
  await Bun.sleep(5);
  const r = await exec(id);
  expect(r.status).toBe(404);
});

dbTest('the region and address primes are dropped with the cache reset, and an exec still reads them', async () => {
  primeFor(true);
  const id = await cameUp();
  __resetProxyDecisionCacheForTests();
  invalidateSbx(id);
  // Region and row are read again; the address stays primed (5 s), as a read would have left it.
  expect((await firstExec(id)).rt).toBe(2);
});

/** postgres.js rows are snake_case; the cache holds drizzle's camelCase row. */
function camel(r: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(r).map(([k, v]) => [k.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase()), v]));
}

// A WARM-POOL CLAIM (POST /v1/sandboxes answered from the org's pool, sandboxPool.ts): the claimed sandbox has
// been running since it was pooled, so no host report primes it. With the setting on, the claim's own statement
// returns the host address and region and the create primes them, and reads the row without waiting: the first
// exec after the 201 waits for nothing. Prod 2026-12-09, a bench org: that first exec took 93-118 ms in the
// control plane against ~50 ms for the next ones.
const { bucketKey, __resetSandboxPoolForTests } = await import('../sandboxPool');
const { normalizeToPublicRegion, landingRegionFor } = await import('../regions');
const { makeCreditAccount } = await import('../test/factories');

async function claimedFromPool(prime: boolean): Promise<string> {
  __resetSandboxPoolForTests();
  __resetProxyDecisionCacheForTests();
  __setConfigValueForTest('flags.billing_enforced', false);
  __setConfigValueForTest('limits.org_overrides', { [org]: { sandboxWarmPool: 2, ...(prime ? { execRoutePrime: true } : {}) } });
  await pg`UPDATE templates SET org_id = NULL WHERE id = ${tpl}`;
  const region = normalizeToPublicRegion(landingRegionFor(null, 'eu-west'));
  const id = await makeSandbox(pg, { orgId: org, hostId: host, templateId: tpl }, { state: 'running', billedThrough: '2026-01-01T00:00:00Z' });
  ids.push(id);
  await pg`UPDATE sandboxes SET internal_ip = '10.9.0.4', created_at = now() - interval '30 seconds',
             metadata = ${pg.json({ pool: true, pool_key: bucketKey({ templateId: tpl, cpu: 1, ramMb: 512, diskGb: 2, region }), keep: 'fill' })}
           WHERE id = ${id}`;
  const res = await app.request('/v1/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ template: tpl }) });
  const body = await res.json() as any;
  expect(res.status, JSON.stringify(body)).toBe(201);
  expect(body).toMatchObject({ id, via: 'pool' });
  return id;
}

dbTest('warm-pool claim, execRoutePrime off: its first exec waits for three reads in a row', async () => {
  await makeCreditAccount(pg, org, 100_000_000).catch(() => {});
  const id = await claimedFromPool(false);
  const { rt, trace } = await firstExec(id);
  expect(trace).toContain('host_region');
  expect(trace).toContain('SELECT h.public_ip');
  expect(rt, trace).toBe(3);
});

dbTest('warm-pool claim, execRoutePrime on: its first exec dials the host without waiting for the database', async () => {
  const id = await claimedFromPool(true);
  // The row read the claim started without waiting (a client's next request is a round trip away).
  for (let i = 0; i < 100 && !__sbxCachedForTests(id); i++) await Bun.sleep(5);
  expect(__sbxCachedForTests(id)).toBe(true);
  const { rt, trace } = await firstExec(id);
  expect(trace).not.toContain('host_region');
  expect(trace).not.toContain('SELECT h.public_ip');
  expect(rt, trace).toBe(0);
});

dbTest('warm-pool claim, execRoutePrime on: an exec sent before the row read lands waits for that one read only', async () => {
  const id = await claimedFromPool(true);
  invalidateSbx(id);     // as if the exec raced the claim's own read
  const { rt, trace } = await firstExec(id);
  expect(trace).not.toContain('host_region');
  expect(trace).not.toContain('SELECT h.public_ip');
  expect(rt, trace).toBe(1);
});
