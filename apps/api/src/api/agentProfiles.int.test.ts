// Agent profiles on a real database: a key is stored through /v1/secrets, put in a
// profile, and a sandbox created with that profile gets the env and the egress
// grants the agents need. Harness as in sandboxes.placeholderSecret.int.test.ts.
import { beforeAll, afterAll, expect } from 'bun:test';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();
process.env.PT_SECRETS_ACTIVE_KID = 'TESTPROFILEKEYS';
process.env.PT_SECRETS_KEY_TESTPROFILEKEYS = '44'.repeat(32);
const { Hono } = await import('hono');
const { DB_READY, dbTest, intPg } = await import('../test/integration');
const { makeOrg, makeHost, makeTemplate, cleanupOrg } = await import('../test/factories');
const { agentProfilesEnabled, K, patchOrgOverride, setConfig } = await import('../config');
const { sandboxesRoute } = await import('./sandboxes');
const { secretsRoute } = await import('./secrets');
const { agentProfilesRoute } = await import('./agentProfiles');
const { isPlaceholder } = await import('../orgSecrets/placeholder');
const { flushAudit } = await import('../audit');

const pg = intPg();
let org = '', host = '', tpl = '', seq = 0;
const flags = [K.ORG_OVERRIDES, K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX, K.BILLING_ENFORCED];
let saved: any[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
let scopes = ['*'];
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, orgRole: 'owner', userId: null, apiKeyId: 'profile-keys-test', scopes }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.route('/v1/secrets/profiles', agentProfilesRoute);
app.route('/v1/secrets', secretsRoute);
app.notFound((c) => c.json({ error: 'no such route', code: 'not_found' }, 404));   // as server.ts
app.onError((e, c) => c.json({ error: String(e) }, 500));

const call = async (method: string, path: string, body?: unknown, idem = `apk-${process.pid}-${++seq}`): Promise<{ status: number; body: any }> => {
  const r = await app.request(path, {
    method, headers: { 'content-type': 'application/json', 'idempotency-key': idem },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
};
const secret = async (name: string, allow: string[], headers?: string[]): Promise<string> => {
  const r = await call('POST', '/v1/secrets', { name, mode: 'placeholder', allow, headers, value: `key-of-${name}-0123456789` });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id;
};
const profile = async (body: Record<string, unknown>): Promise<string> => {
  const r = await call('POST', '/v1/secrets/profiles', body);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.name;
};
/** Creates a sandbox with the profile; returns its plain env, its placeholder env by secret, and its egress grants. */
const sandboxWith = async (name: string) => {
  const r = await call('POST', '/v1/sandboxes', { template: tpl, name: `apk-${process.pid}-${++seq}`, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false, profile: name });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const [row] = await pg`SELECT env_vars FROM sandboxes WHERE id = ${r.body.id}`;
  const [cmd] = await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${r.body.id}`;
  const env = Object.entries(row!.env_vars as Record<string, string>);
  return {
    plain: Object.fromEntries(env.filter(([, v]) => !isPlaceholder(v))),
    keys: env.filter(([, v]) => isPlaceholder(v)).map(([k]) => k).sort(),
    placeholders: new Set(env.filter(([, v]) => isPlaceholder(v)).map(([, v]) => v)).size,
    grants: Object.fromEntries(cmd!.payload.egress.rules.map((x: any) => [x.host, x.substitute])),
  };
};

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); host = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  tpl = await makeTemplate(pg, { state: 'ready', hostId: host });
  await pg`UPDATE templates SET org_id = ${org} WHERE id = ${tpl}`;
  await pg`UPDATE hosts SET cpu_total = 1000, ram_total_mb = 1048576, disk_total_gb = 100000,
    secret_policy_v = 3, proxy_reachable = true, last_heartbeat = now(),
    metadata = ${pg.json({ s3Configured: true, netPolicyV: 2, cpu_used_pct: 1, mem_used_pct: 1, load1: 0 })} WHERE id = ${host}`;
  saved = await pg`SELECT key, value FROM app_config WHERE key = ANY(${flags})`;
  await setConfig(K.ORG_OVERRIDES, { ...(saved.find(r => r.key === K.ORG_OVERRIDES)?.value ?? {}), [org]: { tier: 'enterprise', inflight: 1000, agentProfiles: true } }, 'profile-keys-test');
  for (const key of flags.filter(k => k !== K.ORG_OVERRIDES)) await setConfig(key, key !== K.BILLING_ENFORCED, 'profile-keys-test');
});
afterAll(async () => {
  if (!DB_READY) return pg.end();
  await flushAudit();
  await pg`DELETE FROM agent_profiles WHERE org_id = ${org}`;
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
    if (row) await setConfig(key, row.value, 'profile-keys-restore'); else await pg`DELETE FROM app_config WHERE key = ${key}`;
  }
  await pg.end();
});

dbTest('Codex gets the OpenAI key under the name it reads, beside the one the other agents read', async () => {
  await profile({ name: 'codex', keys: { openai: await secret('openai', ['api.openai.com']) } });
  const sbx = await sandboxWith('codex');
  expect(sbx.keys).toEqual(['CODEX_API_KEY', 'OPENAI_API_KEY']);
  expect(sbx.placeholders).toBe(2);
  expect(sbx.plain).toEqual({});
  expect(sbx.grants['api.openai.com']).toContain('authorization');

  await profile({ name: 'claude', keys: { anthropic: await secret('anthropic', ['api.anthropic.com']) }, agents: { 'claude-code': { model: 'claude-opus-5-5' } } });
  expect(await sandboxWith('claude')).toMatchObject({ keys: ['ANTHROPIC_API_KEY'], plain: { ANTHROPIC_MODEL: 'claude-opus-5-5' } });
});

dbTest('with profiles off for the org, nothing shows they exist; on again, everything is as it was', async () => {
  const key = await secret('off-openai', ['api.openai.com']);
  const name = await profile({ name: 'off', keys: { openai: key } });
  const create = (extra: Record<string, unknown>) => call('POST', '/v1/sandboxes', {
    template: tpl, name: `apk-${process.pid}-${++seq}`, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false, ...extra,
  });
  const twice = { secrets: [{ secret: key, alias: 'ONE_KEY' }, { secret: key, alias: 'TWO_KEY' }] };
  expect((await create(twice)).status).toBe(201);

  await patchOrgOverride(org, { set: { agentProfiles: false }, unset: [] }, 'profile-keys-test');
  try {
    expect(agentProfilesEnabled(org)).toBe(false);
    const P = '/v1/secrets/profiles';
    for (const [method, path] of [
      ['GET', P], ['POST', P], ['GET', `${P}/catalog`], ['GET', `${P}/${name}`], ['PATCH', `${P}/${name}`], ['DELETE', `${P}/${name}`],
    ] as const) {
      const r = await call(method, path, method === 'GET' ? undefined : { name: 'x' });
      expect({ path, method, status: r.status, code: r.body.code }).toEqual({ path, method, status: 404, code: 'not_found' });
      expect(JSON.stringify(r.body)).not.toMatch(/profile/i);
    }
    // A field the API does not know is dropped, whatever it holds: a real profile, a missing one, not even a string.
    for (const value of [name, 'no-such-profile', 7, 'x'.repeat(65)]) {
      const r = await create({ profile: value });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      const [row] = await pg`SELECT env_vars, metadata FROM sandboxes WHERE id = ${r.body.id}`;
      expect(row!.env_vars ?? {}).toEqual({});
      expect(row!.metadata ?? {}).not.toHaveProperty('agent_profile');
      expect(await pg`SELECT 1 FROM sandbox_secret_bindings WHERE sandbox_id = ${r.body.id}`).toHaveLength(0);
    }
    // Nor does it reach the idempotency check: the same create with and without it is the same create.
    const same = { template: tpl, name: `apk-${process.pid}-${++seq}`, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false };
    const first = await call('POST', '/v1/sandboxes', { ...same, profile: name }, `apk-off-${process.pid}`);
    expect((await call('POST', '/v1/sandboxes', same, `apk-off-${process.pid}`)).body).toMatchObject({ id: first.body.id, replayed: true });
    // One secret under two names is refused, as before profiles.
    expect((await create(twice)).body.code).toBe('duplicate_secret');
  } finally {
    await patchOrgOverride(org, { set: { agentProfiles: true }, unset: [] }, 'profile-keys-test');
  }
  expect((await sandboxWith(name)).keys).toEqual(['CODEX_API_KEY', 'OPENAI_API_KEY']);
  expect((await call('GET', '/v1/secrets/profiles/catalog')).status).toBe(200);
  expect((await create({ profile: 'no-such-profile' })).body.code).toBe('profile_not_found');
  expect((await create({ profile: 7 })).status).not.toBe(201);
});

dbTest('a retried create replays after its profile was edited, and a key confined to one sandbox cannot edit it', async () => {
  const name = await profile({ name: 'retry', keys: { anthropic: await secret('retry-key', ['api.anthropic.com']) } });
  const body = { template: tpl, name: `apk-${process.pid}-${++seq}`, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false, profile: name };
  const first = await call('POST', '/v1/sandboxes', body, `apk-retry-${process.pid}`);
  expect(first.status, JSON.stringify(first.body)).toBe(201);
  expect((await call('PATCH', `/v1/secrets/profiles/${name}`, { agents: { 'claude-code': { model: 'claude-haiku-5-5' } } })).status).toBe(200);
  expect((await call('POST', '/v1/sandboxes', body, `apk-retry-${process.pid}`)).body).toMatchObject({ id: first.body.id, replayed: true });

  scopes = [`sandbox:${first.body.id}`, 'secrets:write'];
  try {
    for (const [method, path] of [['POST', ''], ['PATCH', `/${name}`], ['DELETE', `/${name}`]] as const) {
      expect((await call(method, `/v1/secrets/profiles${path}`, { name: 'x' })).body.code).toBe('sandbox_out_of_scope');
    }
  } finally { scopes = ['*']; }
});
