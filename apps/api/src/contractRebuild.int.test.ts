// A rebuild the platform causes is not the org's to pay for or to make room for
// (contractRebuild.ts): the real create route, admission, build meter and
// template delete over a real Postgres, on a ready build host that runs nothing.
// Run: DATABASE_URL=... bun test src/contractRebuild.int.test.ts
import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeCreditAccount, makeHost, makeOrg } from './test/factories';
import { meterTemplateBuild } from './buildMetering';
import { K, loadConfig, resetConfig, setConfig } from './config';
import { PT_HOME_REGION, PT_REGION } from './cpRegion';
import { COUNTS_IN_TEMPLATE_LIMIT, OLD_COPY_KEEP_DAYS, __forgetRefusedRebuildsForTests, __sweepIsDueForTests, sweepRebuiltTemplates } from './contractRebuild';
import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { defaultImageSpec } from './defaultTemplate';
import { GUEST_CONTRACT, contractedSpecHash } from './guestContract';
import { inlineTemplateName } from './inlineTemplateName';
import { publicRegionForDatacenter } from './regions';
import { sandboxesRoute } from './api/sandboxes';
import { hashImageSpec } from './api/templates';

const ACTOR = 'contractRebuild.int';
const KEYS = [K.INLINE_GUEST_CONTRACT, K.ORG_OVERRIDES, K.BILLING_WRITE_MODE, K.BILLING_ENFORCED, K.BUILD_MINUTE_PRICE];
let pg: ReturnType<typeof postgres>;
let ORG = '', HOST = '', OLD = '';
let role: 'org' | 'admin' = 'org';
const region = publicRegionForDatacenter(PT_REGION);
const nameAt = (hash: string, contract: number) => inlineTemplateName(contractedSpecHash(hash, contract), region, PT_HOME_REGION);
const HASH = hashImageSpec(defaultImageSpec());
const NEW_NAME = nameAt(HASH, GUEST_CONTRACT);

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role, orgId: ORG, apiKeyId: null, userId: 'u_rebuild', scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

/** A create of a sandbox from the default image, or from `image`. Answers its template. */
async function create(image?: object): Promise<{ status: number; template?: string }> {
  const r = await app.request('/v1/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cpu: 1, ram_mb: 512, disk_gb: 2, ...(image ? { image } : {}) }) });
  const b = await r.json() as any;
  return { status: r.status, template: (await pg`SELECT template_id FROM sandboxes WHERE id = ${b?.id ?? ''}`)[0]?.template_id };
}
const rows = (name = NEW_NAME) => pg`SELECT id, state, build_spec FROM templates WHERE org_id = ${ORG} AND name = ${name} ORDER BY created_at`;
const used = async () => Number((await db.execute(sql`SELECT count(*)::int AS n FROM templates WHERE org_id = ${ORG} AND ${COUNTS_IN_TEMPLATE_LIMIT}`) as any[])[0].n);
async function until<T>(look: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
  let v = await look();
  for (const by = Date.now() + 4000; !ok(v) && Date.now() < by;) { await Bun.sleep(40); v = await look(); }
  return v;
}
const settle = () => Bun.sleep(400); // the background build's own statements
async function template(name: string, spec: object): Promise<string> {
  const id = `tpl_rebuild_${Math.random().toString(36).slice(2, 12)}`;
  await pg`INSERT INTO templates (id, org_id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state, image, manifest_s3_key, build_spec)
           VALUES (${id}, ${ORG}, ${name}, '1.0.0', '/k', ${`/var/platinum/data/templates/${id}/rootfs.ext4`}, 1, 512, 2, 'ready', 'python:3.12-slim', ${`templates/${id}/manifest.json`}, ${pg.json(spec as any)})`;
  return id;
}
/** What the meter took for a minute and a half of building this template. */
async function billed(templateId: string): Promise<number> {
  const commandId = `cmd_rebuild_${Math.random().toString(36).slice(2, 12)}`;
  const finishedAt = new Date();
  await meterTemplateBuild({ commandId, op: 'template.build_from_spec', templateId, orgId: ORG, userId: null, pickedAt: new Date(finishedAt.getTime() - 90_000), finishedAt, outcome: 'ready' });
  return Number((await pg`SELECT COALESCE(sum(quantity), 0)::int AS n FROM billing_events WHERE org_id = ${ORG} AND id = ${'bill_template-build:' + commandId}`)[0]!.n);
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  ORG = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, 100_000_000);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 400, ram_total_mb = 327680, disk_total_gb = 5000, metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })} WHERE id = ${HOST}`;
  await setConfig(K.INLINE_GUEST_CONTRACT, true, ACTOR);
  await setConfig(K.BILLING_WRITE_MODE, 'dual', ACTOR);
  await setConfig(K.BILLING_ENFORCED, true, ACTOR);
  await setConfig(K.BUILD_MINUTE_PRICE, 60, ACTOR);
  // Room for one template, which the old copy takes.
  await setConfig(K.ORG_OVERRIDES, { [ORG]: { tier: 'enterprise', templates: 1, inflight: 100 } }, ACTOR);
  await loadConfig();
});
beforeEach(async () => {
  if (!DB_READY) return;
  role = 'org';
  __forgetRefusedRebuildsForTests();
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM templates WHERE org_id = ${ORG}`;
  OLD = await template(nameAt(HASH, GUEST_CONTRACT - 1), defaultImageSpec());
});
afterAll(async () => {
  if (!DB_READY) return;
  for (const k of KEYS) await resetConfig(k, ACTOR).catch(() => {});
  for (const t of ['host_commands', 'host_events']) await pg`DELETE FROM ${pg(t)} WHERE host_id = ${HOST}`.catch(() => {});
  for (const t of ['billing_events', 'billing_usage_period_user', 'billing_usage_period_org', 'sandboxes', 'templates']) await pg`DELETE FROM ${pg(t)} WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
}, 60_000);

dbTest('an org at its template limit gets its rebuild: one for two creates at once, uncounted and not billed', async () => {
  expect(await used()).toBe(1);
  const made = await Promise.all([create(), create()]);
  expect(made).toEqual([{ status: 201, template: OLD }, { status: 201, template: OLD }]);
  const [neu, ...more] = await until(rows, (r) => r.length > 0);
  await settle();
  expect([neu!.state, neu!.build_spec.rebuild_of, more, (await rows()).length]).toEqual(['building', OLD, [], 1]);
  expect((await pg`SELECT 1 FROM host_commands WHERE op = 'template.build_from_spec' AND payload->>'templateId' = ${neu!.id}`).length).toBe(1);
  expect(await used()).toBe(1);
  expect(await billed(neu!.id)).toBe(0);
  // Ready: creates move onto it, and it is still one place of the limit, with the old copy and without it.
  await pg`UPDATE templates SET state = 'ready', manifest_s3_key = 'm' WHERE id = ${neu!.id}`;
  expect((await create()).template).toBe(neu!.id);
  expect(await used()).toBe(1);
  await pg`UPDATE templates SET state = 'deprecated', name = name || '__x' WHERE id = ${OLD}`;
  expect(await used()).toBe(1);
});

dbTest('a first build is billed and counted, and so is a second rebuild billed', async () => {
  // Another image, never built: at the limit, refused.
  expect((await create({ base_image: 'node:22-slim' })).status).not.toBe(201);
  await pg`DELETE FROM templates WHERE id = ${OLD}`;
  void create({ base_image: 'node:22-slim' }).catch(() => {});
  const first = nameAt(hashImageSpec({ base_image: 'node:22-slim' }), GUEST_CONTRACT);
  const [t] = await until(() => rows(first), (r) => r.length > 0);
  expect([t!.build_spec.rebuild_of, t!.build_spec.on_us]).toEqual([undefined, undefined]);
  expect(await used()).toBe(1);
  expect(await billed(t!.id)).toBe(90);

  await pg`DELETE FROM templates WHERE org_id = ${ORG}`;
  OLD = await template(nameAt(HASH, GUEST_CONTRACT - 1), defaultImageSpec());
  await create();
  const [neu] = await until(rows, (r) => r.length > 0);
  expect(await billed(neu!.id)).toBe(0);
  await pg`DELETE FROM templates WHERE id = ${neu!.id}`; // as DELETE /v1/templates/:id and the purge after it leave it
  await create();
  const [again] = await until(rows, (r) => r.length > 0 && r[0]!.id !== neu!.id);
  expect(again!.build_spec.rebuild_of).toBe(OLD);
  expect(await used()).toBe(1);
  expect(await billed(again!.id)).toBe(90);
});

dbTest('nothing a caller sends makes a build free: a template named like an old copy, built from something else, is not one', async () => {
  await pg`UPDATE templates SET build_spec = ${pg.json({ base_image: 'node:22-slim' })} WHERE id = ${OLD}`;
  await setConfig(K.ORG_OVERRIDES, { [ORG]: { tier: 'enterprise', templates: 5, inflight: 100 } }, ACTOR);
  try {
    expect((await create()).template).toBe(OLD);
    const [neu] = await until(rows, (r) => r.length > 0);
    expect([neu!.build_spec.rebuild_of, neu!.build_spec.on_us]).toEqual([undefined, undefined]);
    expect(await used()).toBe(2);
    expect(await billed(neu!.id)).toBe(90);
  } finally { await setConfig(K.ORG_OVERRIDES, { [ORG]: { tier: 'enterprise', templates: 1, inflight: 100 } }, ACTOR); }
});

dbTest('a rebuild refused before it began waits, and is not asked for at every create', async () => {
  await pg`UPDATE hosts SET metadata = metadata || '{"cordoned": "true"}'::jsonb WHERE id = ${HOST}`; // no build host
  const spec = defaultImageSpec();
  const { resolveImageSpecToTemplate } = await import('./api/templates');
  const auth = { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_rebuild' } as any;
  const ask = () => resolveImageSpecToTemplate(spec as any, auth).then((r) => r.templateId);
  try {
    expect(await ask()).toBe(OLD);
    await settle();
    expect(await rows()).toHaveLength(0);
  } finally { await pg`UPDATE hosts SET metadata = metadata - 'cordoned' WHERE id = ${HOST}`; }
  // The host is back; the rebuild still waits out its time.
  expect(await ask()).toBe(OLD);
  await settle();
  expect(await rows()).toHaveLength(0);
  __forgetRefusedRebuildsForTests(); // 15 minutes later
  expect(await ask()).toBe(OLD);
  expect(await until(rows, (r) => r.length === 1)).toHaveLength(1);
});

dbTest('the old copy is deleted a week after its last use, once nothing runs from it and its rebuild is ready', async () => {
  const sbx = await create();
  expect(sbx.template).toBe(OLD);
  const [neu] = await until(rows, (r) => r.length > 0);
  const stateOf = async (id: string) => (await pg`SELECT state FROM templates WHERE id = ${id}`)[0]!.state;
  const sweep = () => { __sweepIsDueForTests(); return sweepRebuiltTemplates(); };
  const aged = (days: number) => pg`UPDATE templates SET last_used_at = now() - make_interval(days => ${days}) WHERE id = ${OLD}`;
  await aged(OLD_COPY_KEEP_DAYS + 1);
  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE org_id = ${ORG}`;
  expect(await sweep()).toEqual([]); // its rebuild is not ready
  await pg`UPDATE templates SET state = 'ready', manifest_s3_key = 'm' WHERE id = ${neu!.id}`;
  await pg`UPDATE sandboxes SET deleted_at = NULL, state = 'stopped' WHERE org_id = ${ORG}`;
  expect(await sweep()).toEqual([]); // a sandbox still needs it
  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE org_id = ${ORG}`;
  await aged(OLD_COPY_KEEP_DAYS - 1);
  expect(await sweep()).toEqual([]); // used within the week
  await aged(OLD_COPY_KEEP_DAYS + 1);
  const child = await template('warm-child', { derived_from: OLD });
  expect(await sweep()).toEqual([]); // its delete would take the child along
  await pg`DELETE FROM templates WHERE id = ${child}`;
  expect(await sweep()).toEqual([OLD]);
  expect([await stateOf(OLD), await stateOf(neu!.id)]).toEqual(['deprecated', 'ready']);
  expect(await sweepRebuiltTemplates()).toBeNull(); // not due again within the hour
  expect(await used()).toBe(1);
});
