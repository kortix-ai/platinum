// A LIVE BROWSER TEMPLATE IS THE BROWSERS SERVICE'S ALONE.
//
// A live template's image holds a running Chromium and CDP proxy (browsers/liveImage.ts): every
// sandbox restored from it continues their memory, address-space layout and user-space random
// state included. The browsers service creates from it (its browser_id rides on the in-process
// create) and its guest decides what of that may serve; a sandbox a caller made from it by id or by
// name would hand the caller a copy of that state to read. Found by the review of #4060.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ZodError } from 'zod';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { templatesRoute } from './templates';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', LIVE = '', REGULAR = '', OWN = '';
const run = `${process.pid.toString(36)}${Date.now().toString(36)}`;
const LIVE_NAME = `live-browser-us-en-bare-zztest${run}`.slice(0, 120);

const appAs = (role: 'org' | 'admin') => {
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => {
    c.set('auth', { role, orgId: ORG, apiKeyId: null, userId: 'u_livetpl' });
    await next();
  });
  app.route('/v1/sandboxes', sandboxesRoute);
  app.route('/v1/templates', templatesRoute);
  app.onError((e, c) => e instanceof ZodError ? c.json({ error: 'invalid body', issues: e.issues }, 400) : c.json({ error: String(e) }, 500));
  return app;
};
const create = async (role: 'org' | 'admin', template: string) => {
  const res = await appAs(role).request('/v1/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ template, cpu: 2, ram_mb: 2048, disk_gb: 10, envVars: { PT_BROWSER_START: '1' } }),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) as any };
};
const sandboxCount = async () => Number((await pg!`SELECT count(*)::int n FROM sandboxes WHERE org_id = ${ORG}`)[0].n);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  LIVE = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET name = ${LIVE_NAME}, org_id = NULL, capture = 'stateful' WHERE id = ${LIVE}`;
  REGULAR = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET name = ${`zztest-regular-${run}`}, org_id = NULL WHERE id = ${REGULAR}`;
  // An org's own template that happens to have the prefix: the org's, not a live template.
  OWN = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET name = ${`${LIVE_NAME}-own`.slice(0, 120)}, org_id = ${ORG} WHERE id = ${OWN}`;
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id IN (${LIVE}, ${REGULAR}, ${OWN}) OR (org_id = ${ORG})`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

dbTest('a caller\'s create from a live browser template is refused, by id or by name, admin or not, and makes nothing', async () => {
  for (const role of ['org', 'admin'] as const) {
    for (const template of [LIVE, LIVE_NAME]) {
      const r = await create(role, template);
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('template_reserved');
      expect(r.body.error).toContain('POST /v1/browsers');
    }
  }
  expect(await sandboxCount()).toBe(0);
  // Any other template goes on past the check (whatever it meets later on this database).
  expect((await create('org', REGULAR)).body.code).not.toBe('template_reserved');
});

dbTest('an org\'s own template named live-browser-... is the org\'s: a create from it goes on', async () => {
  expect((await create('org', OWN)).body.code).not.toBe('template_reserved');
});

dbTest('no template is derived from a global live template (the keeper deletes it within a day, and a child with it), admin or not; from an org\'s own of such a name, yes', async () => {
  const derive = async (role: 'org' | 'admin', parent: string, name: string) => {
    const res = await appAs(role).request(`/v1/templates/${parent}/derive`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) as any };
  };
  for (const role of ['org', 'admin'] as const) {
    const r = await derive(role, LIVE, `zztest-child-${role}-${run}`);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('template_reserved');
  }
  expect(Number((await pg!`SELECT count(*)::int n FROM templates WHERE name LIKE ${`zztest-child-%-${run}`}`)[0].n)).toBe(0);
  const own = await derive('org', OWN, `zztest-own-child-${run}`);
  expect(own.body.code).not.toBe('template_reserved');
});
