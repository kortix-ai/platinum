// The `runner` shorthand on POST /v1/sandboxes and POST /:id/runner/finish
// against real Postgres, through the real create route: what the server fills,
// what it refuses before anything is made, the runner pool without a per-org
// grant, the live-runner cap, and finish (caches kept or discarded, the VM
// deleted). Cache copies use a fake copy maker (volumes need object storage).

import { afterAll, beforeAll, beforeEach, describe, expect } from 'bun:test';
import type postgres from 'postgres';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { sandboxesRoute } from '../api/sandboxes';
import { K, cfgJson, cfgString, loadConfig, setConfig } from '../config';
import { runnerTemplateName } from './images/recipe';
import { sizeFor } from './labels';
import { DENY_OUT_MAX } from './image';
import { ORG_MAX_RUNNERS } from './vm';
import { API_CACHE_REPO } from './sticky';
import { __bindTest, __finishTest, planDeps, planRunner, withRunnerCreate, withRunnerDeny, RUNNER_TTL_DEFAULT_S, type PlanDeps } from './apiRunner';
import { bindCaches } from './apiCaches';
import type { CacheCopy } from './apiCaches';
import type { PeerCounts } from './runnerPeers';
import { parseBlocklist, resetBlocklist, resolvePools, setResolver } from './blocklist';
import { runnerLiveRoute } from '../api/runnerCaches';
import { requiredScope } from '../scopes';
import { __resetBucketsForTest } from '../rateLimit';
import { __setConfigValueForTest } from '../config';
import { resetSpawnRate, spawnRoom } from './abuseResponse';

let pg: ReturnType<typeof postgres>;
let org = '', host = '', tpl2404 = '', userTpl = '';
let scopes: string[] = ['*'];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, orgRole: 'owner', apiKeyId: null, scopes }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const call = (method: string, path: string, body?: unknown) => app.request(`/v1/sandboxes${path}`, {
  method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const near = (iso: string, ms: number, slack = 15_000) => Math.abs(new Date(iso).getTime() - (Date.now() + ms)) < slack;
const realDeps: PlanDeps = { ...planDeps };
const realDispatch = __finishTest.dispatch;
let poolBefore = '';
let overridesBefore: unknown;

/** A copy maker that records what it was asked and makes lease rows the way leaseCaches does, with fake volume ids. */
let leased: Array<{ tag: string; path: string; size_gb?: number }> = [];
let seq = 0;
const fakeLease: PlanDeps['lease'] = async (orgId, reqs, group) => {
  const out: CacheCopy[] = [];
  for (const r of reqs) {
    leased.push({ tag: r.tag, path: r.path, ...(r.size_gb !== undefined ? { size_gb: r.size_gb } : {}) });
    const leaseId = `rsl_TEST${Date.now()}${++seq}`;
    const fork = `vol_fake_${seq}`;
    await pg`INSERT INTO runner_sticky_leases (id, org_id, repo, key, volume_id, base_generation, runner_name, state, mount_path)
             VALUES (${leaseId}, ${orgId}, ${API_CACHE_REPO}, ${r.tag}, ${fork}, 0, ${group}, 'leased', ${r.path})`;
    out.push({ leaseId, tag: r.tag, path: r.path, forkVolumeId: fork, cacheVolumeId: null });
  }
  return out;
};

// Every create here comes from one IP: start each test with empty spawn buckets,
// and with the runner fleet's per-minute spawn window empty.
beforeEach(() => { __resetBucketsForTest(); resetSpawnRate(); });

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(); org = await makeOrg(pg); host = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total=200, ram_total_mb=262144, disk_total_gb=4000,
    metadata=${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })} WHERE id=${host}`;
  // The global runner template the pinned recipe names (image.ts RUNNER_TEMPLATES), ready.
  await pg`DELETE FROM templates WHERE org_id IS NULL AND name = ${runnerTemplateName('2404')}`;
  tpl2404 = await makeTemplate(pg, { hostId: host });
  await pg`UPDATE templates SET name = ${runnerTemplateName('2404')}, org_id = NULL WHERE id = ${tpl2404}`;
  userTpl = await makeTemplate(pg, { hostId: host });
  await pg`UPDATE templates SET org_id=${org} WHERE id=${userTpl}`;
  poolBefore = cfgString(K.RUNNERS_HOST_POOL);
  // A runner pool this org holds no grant for, with no host: the create must still place (fallback any).
  await setConfig(K.RUNNERS_HOST_POOL, 'rpool', 'apiRunner.int.test');
  // A paying plan (the runner pool is a paying org's: apiRunners.ts apiRunnerPool) whose per-sandbox
  // caps fit a 4-vCPU runner (the default plan's do not), with the self-serve runner caps raised past
  // ORG_MAX_RUNNERS so that cap is the one the live-runner test reaches.
  overridesBefore = cfgJson<unknown>(K.ORG_OVERRIDES);
  await setConfig(K.ORG_OVERRIDES, { ...((overridesBefore as object) ?? {}), [org]: {
    tier: 't2', maxCpu: 16, maxRamMb: 65536, maxDiskGb: 200, apiRunnerMax: ORG_MAX_RUNNERS + 5, apiRunnerMaxCpu: 16,
  } }, 'apiRunner.int.test');
  await loadConfig();
}, 60_000);
afterAll(async () => {
  if (!pg) return;
  Object.assign(planDeps, realDeps);
  __finishTest.dispatch = realDispatch;
  await setConfig(K.RUNNERS_HOST_POOL, poolBefore, 'apiRunner.int.test');
  await setConfig(K.ORG_OVERRIDES, overridesBefore ?? {}, 'apiRunner.int.test').catch(() => {});
  await loadConfig();
  await pg`DELETE FROM runner_sticky_leases WHERE org_id=${org}`;
  await pg`DELETE FROM audit_events WHERE org_id=${org}`;
  await pg`DELETE FROM host_commands WHERE host_id=${host}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id=${org})`;
  await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id=${org}`;
  await pg`DELETE FROM sandboxes WHERE org_id=${org}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id IN (${tpl2404}, ${userTpl})`.catch(() => {});
  await cleanupOrg(pg, org); await pg.end();
}, 60_000);

dbTest('POST {runner}: the server fills template, size, pool, lifecycle, network and metadata, and answers runner + expires_at', async () => {
  const r = await call('POST', '', { runner: { size: '2vcpu' }, name: `rn-${Date.now()}`, metadata: { job: '42', runner: 'forged' } });
  expect(r.status, await r.clone().text()).toBe(201);
  const b = await r.json() as any;
  expect(b.runner).toEqual({ size: '2vcpu', image: 'ubuntu-2404', expires_at: b.expires_at, caches: [] });
  expect(near(b.expires_at, RUNNER_TTL_DEFAULT_S * 1000)).toBe(true);
  expect(b.pool).toBe('rpool');
  expect(b.pool_fallback).toBe('any');
  const [row] = await pg`SELECT * FROM sandboxes WHERE id=${b.id}`;
  const size = sizeFor(2);
  expect([row!.template_id, row!.cpu, row!.ram_mb, row!.disk_gb]).toEqual([tpl2404, size.vcpu, size.ramMb, size.diskGb]);
  expect([row!.auto_stop_minutes, row!.auto_archive_days, row!.auto_delete_days, row!.backup_interval_min, row!.auto_resume]).toEqual([0, 0, 0, 0, false]);
  expect(row!.metadata.runner).toBe('api');
  expect(row!.metadata.runner_size).toBe('2vcpu');
  expect(row!.metadata.job).toBe('42');
  expect(new Date(row!.expires_at).toISOString()).toBe(b.expires_at);
});

dbTest('POST {runner}: ttl, image and refusals before anything is made', async () => {
  const t = await call('POST', '', { runner: { size: '2vcpu', ttl_seconds: 600 } });
  expect(t.status).toBe(201);
  expect(near((await t.json() as any).expires_at, 600_000)).toBe(true);
  const top = await call('POST', '', { runner: { size: '2vcpu' }, ttl_seconds: 900 });
  expect(near((await top.json() as any).expires_at, 900_000)).toBe(true);

  const before = (await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id=${org}`)[0]!.n;
  const refusals: Array<[unknown, number, string]> = [
    [{ runner: { size: '3vcpu' } }, 400, 'bad_request'],
    [{ runner: { size: '2vcpu', extra: 1 } }, 400, 'bad_request'],
    [{ runner: { size: '2vcpu' }, cpu: 4 }, 400, 'runner_field_conflict'],
    [{ runner: { size: '2vcpu' }, template: userTpl }, 400, 'runner_field_conflict'],
    [{ runner: { size: '2vcpu', ttl_seconds: 600 }, ttl_seconds: 700 }, 400, 'invalid_ttl'],
    [{ runner: { size: '2vcpu', ttl_seconds: 86_401 } }, 400, 'invalid_ttl'],
    [{ runner: { size: '2vcpu', caches: [{ tag: 'a', path: '/a' }, { tag: 'a', path: '/b' }] } }, 400, 'bad_request'],
    [{ runner: { size: '2vcpu', caches: [{ tag: 'a', path: '/a' }, { tag: 'b', path: '/a/b' }] } }, 400, 'bad_request'],
    [{ runner: { size: '2vcpu', caches: [{ tag: 'bad tag', path: '/a' }] } }, 400, 'bad_request'],
    [{ runner: { size: '2vcpu', caches: [{ tag: 'a', path: 'rel' }] } }, 400, 'bad_request'],
    [{ runner: { size: '2vcpu', caches: [{ tag: 'a', path: '/a' }] }, volumes: [{ volume_id: 'v', mount_path: '/v' }] }, 400, 'bad_request'],
    // The 2204 template is not built in this database.
    [{ runner: { size: '2vcpu', image: 'ubuntu-2204' } }, 503, 'runner_image_unavailable'],
  ];
  for (const [body, status, code] of refusals) {
    const r = await call('POST', '', body);
    const j = await r.json() as any;
    expect([JSON.stringify(body), r.status, j.code]).toEqual([JSON.stringify(body), status, code]);
  }
  expect((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id=${org}`)[0]!.n).toBe(before);
});

dbTest('caches: volumes off is a refusal; with them on, each copy is mounted at its path and listed on the runner', async () => {
  Object.assign(planDeps, realDeps);
  const off = await call('POST', '', { runner: { size: '2vcpu', caches: [{ tag: 'deps', path: '/cache/deps' }] } });
  expect([503, 404]).toContain(off.status);

  // planRunner with the volume gates open and a fake copy maker: the body it hands the create.
  leased = [];
  const plan = await planRunner({ orgId: org, role: 'org', apiKeyId: null, scopes: ['*'] } as any,
    { runner: { size: '4vcpu', caches: [{ tag: 'deps', path: '/cache/deps' }, { tag: 'build', path: '/cache/build', size_gb: 20 }] }, volumes: { '/data': { volume: 'mine' } } },
    { lease: fakeLease, volumesRefusal: () => null });
  expect('status' in plan).toBe(false);
  const p = plan as Exclude<typeof plan, { status: number }>;
  // size_gb reaches the copy maker (apiCaches.ts cacheSizeGiB makes the copy at that size).
  expect(leased).toEqual([{ tag: 'deps', path: '/cache/deps' }, { tag: 'build', path: '/cache/build', size_gb: 20 }]);
  expect(p.body.volumes).toEqual({ '/data': { volume: 'mine' }, '/cache/deps': { volume: p.copies[0]!.forkVolumeId }, '/cache/build': { volume: p.copies[1]!.forkVolumeId } });
  expect(p.body.cpu).toBe(4);
  // A sandbox-scoped key never reaches the org's caches.
  const scoped = await planRunner({ orgId: org, role: 'org', apiKeyId: 'k', scopes: ['sandbox:sbx_x'] } as any,
    { runner: { size: '2vcpu', caches: [{ tag: 'deps', path: '/c' }] } }, { lease: fakeLease, volumesRefusal: () => null });
  expect((scoped as any).status).toBe(403);
});

dbTest('withRunnerDeny: with no pool addresses resolved the caller\'s policy passes as sent', () => {
  resetBlocklist();
  const mine = Array.from({ length: 3 }, (_, i) => `10.9.0.${i}/32`);
  expect(withRunnerDeny({ deny_out: mine, allow_out: ['x'] })).toEqual({ network: { deny_out: mine, allow_out: ['x'] } });
  expect(withRunnerDeny('weird')).toEqual({ network: 'weird' });
  expect(withRunnerDeny(undefined)).toEqual({ network: undefined });
});

dbTest('the mining-pool deny entries are never truncated, dropped or overridden by the caller\'s policy', async () => {
  resetBlocklist();
  setResolver(async () => ['192.0.2.10', '192.0.2.11']);
  await resolvePools(parseBlocklist('pool-a.example\n'));
  const pools = ['192.0.2.10/32', '192.0.2.11/32'];
  try {
    // Room for both: the mandatory entries first, every caller entry after them.
    const fits = Array.from({ length: DENY_OUT_MAX - pools.length }, (_, i) => `10.9.${i}.0/24`);
    const ok = withRunnerDeny({ deny_out: fits, allow_out: ['198.51.100.0/24'] }) as any;
    expect(ok.network.deny_out).toEqual([...pools, ...fits]);
    expect(ok.network.allow_out).toEqual(['198.51.100.0/24']);
    // A caller entry naming a pool address (bare or /32) is not counted twice.
    expect((withRunnerDeny({ deny_out: ['192.0.2.10', ...fits] }) as any).network.deny_out).toEqual([...pools, ...fits]);
    // The camelCase spelling is read too, and answered as deny_out.
    expect((withRunnerDeny({ denyOut: ['10.1.0.0/16'] }) as any).network).toEqual({ deny_out: [...pools, '10.1.0.0/16'] });
    expect((withRunnerDeny({}) as any).network).toEqual({ deny_out: pools });

    // A full caller list: refused through the real create, never cut, and nothing is made.
    const before = (await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id=${org}`)[0]!.n;
    const full = Array.from({ length: DENY_OUT_MAX }, (_, i) => `10.9.${i}.0/24`);
    for (const network of [{ deny_out: full }, { denyOut: full }]) {
      const r = await call('POST', '', { runner: { size: '2vcpu' }, network });
      const j = await r.json() as any;
      expect([r.status, j.code, j.max]).toEqual([400, 'runner_network_full', DENY_OUT_MAX - pools.length]);
    }
    // An allow entry that reaches a pool address: refused (the host accepts allow before deny).
    for (const allow of ['0.0.0.0/0', '192.0.2.0/24', '192.0.2.11']) {
      const r = await call('POST', '', { runner: { size: '2vcpu' }, network: { allow_out: [allow], deny_out: ['0.0.0.0/0'] } });
      expect([allow, r.status, (await r.json() as any).code]).toEqual([allow, 400, 'runner_network_conflict']);
    }
    expect((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id=${org}`)[0]!.n).toBe(before);
  } finally {
    resetBlocklist();
  }
});

dbTest('an idempotent retry of a runner create gets its sandbox back, even when that sandbox holds the last runner slot', async () => {
  await pg`UPDATE sandboxes SET state='deleted', deleted_at=now() WHERE org_id=${org} AND metadata->>'runner'='api'`;
  const prev = cfgJson<Record<string, any>>(K.ORG_OVERRIDES) ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...prev, [org]: { ...prev[org], apiRunnerMax: 1 } }, 'apiRunner.int.test');
  await loadConfig();
  const key = `idem-runner-${Date.now()}`;
  const send = (body: unknown, k = key) => app.request('/v1/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': k }, body: JSON.stringify(body),
  });
  try {
    const first = await send({ runner: { size: '2vcpu', ttl_seconds: 900 } });
    expect(first.status, await first.clone().text()).toBe(201);
    const a = await first.json() as any;
    const again = await send({ runner: { size: '2vcpu', ttl_seconds: 900 } });
    const b = await again.json() as any;
    expect([again.status, b.code]).toEqual([200, undefined]);
    expect([b.id, b.replayed]).toEqual([a.id, true]);
    // The replay keeps the first lifetime and says it is a runner.
    expect(b.expires_at).toBe(a.expires_at);
    expect(b.runner).toEqual({ size: '2vcpu', image: 'ubuntu-2404', expires_at: a.expires_at, caches: [] });
    // The same key with another body is the key's own refusal, not a cap's.
    const other = await send({ runner: { size: '4vcpu' } });
    expect([other.status, (await other.json() as any).code]).toEqual([422, 'idempotency_key_reused']);
    // A new key is a new create: the cap refuses it.
    const fresh = await send({ runner: { size: '2vcpu' } }, `${key}-new`);
    expect([fresh.status, (await fresh.json() as any).code]).toEqual([429, 'runner_limit_reached']);
    // The key's sandbox gone: a retry is a create again (and the slot is free).
    await call('DELETE', `/${a.id}`);
    await pg`UPDATE sandboxes SET state='deleted', deleted_at=coalesce(deleted_at, now()) WHERE id=${a.id}`;
    const after = await send({ runner: { size: '2vcpu', ttl_seconds: 900 } });
    expect(after.status, await after.clone().text()).toBe(201);
    expect((await after.json() as any).id).not.toBe(a.id);
    expect((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id=${org} AND deleted_at IS NULL AND metadata->>'runner'='api'`)[0]!.n).toBe(1);
  } finally {
    await setConfig(K.ORG_OVERRIDES, prev, 'apiRunner.int.test');
    await loadConfig();
    await pg`UPDATE sandboxes SET state='deleted', deleted_at=now() WHERE org_id=${org} AND metadata->>'runner'='api'`;
  }
});

dbTest('a retry refused at the cap while its own first try committed meanwhile gets that sandbox back, not a 429', async () => {
  await pg`UPDATE sandboxes SET state='deleted', deleted_at=now() WHERE org_id=${org} AND metadata->>'runner'='api'`;
  const prev = cfgJson<Record<string, any>>(K.ORG_OVERRIDES) ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...prev, [org]: { ...prev[org], apiRunnerMax: 1 } }, 'apiRunner.int.test');
  await loadConfig();
  const key = `idem-race-${Date.now()}`;
  const body = { runner: { size: '2vcpu', ttl_seconds: 900 } };
  const send = () => app.request('/v1/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify(body),
  });
  // The retry's count runs while the first try commits: the first try lands
  // inside the retry's admission, and the retry's count includes its sandbox.
  let first: Response | null = null;
  planDeps.peers = async () => {
    if (first) return { counts: { api: 0, all: 0 }, unavailable: [] };   // the first try's own admission
    first = new Response();
    first = await send();
    return { counts: { api: 1, all: 1 }, unavailable: [] };
  };
  try {
    const retry = await send();
    const r = await retry.json() as any;
    expect(first!.status, await first!.clone().text()).toBe(201);
    const a = await first!.json() as any;
    expect([retry.status, r.code, r.id, r.replayed]).toEqual([200, undefined, a.id, true]);
    expect(r.runner?.size).toBe('2vcpu');
    expect((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id=${org} AND deleted_at IS NULL AND metadata->>'runner'='api'`)[0]!.n).toBe(1);
  } finally {
    planDeps.peers = realDeps.peers;
    await setConfig(K.ORG_OVERRIDES, prev, 'apiRunner.int.test');
    await loadConfig();
    await pg`UPDATE sandboxes SET state='deleted', deleted_at=now() WHERE org_id=${org} AND metadata->>'runner'='api'`;
  }
});

dbTest('a runner create writes its lifetime in the INSERT, in the create transaction', async () => {
  const probe = `runner_ttl_probe_${process.pid}`;
  await pg.unsafe(`CREATE TABLE ${probe} (id text, expires_at timestamptz)`);
  await pg.unsafe(`CREATE FUNCTION ${probe}_fn() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO ${probe} VALUES (NEW.id, NEW.expires_at); RETURN NEW; END $$`);
  await pg.unsafe(`CREATE TRIGGER ${probe}_trg AFTER INSERT ON sandboxes FOR EACH ROW EXECUTE FUNCTION ${probe}_fn()`);
  try {
    for (const [runner, ttl] of [[{ size: '2vcpu' }, RUNNER_TTL_DEFAULT_S], [{ size: '2vcpu', ttl_seconds: 600 }, 600]] as const) {
      const r = await call('POST', '', { runner });
      expect(r.status, await r.clone().text()).toBe(201);
      const b = await r.json() as any;
      const [born] = await pg.unsafe(`SELECT expires_at FROM ${probe} WHERE id = $1`, [b.id]);
      // Born with its lifetime: no statement after the create's commit adds it.
      expect(born?.expires_at ?? null).not.toBeNull();
      expect(new Date(born!.expires_at).toISOString()).toBe(b.expires_at);
      expect(b.runner.expires_at).toBe(b.expires_at);
      expect(near(b.expires_at, ttl * 1000)).toBe(true);
    }
  } finally {
    await pg.unsafe(`DROP TRIGGER IF EXISTS ${probe}_trg ON sandboxes`);
    await pg.unsafe(`DROP FUNCTION IF EXISTS ${probe}_fn()`);
    await pg.unsafe(`DROP TABLE IF EXISTS ${probe}`);
    await pg`UPDATE sandboxes SET state='deleted', deleted_at=now() WHERE org_id=${org} AND metadata->>'runner'='api'`;
  }
});

dbTest('after create, the network routes cannot take the mining-pool deny entries off a runner', async () => {
  resetBlocklist();
  setResolver(async () => ['192.0.2.10', '192.0.2.11']);
  await resolvePools(parseBlocklist('pool-a.example\n'));
  const pools = ['192.0.2.10/32', '192.0.2.11/32'];
  try {
    const made = await call('POST', '', { runner: { size: '2vcpu' } });
    expect(made.status, await made.clone().text()).toBe(201);
    const { id } = await made.json() as any;
    // Stopped: the routes store the policy for the next boot (no host round trip).
    await pg`UPDATE sandboxes SET state='stopped' WHERE id=${id}`;
    const stored = async () => (await pg`SELECT metadata FROM sandboxes WHERE id=${id}`)[0]!.metadata.network;
    expect((await stored()).deny).toEqual(pools);

    // A replace with {} (clear everything) keeps the pool entries; the caller's own go after them.
    for (const [path, body, own] of [
      [`/${id}/network`, {}, []],
      [`/${id}/network`, { deny_out: ['10.1.0.0/16'] }, ['10.1.0.0/16']],
      [`/${id}/egress-policy`, { mode: 'allow', cidrs: ['10.2.0.0/16'] }, ['10.2.0.0/16']],
    ] as const) {
      const r = await call('POST', path, body);
      expect([path, r.status], await r.clone().text()).toEqual([path, 200]);
      expect((await stored()).deny).toEqual([...pools, ...own]);
    }
    // An allow that reaches a pool address, through either route: refused, and the stored policy stays.
    const before = await stored();
    for (const [path, body] of [
      [`/${id}/network`, { allow_out: ['192.0.2.0/24'], deny_out: ['0.0.0.0/0'] }],
      [`/${id}/egress-policy`, { mode: 'deny', cidrs: ['0.0.0.0/1', '128.0.0.0/1'] }],
    ] as const) {
      const r = await call('POST', path, body);
      expect([path, r.status, (await r.json() as any).code]).toEqual([path, 400, 'runner_network_conflict']);
    }
    expect(await stored()).toEqual(before);
    // A deny list with no room left for the pool entries: refused, never cut.
    const full = Array.from({ length: DENY_OUT_MAX }, (_, i) => `10.9.${i}.0/24`);
    const r = await call('POST', `/${id}/network`, { deny_out: full });
    expect([r.status, (await r.json() as any).code]).toEqual([400, 'runner_network_full']);
    expect(await stored()).toEqual(before);

    // A sandbox that is not a runner is not touched: {} clears it.
    const plain = await makeSandbox(pg, { orgId: org, templateId: userTpl, hostId: host });
    await pg`UPDATE sandboxes SET state='stopped' WHERE id=${plain}`;
    expect((await call('POST', `/${plain}/network`, {})).status).toBe(200);
    expect((await pg`SELECT metadata FROM sandboxes WHERE id=${plain}`)[0]!.metadata.network.deny).toEqual([]);
  } finally {
    resetBlocklist();
    await pg`UPDATE sandboxes SET state='deleted', deleted_at=now() WHERE org_id=${org} AND metadata->>'runner'='api'`;
  }
});

dbTest('the runner caps count the org\'s runners in its other regions, and refuse when one cannot be counted', async () => {
  await pg`UPDATE sandboxes SET state='deleted', deleted_at=now() WHERE org_id=${org} AND metadata->>'runner'='api'`;
  const prev = cfgJson<Record<string, any>>(K.ORG_OVERRIDES) ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...prev, [org]: { ...prev[org], apiRunnerMax: 2 } }, 'apiRunner.int.test');
  await loadConfig();
  let elsewhere: PeerCounts = { counts: { api: 2, all: 2 }, unavailable: [] };
  const asked: string[] = [];
  planDeps.peers = async (_c, orgId) => { asked.push(orgId); return elsewhere; };
  try {
    // Two live in another region: none here may start, though this region has none.
    const full = await call('POST', '', { runner: { size: '2vcpu' } });
    const fj = await full.json() as any;
    expect([full.status, fj.code, fj.cap]).toEqual([429, 'runner_limit_reached', 2]);
    expect(asked).toEqual([org]);
    // One elsewhere: one here, then the cap.
    elsewhere = { counts: { api: 1, all: 1 }, unavailable: [] };
    expect((await call('POST', '', { runner: { size: '2vcpu' } })).status).toBe(201);
    expect((await (await call('POST', '', { runner: { size: '2vcpu' } })).json() as any).code).toBe('runner_limit_reached');
    // GitHub runner VMs elsewhere count against the org's whole-runner limit (orgMaxRunners) too.
    elsewhere = { counts: { api: 0, all: ORG_MAX_RUNNERS }, unavailable: [] };
    expect((await (await call('POST', '', { runner: { size: '2vcpu' } })).json() as any).code).toBe('runner_limit');
    // A region that did not answer: refused, not counted as empty.
    elsewhere = { counts: { api: 0, all: 0 }, unavailable: ['us-east'] };
    const r = await call('POST', '', { runner: { size: '2vcpu' } });
    const j = await r.json() as any;
    expect([r.status, j.code, j.regions]).toEqual([503, 'runner_limit_unverified', ['us-east']]);
  } finally {
    planDeps.peers = realDeps.peers;
    await setConfig(K.ORG_OVERRIDES, prev, 'apiRunner.int.test');
    await loadConfig();
    await pg`UPDATE sandboxes SET state='deleted', deleted_at=now() WHERE org_id=${org} AND metadata->>'runner'='api'`;
  }
});

dbTest('a create the cap recheck refuses says whether its sandbox was really deleted', async () => {
  await pg`UPDATE sandboxes SET state='deleted', deleted_at=now() WHERE org_id=${org} AND metadata->>'runner'='api'`;
  const prev = cfgJson<Record<string, any>>(K.ORG_OVERRIDES) ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...prev, [org]: { ...prev[org], apiRunnerMax: 1 } }, 'apiRunner.int.test');
  await loadConfig();
  // Admission sees no other runner; the recheck sees one elsewhere that started meanwhile.
  let asks = 0;
  planDeps.peers = async () => ({ counts: { api: asks++ === 0 ? 0 : 1, all: 0 }, unavailable: [] });
  const deletes: string[] = [];
  let deleteStatus = 409;
  __finishTest.dispatch = async (_auth, method, path) => {
    deletes.push(`${method} ${path}`);
    return { status: deleteStatus, body: deleteStatus < 300 ? { id: path.slice(1) } : { code: 'conflict', error: 'busy' } };
  };
  try {
    const refused = await call('POST', '', { runner: { size: '2vcpu' } });
    const r = await refused.json() as any;
    expect([refused.status, r.code, r.deleted]).toEqual([429, 'runner_limit_reached', false]);
    expect(r.error).toContain(`DELETE /v1/sandboxes/${r.sandbox_id}`);
    expect(deletes).toEqual([`DELETE /${r.sandbox_id}`]);
    // The refused delete left that sandbox live: gone now, so admission has the slot again.
    await pg`UPDATE sandboxes SET state='deleted', deleted_at=now() WHERE id=${r.sandbox_id}`;
    asks = 0; deleteStatus = 200;
    const gone = await call('POST', '', { runner: { size: '2vcpu' } });
    const g = await gone.json() as any;
    expect([gone.status, g.code, g.deleted]).toEqual([429, 'runner_limit_reached', true]);
    expect(g.error).not.toContain('could not be deleted');
  } finally {
    planDeps.peers = realDeps.peers;
    __finishTest.dispatch = realDispatch;
    await setConfig(K.ORG_OVERRIDES, prev, 'apiRunner.int.test');
    await loadConfig();
    await pg`UPDATE sandboxes SET state='deleted', deleted_at=now() WHERE org_id=${org} AND metadata->>'runner'='api'`;
  }
});

dbTest('GET /v1/runners/live: this region\'s counts and the org\'s limits, graded as sandboxes:read', async () => {
  await pg`UPDATE sandboxes SET state='deleted', deleted_at=now() WHERE org_id=${org} AND metadata->>'runner'='api'`;
  const id = await makeSandbox(pg, { orgId: org, templateId: userTpl, hostId: host });
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ runner: 'api' })} WHERE id = ${id}`;
  expect(requiredScope('GET', '/v1/runners/live')).toEqual({ resource: 'sandboxes', action: 'read' });
  const live = new Hono<{ Variables: { auth: any } }>();
  live.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, orgRole: 'owner', apiKeyId: null, scopes: ['*'] }); await next(); });
  live.route('/v1/runners/live', runnerLiveRoute);
  const j = await (await live.request('/v1/runners/live')).json() as any;
  expect([j.api_runners, j.runners]).toEqual([1, 1]);
  expect(j.limits).toEqual({ api_runners: ORG_MAX_RUNNERS + 5, api_runner_vcpus: 16, runners: ORG_MAX_RUNNERS });
  expect(j.regions).toBeUndefined();
  await pg`UPDATE sandboxes SET state='deleted', deleted_at=now() WHERE id=${id}`;
});

dbTest('the live-runner cap counts API runners and refuses past it', async () => {
  const live = (await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id=${org} AND deleted_at IS NULL AND metadata->>'runner'='api'`)[0]!.n;
  const fill: string[] = [];
  for (let i = live; i < ORG_MAX_RUNNERS; i++) {
    const id = await makeSandbox(pg, { orgId: org, templateId: userTpl, hostId: host });
    await pg`UPDATE sandboxes SET metadata = ${pg.json({ runner: 'api' })} WHERE id = ${id}`;
    fill.push(id);
  }
  const r = await call('POST', '', { runner: { size: '2vcpu' } });
  expect(r.status).toBe(429);
  expect((await r.json() as any).code).toBe('runner_limit');
  if (fill.length) await pg`UPDATE sandboxes SET state='deleted', deleted_at=now() WHERE id IN ${pg(fill)}`;
  await pg`UPDATE sandboxes SET state='deleted', deleted_at=now() WHERE org_id=${org} AND metadata->>'runner'='api'`;
});

// The other order (P2-a): GitHub runner VMs first, then an API create.
dbTest('GitHub runner VMs count against the org limit: an API create past it is refused', async () => {
  await pg`UPDATE sandboxes SET state='deleted', deleted_at=now() WHERE org_id=${org} AND metadata->>'runner'='api'`;
  const prev = cfgJson<Record<string, any>>(K.ORG_OVERRIDES) ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...prev, [org]: { ...prev[org], maxRunners: 2 } }, 'apiRunner.int.test');
  await loadConfig();
  const ids = [`rvm_cap_${Date.now()}_1`, `rvm_cap_${Date.now()}_2`];
  try {
    for (const id of ids) {
      await pg`INSERT INTO runner_vms (sandbox_id, org_id, repo, label, runner_name, state)
               VALUES (${id}, ${org}, 'acme/api', 'platinum-2vcpu-ubuntu-2404', ${id}, 'idle')`;
    }
    const r = await call('POST', '', { runner: { size: '2vcpu' } });
    expect(r.status).toBe(429);
    expect((await r.json() as any).code).toBe('runner_limit');
  } finally {
    await pg`DELETE FROM runner_vms WHERE sandbox_id IN ${pg(ids)}`;
    await setConfig(K.ORG_OVERRIDES, prev, 'apiRunner.int.test');
    await loadConfig();
  }
});

dbTest('creates racing for the last runner slots never leave the org over its cap', async () => {
  await pg`UPDATE sandboxes SET state='deleted', deleted_at=now() WHERE org_id=${org} AND metadata->>'runner'='api'`;
  const prev = cfgJson<Record<string, any>>(K.ORG_OVERRIDES) ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...prev, [org]: { ...prev[org], apiRunnerMax: 2 } }, 'apiRunner.int.test');
  await loadConfig();
  try {
    const rs = await Promise.all(Array.from({ length: 6 }, () => call('POST', '', { runner: { size: '2vcpu' } })));
    const codes = await Promise.all(rs.map(async (r) => (r.status < 300 ? r.status : `${r.status} ${(await r.json() as any).code}`)));
    for (const c of codes) expect([201, '429 runner_limit_reached']).toContain(c);
    const live = (await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id=${org} AND deleted_at IS NULL
                            AND state NOT IN ('deleted', 'failed-start', 'deleting') AND metadata->>'runner'='api'`)[0]!.n;
    expect(live).toBeLessThanOrEqual(2);
    expect(codes.filter((c) => c === 201).length).toBe(live);
  } finally {
    await setConfig(K.ORG_OVERRIDES, prev, 'apiRunner.int.test');
    await loadConfig();
    await pg`UPDATE sandboxes SET state='deleted', deleted_at=now() WHERE org_id=${org} AND metadata->>'runner'='api'`;
  }
});

dbTest('finish: refuses a non-runner and a bad body; deletes the VM; keeps caches only on a clean success', async () => {
  const plain = await (await call('POST', '', { template: userTpl, cpu: 1, ram_mb: 512, disk_gb: 2 })).json() as any;
  expect((await call('POST', `/${plain.id}/runner/finish`, { success: true })).status).toBe(409);

  const vm = await (await call('POST', '', { runner: { size: '2vcpu' } })).json() as any;
  expect((await call('POST', `/${vm.id}/runner/finish`, {})).status).toBe(400);
  expect((await call('POST', `/${vm.id}/runner/finish`, { success: 'yes' })).status).toBe(400);

  // No caches: finish is a delete, through the real route.
  const done = await call('POST', `/${vm.id}/runner/finish`, { success: true });
  expect(done.status, await done.clone().text()).toBe(200);
  expect((await done.json() as any)).toMatchObject({ id: vm.id, success: true, deleted: true, caches: [] });
  expect((await pg`SELECT deleted_at FROM sandboxes WHERE id=${vm.id}`)[0]!.deleted_at).not.toBeNull();
  expect((await call('POST', `/${vm.id}/runner/finish`, { success: true })).status).toBe(404);

  // With caches (copies bound as the create binds them), the guest calls faked.
  const asked: string[] = [];
  let exitCode = 0;
  __finishTest.dispatch = async (_auth, method, path, body) => {
    asked.push(`${method} ${path}`);
    if (method === 'POST') return { status: 200, body: { result: { exit_code: exitCode, stdout: '', stderr: '' }, cmd: (body as any).cmd } };
    return { status: 200, body: { id: path.slice(1) } };
  };
  try {
    for (const [success, code, outcome] of [[true, 0, 'promoting'], [true, 1, 'discarding'], [false, 0, 'discarding']] as const) {
      const sbx = await makeSandbox(pg, { orgId: org, templateId: tpl2404, hostId: host });
      await pg`UPDATE sandboxes SET metadata = ${pg.json({ runner: 'api' })} WHERE id = ${sbx}`;
      const copies = await fakeLease(org, [{ tag: 'deps', path: '/cache/deps' }], `api:${sbx}`);
      await pg`UPDATE runner_sticky_leases SET sandbox_id = ${sbx} WHERE id = ${copies[0]!.leaseId}`;
      exitCode = code; asked.length = 0;
      const r = await call('POST', `/${sbx}/runner/finish`, { success });
      expect(r.status).toBe(200);
      const j = await r.json() as any;
      expect(j.caches).toHaveLength(1);
      expect(j.caches[0]).toMatchObject({ tag: 'deps', path: '/cache/deps', fork_volume_id: copies[0]!.forkVolumeId, outcome });
      expect(asked).toEqual(success ? [`POST /${sbx}/exec`, `DELETE /${sbx}`] : [`DELETE /${sbx}`]);
      const [l] = await pg`SELECT conclusion, finished_at FROM runner_sticky_leases WHERE id = ${copies[0]!.leaseId}`;
      expect(l!.conclusion).toBe(outcome === 'promoting' ? 'success' : 'failure');
      expect(l!.finished_at).not.toBeNull();
      // A second finish marks nothing again.
      const again = await (await call('POST', `/${sbx}/runner/finish`, { success: true })).json() as any;
      expect(again.caches).toEqual([]);
    }
  } finally {
    __finishTest.dispatch = realDispatch;
  }
});

dbTest('a GitHub runner VM create carries ttl_seconds = MAX_VM_MS', async () => {
  const { sandboxSpec } = await import('./image');
  const { parseLabel } = await import('./labels');
  const { MAX_VM_MS } = await import('./vm');
  const spec = sandboxSpec(tpl2404, parseLabel('platinum-2vcpu-ubuntu-2404')!, 'rn', 'o/r') as any;
  expect(spec.ttl_seconds).toBe(MAX_VM_MS / 1000);
  expect(spec.auto_delete_days).toBeUndefined();
  const r = await call('POST', '', spec);
  expect(r.status, await r.clone().text()).toBe(201);
  expect(near((await r.json() as any).expires_at, MAX_VM_MS)).toBe(true);
});

dbTest('runners.spawns_per_min_global spent: a runner create is refused 429 with retry_after and starts nothing', async () => {
  const before = (await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id=${org}`)[0]!.n;
  __setConfigValueForTest(K.RUNNERS_SPAWNS_PER_MIN_GLOBAL, 1);
  try {
    const ok = await call('POST', '', { runner: { size: '2vcpu' }, name: `rn-spawn-${Date.now()}` });
    expect(ok.status, await ok.clone().text()).toBe(201);
    const r = await call('POST', '', { runner: { size: '2vcpu' }, name: `rn-spawn2-${Date.now()}` });
    expect(r.status).toBe(429);
    const b = await r.json() as any;
    expect(b.code).toBe('runner_spawn_rate');
    expect(b.retry_after).toBeGreaterThanOrEqual(1);
    expect(b.retry_after).toBeLessThanOrEqual(60);
    expect((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id=${org}`)[0]!.n).toBe(before + 1);
  } finally {
    __setConfigValueForTest(K.RUNNERS_SPAWNS_PER_MIN_GLOBAL, undefined);
  }
});

dbTest('runners.host_pool_fallback off: a runner create asks for its pool with no fallback, and a refused create gives its spawn back', async () => {
  __setConfigValueForTest(K.RUNNERS_HOST_POOL_FALLBACK, false);
  try {
    const room = spawnRoom(org);
    // rpool has no host: with no fallback the create cannot place, so the sandbox layer refuses it.
    const r = await call('POST', '', { runner: { size: '2vcpu' }, name: `rn-nofb-${Date.now()}` });
    expect(r.status, await r.clone().text()).toBe(503);
    expect(await r.json()).toMatchObject({ code: 'capacity', pool: 'rpool', pool_fallback: 'none' });
    expect(spawnRoom(org)).toBe(room);
  } finally {
    __setConfigValueForTest(K.RUNNERS_HOST_POOL_FALLBACK, undefined);
  }
});

// P2-b: a runner VM's resize is held to the runner size limit, as its create is.
dbTest('resize of an API runner VM past its runner vCPU limit is refused; an ordinary sandbox is not held to it', async () => {
  const prev = cfgJson<Record<string, any>>(K.ORG_OVERRIDES) ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...prev, [org]: { ...prev[org], apiRunnerMaxCpu: 2 } }, 'apiRunner.int.test');
  await loadConfig();
  try {
    const runner = await makeSandbox(pg, { orgId: org, templateId: userTpl, hostId: host }, { state: 'stopped' });
    await pg`UPDATE sandboxes SET cpu = 2, metadata = ${pg.json({ runner: 'api' })} WHERE id = ${runner}`;
    const r = await call('POST', `/${runner}/resize`, { cpu: 4 });
    expect(r.status).toBe(403);
    expect(await r.json()).toMatchObject({ code: 'runner_size_over_cap', cap: 2, requested: 4 });
    const plain = await makeSandbox(pg, { orgId: org, templateId: userTpl, hostId: host }, { state: 'stopped' });
    await pg`UPDATE sandboxes SET cpu = 2 WHERE id = ${plain}`;
    const p = await call('POST', `/${plain}/resize`, { cpu: 4 });
    expect((await p.json() as any).code).not.toBe('runner_size_over_cap');
  } finally {
    await setConfig(K.ORG_OVERRIDES, prev, 'apiRunner.int.test');
    await loadConfig();
  }
});

// P2-d: a create answers success only with every cache copy bound to its VM.
describe('cache copies bound before the create answers', () => {
  const wrap = new Hono<{ Variables: { auth: any } }>();
  wrap.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, orgRole: 'owner', apiKeyId: null, scopes: ['*'] }); await next(); });
  wrap.post('/', (c) => withRunnerCreate(c, async () => {
    const id = await makeSandbox(pg, { orgId: org, templateId: tpl2404, hostId: host }, { state: 'running' });
    await pg`UPDATE sandboxes SET metadata = ${pg.json({ runner: 'api' })} WHERE id = ${id}`;
    return c.json({ id, state: 'running', expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
  }));
  const create = () => wrap.request('/', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ runner: { size: '2vcpu', caches: [{ tag: 'deps', path: '/c' }] } }) });
  const realBind = __bindTest.bind;

  dbTest('a copy that cannot be bound fails the create and deletes the VM; the copies are discarded', async () => {
    Object.assign(planDeps, { lease: fakeLease, volumesRefusal: () => null });
    const deleted: string[] = [];
    __finishTest.dispatch = async (_a, method, path) => { if (method === 'DELETE') deleted.push(path.slice(1)); return { status: 200, body: {} }; };
    let tries = 0;
    __bindTest.bind = async (_o, ids) => { tries++; return ids; };     // never bound
    try {
      const r = await create();
      expect(r.status).toBe(503);
      const b = await r.json() as any;
      expect(b).toMatchObject({ code: 'cache_bind_failed', deleted: true });
      expect(deleted).toEqual([b.sandbox_id]);
      expect(tries).toBe(3);
      const [l] = await pg`SELECT state, sandbox_id FROM runner_sticky_leases WHERE org_id = ${org} ORDER BY created_at DESC LIMIT 1`;
      expect(l!.state).toBe('discarding');
    } finally {
      __bindTest.bind = realBind; __finishTest.dispatch = realDispatch; Object.assign(planDeps, realDeps);
    }
  });

  dbTest('a binding that fails once is retried for the same VM, and the create answers with the copy bound', async () => {
    Object.assign(planDeps, { lease: fakeLease, volumesRefusal: () => null });
    let tries = 0;
    __bindTest.bind = async (o, ids, id) => { if (++tries === 1) throw new Error('connection reset'); return bindCaches(o, ids, id); };
    try {
      const r = await create();
      expect(r.status).toBe(201);
      const b = await r.json() as any;
      expect(b.runner.caches).toHaveLength(1);
      const [l] = await pg`SELECT state, sandbox_id FROM runner_sticky_leases WHERE org_id = ${org} ORDER BY created_at DESC LIMIT 1`;
      expect([l!.state, l!.sandbox_id]).toEqual(['leased', b.id]);
      // Binding again to the same VM is a no-op success; to another VM, refused.
      const leaseId = (await pg`SELECT id FROM runner_sticky_leases WHERE sandbox_id = ${b.id}`)[0]!.id;
      expect(await bindCaches(org, [leaseId], b.id)).toEqual([]);
      expect(await bindCaches(org, [leaseId], 'sbx_other')).toEqual([leaseId]);
    } finally {
      __bindTest.bind = realBind; Object.assign(planDeps, realDeps);
    }
  });
});

// A runner create forks its cache copies before the sandbox create runs (planRunner). A database failure
// after that is never answered retryable (createCommit.ts): the SDK's re-send would fork another set, and
// withRunnerCreate's cleanup of the first is best effort.
dbTest('caches: a database drop once the cache copies exist answers 503 unmarked; the SDK sends once, one set of copies', async () => {
  const { apiOnError } = await import('../apiOnError');
  const { trackCreatesFromTheStart } = await import('../createCommit');
  const sdk = '../../../../packages/sdk-ts/src';
  const { Platinum } = await import(`${sdk}/index`);
  const { retryRuntime } = await import(`${sdk}/retry`);
  const tracked = new Hono<{ Variables: { auth: any } }>();
  tracked.use('*', trackCreatesFromTheStart);
  tracked.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, orgRole: 'owner', apiKeyId: null, scopes: ['*'] }); await next(); });
  tracked.route('/v1/sandboxes', sandboxesRoute);
  tracked.onError(apiOnError);
  let sets = 0;
  planDeps.volumesRefusal = () => null;
  planDeps.lease = async (orgId, reqs, group) => {
    sets++;
    await fakeLease(orgId, reqs, group);                       // the copies are made
    throw Object.assign(new Error('write CONNECTION_CLOSED eu-central-1.pg.psdb.cloud:6432'), { code: 'CONNECTION_CLOSED' });
  };
  const sleep = retryRuntime.sleep;
  retryRuntime.sleep = async () => true;
  let posts = 0;
  const fetch = (async (url: any, init?: any) => {
    const u = new URL(String(url));
    if ((init?.method ?? 'GET') === 'POST') posts++;
    return tracked.request(u.pathname + u.search, init);
  }) as typeof globalThis.fetch;
  let out: any;
  try {
    out = await new Platinum({ token: 'pt_live_test', apiUrl: 'http://local.test', fetch })
      .runners.create({ size: '2vcpu', caches: [{ tag: 'deps', path: '/cache/deps' }] }).then((r: any) => r, (e: any) => e);
  } finally { retryRuntime.sleep = sleep; Object.assign(planDeps, realDeps); }
  expect(out?.status).toBe(503);
  expect(out?.body?.retryable).toBeUndefined();
  expect(posts).toBe(1);
  expect(sets).toBe(1);
});
