// GET /v1/sandboxes?runtime= — the dashboard's runtime filter and the SDKs'
// list({ runtime }).
//
// Two claims, and the second is the one that matters. A filter that matches
// nothing for a typo returns an empty page, and an empty page is exactly what
// "no cells in this org" looks like — the question the caller was asking. So an
// unknown runtime is refused with the known list, the same answer the create
// path gives, rather than answered with a plausible zero.
//
// Run this file on its own (CI: xargs -n1 bun test).
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { sandboxesRoute } from './api/sandboxes';

let pg: ReturnType<typeof postgres>;
let orgId = '';
let cellId = '';
let vmId = '';
let templateId = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { orgId, apiKeyId: null, role: 'org' }); await next(); });
app.route('/', sandboxesRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  cellId = await makeSandbox(pg, { orgId, templateId }, { runtime: 'cell' });
  vmId   = await makeSandbox(pg, { orgId, templateId });
});
afterAll(async () => {
  if (!pg) return;
  // sandboxes reference the org NO ACTION, so cleanupOrg's DELETE raises 23503
  // while they exist — the first run of this file failed exactly there, in an
  // unnamed afterAll, with all three claims green above it.
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (${cellId}, ${vmId})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('?runtime=cell returns the cell and not the microVM', async () => {
  const res = await app.request('/?paginated=true&runtime=cell');
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  const ids = body.rows.map((r: any) => r.id);
  expect(ids).toContain(cellId);
  expect(ids).not.toContain(vmId);
  expect(body.rows.every((r: any) => r.runtime === 'cell')).toBe(true);
});

dbTest('and without the filter both come back, each carrying its runtime', async () => {
  const res = await app.request('/?paginated=true');
  const body = await res.json() as any;
  const byId = new Map(body.rows.map((r: any) => [r.id, r.runtime]));
  expect(byId.get(cellId)).toBe('cell');
  expect(byId.get(vmId)).toBe('microvm');
});

dbTest('an unknown runtime is a 400 naming the known ones, not an empty page', async () => {
  const res = await app.request('/?paginated=true&runtime=celll');
  expect(res.status).toBe(400);
  const body = await res.json() as any;
  expect(body.known).toContain('cell');
  expect(body.known).toContain('microvm');
});
