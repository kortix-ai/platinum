// An organization with more apps than one answer of GET /v1/apps holds sees all of them, a page at a time, and all of their releases.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { ulid } from 'ulid';
import { K, patchOrgOverride, resetConfig, setConfig } from '../config';
import { cleanupOrg, makeOrg } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { APPS_PAGE_MAX, DEPLOYMENTS_PAGE_MAX, deploymentsQuery } from './list';

const pg = intPg(2), api = new Hono<{ Variables: { auth: any } }>();
const APPS = APPS_PAGE_MAX + 60;
let ORG = '', OTHER = '', made: string[] = [], notMine: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg); OTHER = await makeOrg(pg);
  await setConfig(K.APPS_ENABLED, true, 'apps-list-test');
  for (const org of [ORG, OTHER]) await patchOrgOverride(org, { set: { apps: true } }, 'apps-list-test');
  api.use('*', async (c, next) => { c.set('auth', { orgId: c.req.header('x-org') ?? ORG, role: 'org', apiKeyId: null }); await next(); });
  api.route('/v1/apps', (await import('../api/apps')).appsRoute);
  /** Apps made `us` microseconds after ten: said in SQL, since a date on its way through the driver has milliseconds. */
  const put = async (org: string, us: number[], more = {}) => {
    const rows = us.map(() => { const id = `app_${ulid()}`; return { id, org_id: org, slug: id.replace('_', '-').toLowerCase(), source: pg.json({ kind: 'image', image: 'web:1' }) as any, port: 80, ...more }; });
    await pg`INSERT INTO apps ${pg(rows)}`;
    await pg`UPDATE apps SET created_at = '2026-12-01T10:00:00Z'::timestamptz + v.us * interval '1 microsecond'
      FROM unnest(${rows.map((r) => r.id)}::text[], ${us}::int[]) v(id, us) WHERE apps.id = v.id`;
    return rows.map((r) => r.id);
  };
  // Three to a microsecond, and all of them within one millisecond.
  made = await put(ORG, Array.from({ length: APPS }, (_, i) => 500_000 + Math.floor(i / 3)));
  // None of these is one of its apps: another organization's, a deleted one, a preview.
  notMine = [...await put(OTHER, [500_001]), ...await put(ORG, [500_001], { deleted_at: new Date() }), ...await put(ORG, [500_001], { preview_of: made[0], preview_repository: 1, preview_number: 7 })];
}, 30_000);
afterAll(async () => {
  if (DB_READY) {
    await pg`DELETE FROM apps WHERE org_id IN (${ORG}, ${OTHER})`;
    for (const org of [ORG, OTHER]) await patchOrgOverride(org, { unset: ['apps'] }, 'apps-list-test').catch(() => {});
    await resetConfig(K.APPS_ENABLED, 'apps-list-test').catch(() => {});
    for (const org of [ORG, OTHER]) await cleanupOrg(pg, org);
  }
  await pg.end();
});
const get = async (query: string, org = ORG) => { const r = await api.request(`/v1/apps${query}`, { headers: { 'x-org': org } }); return { status: r.status, body: (await r.json()) as any }; };
async function walk(limit: number, path = '', of = 'apps'): Promise<{ ids: string[]; pages: number }> {
  const ids: string[] = [];
  for (let pages = 1, cursor = ''; ; pages++) {
    const { body } = await get(`${path}?limit=${limit}${cursor && `&cursor=${encodeURIComponent(cursor)}`}`);
    ids.push(...body[of].map((a: any) => a.id));
    if (!body.next_cursor) return { ids, pages };
    cursor = body.next_cursor;
  }
}

dbTest('every app is on one page, newest first, also of those made in the same microsecond', async () => {
  expect((await pg`SELECT count(DISTINCT created_at)::int AS n FROM apps WHERE id IN ${pg(made)}`)[0]!.n).toBe(Math.ceil(APPS / 3));
  const all = (await pg`SELECT id FROM apps WHERE id IN ${pg(made)} ORDER BY created_at DESC, id DESC`).map((r) => r.id);
  expect(await walk(APPS_PAGE_MAX)).toEqual({ ids: all, pages: 2 });
  expect(await walk(7)).toEqual({ ids: all, pages: Math.ceil(APPS / 7) });
  // A last page that is full says that it is the last.
  expect(await walk(APPS / 2)).toEqual({ ids: all, pages: 2 });
});

dbTest('an app that comes or goes meanwhile moves no other over the edge of a page', async () => {
  const first = await get('?limit=10'), [gone] = first.body.apps.slice(-1), id = `app_${ulid()}`;
  await pg`INSERT INTO apps (id, org_id, slug, source, port) VALUES (${id}, ${ORG}, ${id.replace('_', '-').toLowerCase()}, '{"kind": "image", "image": "web:1"}', 80)`;
  await pg`UPDATE apps SET org_id = ${OTHER} WHERE id = ${gone.id}`;
  const second = await get(`?limit=10&cursor=${first.body.next_cursor}`), all = (await pg`SELECT id FROM apps WHERE id IN ${pg(made)} ORDER BY created_at DESC, id DESC`).map((r) => r.id);
  expect(second.body.apps.map((a: any) => a.id)).toEqual(all.slice(10, 20));
  await pg`UPDATE apps SET org_id = ${ORG} WHERE id = ${gone.id}`;
  await pg`DELETE FROM apps WHERE id = ${id}`;
});

dbTest('who asks for no page gets a list as before; a page is of the caller\'s organization alone; a made-up cursor is refused', async () => {
  const plain = (await get('')).body;
  expect([Array.isArray(plain), plain.length]).toEqual([true, APPS_PAGE_MAX]);
  expect((await get(`?limit=${APPS_PAGE_MAX * 5}`)).body.apps.length).toBe(APPS_PAGE_MAX);
  const { next_cursor: cursor } = (await get('?limit=1')).body;
  expect((await get(`?cursor=${cursor}`, OTHER)).body).toEqual({ apps: [expect.objectContaining({ id: expect.any(String) })], next_cursor: null });
  for (const bad of ['x', '2026-12-01~app_1', `2026-13-45T10:00:00.000000Z~app_1`, `${cursor}'`]) expect([bad, (await get(`?cursor=${encodeURIComponent(bad)}`)).status]).toEqual([bad, 400]);
});

dbTest('the releases of all apps are on one page each, newest first, with their app', async () => {
  // Two of each app, again with several to a microsecond, and one of each app that is not among the organization's.
  const rows = [...made, ...made, ...notMine].map((app_id, i) => ({ id: `dpl_${ulid()}`, app_id, org_id: app_id === notMine[0] ? OTHER : ORG, seq: i < APPS ? 1 : 2, status: 'superseded', source: pg.json({ kind: 'image', image: 'web:1' }) as any }));
  await pg`INSERT INTO app_deployments ${pg(rows)}`;
  await pg`UPDATE app_deployments d SET created_at = '2026-12-02T10:00:00Z'::timestamptz + (d.seq * 1000 + v.n / 7) * interval '1 microsecond' FROM unnest(${rows.map((r) => r.id)}::text[]) WITH ORDINALITY v(id, n) WHERE d.id = v.id`;
  const all = (await pg`SELECT id FROM app_deployments WHERE app_id IN ${pg(made)} ORDER BY created_at DESC, id DESC`).map((r) => r.id);
  expect(await walk(DEPLOYMENTS_PAGE_MAX, '/deployments', 'deployments')).toEqual({ ids: all, pages: Math.ceil(2 * APPS / DEPLOYMENTS_PAGE_MAX) });
  const plain = (await get('/deployments')).body, of = Object.fromEntries(rows.map((r) => [r.id, r.app_id]));
  expect(plain.map((d: any) => d.id)).toEqual(all.slice(0, DEPLOYMENTS_PAGE_MAX));
  expect(plain[0].app).toEqual({ id: of[all[0]!], slug: expect.any(String), name: null, state: 'created' });
  expect((await get('/deployments?cursor=x')).status).toBe(400);
});

dbTest('a page of all releases is read in its order from the index, and nothing is sorted', async () => {
  for (const after of [null, { at: '2026-12-02T10:00:00.000000Z', id: 'dpl_z' }]) {
    const { sql, params } = deploymentsQuery(ORG, DEPLOYMENTS_PAGE_MAX, after).toSQL();
    // The table of a test is small enough to be sorted at once: these say what else there is when it is not.
    const plan = await pg.begin(async (tx) => { await tx`SET LOCAL enable_sort = off`; await tx`SET LOCAL enable_seqscan = off`; return tx.unsafe(`EXPLAIN ${sql}`, params as any[]); });
    const text = plan.map((r) => r['QUERY PLAN']).join('\n');
    expect([text.includes('Index Scan Backward using app_deployments_org_idx'), text.includes('Sort')]).toEqual([true, false]);
  }
});
