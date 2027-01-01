// ONE ORG'S OWN DEFAULT TEMPLATE (org setting defaultTemplate, config.ts
// orgDefaultTemplate, defaultTemplate.ts resolveOrgDefaultTemplate).
//
// A create that names no template (or the `pt-base` alias) boots the
// environment's default. An org given defaultTemplate through the admin PATCH
// boots the template of that name instead: its own row first, then a global
// one, never another org's. Every other org keeps the default, and a name that
// matches nothing usable falls back to the default rather than failing.
// Real router, real Postgres, the real admin PATCH.
import { expect, beforeAll, afterAll, afterEach, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from '../test/factories';
import { patchOrgOverride } from '../config';
import { __resetOrgDefaultTemplateWarnings } from '../defaultTemplate';
import { flushAudit } from '../audit';
import { sandboxesRoute } from './sandboxes';
import { adminRoute } from './admin';

let pg: ReturnType<typeof postgres> | null = null;
let A = '', B = '', C = '', HOST = '';
// The environment default each of A and B resolves without the setting (their
// own pt-base rows: a global pt-base would change every other file's default).
let BASE_A = '', BASE_B = '';
let GLOBAL = '', OWN_A = '', PRIVATE_C = '';
const GLOBAL_NAME = `node-default-${process.pid}`;
const OWN_A_NAME = `own-default-${process.pid}`;
const PRIVATE_C_NAME = `private-c-${process.pid}`;

let actor: { orgId: string; scopes?: string[] } = { orgId: '' };
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: actor.orgId, apiKeyId: null, userId: 'u_org_default_tpl', scopes: actor.scopes });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

const admin = new Hono<{ Variables: { auth: any } }>();
admin.use('*', async (c, next) => {
  c.set('auth', { role: 'admin', orgId: 'org_admin', userId: 'usr_org_default_tpl', apiKeyId: 'key_org_default_tpl' });
  await next();
});
admin.route('/internal/admin', adminRoute);

/** PATCH /internal/admin/org-overrides/:org, the one way the setting is written. */
const patch = (org: string, body: Record<string, unknown>) => admin.request(`/internal/admin/org-overrides/${org}`, {
  method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const setDefault = async (org: string, name: string) => {
  const res = await patch(org, { set: { defaultTemplate: name } });
  expect(res.status, await res.clone().text()).toBe(200);
};

const create = (org: string, body: Record<string, unknown> = {}, scopes?: string[]) => {
  actor = { orgId: org, scopes };
  return app.request('/v1/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cpu: 1, ram_mb: 512, disk_gb: 2, ...body }),
  });
};
/** The template id a create booted (201), read from its row. */
const booted = async (org: string, body: Record<string, unknown> = {}) => {
  const res = await create(org, body);
  expect(res.status, await res.clone().text()).toBe(201);
  const id = (await res.json() as any).id;
  return (await pg!`SELECT template_id FROM sandboxes WHERE id = ${id}`)[0]?.template_id as string | undefined;
};

async function template(org: string | null, name: string): Promise<string> {
  const id = await makeTemplate(pg!, { state: 'ready', hostId: null });
  await pg!`UPDATE templates SET org_id = ${org}, name = ${name}, manifest_s3_key = ${`templates/${id}/manifest.json`} WHERE id = ${id}`;
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  A = await makeOrg(pg);
  B = await makeOrg(pg);
  C = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = 32768, disk_total_gb = 500,
                           metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
  BASE_A = await template(A, 'pt-base');
  BASE_B = await template(B, 'pt-base');
  GLOBAL = await template(null, GLOBAL_NAME);
  OWN_A = await template(A, OWN_A_NAME);
  PRIVATE_C = await template(C, PRIVATE_C_NAME);
});
/** This file's sandboxes, so no test meets the org's in-flight cap. */
async function clearSandboxes() {
  for (const org of [A, B, C]) {
    await pg!`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`.catch(() => {});
    await pg!`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`.catch(() => {});
    await pg!`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${org}`.catch(() => {});
    await pg!`DELETE FROM sandboxes WHERE org_id = ${org}`.catch(() => {});
  }
}
afterEach(async () => {
  __resetOrgDefaultTemplateWarnings();
  if (pg) await clearSandboxes();
});
afterAll(async () => {
  if (!pg) return;
  await flushAudit().catch(() => {});
  await patchOrgOverride(A, { unset: ['defaultTemplate'] }, 'org-default-template-test').catch(() => {});
  await clearSandboxes();
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id IN (${BASE_A}, ${BASE_B}, ${GLOBAL}, ${OWN_A}, ${PRIVATE_C})`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  for (const org of [A, B, C]) await cleanupOrg(pg, org).catch(() => {});
  await pg.end();
});

dbTest('without the setting an org gets the environment default', async () => {
  await patchOrgOverride(A, { unset: ['defaultTemplate'] }, 'org-default-template-test');
  expect(await booted(A)).toBe(BASE_A);
  expect(await booted(B)).toBe(BASE_B);
});

dbTest('an org with defaultTemplate naming a global template boots it; another org keeps its default', async () => {
  await setDefault(A, GLOBAL_NAME);
  expect(await booted(A)).toBe(GLOBAL);
  // The documented alias means "the default", so it follows the setting too.
  expect(await booted(A, { template: 'pt-base' })).toBe(GLOBAL);
  // A template the caller names is untouched by it.
  expect(await booted(A, { template: OWN_A_NAME })).toBe(OWN_A);
  expect(await booted(B)).toBe(BASE_B);
});

dbTest('the org\'s own template of that name is found too', async () => {
  await setDefault(A, OWN_A_NAME);
  expect(await booted(A)).toBe(OWN_A);
});

dbTest('a name that matches no template falls back to the environment default, and says so once', async () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await setDefault(A, 'no-such-template-xyz');
    expect(await booted(A)).toBe(BASE_A);
    expect(await booted(A)).toBe(BASE_A);
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[default-template]'));
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain(A);
    expect(lines[0]).toContain('no-such-template-xyz');
  } finally { warn.mockRestore(); }
});

dbTest('a name of ANOTHER org\'s private template is never used: the default boots instead', async () => {
  await setDefault(A, PRIVATE_C_NAME);
  const id = await booted(A);
  expect(id).not.toBe(PRIVATE_C);
  expect(id).toBe(BASE_A);
});

dbTest('a sandbox-scoped key still may not boot an org template through the setting; a global one it may', async () => {
  await setDefault(A, GLOBAL_NAME);
  const parent = (await (await create(A)).json() as any).id as string;
  const scopes = [`sandbox:${parent}`];
  const ok = await create(A, {}, scopes);
  expect(ok.status, await ok.clone().text()).toBe(201);
  expect((await pg!`SELECT template_id FROM sandboxes WHERE id = ${(await ok.json() as any).id}`)[0]?.template_id).toBe(GLOBAL);
  await setDefault(A, OWN_A_NAME);
  const refused = await create(A, {}, scopes);
  expect(refused.status, await refused.clone().text()).toBe(403);
  expect((await refused.json() as any).code).toBe('template_out_of_scope');
});

dbTest('the admin PATCH refuses a value that is not a template name, and stores nothing', async () => {
  await setDefault(A, GLOBAL_NAME);
  for (const bad of ['', ' ', 'has space', 'x'.repeat(129), 42, true, null, ['a']]) {
    const res = await patch(A, { set: { defaultTemplate: bad } });
    expect([JSON.stringify(bad), res.status]).toEqual([JSON.stringify(bad), 400]);
    expect((await res.json() as any).error).toContain('defaultTemplate');
  }
  expect(await booted(A)).toBe(GLOBAL);
  // Unset: the org is back on the environment default.
  const res = await patch(A, { unset: ['defaultTemplate'] });
  expect(res.status).toBe(200);
  expect(await booted(A)).toBe(BASE_A);
});
