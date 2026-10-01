// The fleet page must list a lost host that still owns sandboxes.
//
// overview.json hid every lost host so the page would show the live cluster
// rather than dead dev runs. On 2026-09-24 51.158.248.122 was lost from 15:41
// to 20:01 while it held 104 sandboxes, and the page listed four healthy hosts:
// the one host that needed an operator was the one it did not show.
//
// Real Postgres; owns its fixtures; cleaned after.

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { adminRoute } from './admin';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', SBX = '', GONE = '';
let READY = '', LOST_WITH_SANDBOXES = '', LOST_EMPTY = '', LOST_ONLY_DELETED = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'admin', orgId: ORG, apiKeyId: null });
  await next();
});
app.route('/a', adminRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  READY = await makeHost(pg, { state: 'ready' });
  LOST_WITH_SANDBOXES = await makeHost(pg, { state: 'lost' });
  LOST_EMPTY = await makeHost(pg, { state: 'lost' });
  LOST_ONLY_DELETED = await makeHost(pg, { state: 'lost' });
  SBX = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: LOST_WITH_SANDBOXES }, { state: 'stopped' });
  GONE = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: LOST_ONLY_DELETED }, { state: 'stopped' });
  await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${GONE}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (${SBX}, ${GONE})`;
  await pg`DELETE FROM sandboxes WHERE id IN (${SBX}, ${GONE})`;
  await pg`DELETE FROM hosts WHERE id IN (${READY}, ${LOST_WITH_SANDBOXES}, ${LOST_EMPTY}, ${LOST_ONLY_DELETED})`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

async function listedHosts(query = ''): Promise<Set<string>> {
  const res = await app.request(`/a/overview.json${query}`);
  expect(res.status).toBe(200);
  const body: any = await res.json();
  return new Set((body.hosts as any[]).map((h) => h.id));
}

dbTest('a lost host that still owns a sandbox is listed', async () => {
  const ids = await listedHosts();
  expect(ids.has(LOST_WITH_SANDBOXES)).toBe(true);
  expect(ids.has(READY)).toBe(true);
});

dbTest('a lost host that owns nothing stays hidden, and so does one holding only deleted rows', async () => {
  const ids = await listedHosts();
  expect(ids.has(LOST_EMPTY)).toBe(false);
  expect(ids.has(LOST_ONLY_DELETED)).toBe(false);
});

dbTest('include_lost=true still returns every host', async () => {
  const ids = await listedHosts('?include_lost=true');
  for (const id of [READY, LOST_WITH_SANDBOXES, LOST_EMPTY, LOST_ONLY_DELETED]) expect(ids.has(id)).toBe(true);
});
