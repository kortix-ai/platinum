// Placeholder-mode org secrets at CREATE, on a real database: the env var the
// guest reads, the boot policy that resolves it, the host floor, and the
// PATCH /:id/env ownership guard. Same harness as
// sandboxes.secret-policy-inputs.int.test.ts.
import { beforeAll, afterAll, expect } from 'bun:test';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();
process.env.PT_SECRETS_ACTIVE_KID = 'TESTPLACEHOLDER';
process.env.PT_SECRETS_KEY_TESTPLACEHOLDER = '43'.repeat(32);
const { Hono } = await import('hono');
const { DB_READY, dbTest, intPg } = await import('../test/integration');
const { makeOrg, makeHost, makeTemplate, cleanupOrg } = await import('../test/factories');
const { K, setConfig } = await import('../config');
const { sandboxesRoute, __primeSbxCacheForTests, __sbxCachedForTests } = await import('./sandboxes');
const { effectivePolicy } = await import('./network');
const { db } = await import('../db/client');
const { flushAudit } = await import('../audit');
const pg = intPg();
let org = '', host = '', tpl = '', pmSecret = '', hdrSecret = '', seq = 0;
const flags = [K.ORG_OVERRIDES, K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX, K.BILLING_ENFORCED];
let saved: any[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, orgRole: 'owner', userId: null, apiKeyId: 'placeholder-secret-test', scopes: ['*'] }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const create = (secrets: unknown[], envVars: Record<string, string> = {}) => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': `pm-create-${process.pid}-${++seq}` },
  body: JSON.stringify({ template: tpl, name: `pm-create-${process.pid}-${seq}`, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false, secrets, envVars }),
});
const patchEnv = (id: string, env: Record<string, string | null>) => app.request(`/v1/sandboxes/${id}/env`, {
  method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ env }),
});

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); host = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  tpl = await makeTemplate(pg, { state: 'ready', hostId: host });
  await pg`UPDATE templates SET org_id = ${org} WHERE id = ${tpl}`;
  await pg`UPDATE hosts SET cpu_total = 1000, ram_total_mb = 1048576, disk_total_gb = 100000,
    secret_policy_v = 3, proxy_reachable = true, last_heartbeat = now(),
    metadata = ${pg.json({ s3Configured: true, netPolicyV: 2, cpu_used_pct: 1, mem_used_pct: 1, load1: 0 })} WHERE id = ${host}`;
  pmSecret = `sec_${String(process.pid).padStart(25, '0')}P`;
  await pg`INSERT INTO org_secrets (id, org_id, name, allow, headers, mode)
    VALUES (${pmSecret}, ${org}, 'openai-key', ${pg.json(['api.openai.com'])}, ${pg.json(['authorization', 'x-api-key'])}, 'placeholder')`;
  hdrSecret = `sec_${String(process.pid).padStart(25, '0')}H`;
  await pg`INSERT INTO org_secrets (id, org_id, name, allow, headers)
    VALUES (${hdrSecret}, ${org}, 'search-api', ${pg.json(['api.example.com'])}, ${pg.json(['authorization'])})`;
  saved = await pg`SELECT key, value FROM app_config WHERE key = ANY(${flags})`;
  await setConfig(K.ORG_OVERRIDES, { ...(saved.find(r => r.key === K.ORG_OVERRIDES)?.value ?? {}), [org]: { tier: 'enterprise', inflight: 1000 } }, 'placeholder-secret-test');
  for (const key of flags.filter(k => k !== K.ORG_OVERRIDES)) await setConfig(key, key !== K.BILLING_ENFORCED, 'placeholder-secret-test');
});
afterAll(async () => {
  if (!DB_READY) return pg.end();
  await flushAudit();
  await pg`DELETE FROM sandbox_secret_bindings WHERE org_id = ${org}`;
  await pg`DELETE FROM org_secrets WHERE org_id = ${org}`;
  await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${org}`;
  await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await pg`DELETE FROM templates WHERE org_id = ${org}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg, org);
  for (const key of flags) {
    const row = saved.find(r => r.key === key);
    if (row) await setConfig(key, row.value, 'placeholder-secret-restore'); else await pg`DELETE FROM app_config WHERE key = ${key}`;
  }
  await pg.end();
});

dbTest('create: the env var holds the binding placeholder, and the boot policy grants substitution without it', async () => {
  const r = await create([{ secret: 'openai-key', env: 'OPENAI_API_KEY' }, 'search-api'], { KEEP: 'tenant' });
  expect(r.status, await r.clone().text()).toBe(201);
  const id = (await r.json() as any).id;
  const bindings = await pg`SELECT secret_id, env_name, placeholder FROM sandbox_secret_bindings WHERE sandbox_id = ${id} ORDER BY secret_id`;
  const pm = bindings.find((b: any) => b.secret_id === pmSecret)!;
  const hdr = bindings.find((b: any) => b.secret_id === hdrSecret)!;
  expect(pm.env_name).toBe('OPENAI_API_KEY');
  const [row] = await pg`SELECT env_vars FROM sandboxes WHERE id = ${id}`;
  // The guest's env: the placeholder for the placeholder-mode secret, nothing
  // for the header-mode one, and the tenant's own variable untouched.
  expect(row.env_vars).toEqual({ KEEP: 'tenant', OPENAI_API_KEY: pm.placeholder });
  const [c] = await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${id}`;
  // The boot command carries the same env (inline or by reference).
  if (c.payload.envVars) expect(c.payload.envVars.OPENAI_API_KEY).toBe(pm.placeholder);
  else expect(c.payload.envVarsFromSandbox).toBe(1);
  expect(c.payload.egress).toMatchObject((await db.transaction(tx => effectivePolicy(tx, id, null)))!);
  expect(c.payload.egress.rules).toEqual([
    { host: 'api.example.com', headers: { authorization: hdr.placeholder } },
    { host: 'api.openai.com', headers: {}, substitute: ['authorization', 'x-api-key'] },
  ]);
  expect(JSON.stringify(c.payload.egress)).not.toContain(pm.placeholder);
});

dbTest('create: the default env name is the secret name in upper snake case', async () => {
  const r = await create(['openai-key']);
  expect(r.status, await r.clone().text()).toBe(201);
  const id = (await r.json() as any).id;
  const [row] = await pg`SELECT env_vars FROM sandboxes WHERE id = ${id}`;
  expect(Object.keys(row.env_vars)).toEqual(['OPENAI_KEY']);
});

dbTest('create: a variable the caller also set is refused, with nothing written', async () => {
  const [before] = await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${org}`;
  const r = await create([{ secret: 'openai-key', env: 'OPENAI_API_KEY' }], { OPENAI_API_KEY: 'mine' });
  expect(r.status).toBe(409);
  expect((await r.json() as any).code).toBe('env_name_conflict');
  const [after] = await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${org}`;
  expect(after.n).toBe(before.n);
});

dbTest('create: a host without the v3 datapath never receives a placeholder-mode secret', async () => {
  await pg`UPDATE hosts SET secret_policy_v = 2 WHERE id = ${host}`;
  try {
    const [before] = await pg`SELECT count(*)::int AS n FROM sandbox_secret_bindings WHERE org_id = ${org}`;
    const r = await create(['openai-key']);
    expect(r.status, await r.clone().text()).not.toBe(201);
    const [after] = await pg`SELECT count(*)::int AS n FROM sandbox_secret_bindings WHERE org_id = ${org}`;
    expect(after.n).toBe(before.n);
    // A header-mode secret still places on it.
    expect((await create(['search-api'])).status).toBe(201);
  } finally {
    await pg`UPDATE hosts SET secret_policy_v = 3 WHERE id = ${host}`;
  }
});

dbTest('PATCH /:id/env refuses a key a placeholder-mode binding owns, and allows every other', async () => {
  const r = await create([{ secret: 'openai-key', env: 'OPENAI_API_KEY' }]);
  expect(r.status, await r.clone().text()).toBe(201);
  const id = (await r.json() as any).id;
  for (const change of [{ OPENAI_API_KEY: 'override' }, { OPENAI_API_KEY: null }]) {
    const p = await patchEnv(id, change);
    expect(p.status).toBe(409);
    const body = await p.json() as any;
    expect(body.code).toBe('env_owned_by_secret');
    expect(body.keys).toEqual(['OPENAI_API_KEY']);
  }
  const ok = await patchEnv(id, { OTHER: 'v' });
  expect(ok.status, await ok.clone().text()).toBe(200);
  const [row] = await pg`SELECT env_vars FROM sandboxes WHERE id = ${id}`;
  expect(Object.keys(row.env_vars).sort()).toEqual(['OPENAI_API_KEY', 'OTHER']);
});

dbTest('a detach drops the cached row /exec reads, so the next command no longer sees the variable', async () => {
  // Release gate on 1fa9ae80b (2026-12-07): a command sent right after DELETE /:id/secrets/:alias still had the
  // placeholder variable, because /exec reads env_version and metadata.envUnset from loadSbxCached's 1 s row cache
  // and nothing on the secrets routes invalidated it.
  const r = await create([{ secret: 'openai-key', env: 'OPENAI_API_KEY' }]);
  expect(r.status, await r.clone().text()).toBe(201);
  const id = (await r.json() as any).id;
  __primeSbxCacheForTests(org, id);
  expect(__sbxCachedForTests(id)).toBe(true);
  const d = await app.request(`/v1/sandboxes/${id}/secrets/OPENAI_API_KEY`, { method: 'DELETE' });
  expect(d.status, await d.clone().text()).toBe(200);
  const [row] = await pg`SELECT env_vars FROM sandboxes WHERE id = ${id}`;
  expect(row.env_vars).toEqual({});
  expect(__sbxCachedForTests(id)).toBe(false);
  // A refused detach (nothing attached under that name) changes nothing, so it leaves the cache alone.
  __primeSbxCacheForTests(org, id);
  const again = await app.request(`/v1/sandboxes/${id}/secrets/OPENAI_API_KEY`, { method: 'DELETE' });
  expect(again.status).toBe(404);
  expect(__sbxCachedForTests(id)).toBe(true);
});
