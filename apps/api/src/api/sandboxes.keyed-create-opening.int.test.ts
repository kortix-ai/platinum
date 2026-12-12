// Real SQL and handler checks for the request-local named-create opening.
import { beforeAll, beforeEach, afterAll, expect, spyOn } from 'bun:test';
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
import { __resetBucketsForTest } from '../rateLimit';
beforeEach(() => { __resetBucketsForTest(); });
const pg = intPg();
let org = '', other = '', host = '', tpl = '', token = '', hostToken = '', seq = 0;
const name = `keyed-create-opening-${process.pid}`;
const flags = [K.ORG_OVERRIDES, K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX, K.BILLING_ENFORCED];
let saved: any[] = [], clock = 0, creditCalls = 0, templateCalls = 0;
let templateError: Error | undefined, creditError: Error | undefined, creditReason: billing.GateBlockReason | null = null;
let mutate: () => Promise<void> = async () => {};
let ageCredit = false, replayCalls = 0, forceMiss = false;
let replayError: Error | undefined;
const actor = 'key_keyed_opening';
let currentActor = actor;
const store = opening.createCreateOpeningStore(async (...args) => {
  templateCalls++; if (templateError) throw templateError; return lookupTemplate(...args);
}, async () => { creditCalls++; if (creditError) throw creditError; return creditReason; }, () => clock, undefined, () => true, async (...args) => {
  replayCalls++; if (replayError) throw replayError;
  if (forceMiss) return undefined;
  return opening.readCreateReplayOpening(...args);
});
let consumeSpy: ReturnType<typeof spyOn>;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: org, orgRole: 'owner', scopes: undefined, apiKeyId: currentActor });
  clock = 0; store.prefetch(c.req.raw, org, ['*'], currentActor);
  // Let bounded body parsing and real opening SQL complete at the auth barrier.
  await Bun.sleep(15); await mutate(); await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, e.name === 'ZodError' ? 400 : 500));
const body = () => ({ template: name, name: `keyed-opening-box-${process.pid}-${++seq}`, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false });
const request = (b: any, keyed = true) => new Request('http://local/v1/sandboxes', { method: 'POST', headers: {
  'content-type': 'application/json', ...(keyed ? { 'idempotency-key': `keyed-opening-key-${seq}` } : {}) }, body: JSON.stringify(b) });
const create = (b: any = body(), keyed = true) => app.request(request(b, keyed));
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
// Tests use real SQL for the advisory reader AND the authoritative locked path.
dbTest('fresh keyed opening reaches genuine create with one template and actor-scoped key', async () => {
  const b = body(), n = templateCalls, k = replayCalls; const r = await create(b);
  expect(r.status, await r.clone().text()).toBe(201); const id = (await r.json() as any).id;
  expect(templateCalls).toBe(n + 1); expect(replayCalls).toBe(k + 1);
  expect((await pg`SELECT actor_key, sandbox_id FROM sandbox_idempotency_keys WHERE org_id = ${org} AND key = ${`keyed-opening-key-${seq}`}`)[0]).toMatchObject({ actor_key: actor, sandbox_id: id });
  expect(await pg`SELECT id FROM host_commands WHERE sandbox_id = ${id}`).toHaveLength(1);
});
dbTest('replay wins over speculative template and credit errors without a second command', async () => {
  const b = body(), first = await create(b); expect(first.status).toBe(201); const id = (await first.json() as any).id;
  templateError = new Error('unused-template'); creditError = new Error('unused-credit'); const n = replayCalls;
  try { const r = await create(b); expect(r.status, await r.clone().text()).toBe(200); expect(await r.json()).toMatchObject({ id, replayed: true }); expect(replayCalls).toBe(n + 1);
    expect(await pg`SELECT id FROM host_commands WHERE sandbox_id = ${id}`).toHaveLength(1);
  } finally { templateError = creditError = undefined; }
});
dbTest('replay fingerprint mismatch remains 422 before template failure', async () => {
  const b = body(); expect((await create(b)).status).toBe(201); templateError = new Error('unused');
  try { const r = await create({ ...b, cpu: 2 }); expect(r.status).toBe(422); expect(await r.json()).toMatchObject({ code: 'idempotency_key_reused' }); }
  finally { templateError = undefined; }
});
dbTest('replay error surfaces only after schema and network validation, before template gate', async () => {
  replayError = new Error('replay-first'); templateError = new Error('template-later');
  try {
    expect((await create({ ...body(), cpu: -1 })).status).toBe(400);
    const bad = await create({ ...body(), network: { bogus: true }, runtime: 'invalid-runtime' });
    // Replay precedes runtime checks in the original route too.
    expect(bad.status).toBe(500); expect(await bad.text()).toContain('replay-first');
    const r = await create(); expect(r.status).toBe(500); expect(await r.text()).toContain('replay-first');
  } finally { replayError = templateError = undefined; }
});
dbTest('same key text under another API actor is not a replay', async () => {
  const b = body(); expect((await create(b)).status).toBe(201); currentActor = 'key_second_actor';
  try { const r = await create(b); expect(r.status).toBe(409); expect(await r.json()).toMatchObject({ code: 'name_taken' }); }
  finally { currentActor = actor; }
});
dbTest('stale advisory miss cannot bypass authoritative transaction replay', async () => {
  const b = body(), first = await create(b); expect(first.status).toBe(201); const id = (await first.json() as any).id;
  forceMiss = true;
  try { const r = await create(b); expect(r.status, await r.clone().text()).toBe(200); expect(await r.json()).toMatchObject({ id, replayed: true });
    expect(await pg`SELECT id FROM host_commands WHERE sandbox_id = ${id}`).toHaveLength(1);
  } finally { forceMiss = false; }
});
dbTest('corpse in opening is recovered under lock, not deleted speculatively', async () => {
  const b = body(), first = await create(b); expect(first.status).toBe(201); const old = (await first.json() as any).id;
  await pg`UPDATE sandboxes SET deleted_at = now(), name = NULL WHERE id = ${old!}`;
  const r = await create(b); expect(r.status, await r.clone().text()).toBe(201); const id = (await r.json() as any).id; expect(id).not.toBe(old);
  expect((await pg`SELECT sandbox_id FROM sandbox_idempotency_keys WHERE org_id = ${org} AND actor_key = ${actor} AND key = ${`keyed-opening-key-${seq}`}`)[0].sandbox_id).toBe(id);
});
dbTest('expired opening failures are discarded and ordinary replay/template reads succeed', async () => {
  replayError = new Error('expired-replay'); templateError = new Error('expired-template'); mutate = async () => { clock = opening.CREATE_OPENING_REUSE_MS; };
  try { const r = await create(); expect(r.status, await r.clone().text()).toBe(201); }
  finally { replayError = templateError = undefined; mutate = async () => {}; }
});
dbTest('real replay reader enforces organization and actor predicates', async () => {
  const b = body(); expect((await create(b)).status).toBe(201); const k = `keyed-opening-key-${seq}`;
  expect(await opening.readCreateReplayOpening(org, actor, k)).toBeDefined();
  expect(await opening.readCreateReplayOpening(other, actor, k)).toBeUndefined();
  expect(await opening.readCreateReplayOpening(org, 'key_wrong', k)).toBeUndefined();
});
for (const expired of [false, true]) dbTest(`two overlapping ${expired ? 'expired' : 'fresh'} opening misses create only one winner, retry replays`, async () => {
  const b = body();
  let arrived = 0, release!: () => void;
  const barrier = new Promise<void>(r => { release = r; });
  mutate = async () => { if (++arrived === 2) release(); await barrier; if (expired) clock = opening.CREATE_OPENING_REUSE_MS; };
  forceMiss = true;
  try {
    const responses = await Promise.all([create(b), create(b)]);
    const bodies = await Promise.all(responses.map(async r => ({ status: r.status, body: await r.json() as any })));
    // Existing named creates may detect the winner in their name wave before
    // reaching locked replay. Preserve that 409 and make its retry replay.
    const winner = bodies.find(r => r.status === 201)!; expect(winner, JSON.stringify(bodies)).toBeDefined();
    const loser = bodies.find(r => r !== winner)!; expect([200, 409]).toContain(loser.status);
    const id = winner.body.id;
    if (loser.status === 200) expect(loser.body.id).toBe(id);
    else expect(loser.body.code).toBe('name_taken');
    forceMiss = false; mutate = async () => {};
    const retry = await create(b); expect(retry.status).toBe(200); expect(await retry.json()).toMatchObject({ id, replayed: true });
    expect(await pg`SELECT id FROM host_commands WHERE sandbox_id = ${id}`).toHaveLength(1);
    expect(await pg`SELECT key FROM sandbox_idempotency_keys WHERE org_id = ${org} AND actor_key = ${actor} AND key = ${`keyed-opening-key-${seq}`}`).toHaveLength(1);
    expect(await pg`SELECT id FROM sandboxes WHERE org_id = ${org} AND name = ${b.name} AND deleted_at IS NULL`).toHaveLength(1);
  } finally { forceMiss = false; mutate = async () => {}; }
});
dbTest('auth supplies the validated API-key id for keyed speculation, not any request field', async () => {
  const pref = spyOn(opening, 'prefetchSandboxCreateOpening').mockImplementation(() => {});
  try {
    const r = request({ ...body(), apiKeyId: 'attacker' }); const auth = await authenticate(token, 'user', true, r);
    expect(auth?.orgId).toBe(org); expect(auth?.apiKeyId).toBeDefined();
    expect(pref).toHaveBeenCalledWith(r, org, ['*'], auth!.apiKeyId, {
      orgId: org, apiKeyId: auth!.apiKeyId, userId: auth!.userId,
      role: 'org', orgRole: auth!.orgRole, scopes: ['*'],
    });
    // Secret speculation uses this authenticated principal, never a body actor.
    expect(pref.mock.calls[0]![4]?.apiKeyId).not.toBe('attacker');
  } finally { pref.mockRestore(); }
});
