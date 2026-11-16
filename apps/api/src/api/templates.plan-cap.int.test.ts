// A template's default sizes stay inside its org's plan wherever they are set.
//
// A stateful template's defaults are the size of the builder VM the seed baker
// boots on every eligible host, off the owner's bill (seedBaker.ts). /derive
// refused sizes past the plan; PATCH and the build routes did not. So a tenant
// on a 2 vCPU plan derived a seed from a global parent at the plan's size, then
// PATCHed it to {default_cpu:16, default_ram_mb:32768}, and every warm bake
// booted a 16 vCPU, 32 GiB builder running its capture command for up to
// 30 minutes. from-image/from-spec/from-build/from-git took 16/32 the same way.
//
// Run:
//   DATABASE_URL=... bun test src/api/templates.plan-cap.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import type { AuthCtx } from '../auth';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeHost, makeTemplate, makeCreditAccount, cleanupOrg } from '../test/factories';
import { K, cfgJson, loadConfig, setConfig } from '../config';
import { mintBuildContextKey } from '../buildContextKey';
import { templatesRoute } from './templates';

const ACTOR = 'templates.plan-cap.int';
const PLAN = { maxCpu: 2, maxRamMb: 2048, maxDiskGb: 10 };
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '';
let prevOverrides: unknown;
let currentAuth: AuthCtx;

const app = new Hono<{ Variables: { auth: AuthCtx } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', templatesRoute);

const asOrg = () => { currentAuth = { role: 'org', orgId: ORG, apiKeyId: `key_${ORG}`, userId: 'usr_plan_cap' } as AuthCtx; };
const asAdmin = () => { currentAuth = { role: 'admin', orgId: ORG, apiKeyId: 'key_admin', userId: 'usr_admin' } as AuthCtx; };

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, 100_000_000);         // the credit gate is not what refuses here
  HOST = await makeHost(pg, { state: 'ready' });
  prevOverrides = cfgJson<unknown>(K.ORG_OVERRIDES);
  const base = (prevOverrides && typeof prevOverrides === 'object') ? prevOverrides as Record<string, unknown> : {};
  await setConfig(K.ORG_OVERRIDES, { ...base, [ORG]: PLAN }, ACTOR);
  await loadConfig();
});

afterAll(async () => {
  if (!pg) return;
  await setConfig(K.ORG_OVERRIDES, prevOverrides ?? {}, ACTOR);
  await loadConfig();
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM templates WHERE org_id = ${ORG}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
}, 60_000);

const call = async (method: string, path: string, body: unknown) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
};

/** A ready template of ORG with the given defaults, as derive or a build leaves it. */
async function ownTemplate(cpu = 1, ramMb = 512): Promise<string> {
  const id = await makeTemplate(pg!, { state: 'ready' });
  await pg!`UPDATE templates SET org_id = ${ORG}, capture = 'stateful', default_cpu = ${cpu}, default_ram_mb = ${ramMb} WHERE id = ${id}`;
  return id;
}
const defaults = async (id: string) => {
  const [t] = await pg!`SELECT default_cpu, default_ram_mb, default_disk_gb FROM templates WHERE id = ${id}`;
  return [t.default_cpu, t.default_ram_mb, t.default_disk_gb];
};

dbTest('THE ATTACK: PATCH cannot raise a template past the plan', async () => {
  asOrg();
  const id = await ownTemplate();
  for (const [field, value, cap] of [['default_cpu', 16, PLAN.maxCpu], ['default_ram_mb', 32768, PLAN.maxRamMb],
    ['default_disk_gb', 100, PLAN.maxDiskGb]] as const) {
    const r = await call('PATCH', `/${id}`, { [field]: value });
    expect(r.status, field).toBe(400);
    expect(r.body).toMatchObject({ code: 'spec_over_tier_cap', field, requested: value, cap });
  }
  expect(await defaults(id)).toEqual([1, 512, 2]);       // nothing written
});

dbTest('PATCH inside the plan, or of other fields on an older bigger template, still works', async () => {
  asOrg();
  const id = await ownTemplate();
  const r = await call('PATCH', `/${id}`, { default_cpu: PLAN.maxCpu, default_ram_mb: PLAN.maxRamMb });
  expect(r.status).toBe(200);
  expect(await defaults(id)).toEqual([PLAN.maxCpu, PLAN.maxRamMb, 2]);
  // A template sized before the check is not frozen: only the sizes a PATCH sets are judged.
  const old = await ownTemplate(16, 32768);
  expect((await call('PATCH', `/${old}`, { version: '1.0.1' })).status).toBe(200);
});

dbTest('an admin is not held, as on /derive', async () => {
  asAdmin();
  const id = await ownTemplate();
  expect((await call('PATCH', `/${id}`, { default_cpu: 16, default_ram_mb: 32768 })).status).toBe(200);
  expect(await defaults(id)).toEqual([16, 32768, 2]);
});

dbTest('every build route refuses sizes past the plan before a host is picked or a row written', async () => {
  asOrg();
  const big = { default_cpu: 16, default_ram_mb: 32768 };
  const routes: Array<[string, Record<string, unknown>]> = [
    ['/from-image', { name: 'plancap-image', image: 'alpine:3.20', ...big }],
    ['/from-spec', { name: 'plancap-spec', base_image: 'alpine:3.20', ...big }],
    ['/from-build', { name: 'plancap-build', context_s3_key: mintBuildContextKey(ORG), ...big }],
    ['/from-git', { name: 'plancap-git', repo: 'https://example.com/x.git', ...big }],
  ];
  for (const [path, body] of routes) {
    const r = await call('POST', path, body);
    expect(r.status, path).toBe(400);
    expect(r.body, path).toMatchObject({ code: 'spec_over_tier_cap', field: 'default_cpu', requested: 16, cap: PLAN.maxCpu });
  }
  const [{ n }] = await pg!`SELECT count(*)::int AS n FROM templates WHERE org_id = ${ORG} AND name LIKE 'plancap-%'`;
  expect(Number(n)).toBe(0);
});

dbTest('a build inside the plan is admitted as before', async () => {
  asOrg();
  const r = await call('POST', '/from-image', { name: 'plancap-ok', image: 'alpine:3.20',
    default_cpu: PLAN.maxCpu, default_ram_mb: PLAN.maxRamMb, default_disk_gb: PLAN.maxDiskGb });
  expect(r.status).toBe(202);
  expect(r.body.state).toBe('building');
});
