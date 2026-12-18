// Two accounts for one provider, through the real routes and a real Postgres:
// the profile's ordered list, what a create hands the sandbox and its host, and
// what the host's report of a switch changes.
import { beforeAll, afterAll, expect } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { Hono } from 'hono';
import { ulid } from 'ulid';
process.env.PT_SECRETS_ACTIVE_KID = 'TESTFO';
process.env.PT_SECRETS_KEY_TESTFO = '42'.repeat(32);
const { DB_READY, dbTest, intPg } = await import('../test/integration');
const { makeOrg, makeHost, makeTemplate, cleanupOrg } = await import('../test/factories');
const { agentProfilesRoute } = await import('../api/agentProfiles');
const { secretsRoute } = await import('../api/secrets');
const { sandboxesRoute } = await import('../api/sandboxes');
const { sandboxSecretsRoute } = await import('../api/sandboxSecrets');
const { hostsRoute } = await import('../api/hosts');
const { openBundle } = await import('../orgSecrets/seal');
const { rawFromX25519PublicKey, sealingKidFor } = await import('../orgSecrets/sealing');
const { flushAudit } = await import('../audit');
const { K, patchOrgOverride, setConfig } = await import('../config');

const pg = intPg();
const pair = generateKeyPairSync('x25519');
const hostPriv = Buffer.from(pair.privateKey.export({ format: 'jwk' }).d!, 'base64url');
let org = '', host = '', tpl = '', saved: any[] = [];
const ids: Record<string, string> = {};
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', c.req.path.startsWith('/internal')
    ? { role: 'host', hostId: host, scopes: [] }
    : { role: 'org', orgId: org, orgRole: 'owner', userId: null, apiKeyId: 'key-failover-test', scopes: ['*'] });
  await next();
});
app.route('/v1/secrets/profiles', agentProfilesRoute);
app.route('/v1/secrets', secretsRoute);
app.route('/v1/sandboxes', sandboxSecretsRoute);
app.route('/v1/sandboxes', sandboxesRoute);
app.route('/internal/hosts', hostsRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const call = async (method: string, path: string, body?: unknown) => {
  const r = await app.request(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() as any };
};

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); host = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  tpl = await makeTemplate(pg, { state: 'ready', hostId: host });
  await pg`UPDATE templates SET org_id = ${org} WHERE id = ${tpl}`;
  const pub = rawFromX25519PublicKey(pair.publicKey);
  await pg`UPDATE hosts SET cpu_total = 1000, ram_total_mb = 1048576, disk_total_gb = 100000,
    secret_policy_v = 3, proxy_reachable = true, last_heartbeat = now(),
    sealing_pubkey = ${pub.toString('base64')}, sealing_kid = ${sealingKidFor(pub)}, sealing_state = 'trusted', sealing_trusted_at = now(),
    metadata = ${pg.json({ s3Configured: true, netPolicyV: 2, cpu_used_pct: 1, mem_used_pct: 1, load1: 0 })} WHERE id = ${host}`;
  saved = await pg`SELECT key, value FROM app_config WHERE key = ANY(${[K.ORG_OVERRIDES, K.BILLING_ENFORCED]})`;
  await setConfig(K.ORG_OVERRIDES, { ...(saved.find((r) => r.key === K.ORG_OVERRIDES)?.value ?? {}), [org]: { tier: 'enterprise', inflight: 1000, agentProfiles: true } }, 'key-failover-test');
  await setConfig(K.BILLING_ENFORCED, false, 'key-failover-test');
  for (const name of ['work', 'personal', 'spare']) {
    const r = await call('POST', '/v1/secrets', { name, mode: 'placeholder', allow: ['api.anthropic.com'], value: `sk-ant-${name}` });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    ids[name] = r.body.id;
  }
});
afterAll(async () => {
  if (!DB_READY) return pg.end();
  await flushAudit();
  await pg`DELETE FROM sandbox_secret_bindings WHERE org_id = ${org}`;
  await pg`DELETE FROM agent_profiles WHERE org_id = ${org}`;
  await pg`DELETE FROM org_secrets WHERE org_id = ${org}`;
  const boxes = pg`(SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM host_commands WHERE sandbox_id IN ${boxes}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${boxes}`;
  await pg`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await pg`DELETE FROM templates WHERE org_id = ${org}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg, org);
  for (const key of [K.ORG_OVERRIDES, K.BILLING_ENFORCED]) {
    const row = saved.find((r) => r.key === key);
    if (row) await setConfig(key, row.value, 'key-failover-restore'); else await pg`DELETE FROM app_config WHERE key = ${key}`;
  }
  await pg.end();
});

const order = (p: any) => p.keys.anthropic.list.map((k: any) => `${k.secret_name}${k.active ? '*' : ''}`);

dbTest('a profile keeps one key or an ordered list of them', async () => {
  const made = await call('POST', '/v1/secrets/profiles', { name: 'shape', keys: { anthropic: 'work' } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  expect(made.body.keys.anthropic).toMatchObject({ secret_id: ids.work, secret_name: 'work', env: 'ANTHROPIC_API_KEY' });
  // One key is stored as before lists existed, so older rows and new ones read alike.
  expect((await pg`SELECT keys FROM agent_profiles WHERE id = ${made.body.id}`)[0]!.keys).toEqual({ anthropic: ids.work });

  const patch = (keys: unknown) => call('PATCH', '/v1/secrets/profiles/shape', { keys });
  expect(order((await patch({ anthropic: ['personal', ids.work, 'spare'] })).body)).toEqual(['personal*', 'work', 'spare']);
  expect(order((await call('GET', '/v1/secrets/profiles/shape')).body)).toEqual(['personal*', 'work', 'spare']);
  expect((await patch({ anthropic: ['work', ids.work] })).body.code).toBe('duplicate_secret');
  expect((await patch({ anthropic: ['work', 7] })).status).toBe(400);
  expect((await patch({ anthropic: ['work', 'nope'] })).body.code).toBe('secret_not_found');
  expect((await patch({ anthropic: Array(6).fill('work') })).body.code).toBe('key_limit');
  expect((await patch({ anthropic: [] })).body.keys).toEqual({});
});

dbTest('a sandbox sees one variable, its host gets the keys in order, and a switch is recorded', async () => {
  await call('POST', '/v1/secrets/profiles', { name: 'two', keys: { anthropic: ['work', 'personal'] } });
  const made = await call('POST', '/v1/sandboxes', { template: tpl, name: `fo-${ulid().toLowerCase()}`, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false, profile: 'two' });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const id = made.body.id;
  const rows = await pg`SELECT id, secret_id, env_name, placeholder, fallback_for, fallback_rank FROM sandbox_secret_bindings WHERE sandbox_id = ${id} ORDER BY fallback_rank NULLS FIRST`;
  expect(rows.map((r) => [r.secret_id, r.env_name, r.fallback_for, r.fallback_rank])).toEqual([
    [ids.work, 'ANTHROPIC_API_KEY', null, null],
    [ids.personal, 'ANTHROPIC_API_KEY-2', 'ANTHROPIC_API_KEY', 1],
  ]);
  const env = async () => (await pg`SELECT env_vars FROM sandboxes WHERE id = ${id}`)[0]!.env_vars;
  expect(await env()).toEqual({ ANTHROPIC_API_KEY: rows[0]!.placeholder });

  const lease = (extra = {}) => call('POST', `/internal/hosts/${host}/secrets/lease`, { sandboxIds: [id], ...extra });
  const sealed = await lease();
  expect(sealed.status, JSON.stringify(sealed.body)).toBe(200);
  const payload = JSON.parse(openBundle(sealed.body.items[0].bundle, { hostId: host, sandboxId: id }, hostPriv));
  const got = Object.fromEntries(payload.bindings.map((b: any) => [b.value, b]));
  expect(got['sk-ant-work'].fallbackFor).toBeUndefined();
  expect(got['sk-ant-personal']).toMatchObject({ fallbackFor: rows[0]!.placeholder, fallbackRank: 1 });

  // The host reports: key 1 is out, key 2 took over. An event about a binding
  // that is not this sandbox's, or a malformed list, changes nothing.
  const events = [
    { sandboxId: id, kind: 'exhausted', bindingId: rows[0]!.id, reason: 'out_of_credit', cooldownSeconds: 600 },
    { sandboxId: id, kind: 'switched', bindingId: rows[1]!.id, fromBindingId: rows[0]!.id },
    { sandboxId: id, kind: 'exhausted', bindingId: 'sb_someone_elses', cooldownSeconds: 600 },
  ];
  expect((await lease({ keyEvents: 'garbage' })).status).toBe(200);
  expect((await lease({ keyEvents: events })).status).toBe(200);
  expect(order((await call('GET', '/v1/secrets/profiles/two')).body)).toEqual(['work', 'personal*']);
  const attached = (await call('GET', `/v1/sandboxes/${id}/secrets`)).body.secrets;
  expect(attached.find((s: any) => s.secret_id === ids.work).exhausted_until).toBeTruthy();
  expect(attached.find((s: any) => s.secret_id === ids.personal)).toMatchObject({ fallback_for: 'ANTHROPIC_API_KEY', fallback_rank: 1 });
  await flushAudit();
  const audit = await pg`SELECT action, resource_id, metadata FROM audit_events WHERE org_id = ${org} AND action IN ('secret.exhausted', 'sandbox.key_switch') ORDER BY action`;
  expect(audit.map((a) => [a.action, a.resource_id])).toEqual([['sandbox.key_switch', id], ['secret.exhausted', ids.work]]);
  expect(audit[0]!.metadata).toMatchObject({ env: 'ANTHROPIC_API_KEY', from: 'work', to: 'personal' });

  // Sending back the set GET describes is not a change; a fallback needs its first key.
  const put = (secrets: unknown) => call('PUT', `/v1/sandboxes/${id}/secrets`, { secrets });
  const same = await put([{ secret: 'work', alias: 'ANTHROPIC_API_KEY' }, { secret: 'personal', fallback_for: 'ANTHROPIC_API_KEY' }]);
  expect([same.status, same.body.epoch]).toEqual([200, 1]);
  expect((await put([{ secret: 'personal', fallback_for: 'ANTHROPIC_API_KEY' }])).body.code).toBe('invalid_fallback');
  // Rotated, a key is no longer called out of credit.
  expect((await call('POST', `/v1/secrets/${ids.work}/versions`, { value: 'sk-ant-work-2' })).status).toBe(200);
  expect(order((await call('GET', '/v1/secrets/profiles/two')).body)).toEqual(['work*', 'personal']);
  // Deleting the first key's secret puts the next one behind the same placeholder.
  const three = await put([{ secret: 'work', alias: 'ANTHROPIC_API_KEY' }, { secret: 'personal', fallback_for: 'ANTHROPIC_API_KEY' }, { secret: 'spare', fallback_for: 'ANTHROPIC_API_KEY' }]);
  expect(three.status, JSON.stringify(three.body)).toBe(200);
  expect((await call('DELETE', `/v1/secrets/${ids.work}`)).status).toBe(200);
  expect(await env()).toEqual({ ANTHROPIC_API_KEY: rows[0]!.placeholder });
  const after = JSON.parse(openBundle((await lease()).body.items[0].bundle, { hostId: host, sandboxId: id }, hostPriv)).bindings;
  expect(after.find((b: any) => b.value === 'sk-ant-personal')).toMatchObject({ placeholder: rows[0]!.placeholder, envName: 'ANTHROPIC_API_KEY' });
  expect(after.find((b: any) => b.value === 'sk-ant-spare').fallbackFor).toBe(rows[0]!.placeholder);
  // Detaching the first key takes its variable and its fallbacks with it.
  expect((await call('DELETE', `/v1/sandboxes/${id}/secrets/ANTHROPIC_API_KEY`)).status).toBe(200);
  expect(await env()).toEqual({});
  expect((await pg`SELECT count(*)::int AS n FROM sandbox_secret_bindings WHERE sandbox_id = ${id} AND revoked_at IS NULL`)[0]!.n).toBe(0);
});

dbTest('a provider whose key goes under two names has its further keys behind both', async () => {
  for (const name of ['oa-1', 'oa-2', 'oa-3', 'oa-4', 'oa-5']) {
    const r = await call('POST', '/v1/secrets', { name, mode: 'placeholder', allow: ['api.openai.com'], value: `sk-${name}` });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    ids[name] = r.body.id;
  }
  await call('POST', '/v1/secrets/profiles', { name: 'codex', keys: { openai: ['oa-1', 'oa-2'] } });
  const made = await call('POST', '/v1/sandboxes', { template: tpl, name: `fo-${ulid().toLowerCase()}`, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false, profile: 'codex' });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const rows = () => pg`SELECT secret_id, env_name, placeholder, fallback_for FROM sandbox_secret_bindings WHERE sandbox_id = ${made.body.id} AND revoked_at IS NULL ORDER BY env_name`;
  const env = async () => (await pg`SELECT env_vars FROM sandboxes WHERE id = ${made.body.id}`)[0]!.env_vars;
  const before = await rows();
  expect(before.map((r) => [r.env_name, r.secret_id, r.fallback_for])).toEqual([
    ['CODEX_API_KEY', ids['oa-1'], null], ['CODEX_API_KEY-2', ids['oa-2'], 'CODEX_API_KEY'],
    ['OPENAI_API_KEY', ids['oa-1'], null], ['OPENAI_API_KEY-2', ids['oa-2'], 'OPENAI_API_KEY'],
  ]);
  const held = { CODEX_API_KEY: before[0]!.placeholder, OPENAI_API_KEY: before[2]!.placeholder };
  expect(await env()).toEqual(held);
  // Deleting the first key moves the second behind both placeholders.
  expect((await call('DELETE', `/v1/secrets/${ids['oa-1']}`)).status).toBe(200);
  expect((await rows()).map((r) => [r.env_name, r.secret_id, r.placeholder])).toEqual([
    ['CODEX_API_KEY', ids['oa-2'], held.CODEX_API_KEY], ['OPENAI_API_KEY', ids['oa-2'], held.OPENAI_API_KEY],
  ]);
  expect(await env()).toEqual(held);

  // A sandbox carries 16: what counts is every name a key goes under. 4 x 2 OpenAI, 1, 3 x 2, and Claude Code's two on OpenRouter make 17.
  for (const [name, host] of [['ds', 'api.deepseek.com'], ['or', 'openrouter.ai'], ['xai', 'api.x.ai'], ['groq', 'api.groq.com']] as const) {
    for (const n of [1, 2]) expect((await call('POST', '/v1/secrets', { name: `${name}-${n}`, mode: 'placeholder', allow: [host], value: `sk-${name}-${n}` })).status).toBe(201);
  }
  const two = (n: string) => [`${n}-1`, `${n}-2`];
  const full = { openai: ['oa-2', 'oa-3', 'oa-4', 'oa-5'], deepseek: 'ds-1', openrouter: two('or'), xai: two('xai'), groq: two('groq') };
  const made2 = await call('POST', '/v1/secrets/profiles', { name: 'full', keys: full, agents: { 'claude-code': { provider: 'openrouter' } } });
  expect([made2.status, made2.body.code]).toEqual([400, 'key_limit']);
});

dbTest('without agent profiles, fallback_for is an unknown field: each key is an ordinary attachment', async () => {
  const create = (second: Record<string, unknown>) => call('POST', '/v1/sandboxes', {
    template: tpl, name: `fo-${ulid().toLowerCase()}`, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false,
    secrets: [{ secret: 'personal', alias: 'FIRST_KEY' }, { secret: 'spare', ...second }],
  });
  const bound = async (id: string) =>
    (await pg`SELECT env_name, fallback_for FROM sandbox_secret_bindings WHERE sandbox_id = ${id} ORDER BY env_name`).map((r) => [r.env_name, r.fallback_for]);
  expect((await create({ fallback_for: 7 })).status).toBe(400);
  const on = await create({ fallback_for: 'FIRST_KEY' });
  expect(await bound(on.body.id)).toEqual([['FIRST_KEY', null], ['FIRST_KEY-2', 'FIRST_KEY']]);
  await patchOrgOverride(org, { set: { agentProfiles: false }, unset: [] }, 'key-failover-test');
  try {
    for (const value of ['FIRST_KEY', 'NO_SUCH_ALIAS', 7]) {
      const off = await create({ fallback_for: value });
      expect(off.status, JSON.stringify(off.body)).toBe(201);
      expect(await bound(off.body.id)).toEqual([['FIRST_KEY', null], ['SPARE', null]]);
    }
  } finally {
    await patchOrgOverride(org, { set: { agentProfiles: true }, unset: [] }, 'key-failover-test');
  }
});
