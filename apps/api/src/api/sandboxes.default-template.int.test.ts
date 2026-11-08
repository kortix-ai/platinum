// A CREATE THAT NAMES NO TEMPLATE MUST BOOT SOMETHING.
//
// The documented default is `pt-base`, but it is a catalogue row an operator
// has to register, and an environment without one answered every bare create
// (and every `template: "pt-base"`) with 404. The default now falls back to the
// default image through the inline-image cache; a registered default still
// wins. Real router, real Postgres: the inline template is pre-seeded as ready,
// so the fallback resolves through the cache without a build host.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { hashImageSpec } from './templates';
import { inlineTemplateName } from '../inlineTemplateName';
import { PT_REGION, PT_HOME_REGION } from '../cpRegion';
import { publicRegionForDatacenter } from '../regions';
import { defaultImageSpec } from '../defaultTemplate';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', ORG_REG = '', HOST = '', INLINE = '', REGISTERED = '';
let actorOrg = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: actorOrg, apiKeyId: null, userId: 'u_default_tpl', scopes: undefined });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

const create = (body: Record<string, unknown>) => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ cpu: 1, ram_mb: 512, disk_gb: 2, ...body }),
});
const templateOf = async (id: string) =>
  (await pg!`SELECT template_id FROM sandboxes WHERE id = ${id}`)[0]?.template_id as string | undefined;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  ORG_REG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = 32768, disk_total_gb = 500,
                           metadata = ${pg.json({ volChunkV: 3, cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
  const name = inlineTemplateName(hashImageSpec(defaultImageSpec()), publicRegionForDatacenter(PT_REGION), PT_HOME_REGION);
  INLINE = await makeTemplate(pg, { state: 'ready', hostId: null });
  REGISTERED = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET org_id = ${ORG}, name = ${name},
                               manifest_s3_key = ${`templates/${INLINE}/manifest.json`} WHERE id = ${INLINE}`;
  await pg`UPDATE templates SET org_id = ${ORG_REG}, name = 'pt-base',
                               manifest_s3_key = ${`templates/${REGISTERED}/manifest.json`} WHERE id = ${REGISTERED}`;
});
afterAll(async () => {
  if (!pg) return;
  for (const org of [ORG, ORG_REG]) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`.catch(() => {});
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`.catch(() => {});
  }
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id IN (${INLINE}, ${REGISTERED})`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  for (const org of [ORG, ORG_REG]) await cleanupOrg(pg, org).catch(() => {});
  await pg.end();
});

dbTest('no template and no pt-base anywhere: the create boots the default image instead of 404ing', async () => {
  actorOrg = ORG;
  const res = await create({});
  expect(res.status, await res.clone().text()).toBe(201);
  expect(await templateOf((await res.json() as any).id)).toBe(INLINE);
});

dbTest('the documented `template: "pt-base"` resolves to the same default', async () => {
  actorOrg = ORG;
  const res = await create({ template: 'pt-base' });
  expect(res.status, await res.clone().text()).toBe(201);
  expect(await templateOf((await res.json() as any).id)).toBe(INLINE);
});

dbTest('a registered pt-base still wins over the image fallback', async () => {
  actorOrg = ORG_REG;
  const res = await create({});
  expect(res.status, await res.clone().text()).toBe(201);
  expect(await templateOf((await res.json() as any).id)).toBe(REGISTERED);
});

dbTest('a named template that does not exist is still a 404', async () => {
  actorOrg = ORG;
  const res = await create({ template: 'no-such-template-xyz' });
  expect(res.status).toBe(404);
});
