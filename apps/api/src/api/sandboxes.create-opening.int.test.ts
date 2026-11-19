// Real SQL and handler checks for the request-local named-create opening.
import { beforeAll, afterAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { makeOrg, makeHost, makeTemplate, cleanupOrg } from '../test/factories';
import * as opening from '../sandboxCreateOpening';
import { lookupTemplate } from '../templateLookup';
import * as billing from '../billingGate';
import { authenticate } from '../auth';
import { sha256Hex, b32 } from '../crypto';
import { __clearAuthCacheForTests } from '../authCache';
import { _resetOrgTombstoneCache } from '../orgTombstone';
import { K, setConfig } from '../config';
import { flushAudit } from '../audit';
import { sandboxesRoute } from './sandboxes';
const pg = intPg();
let org = '', other = '', host = '', tpl = '', token = '', hostToken = '', seq = 0;
const name = `create-opening-${process.pid}`;
const flags = [K.ORG_OVERRIDES, K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX, K.BILLING_ENFORCED];
let saved: any[] = [], clock = 0, creditCalls = 0, templateCalls = 0;
let templateError: Error | undefined, creditError: Error | undefined, creditReason: billing.GateBlockReason | null = null;
let mutate: () => Promise<void> = async () => {};
let ageCredit = false;
const store = opening.createCreateOpeningStore(async (...args) => {
  templateCalls++; if (templateError) throw templateError; return lookupTemplate(...args);
}, async () => { creditCalls++; if (creditError) throw creditError; return creditReason; }, () => clock, undefined, () => true);
let consumeSpy: ReturnType<typeof spyOn>;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: org, orgRole: 'owner', scopes: undefined });
  clock = 0; store.prefetch(c.req.raw, org);
  // Let bounded body parsing and real opening SQL complete at the auth barrier.
  await Bun.sleep(15); await mutate(); await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, e.name === 'ZodError' ? 400 : 500));
const body = () => ({ template: name, name: `opening-box-${process.pid}-${++seq}`, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false });
const request = (b: any, keyed = false) => new Request('http://local/v1/sandboxes', { method: 'POST', headers: {
  'content-type': 'application/json', ...(keyed ? { 'idempotency-key': `opening-key-${seq}` } : {}) }, body: JSON.stringify(b) });
const create = (b: any = body(), keyed = false) => app.request(request(b, keyed));
async function key(scopes: string[], hostId?: string) {
  const pub = b32(8).toLowerCase(), token = `pt_live_${pub}_${b32(32).toLowerCase()}`;
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name, host_id) VALUES
    (${`key_create_open_${pub}`}, ${org}, ${`pt_live_${pub}`}, ${await sha256Hex(token)}, ${pg.json(scopes)}, 'create opening', ${hostId ?? null})`;
  return token;
}
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); other = await makeOrg(pg); host = await makeHost(pg, { state: 'ready', region: 'fr-par' }); tpl = await makeTemplate(pg);
  await pg`UPDATE templates SET org_id = ${org}, name = ${name}, host_id = NULL, manifest_s3_key = ${`templates/${tpl}/manifest.json`} WHERE id = ${tpl}`;
  await pg`UPDATE hosts SET family = ${name}, cpu_total = 1000, ram_total_mb = 1048576, disk_total_gb = 100000,
    proxy_reachable = true, last_heartbeat = now(), metadata = ${pg.json({ s3Configured: true, cpu_used_pct: 1, mem_used_pct: 1, load1: 0 })} WHERE id = ${host}`;
  token = await key(['*']); hostToken = await key(['host:*'], host);
  saved = await pg`SELECT key, value FROM app_config WHERE key = ANY(${flags})`;
  await setConfig(K.ORG_OVERRIDES, { ...(saved.find(r => r.key === K.ORG_OVERRIDES)?.value ?? {}), [org]: { tier: 'enterprise', inflight: 1000 } }, 'opening-test');
  for (const k of flags.filter(k => k !== K.ORG_OVERRIDES)) await setConfig(k, k !== K.BILLING_ENFORCED, 'opening-test');
  consumeSpy = spyOn(opening, 'consumeSandboxCreateOpening').mockImplementation(async (...args) => {
    const hit = await store.consume(...args);
    return hit && ageCredit ? { ...hit, creditAsked: Date.now() - 3000 } : hit;
  });
});
afterAll(async () => {
  consumeSpy?.mockRestore(); __clearAuthCacheForTests(); _resetOrgTombstoneCache();
  if (!DB_READY) return pg.end();
  await flushAudit();
  await pg`DELETE FROM api_keys WHERE org_id = ${org}`;
  await pg`DELETE FROM org_tombstones WHERE org_id = ${org}`;
  await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${org}`;
  await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`; await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg, org); await cleanupOrg(pg, other);
  for (const k of flags) { const row = saved.find(r => r.key === k); if (row) await setConfig(k, row.value, 'opening-restore'); else await pg`DELETE FROM app_config WHERE key = ${k}`; }
  await pg.end();
});
dbTest('real resolver is org scoped and excludes build bytes; route creates one command with template/name', async () => {
  const row = await lookupTemplate(name, { role: 'org', orgId: org, apiKeyId: null });
  expect(row).toMatchObject({ id: tpl, orgId: org }); expect(row).not.toHaveProperty('buildLogs'); expect(row).not.toHaveProperty('buildSpec');
  expect(await lookupTemplate(name, { role: 'org', orgId: other, apiKeyId: null })).toBeUndefined();
  const b = body(), n = templateCalls; const r = await create(b);
  expect(r.status, await r.clone().text()).toBe(201); expect(templateCalls).toBe(n + 1);
  const id = (await r.json() as any).id;
  const rows = await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${id}`;
  expect(rows).toHaveLength(1); expect((await pg`SELECT name, template_id FROM sandboxes WHERE id = ${id}`)[0]).toMatchObject({ name: b.name, template_id: tpl });
});
dbTest('unnamed explicit id reuses opening and persists one unnamed sandbox and command', async () => {
  const b = { template: tpl, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false };
  const n = templateCalls, credits = creditCalls;
  const r = await create(b); expect(r.status, await r.clone().text()).toBe(201);
  expect([templateCalls, creditCalls]).toEqual([n + 1, credits + 1]);
  const id = (await r.json() as any).id;
  expect((await pg`SELECT name, template_id FROM sandboxes WHERE id = ${id}`)[0]).toMatchObject({ name: null, template_id: tpl });
  expect(await pg`SELECT id FROM host_commands WHERE sandbox_id = ${id}`).toHaveLength(1);
});

dbTest('unnamed opening preserves schema, runtime, template-before-credit and expiry gates', async () => {
  const b = { template: tpl, wait: false };
  templateError = new Error('unnamed-template-first'); creditError = new Error('unnamed-credit-second');
  try {
    expect((await create({ ...b, cpu: -1 })).status).toBe(400);
    const runtime = await create({ ...b, runtime: 'invalid-runtime' }); expect(runtime.status).toBe(400);
    expect(await runtime.text()).not.toContain('unnamed-template-first');
    const failed = await create(b); expect(failed.status).toBe(500); expect(await failed.text()).toContain('unnamed-template-first');
    mutate = async () => { clock = opening.CREATE_OPENING_REUSE_MS; };
    const expired = await create(b); expect(expired.status, await expired.clone().text()).toBe(201);
  } finally { templateError = creditError = undefined; mutate = async () => {}; }
});

for (const reason of ['insufficient_credits', 'org_deleted', 'org_suspended'] as const) dbTest(`unnamed credit ${reason} refuses before reservation`, async () => {
  creditReason = reason;
  const [{ n: before }] = await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${org}`;
  try {
    const r = await create({ template: tpl, wait: false });
    expect(r.status).toBe(reason === 'insufficient_credits' ? 402 : reason === 'org_deleted' ? 410 : 403);
    expect((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${org}`)[0].n).toBe(before);
    expect(await pg`SELECT id FROM sandbox_spawn_admissions WHERE org_id = ${org}`).toHaveLength(0);
  } finally { creditReason = null; }
});

dbTest('validated org auth launches unnamed opening, invalid or confined credentials do not dispatch', async () => {
  let reads = 0;
  const s = opening.createCreateOpeningStore(async (...args) => { reads++; return lookupTemplate(...args); }, async () => null, undefined, undefined, () => true);
  const pref = spyOn(opening, 'prefetchSandboxCreateOpening').mockImplementation(s.prefetch);
  try {
    const r = request({ template: tpl });
    expect((await authenticate(token, 'user', true, r))?.orgId).toBe(org);
    expect(await (await s.consume(r, org, { template: tpl }))?.template()).toMatchObject({ id: tpl, orgId: org });
    expect(reads).toBe(1);
    const invalid = request({ template: tpl }); expect(await authenticate(token + 'invalid', 'user', true, invalid)).toBeNull();
    expect(await s.consume(invalid, org, { template: tpl })).toBeUndefined();
    const confined = await key(['sandboxes:write', 'sandbox:sbx_confined']);
    const cr = request({ template: tpl }); expect((await authenticate(confined, 'user', true, cr))?.orgId).toBe(org);
    expect(await s.consume(cr, org, { template: tpl })).toBeUndefined(); expect(reads).toBe(1);
  } finally { pref.mockRestore(); }
});

dbTest('handler keeps schema and runtime refusals ahead of unused opening failures', async () => {
  templateError = new Error('unused-template'); creditError = new Error('unused-credit');
  try {
    expect((await create({ ...body(), cpu: -1 })).status).toBe(400);
    const r = await create({ ...body(), runtime: 'invalid-runtime' }); expect(r.status).toBe(400);
    expect(await r.text()).not.toContain('unused'); await Bun.sleep(0);
  } finally { templateError = creditError = undefined; }
});
dbTest('template failure wins over credit failure only at original template gate', async () => {
  templateError = new Error('template-first'); creditError = new Error('credit-second');
  try { const r = await create(); expect(r.status).toBe(500); expect(await r.text()).toContain('template-first'); }
  finally { templateError = creditError = undefined; }
});
for (const [reason, status, code] of [['insufficient_credits', 402, 'insufficient_credits'], ['org_deleted', 410, 'organization_deleted'], ['org_suspended', 403, 'organization_suspended']] as const) dbTest(`credit opening ${reason} refuses without command or reservation`, async () => {
  const b = body(); creditReason = reason;
  try {
    const r = await create(b); expect(r.status, await r.clone().text()).toBe(status); expect(await r.json()).toMatchObject({ code });
    expect(await pg`SELECT id FROM sandboxes WHERE org_id = ${org} AND name = ${b.name}`).toHaveLength(0);
    expect(await pg`SELECT id FROM sandbox_spawn_admissions WHERE org_id = ${org}`).toHaveLength(0);
  } finally { creditReason = null; }
});
dbTest('aged credit is rechecked rather than imposing old opening refusal', async () => {
  ageCredit = true; creditReason = 'insufficient_credits'; const fresh = spyOn(billing, 'creditGateBlockReason').mockResolvedValue(null);
  try { const r = await create(); expect(r.status, await r.clone().text()).toBe(201); expect(fresh).toHaveBeenCalledWith(org); }
  finally { ageCredit = false; creditReason = null; fresh.mockRestore(); }
});
dbTest('expired opening falls back at handler without using its old errors', async () => {
  templateError = new Error('expired'); creditError = new Error('expired-credit'); mutate = async () => { clock = opening.CREATE_OPENING_REUSE_MS; };
  try { const r = await create(); expect(r.status, await r.clone().text()).toBe(201); }
  finally { templateError = creditError = undefined; mutate = async () => {}; }
});
dbTest('keyed replay bypasses the opening even if its readers would fail', async () => {
  const b = body(), first = await create(b, true); expect(first.status).toBe(201); const id = (await first.json() as any).id;
  templateError = new Error('unused-keyed'); creditError = new Error('unused-keyed-credit'); const n = templateCalls, c = creditCalls;
  try { const r = await create(b, true); expect(r.status, await r.clone().text()).toBe(200); expect((await r.json() as any).id).toBe(id); expect([templateCalls, creditCalls]).toEqual([n, c]); }
  finally { templateError = creditError = undefined; }
});
dbTest('only validated org credentials launch auth opening; tombstone keeps auth failure precedence', async () => {
  const s = opening.createCreateOpeningStore(async () => { throw new Error('unused-auth-template'); }, async () => { throw new Error('unused-auth-credit'); }, undefined, undefined, () => true);
  const pref = spyOn(opening, 'prefetchSandboxCreateOpening').mockImplementation(s.prefetch);
  try {
    const r = request(body()); expect((await authenticate(token, 'user', true, r))?.orgId).toBe(org); expect(pref).toHaveBeenCalledTimes(1);
    expect(await authenticate(token + 'invalid', 'user', true, request(body()))).toBeNull();
    expect((await authenticate(hostToken, 'internal', true, request(body())))?.role).toBe('host'); expect(pref).toHaveBeenCalledTimes(1);
    await pg`INSERT INTO org_tombstones (org_id, name, deleted_at, reason) VALUES (${org}, 'gone', now(), 'opening-test')`;
    _resetOrgTombstoneCache(); expect(await authenticate(token, 'user', true, request(body()))).toBeNull(); await Bun.sleep(0);
  } finally { pref.mockRestore(); await pg`DELETE FROM org_tombstones WHERE org_id = ${org}`; _resetOrgTombstoneCache(); }
});
