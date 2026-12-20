// A deleted app's slug stays with the org that deleted it for SLUG_HOLD_DAYS.
//
// `<slug>.apps.<domain>` carries no org, and the cross-org duplicate check
// counted only live apps: the moment org A deleted `shop`, org B could create
// it and receive every request still pointed at A's hostname (links, OAuth
// redirect URIs, webhooks registered elsewhere). Review 2026-11-16.
// Run: DATABASE_URL=... bun test src/api/apps.slughold.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';

const { appsRoute, SLUG_HOLD_DAYS } = await import('./apps');
const { setConfig, resetConfig, patchOrgOverride, K } = await import('../config');
const ACTOR = 'test:apps-slughold';
const SLUG = `held-${process.pid}`;

let pg: ReturnType<typeof postgres> | null = null;
let orgA = '', orgB = '';

const createAs = async (org: string, slug: string) => {
  const app = new Hono<any>();
  app.use('*', async (c: any, next: any) => { c.set('auth', { orgId: org, role: 'org', userId: null, apiKeyId: 'k_test', scopes: ['*'] }); await next(); });
  app.route('/v1/apps', appsRoute);
  const res = await app.request('/v1/apps', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slug, port: 8080 }) });
  return { status: res.status, body: await res.json() as any };
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await setConfig(K.APPS_ENABLED, true, ACTOR);
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  for (const org of [orgA, orgB]) await patchOrgOverride(org, { set: { apps: true } }, ACTOR);
});

afterAll(async () => {
  if (!pg) return;
  await resetConfig(K.APPS_ENABLED, ACTOR).catch(() => {});
  for (const org of [orgA, orgB]) {
    await patchOrgOverride(org, { unset: ['apps'] }, ACTOR).catch(() => {});
    await pg`DELETE FROM apps WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});

dbTest('another org cannot take a slug deleted less than SLUG_HOLD_DAYS ago; the deleting org can, and so can anyone after', async () => {
  expect(SLUG_HOLD_DAYS).toBe(30);
  const a = await createAs(orgA, SLUG);
  expect(a.status).toBe(201);
  await pg!`UPDATE apps SET deleted_at = now() WHERE org_id = ${orgA} AND slug = ${SLUG}`;

  const b = await createAs(orgB, SLUG);
  expect(b.status).toBe(409);
  expect(b.body.code).toBe('slug_taken');

  // The org that deleted it may take it back.
  const again = await createAs(orgA, SLUG);
  expect(again.status).toBe(201);
  await pg!`UPDATE apps SET deleted_at = now() - make_interval(days => ${SLUG_HOLD_DAYS + 1}) WHERE org_id = ${orgA} AND slug = ${SLUG}`;

  // Past the hold it is free.
  const later = await createAs(orgB, SLUG);
  expect(later.status).toBe(201);
});
