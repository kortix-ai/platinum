// Real route consumes only its request's opening, preserving authoritative claim fences.
import { beforeAll, afterAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import * as opening from '../sandboxStartOpening';
import { sandboxesRoute } from './sandboxes';
import { ENV_BY_REF_KEY } from '../hostCommandEnv';
import * as billing from '../billingGate';
const pg = intPg();
let org = '', host = '', tpl = '';
const ids: string[] = [];
let between: (id: string, req: Request) => Promise<void> = async () => {};
let openingReady = Promise.resolve();
let reused = 0;
let openingClock = performance.now();
let creditOverride: billing.GateBlockReason | null | undefined;
let ageCredit = false;
let creditCalls = 0;
const store = opening.createStartOpeningStore((org, id, cross) => {
  const result = opening.readSandboxStartOpening(org, id, cross);
  openingReady = result.then(() => {}); return result;
}, () => openingClock, undefined, async org => {
  creditCalls++;
  return creditOverride === undefined ? billing.creditGateBlockReason(org) : creditOverride;
});
let consumeSpy: ReturnType<typeof spyOn> | undefined;
let actor: { role: string; orgId: string; apiKeyId: null } | null = null;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', actor ?? { role: 'org', orgId: org, apiKeyId: null, orgRole: 'owner' });
  const id = c.req.path.split('/')[3]!;
  openingClock = performance.now();
  store.prefetch(c.req.raw, actor?.orgId ?? org);
  await openingReady;
  await between(id, c.req.raw);
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const start = (id: string) => app.request(`/v1/sandboxes/${id}/start`, { method: 'POST' });
async function fixture(state = 'stopped') {
  const id = await makeSandbox(pg, { orgId: org, hostId: host, templateId: tpl }, { state }); ids.push(id);
  await pg`UPDATE sandboxes SET cpu = 2, ram_mb = 1024, disk_gb = 4, vsock_cid = ${990000 + ids.length},
    started_at = now() - interval '1 day', stopped_at = now() - interval '1 hour', region = 'test-dc',
    env_vars = ${pg.json({ A: 'old' })}, internal_ip = ${`10.42.18.${ids.length + 10}`} WHERE id = ${id}`;
  return id;
}
const payload = async (id: string) => (await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.start'`)[0]?.payload;
beforeAll(async () => {
  if (!DB_READY) return;
  consumeSpy = spyOn(opening, 'consumeSandboxStartOpening').mockImplementation(async (...args) => {
    const hit = await store.consume(...args); if (hit?.row) reused++;
    return hit && ageCredit ? { ...hit, creditAsked: performance.now() - 3000 } : hit;
  });
  org = await makeOrg(pg); host = await makeHost(pg, { state: 'ready' }); tpl = await makeTemplate(pg);
  await pg`UPDATE hosts SET cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000,
    cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
    family = ${`opening_${process.pid}`}, region = 'test-dc', secret_policy_v = 3,
    proxy_reachable = true, last_heartbeat = now(),
    metadata = ${pg.json({ cpu_used_pct: 1, mem_used_pct: 1, s3Configured: true })} WHERE id = ${host}`;
});
afterAll(async () => {
  consumeSpy?.mockRestore();
  if (!DB_READY) return pg.end();
  for (const id of ids) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${tpl}`; await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg, org); await pg.end();
});
for (const large of [false, true]) dbTest(`env PATCH committed after auth opening refreshes ${large ? 'reference decision' : 'inline value'}`, async () => {
  const beforeReuse = reused;
  const id = await fixture(); const fresh = large ? { A: Array.from({ length: 1000 }, () => crypto.randomUUID()).join('') } : { A: 'rotated' };
  between = async (_id, req) => {
    await pg`UPDATE sandboxes SET env_vars = ${pg.json(fresh)} WHERE id = ${id}`;
  };
  try {
    const r = await start(id); expect(r.status).toBe(200); expect(reused).toBe(beforeReuse + 1);
    const p = await payload(id);
    if (large) { expect(p[ENV_BY_REF_KEY]).toBe(1); expect(p.envVars).toBeUndefined(); }
    else expect(p.envVars).toEqual(fresh);
  } finally { between = async () => {}; }
});
dbTest('stopping opening settles then reloads the new state/env and does not reuse opening twice', async () => {
  const id = await fixture('stopping');
  between = async () => {
    setTimeout(() => { void pg`UPDATE sandboxes SET state = 'stopped', env_vars = ${pg.json({ A: 'settled' })} WHERE id = ${id}`.execute(); }, 30);
  };
  try {
    const r = await start(id); expect(r.status).toBe(200); expect((await payload(id)).envVars).toEqual({ A: 'settled' });
  } finally { between = async () => {}; }
});
dbTest('deleted after opening never enqueues, missing opening remains 404', async () => {
  const id = await fixture(); between = async () => {
    await Bun.sleep(10); await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${id}`;
  };
  try { expect((await start(id)).status).toBe(404); expect(await payload(id)).toBeUndefined(); }
  finally { between = async () => {}; }
  expect((await start(id + '_missing')).status).toBe(404);
});
dbTest('two callers with independent opening reads still publish exactly one start command', async () => {
  const id = await fixture();
  const responses = await Promise.all([start(id), start(id)]);
  const replies = await Promise.all(responses.map(async r => ({ status: r.status, body: await r.json() })));
  expect(replies.some(r => r.status === 200)).toBe(true);
  expect(replies.every(r => [200, 202, 409].includes(r.status))).toBe(true);
  expect((await pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.start'`)[0]!.n).toBe(1);
});
dbTest('a cross-org admin skips the opening and still starts another org\'s box', async () => {
  // Its key's opening is scoped to its own org, so it holds no row for this box.
  const id = await fixture(), admins = await makeOrg(pg);
  actor = { role: 'admin', orgId: admins, apiKeyId: null };
  try { expect((await start(id)).status).toBe(200); }
  finally { actor = null; await cleanupOrg(pg, admins); }
});

dbTest('consumed/mismatched opening falls back to fresh load in route', async () => {
  const id = await fixture();
  between = async (_id, req) => {
    expect(await store.consume(req, org + '_wrong', id)).toBeUndefined();
    await pg`UPDATE sandboxes SET env_vars = ${pg.json({ A: 'fresh-fallback' })} WHERE id = ${id}`;
  };
  try { expect((await start(id)).status).toBe(200); expect((await payload(id)).envVars).toEqual({ A: 'fresh-fallback' }); }
  finally { between = async () => {}; }
});

for (const [reason, status, code] of [
  ['insufficient_credits', 402, 'insufficient_credits'],
  ['org_deleted', 410, 'organization_deleted'],
  ['org_suspended', 403, 'organization_suspended'],
] as const) dbTest(`opening credit ${reason} keeps its existing refusal and never claims`, async () => {
  const id = await fixture(); creditOverride = reason;
  try {
    const r = await start(id); expect(r.status).toBe(status); expect(await r.json()).toMatchObject({ code });
    expect((await pg`SELECT state FROM sandboxes WHERE id = ${id}`)[0]!.state).toBe('stopped');
    expect(await payload(id)).toBeUndefined();
  } finally { creditOverride = undefined; }
});
dbTest('missing row and already-running join still beat a credit refusal', async () => {
  creditOverride = 'insufficient_credits';
  try {
    expect((await start('sbx_opening_missing')).status).toBe(404);
    const id = await fixture('running'); expect((await start(id)).status).toBe(200); expect(await payload(id)).toBeUndefined();
  } finally { creditOverride = undefined; }
});
dbTest('an aged credit answer is queried again at gate rather than imposing its stale refusal', async () => {
  const id = await fixture(); ageCredit = true; creditOverride = 'org_deleted';
  const real = billing.creditGateBlockReason;
  const spy = spyOn(billing, 'creditGateBlockReason').mockImplementation(real);
  try {
    expect((await start(id)).status).toBe(200); expect(spy).toHaveBeenCalledTimes(1);
  } finally { ageCredit = false; creditOverride = undefined; spy.mockRestore(); }
});
dbTest('the reused wave does not issue an extra credit query at route entry', async () => {
  const id = await fixture(); creditOverride = null;
  const before = creditCalls;
  const real = billing.creditGateBlockReason;
  const spy = spyOn(billing, 'creditGateBlockReason').mockImplementation(real);
  try {
    expect((await start(id)).status).toBe(200);
    expect(creditCalls).toBe(before + 1); expect(spy).toHaveBeenCalledTimes(0);
  } finally { creditOverride = undefined; spy.mockRestore(); }
});
