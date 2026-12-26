// The published GPU template at the routes, against real Postgres: who is listed it, what `cuda-pytorch`
// means, and what a create with GPUs that names no template boots.
import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeTemplate } from './test/factories';
import { __setConfigValueForTest, K } from './config';
import { flushAudit } from './audit';
import { defaultImageHash } from './defaultTemplate';
import { GPU_TEMPLATE, GPU_TEMPLATE_VERSION } from './gpuTemplate';
import { __resetBucketsForTest } from './rateLimit';
import { sandboxesRoute } from './api/sandboxes';
import { templatesRoute } from './api/templates';

let pg: ReturnType<typeof postgres>;
let HOST = '';
const orgs: string[] = [], tpls: string[] = [];
const overrides: Record<string, unknown> = {};
const OLDER = 'cuda-pytorch-0.0.1-00000001', NEWER = 'cuda-pytorch-9.9.9-00000002';

const app = (auth: Record<string, unknown>) => {
  const a = new Hono<{ Variables: { auth: any } }>();
  a.use('*', async (c, next) => { c.set('auth', { apiKeyId: null, userId: 'u_gpu_tpl', ...auth }); await next(); });
  a.route('/v1/templates', templatesRoute);
  a.route('/v1/sandboxes', sandboxesRoute);
  return a;
};
/** An org, new for each test: template lookups are cached per org for 5 s. */
async function org(gpu: boolean, tier = 't3', extra: Record<string, unknown> = {}) {
  const id = await makeOrg(pg);
  orgs.push(id);
  if (gpu) await pg`UPDATE bauth_organization SET metadata = ${pg.json({ gpuEnabled: true })} WHERE id = ${id}`;
  overrides[id] = { tier, ...extra };
  __setConfigValueForTest(K.ORG_OVERRIDES, { ...overrides });
  return id;
}
async function template(name: string, owner: string | null, state = 'ready', ageS = 0) {
  const id = await makeTemplate(pg, { state, hostId: null });
  tpls.push(id);
  await pg`UPDATE templates SET name = ${name}, org_id = ${owner}, created_at = now() - make_interval(secs => ${ageS}),
             manifest_s3_key = ${`templates/${id}/manifest.json`} WHERE id = ${id}`;
  return id;
}
const names = async (auth: Record<string, unknown>, query = '') => {
  const r = await app(auth).request(`/v1/templates${query}`);
  expect(r.status).toBe(200);
  return ((await r.json()) as any[]).map((t) => t.name as string).filter((n) => /cuda/i.test(n));
};
/** The template a create booted, or its refusal's code. */
const boots = async (orgId: string, body: Record<string, unknown>) => {
  const r = await answer(orgId, body);
  return (r.booted ?? r.code) as string;
};
async function answer(orgId: string, body: Record<string, unknown>) {
  __resetBucketsForTest();
  await pg`UPDATE hosts SET last_heartbeat = now(), gpu_allocated = 0 WHERE id = ${HOST}`;
  const r = await app({ role: 'org', orgId }).request('/v1/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const b = await r.json() as any;
  if (r.status !== 201) return { ...b, status: r.status };
  return { status: 201, booted: (await pg`SELECT template_id FROM sandboxes WHERE id = ${b.id}`)[0]!.template_id as string };
}
const removeTemplates = async () => {
  if (!tpls.length) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id IN ${pg(orgs)})`;
  await pg`DELETE FROM sandboxes WHERE org_id IN ${pg(orgs)}`;
  await pg`DELETE FROM templates WHERE id IN ${pg(tpls.splice(0))}`;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 512, ram_total_mb = 2097152, disk_total_gb = 8000, gpu_total = 1,
             metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true', gpus: [{ bdf: '0000:01:00.0', model: '10de:2330', state: 'free' }] })}
           WHERE id = ${HOST}`;
});
beforeEach(async () => { if (DB_READY) await removeTemplates(); });
afterAll(async () => {
  if (!pg) return;
  await flushAudit();
  await removeTemplates();
  for (const t of ['billing_usage_segments', 'billing_events']) await pg`DELETE FROM ${pg(t)} WHERE org_id IN ${pg(orgs)}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  for (const o of orgs) await cleanupOrg(pg, o).catch(() => {});
  await pg.end();
});

dbTest('a global GPU template is listed to an org with GPU access only; every other template stays listed', async () => {
  const on = await org(true), off = await org(false);
  await template(GPU_TEMPLATE_VERSION, null);
  await template('cuda', null);
  await template('barracuda', null);
  await template('cuda-tools', null);
  await template('cuda', off);
  await template('cuda-mine', off);
  // A name is one name in any case, and a global trial is a GPU template too.
  await template('CUDA-PyTorch', null);
  await template(`own-${GPU_TEMPLATE_VERSION}`, null);
  expect((await names({ role: 'org', orgId: on })).sort()).toEqual(['CUDA-PyTorch', 'barracuda', 'cuda', GPU_TEMPLATE_VERSION, 'cuda-tools', `own-${GPU_TEMPLATE_VERSION}`]);
  // Its own templates are never hidden, whatever they are called.
  expect((await names({ role: 'org', orgId: off })).sort()).toEqual(['barracuda', 'cuda', 'cuda-mine', 'cuda-tools']);
  expect(await names({ role: 'org', orgId: off }, `?name=${GPU_TEMPLATE_VERSION}`)).toEqual([]);
  // The count of a page is the count of what is listed.
  const page = await (await app({ role: 'org', orgId: off }).request(`/v1/templates?paginated=true&name=${GPU_TEMPLATE_VERSION}`)).json() as any;
  expect([page.total, page.rows]).toEqual([0, []]);
  // How the publisher looks for it: the admin token, whose own org has no GPU access.
  expect(await names({ role: 'admin', orgId: off }, `?name=${GPU_TEMPLATE_VERSION}&org_id=*`)).toEqual([GPU_TEMPLATE_VERSION]);
});

dbTest('`cuda-pytorch` is this release\'s version, and the newest ready one until that is published', async () => {
  const gpu = { template: GPU_TEMPLATE, gpus: 1 };
  await template(OLDER, null, 'ready', 300);
  const newer = await template(NEWER, null, 'ready', 100);
  expect(await boots(await org(true), gpu)).toBe(newer);
  const pinned = await template(GPU_TEMPLATE_VERSION, null, 'building', 200);
  expect(await boots(await org(true), gpu)).toBe(newer);
  await pg`UPDATE templates SET state = 'ready' WHERE id = ${pinned}`;
  expect(await boots(await org(true), gpu)).toBe(pinned);
  // An org's own template of that very name is what the name means to it; another org's never is.
  const o = await org(true);
  const own = await template(GPU_TEMPLATE, o);
  expect(await boots(o, gpu)).toBe(own);
  expect(await boots(await org(true), gpu)).toBe(pinned);
});

dbTest('a create with GPUs and no template boots it; one without GPUs, or that names a template, does not', async () => {
  const a = await org(true), base = await template('pt-base', a);
  const pinned = await template(GPU_TEMPLATE_VERSION, null);
  expect(await boots(a, { gpus: 1 })).toBe(pinned);
  expect(await boots(a, { gpus: 1, template: '' })).toBe(pinned);
  expect(await boots(a, { gpus: 1, template: 'pt-base' })).toBe(base);
  expect(await boots(a, {})).toBe(base);
  expect(await boots(a, { gpus: 0 })).toBe(base);
});

/** A GPU template at the size it is published with (scripts/gpu-template.ts SPEC). */
const fullSize = (id: string) => pg`UPDATE templates SET default_cpu = 4, default_ram_mb = 16384, default_disk_gb = 40 WHERE id = ${id}`;

dbTest('without a ready GPU template a create with GPUs starts nothing, whatever other default there is', async () => {
  // One org with a pt-base, one whose default would be the built image.
  for (const base of [true, false]) {
    for (const published of [null, 'building', 'failed']) {
      const a = await org(true);
      if (base) await template('pt-base', a);
      if (published) await template(GPU_TEMPLATE_VERSION, null, published);
      expect(await answer(a, { gpus: 1 })).toMatchObject({ status: 409, code: 'gpu_template_unavailable' });
      expect((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${a}`)[0]!.n).toBe(0);
      expect((await pg`SELECT count(*)::int AS n FROM templates WHERE org_id = ${a} AND name LIKE 'inline-%'`)[0]!.n).toBe(0);
      await removeTemplates();
    }
  }
  // Naming one is the caller's choice.
  const a = await org(true), own = await template('pt-base', a);
  expect(await boots(a, { gpus: 1, template: 'pt-base' })).toBe(own);
});

dbTest('a published one that is building or failed does not stand in front of a ready `cuda`', async () => {
  for (const state of ['building', 'failed']) {
    const a = await org(true);
    await template(GPU_TEMPLATE_VERSION, null, state);
    const cuda = await template('cuda', a);
    expect(await boots(a, { gpus: 1 })).toBe(cuda);
    await removeTemplates();
  }
  // Another org's `cuda` is not a default.
  await template('cuda', await org(true));
  expect(await boots(await org(true), { gpus: 1 })).toBe('gpu_template_unavailable');
});

dbTest('an org without GPU access is refused for the access, before a template is looked for, built or measured', async () => {
  const bare = await org(false), a = await org(false, 'free');
  expect(await boots(bare, { gpus: 1 })).toBe('gpu_not_enabled');
  expect((await pg`SELECT count(*)::int AS n FROM templates WHERE org_id = ${bare}`)[0]!.n).toBe(0);
  await template('pt-base', a);
  await fullSize(await template(GPU_TEMPLATE_VERSION, null));
  expect(await boots(a, { gpus: 1, cpu: 1, ram_mb: 512, disk_gb: 2 })).toBe('gpu_not_enabled');
});

dbTest('the org\'s own default is booted with GPUs only when it is a GPU template', async () => {
  const cpu = await org(true, 't3', { defaultTemplate: 'team' }), gpu = await org(true, 't3', { defaultTemplate: 'cuda' });
  const team = await template('team', cpu), cuda = await template('cuda', gpu);
  expect(await boots(cpu, { gpus: 1 })).toBe('gpu_template_unavailable');
  const pinned = await template(GPU_TEMPLATE_VERSION, null);
  expect(await boots(cpu, { gpus: 1 })).toBe(pinned);
  expect(await boots(cpu, {})).toBe(team);
  expect(await boots(gpu, { gpus: 1 })).toBe(cuda);
});

dbTest('a create without GPUs never boots a GPU template by default, whichever setting names one', async () => {
  for (const name of ['cuda', 'CUDA', GPU_TEMPLATE, GPU_TEMPLATE_VERSION, `own-${GPU_TEMPLATE_VERSION}`]) {
    const a = await org(true, 't3', { defaultTemplate: name });
    const gpu = await template(name, a), base = await template('pt-base', a);
    for (const body of [{}, { gpus: 0 }, { template: 'pt-base' }]) expect([name, await boots(a, body)]).toEqual([name, base]);
    // With GPUs it is the default, and naming it is the caller's choice with or without.
    expect([name, await boots(a, { gpus: 1 })]).toEqual([name, gpu]);
    expect([name, await boots(a, { template: name })]).toEqual([name, gpu]);
    await removeTemplates();
  }
});

dbTest('nor does it where the environment\'s default is a GPU template', async () => {
  const before = process.env.PT_DEFAULT_TEMPLATE;
  process.env.PT_DEFAULT_TEMPLATE = 'cuda';
  try {
    const a = await org(true), cuda = await template('cuda', a), base = await template('pt-base', a);
    expect(await boots(a, { template: 'pt-base' })).toBe(base);
    expect(await boots(a, { template: 'cuda' })).toBe(cuda);
    // Naming none, the default image, built before.
    const image = await template(`inline-${defaultImageHash()}`, a);
    expect(await boots(a, {})).toBe(image);
  } finally {
    if (before === undefined) delete process.env.PT_DEFAULT_TEMPLATE; else process.env.PT_DEFAULT_TEMPLATE = before;
  }
});

dbTest('a template the caller names is the one it boots, also where it is the environment\'s default', async () => {
  const before = process.env.PT_DEFAULT_TEMPLATE;
  process.env.PT_DEFAULT_TEMPLATE = 'cuda';
  try {
    for (const orgDefault of [GPU_TEMPLATE_VERSION, 'team']) {
      const a = await org(true, 't3', { defaultTemplate: orgDefault });
      const cuda = await template('cuda', a), own = await template(orgDefault, a);
      for (const body of [{ template: 'cuda' }, { template: ' CUDA ' }, { template: 'cuda', gpus: 1 }]) {
        expect([orgDefault, body, await boots(a, body)]).toEqual([orgDefault, body, cuda]);
      }
      // `pt-base` still means the default, which here is the organization's; a GPU template only with GPUs.
      expect(await boots(a, { template: 'pt-base', gpus: 1 })).toBe(own);
      if (orgDefault === 'team') expect(await boots(a, {})).toBe(own);
      await removeTemplates();
    }
  } finally {
    if (before === undefined) delete process.env.PT_DEFAULT_TEMPLATE; else process.env.PT_DEFAULT_TEMPLATE = before;
  }
});

dbTest('a create with GPUs that gives no size gets the size of the GPU template', async () => {
  const a = await org(true);
  await template('pt-base', a);
  await fullSize(await template(GPU_TEMPLATE_VERSION, null));
  expect((await answer(a, { gpus: 1 })).status).toBe(201);
  const [row] = await pg`SELECT cpu, ram_mb, disk_gb, gpus FROM sandboxes WHERE org_id = ${a}`;
  expect({ ...row }).toEqual({ cpu: 4, ram_mb: 16384, disk_gb: 40, gpus: 1 });
});

dbTest('a plan too small for the GPU template is told so, not to ask for a smaller or a bigger sandbox', async () => {
  const pinned = await template(GPU_TEMPLATE_VERSION, null);
  await fullSize(pinned);
  for (const [tier, field, cap] of [['free', 'cpu', 2], ['t1', 'ram_mb', 4096]] as const) {
    const a = await org(true, tier);
    for (const body of [{ gpus: 1 }, { gpus: 1, template: GPU_TEMPLATE, cpu: 1, ram_mb: 512, disk_gb: 2 }]) {
      const r = await answer(a, body);
      expect(r).toMatchObject({ status: 400, code: 'spec_over_tier_cap', field, cap, template: GPU_TEMPLATE_VERSION });
      expect(r.error).toContain('needs at least 4 vCPU, 16384 MB of RAM and 40 GB of disk');
      expect(r.error).toMatch(/bigger plan, or ask the operator to raise/);
    }
  }
  // The first plan it fits, and a small plan an operator raised.
  expect(await boots(await org(true, 't2'), { gpus: 1 })).toBe(pinned);
  expect(await boots(await org(true, 'free', { maxCpu: 4, maxRamMb: 16384, maxDiskGb: 40 }), { gpus: 1 })).toBe(pinned);
});
