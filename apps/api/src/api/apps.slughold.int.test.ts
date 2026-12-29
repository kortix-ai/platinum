// A deleted app's slug stays with the org that deleted it for SLUG_HOLD_DAYS.
//
// `<slug>.apps.<domain>` carries no org, and the cross-org duplicate check
// counted only live apps: the moment org A deleted `shop`, org B could create
// it and receive every request still pointed at A's hostname (links, OAuth
// redirect URIs, webhooks registered elsewhere). Review 2026-11-16.
//
// And two orgs creating one new slug at once: both pass that check, and
// apps_live_slug_uniq (migrations/2026-12-21) lets only one insert land.
//
// And the names pull request previews will have (apps/previewName.ts): nobody
// can take one, and an app that has one from before keeps it.
// Run: DATABASE_URL=... bun test src/api/apps.slughold.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';

const { appsRoute, SLUG_HOLD_DAYS } = await import('./apps');
const { apiOnError } = await import('../apiOnError');
const { previewSlug } = await import('../apps/previewName');
const { setConfig, resetConfig, patchOrgOverride, K } = await import('../config');
const ACTOR = 'test:apps-slughold';
const SLUG = `held-${process.pid}`;
const RACED = `raced-${process.pid}`;

let pg: ReturnType<typeof postgres> | null = null;
let orgA = '', orgB = '';

const callAs = async (org: string, method: string, path: string, body: unknown) => {
  const app = new Hono<any>();
  app.use('*', async (c: any, next: any) => { c.set('auth', { orgId: org, role: 'org', userId: null, apiKeyId: 'k_test', scopes: ['*'] }); await next(); });
  app.route('/v1/apps', appsRoute);
  app.onError(apiOnError);
  const res = await app.request(`/v1/apps${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
};
const createAs = (org: string, slug: string) => callAs(org, 'POST', '', { slug, port: 8080 });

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

dbTest('two orgs creating the same new slug at once: one gets it, the other a 409 that does not say who holds it', async () => {
  // Reads go on and writes wait, so both pass the create route's own check before either row exists.
  let both!: Promise<Awaited<ReturnType<typeof createAs>>[]>;
  await pg!.begin(async (tx) => {
    await tx`LOCK TABLE apps IN SHARE MODE`;
    both = Promise.all([createAs(orgA, RACED), createAs(orgB, RACED)]);
    const waiting = async () => (await pg!`
      SELECT count(*)::int AS n FROM pg_locks WHERE relation = 'apps'::regclass AND mode = 'RowExclusiveLock' AND NOT granted`)[0]!.n;
    for (const by = Date.now() + 5000; await waiting() < 2; await Bun.sleep(20)) if (Date.now() > by) throw new Error('both inserts never waited');
  });
  const rs = await both;
  expect(rs.map((r) => r.status).sort()).toEqual([201, 409]);
  expect(rs.find((r) => r.status === 409)!.body).toEqual({ error: `slug '${RACED}' is already in use`, code: 'slug_taken' });
  expect(await pg!`SELECT org_id FROM apps WHERE slug = ${RACED} AND deleted_at IS NULL`).toHaveLength(1);
});

dbTest('the database holds one live app per slug across orgs, whatever its case', async () => {
  const slug = `${RACED}-db`;
  expect((await createAs(orgA, slug)).status).toBe(201);
  const insert = (org: string, s: string) => pg!`INSERT INTO apps (id, org_id, slug, source, port)
      VALUES (${`app_${org}_${s}`}, ${org}, ${s}, ${pg!.json({ kind: 'image', image: 'x:1' })}, 8080)`
    .then(() => null, (e: any) => [e.code, e.constraint_name]);
  expect(await insert(orgB, slug)).toEqual(['23505', 'apps_live_slug_uniq']);
  expect(await insert(orgB, slug.toUpperCase())).toEqual(['23505', 'apps_live_slug_uniq']);
  // A deleted app holds nothing in the index (the hold is the create route's).
  await pg!`UPDATE apps SET deleted_at = now() WHERE org_id = ${orgA} AND slug = ${slug}`;
  expect(await insert(orgB, slug)).toBeNull();
});

dbTest('a slug kept in capitals from before the create route checked is still held against another org', async () => {
  const slug = `${RACED}-case`;
  await pg!`INSERT INTO apps (id, org_id, slug, source, port, deleted_at)
      VALUES (${`app_case_${process.pid}`}, ${orgA}, ${slug.toUpperCase()}, ${pg!.json({ kind: 'image', image: 'x:1' })}, 8080, now())`;
  expect((await createAs(orgB, slug)).body.code).toBe('slug_taken');
});

dbTest('a name a pull request preview would have is refused, one like it is not, and an app that has one keeps it', async () => {
  const slug = previewSlug({ id: 'app_x', slug: RACED }, 12);
  const no = await createAs(orgA, slug);
  expect([no.status, no.body.code]).toEqual([400, 'bad_request']);
  expect(JSON.stringify(no.body)).toContain('kept for the preview of a pull request');
  expect(await pg!`SELECT 1 FROM apps WHERE slug = ${slug}`).toHaveLength(0);
  expect((await createAs(orgA, `${RACED}-pr-12`)).status).toBe(201);

  const id = `app_before_${process.pid}`;
  await pg!`INSERT INTO apps (id, org_id, slug, source, port) VALUES (${id}, ${orgA}, ${slug}, ${pg!.json({ kind: 'image', image: 'x:1' })}, 8080)`;
  const edited = await callAs(orgA, 'PATCH', `/${id}`, { name: 'still here' });
  expect([edited.status, edited.body.slug, edited.body.name]).toEqual([200, slug, 'still here']);
});
