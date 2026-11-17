// Local secret locks cover CREATE's binding writes and initial boot policy.
import { beforeAll, afterAll, expect, spyOn } from 'bun:test';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();
process.env.PT_SECRETS_ACTIVE_KID = 'TESTCREATE';
process.env.PT_SECRETS_KEY_TESTCREATE = '42'.repeat(32);
const { Hono } = await import('hono');
const { DB_READY, dbTest, intPg } = await import('../test/integration');
const { makeOrg, makeHost, makeTemplate, cleanupOrg } = await import('../test/factories');
const { K, setConfig } = await import('../config');
const secrets = await import('./sandboxSecrets');
const command = await import('../hostCommandPolicy');
const { sandboxesRoute } = await import('./sandboxes');
const { effectivePolicy } = await import('./network');
const { db } = await import('../db/client');
const { flushAudit } = await import('../audit');
const pg = intPg();
let org = '', host = '', tpl = '', secret = '', seq = 0;
const flags = [K.ORG_OVERRIDES, K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX, K.BILLING_ENFORCED];
let saved: any[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, orgRole: 'owner', userId: null, apiKeyId: 'secret-create-test', scopes: ['*'] }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const create = () => app.request('/v1/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': `secret-create-${process.pid}-${++seq}` },
  body: JSON.stringify({ template: tpl, name: `secret-create-${process.pid}-${seq}`, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false, secrets: [secret] }) });
async function counts() {
  const [r] = await pg`SELECT cpu_allocated,
    (SELECT count(*)::int FROM sandboxes WHERE org_id = ${org}) AS boxes,
    (SELECT count(*)::int FROM sandbox_secret_bindings WHERE org_id = ${org}) AS bindings,
    (SELECT count(*)::int FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})) AS commands,
    (SELECT count(*)::int FROM sandbox_idempotency_keys WHERE org_id = ${org}) AS keys,
    (SELECT count(*)::int FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})) AS anchors
    FROM hosts WHERE id = ${host}`;
  return r;
}
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); host = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  tpl = await makeTemplate(pg, { state: 'ready', hostId: host });
  await pg`UPDATE templates SET org_id = ${org} WHERE id = ${tpl}`;
  await pg`UPDATE hosts SET cpu_total = 1000, ram_total_mb = 1048576, disk_total_gb = 100000,
    secret_policy_v = 2, proxy_reachable = true, last_heartbeat = now(),
    metadata = ${pg.json({ s3Configured: true, netPolicyV: 2, cpu_used_pct: 1, mem_used_pct: 1, load1: 0 })} WHERE id = ${host}`;
  secret = `sec_${String(process.pid).padStart(26, '0')}`;
  await pg`INSERT INTO org_secrets (id, org_id, name, allow, headers) VALUES (${secret}, ${org}, 'test-create', ${pg.json(['api.example.com'])}, ${pg.json(['authorization'])})`;
  saved = await pg`SELECT key, value FROM app_config WHERE key = ANY(${flags})`;
  await setConfig(K.ORG_OVERRIDES, { ...(saved.find(r => r.key === K.ORG_OVERRIDES)?.value ?? {}), [org]: { tier: 'enterprise', inflight: 1000 } }, 'secret-create-test');
  for (const key of flags.filter(k => k !== K.ORG_OVERRIDES)) await setConfig(key, key !== K.BILLING_ENFORCED, 'secret-create-test');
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
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg, org);
  for (const key of flags) {
    const row = saved.find(r => r.key === key);
    if (row) await setConfig(key, row.value, 'secret-create-restore'); else await pg`DELETE FROM app_config WHERE key = ${key}`;
  }
  await pg.end();
});

dbTest('initial boot policy equals live persisted binding derivation', async () => {
  const r = await create(); expect(r.status, await r.clone().text()).toBe(201);
  const id = (await r.json() as any).id;
  const [c] = await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${id}`;
  expect(c.payload.egress).toMatchObject((await db.transaction(tx => effectivePolicy(tx, id, null)))!);
  const [b] = await pg`SELECT placeholder FROM sandbox_secret_bindings WHERE sandbox_id = ${id}`;
  expect(c.payload.egress.rules).toEqual([{ host: 'api.example.com', headers: { authorization: b.placeholder } }]);
});

dbTest('locked routing blocks concurrent edits until CREATE commits', async () => {
  const original = secrets.resolveAttachSet;
  let observed = false;
  const resolve = spyOn(secrets, 'resolveAttachSet').mockImplementation(async (...args) => {
    const rows = await original(...args);
    if (args[3]?.forUpdate) {
      try {
        await pg.begin(async tx => { await tx`SET LOCAL lock_timeout = '100ms'`; await tx`UPDATE org_secrets SET allow = ${pg.json(['other.example.com'])} WHERE id = ${secret}`; });
        throw new Error('routing edit escaped locked resolve');
      } catch (e: any) { expect(e.code).toBe('55P03'); observed = true; }
    }
    return rows;
  });
  try {
    const r = await create(); expect(r.status, await r.clone().text()).toBe(201); expect(observed).toBe(true);
    await pg`UPDATE org_secrets SET allow = ${pg.json(['api.example.com'])} WHERE id = ${secret}`;
  } finally { resolve.mockRestore(); }
});

dbTest('deletion after unlocked precheck refuses without create residue', async () => {
  const original = secrets.resolveAttachSet, before = await counts();
  const resolve = spyOn(secrets, 'resolveAttachSet').mockImplementation(async (...args) => {
    const rows = await original(...args);
    if (!args[3]?.forUpdate) await pg`UPDATE org_secrets SET deleted_at = now() WHERE id = ${secret}`;
    return rows;
  });
  try {
    const r = await create(); expect(r.status, await r.clone().text()).toBe(404); expect(await counts()).toEqual(before);
  } finally { resolve.mockRestore(); await pg`UPDATE org_secrets SET deleted_at = NULL WHERE id = ${secret}`; }
});

dbTest('command failure after deriving the policy rolls bindings and all parent writes back', async () => {
  const before = await counts();
  const enqueue = spyOn(command, 'enqueueSpawnAndCommit').mockImplementation(async () => { throw new Error('injected-before-commit'); });
  try {
    const r = await create(); expect(r.status).toBe(500); expect(await counts()).toEqual(before);
  } finally { enqueue.mockRestore(); }
});
