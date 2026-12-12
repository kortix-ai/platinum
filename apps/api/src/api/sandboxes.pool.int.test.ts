// HOST POOLS end to end at the routes (src/hostPools.ts), against real Postgres:
//
//   POST /v1/sandboxes {pool}           — lands in the pool; the response and
//                                          GET /:id say what was asked and where
//                                          it landed (placed_pool / placedPool)
//   pool full, fallback 'any'           — spills to general, placed_pool=general
//   pool full, fallback 'none'          — 503 no capacity, naming the pool
//   no pool                              — never lands on the dedicated host
//   no grant                             — 403 pool_not_enabled
//   POST /v1/admin/hosts/bootstrap-tokens {pool} → /register → host in the pool
//   PATCH /v1/admin/hosts/:id/pool       — moves a host between pools
//
// The dedicated pool name carries the pid, so the dev DB's real hosts (all in
// 'general') can never satisfy a pooled assertion by accident.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ZodError } from 'zod';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { clusterRoute } from './cluster';
import { hostsRoute } from './hosts';
import { flushAudit } from '../audit';
import { cfgJson, K, setConfig } from '../config';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', OTHER = '', TPL = '', FAST_HOST = '', GENERAL_HOST = '';
const FAST = `fast-${process.pid}`;
const hostIds: string[] = [];
const tplIds: string[] = [];
let prevOverrides: unknown = undefined;
let actingOrg = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('/v1/sandboxes/*', async (c, next) => { c.set('auth', { role: 'org', orgId: actingOrg, apiKeyId: null, userId: 'u_pool', scopes: undefined }); await next(); });
app.use('/v1/sandboxes', async (c, next) => { c.set('auth', { role: 'org', orgId: actingOrg, apiKeyId: null, userId: 'u_pool', scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
const admin = new Hono<{ Variables: { auth: any } }>();
admin.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId: 'org_admin', apiKeyId: null, userId: 'u_admin' }); await next(); });
admin.route('/v1/admin', clusterRoute);
for (const a of [app, admin]) {
  a.onError((e, c) => e instanceof ZodError ? c.json({ error: 'invalid body', issues: e.issues }, 400) : c.json({ error: String(e) }, 500));
}

const create = (body: Record<string, unknown>) => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, ...body }),
});

// The per-host diagnosis of an org's latest create refusal. It is not in the
// 503 body (host IDs and counters are operator-only); the audit record keeps it.
async function lastRefusalExclusions(orgId: string): Promise<any[]> {
  await flushAudit();
  const [event] = await pg!`SELECT metadata FROM audit_events
    WHERE org_id = ${orgId} AND action = 'sandbox.create.no_capacity'
    ORDER BY created_at DESC, id DESC LIMIT 1`;
  return event?.metadata?.excluded_hosts ?? [];
}

// A legacy host-local template: its rootfs is on ONE host (no manifest), so a
// create from it is pinned there rather than placed by schedule().
async function pinnedTemplate(hostId: string): Promise<string> {
  const t = await makeTemplate(pg!, { state: 'ready', hostId });
  tplIds.push(t);
  await pg!`UPDATE templates SET org_id = NULL, manifest_s3_key = NULL WHERE id = ${t}`;
  return t;
}

async function readyHost(pool: string, ramTotal = 65536): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready', region: 'fr-par' });
  hostIds.push(id);
  await pg!`UPDATE hosts SET pool = ${pool}, cpu_total = 40, ram_total_mb = ${ramTotal}, disk_total_gb = 2000,
                            proxy_reachable = true, last_heartbeat = now(),
                            metadata = ${pg!.json({ cpu_used_pct: 5, mem_used_pct: 20, load1: 1, s3Configured: 'true',
                              diskUsage: { fsTotalBytes: 6_000_000_000_000, fsAvailBytes: 5_000_000_000_000 } })}
           WHERE id = ${id}`;
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  OTHER = await makeOrg(pg);
  actingOrg = ORG;
  FAST_HOST = await readyHost(FAST);
  GENERAL_HOST = await readyHost('general');
  TPL = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET org_id = NULL, manifest_s3_key = ${`templates/${TPL}/manifest.json`} WHERE id = ${TPL}`;
  // Grant the pool to ORG only.
  prevOverrides = cfgJson<unknown>(K.ORG_OVERRIDES);
  const base = (prevOverrides && typeof prevOverrides === 'object') ? prevOverrides as Record<string, unknown> : {};
  await setConfig(K.ORG_OVERRIDES, { ...base, [ORG]: { pools: [FAST] } }, 'test');
});
afterAll(async () => {
  if (!pg) return;
  await flushAudit();
  if (prevOverrides !== undefined) await setConfig(K.ORG_OVERRIDES, prevOverrides ?? {}, 'test').catch(() => {});
  for (const o of [ORG, OTHER]) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${o})`.catch(() => {});
    await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${o})`.catch(() => {});
    await pg`DELETE FROM sandboxes WHERE org_id = ${o}`.catch(() => {});
  }
  for (const t of [TPL, ...tplIds]) await pg`DELETE FROM templates WHERE id = ${t}`.catch(() => {});
  for (const id of hostIds) {
    await pg`DELETE FROM host_commands WHERE host_id = ${id}`.catch(() => {});
    await pg`DELETE FROM api_keys WHERE host_id = ${id}`.catch(() => {});
    await pg`DELETE FROM hosts WHERE id = ${id}`.catch(() => {});
  }
  await pg`DELETE FROM host_bootstrap_tokens WHERE pool = ${FAST}`.catch(() => {});
  for (const o of [ORG, OTHER]) await cleanupOrg(pg, o).catch(() => {});
  await pg.end();
});

describe('POST /v1/sandboxes with a host pool', () => {
  dbTest('a pooled create lands on the pool host and says so, on create and on GET', async () => {
    const res = await create({ pool: FAST });
    expect(res.status, await res.clone().text()).toBe(201);
    const j = await res.json() as any;
    expect(j.host_id).toBe(FAST_HOST);
    expect(j.pool).toBe(FAST);
    expect(j.pool_fallback).toBe('any');
    expect(j.placed_pool).toBe(FAST);
    const got = await (await app.request(`/v1/sandboxes/${j.id}`)).json() as any;
    expect(got.pool).toBe(FAST);
    expect(got.poolFallback).toBe('any');
    expect(got.placedPool).toBe(FAST);
  });

  dbTest('no pool → never the dedicated host, even though it has room', async () => {
    for (let i = 0; i < 4; i++) {
      const res = await create({});
      expect(res.status, await res.clone().text()).toBe(201);
      const j = await res.json() as any;
      expect(j.host_id).not.toBe(FAST_HOST);
      expect(j.placed_pool).toBe('general');
      expect(j.pool).toBeNull();
    }
  });

  dbTest("pool full + fallback 'any' spills to general; 'none' is a 503 that names the pool", async () => {
    await pg!`UPDATE hosts SET ram_total_mb = 256 WHERE id = ${FAST_HOST}`;   // too small for a 512 MB box
    try {
      const spill = await create({ pool: FAST });
      expect(spill.status, await spill.clone().text()).toBe(201);
      const s = await spill.json() as any;
      expect(s.pool).toBe(FAST);
      expect(s.placed_pool).toBe('general');
      expect(s.host_id).not.toBe(FAST_HOST);

      const strict = await create({ pool: FAST, pool_fallback: 'none' });
      expect(strict.status, await strict.clone().text()).toBe(503);
      const r = await strict.json() as any;
      expect(r.code).toBe('capacity');
      expect(r.resource).toBe('ram');
      expect(r.pool).toBe(FAST);
      expect(r.pool_fallback).toBe('none');
      expect(r.excluded_hosts).toBeUndefined();
      const excluded = await lastRefusalExclusions(ORG);
      const mine = excluded.find((e: any) => e.host_id === FAST_HOST);
      expect(mine?.reason).toBe('ram_allocation_limit');
      expect(mine?.pool).toBe(FAST);
      const gen = excluded.find((e: any) => e.host_id === GENERAL_HOST);
      expect(gen?.reason).toBe('pool_not_requested:general');
    } finally {
      await pg!`UPDATE hosts SET ram_total_mb = 65536 WHERE id = ${FAST_HOST}`;
    }
  });

  dbTest('a dedicated pool needs a per-org grant; general needs none; a bare pool_fallback is refused', async () => {
    actingOrg = OTHER;
    try {
      const denied = await create({ pool: FAST });
      expect(denied.status).toBe(403);
      expect((await denied.json() as any).code).toBe('pool_not_enabled');
      const general = await create({ pool: 'general' });
      expect(general.status, await general.clone().text()).toBe(201);
      expect((await general.json() as any).pool).toBeNull();
    } finally { actingOrg = ORG; }
    const bare = await create({ pool_fallback: 'none' });
    expect(bare.status).toBe(400);
    const badName = await create({ pool: 'Has Spaces' });
    expect(badName.status).toBe(400);
  });

  dbTest('a template pinned to a dedicated host is not a way around the pool or its grant', async () => {
    const t = await pinnedTemplate(FAST_HOST);
    actingOrg = OTHER;   // no grant, no pool asked for
    try {
      const res = await create({ template: t });
      expect(res.status, await res.clone().text()).toBe(503);
      const r = await res.json() as any;
      // Fenced out by pool, not short of anything: no resource is named.
      expect(r.code).toBe('capacity');
      expect(r.resource).toBeUndefined();
      expect(r.error).toBe('no capacity');
      expect(r.pinned_host).toBe(FAST_HOST);
      expect(r.excluded_hosts).toBeUndefined();
      const mine = (await lastRefusalExclusions(OTHER)).find((e: any) => e.host_id === FAST_HOST);
      expect(mine?.reason).toBe(`pool_dedicated:${FAST}`);
    } finally { actingOrg = ORG; }
    // Granted, but did not name the pool: still the general fleet only.
    expect((await create({ template: t })).status).toBe(503);
    // Granted and named: the pinned host is in the pool, so it is placed there.
    const ok = await create({ template: t, pool: FAST, pool_fallback: 'none' });
    expect(ok.status, await ok.clone().text()).toBe(201);
    const j = await ok.json() as any;
    expect(j.host_id).toBe(FAST_HOST);
    expect(j.placed_pool).toBe(FAST);
  });

  dbTest("a strict pooled create from a template pinned outside the pool is a 503 naming the pool", async () => {
    const t = await pinnedTemplate(GENERAL_HOST);
    const strict = await create({ template: t, pool: FAST, pool_fallback: 'none' });
    expect(strict.status, await strict.clone().text()).toBe(503);
    const r = await strict.json() as any;
    expect(r.code).toBe('capacity');
    expect(r.resource).toBeUndefined();
    expect(r.error).toBe('no capacity');
    expect(r.pool).toBe(FAST);
    expect(r.pool_fallback).toBe('none');
    expect(r.pinned_host).toBe(GENERAL_HOST);
    expect(r.excluded_hosts).toBeUndefined();
    const gen = (await lastRefusalExclusions(ORG)).find((e: any) => e.host_id === GENERAL_HOST);
    expect(gen?.reason).toBe('pool_not_requested:general');
    // 'any' may spill to general, exactly as it does for a free-choice create.
    const spill = await create({ template: t, pool: FAST });
    expect(spill.status, await spill.clone().text()).toBe(201);
    const s = await spill.json() as any;
    expect(s.host_id).toBe(GENERAL_HOST);
    expect(s.placed_pool).toBe('general');
  });
});

describe('enrolling and moving hosts between pools', () => {
  dbTest('PATCH /v1/admin/hosts/:id/pool moves a host, validates the name, and 404s an unknown host', async () => {
    const id = await readyHost('general');
    const res = await admin.request(`/v1/admin/hosts/${id}/pool`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pool: FAST }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const j = await res.json() as any;
    expect(j).toMatchObject({ id, pool: FAST, previous_pool: 'general', dedicated: true });
    const [row] = await pg!`SELECT pool FROM hosts WHERE id = ${id}`;
    expect(row.pool).toBe(FAST);
    const bad = await admin.request(`/v1/admin/hosts/${id}/pool`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pool: 'NOT OK!' }),
    });
    expect(bad.status).toBe(400);
    const missing = await admin.request(`/v1/admin/hosts/host_nope_${process.pid}/pool`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pool: FAST }),
    });
    expect(missing.status).toBe(404);
  });

  dbTest('a bootstrap token minted with a pool enrols its host into that pool', async () => {
    const mint = await admin.request('/v1/admin/hosts/bootstrap-tokens', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ label: 'fast box', pool: FAST }),
    });
    expect(mint.status, await mint.clone().text()).toBe(201);
    const m = await mint.json() as any;
    expect(m.pool).toBe(FAST);
    const [tok] = await pg!`SELECT pool FROM host_bootstrap_tokens WHERE id = ${m.id}`;
    expect(tok.pool).toBe(FAST);

    const hostId = `host-pooltest-${process.pid}`;
    hostIds.push(hostId);
    const reg = new Hono<{ Variables: { auth: any } }>();
    reg.use('*', async (c, next) => { c.set('auth', { role: 'host', orgId: 'org_admin', apiKeyId: `bootstrap:${m.id}` }); await next(); });
    reg.route('/internal/hosts', hostsRoute);
    reg.onError((e, c) => c.json({ error: String(e) }, 500));
    const res = await reg.request('/internal/hosts/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: hostId, region: 'fr-par', zone: 'fr-par-1', publicIp: '203.0.113.50',
        cpuTotal: 32, ramTotalMb: 131072, diskTotalGb: 2000, agentVersion: 'test' }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const [h] = await pg!`SELECT pool, state FROM hosts WHERE id = ${hostId}`;
    expect(h.pool).toBe(FAST);
    expect(h.state).toBe('verifying');
  });
});

describe("an org's default pool (limits.org_overrides[org].defaultPool)", () => {
  const withOverrides = async (entries: Record<string, unknown>, fn: () => Promise<void>) => {
    const base = (cfgJson<unknown>(K.ORG_OVERRIDES) ?? {}) as Record<string, unknown>;
    await setConfig(K.ORG_OVERRIDES, { ...base, ...entries }, 'test');
    try { await fn(); } finally { await setConfig(K.ORG_OVERRIDES, base, 'test'); }
  };

  dbTest('a create that names no pool goes to the granted default pool and says so; naming general keeps general', async () => {
    await withOverrides({ [ORG]: { pools: [FAST], defaultPool: FAST, spawnBurst: 100, spawnRatePerS: 50, inflight: 100 } }, async () => {
      const res = await create({});
      expect(res.status, await res.clone().text()).toBe(201);
      const j = await res.json() as any;
      expect(j.pool).toBe(FAST);
      expect(j.pool_fallback).toBe('any');
      expect(j.placed_pool).toBe(FAST);   // a host in the pool (earlier tests may have enrolled more than FAST_HOST)
      const general = await create({ pool: 'general' });
      expect(general.status, await general.clone().text()).toBe(201);
      const g = await general.json() as any;
      expect(g.pool).toBeNull();
      expect(g.placed_pool).toBe('general');
    });
  });

  dbTest('a full default pool never refuses: the create spills to the general fleet', async () => {
    await withOverrides({ [ORG]: { pools: [FAST], defaultPool: FAST, spawnBurst: 100, spawnRatePerS: 50, inflight: 100 } }, async () => {
      // Every host in the pool too small for a 512 MB box (earlier tests may have enrolled more than FAST_HOST).
      const inPool = await pg!`SELECT id, ram_total_mb FROM hosts WHERE pool = ${FAST}` as unknown as Array<{ id: string; ram_total_mb: number }>;
      await pg!`UPDATE hosts SET ram_total_mb = 256 WHERE pool = ${FAST}`;
      try {
        const res = await create({});
        expect(res.status, await res.clone().text()).toBe(201);
        const j = await res.json() as any;
        expect(j.pool).toBe(FAST);
        expect(j.placed_pool).toBe('general');
      } finally {
        for (const h of inPool) await pg!`UPDATE hosts SET ram_total_mb = ${h.ram_total_mb} WHERE id = ${h.id}`;
      }
    });
  });

  dbTest('a default pool the org is not granted places nothing there', async () => {
    await withOverrides({ [OTHER]: { defaultPool: FAST, spawnBurst: 100, spawnRatePerS: 50, inflight: 100 } }, async () => {
      actingOrg = OTHER;
      try {
        for (let i = 0; i < 3; i++) {
          const res = await create({});
          expect(res.status, await res.clone().text()).toBe(201);
          const j = await res.json() as any;
          expect(j.placed_pool).toBe('general');
          expect(j.pool).toBeNull();
        }
      } finally { actingOrg = ORG; }
    });
  });
});
