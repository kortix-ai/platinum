import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { templatesRoute } from './templates';
import type { AuthCtx } from '../auth';
import { flushAudit, stopAuditFlush } from '../audit';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg, makeTemplate } from '../test/factories';

const app = new Hono<{ Variables: { auth: AuthCtx } }>();
let pg: ReturnType<typeof intPg>;
let org: string, otherOrg: string;
const ids: string[] = [];
const fixtures: Record<string, string> = {};
let server: ReturnType<typeof Bun.serve>;
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: org } as AuthCtx);
  await next();
});
app.route('/v1/templates', templatesRoute);
const request = (path = '', init?: RequestInit) => fetch(`${server.url}v1/templates${path}`, init);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  org = await makeOrg(pg);
  otherOrg = await makeOrg(pg);
  for (const [key, state, owner] of [
    ['ready', 'ready', org], ['building', 'building', org], ['failed', 'failed', org],
    ['deleted', 'deprecated', org], ['globalDeleted', 'deprecated', null],
    ['globalReady', 'ready', null], ['otherReady', 'ready', otherOrg],
  ] as const) {
    const id = await makeTemplate(pg, { state });
    ids.push(id);
    fixtures[key] = id;
    await pg`UPDATE templates SET org_id = ${owner} WHERE id = ${id}`;
  }
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: app.fetch });
});
afterAll(async () => {
  if (!DB_READY) return;
  server?.stop(true);
  stopAuditFlush();
  await flushAudit();
  if (ids.length) await pg`DELETE FROM templates WHERE id IN ${pg(ids)}`;
  if (org) await cleanupOrg(pg, org);
  if (otherOrg) await cleanupOrg(pg, otherOrg);
  await pg.end();
});

dbTest('HTTP list excludes deprecated rows before pagination and counting', async () => {
  const global = await pg`SELECT count(*)::int AS n FROM templates WHERE org_id IS NULL AND state <> 'deprecated'`;
  const expectedTotal = global[0]!.n + 3;
  const seen: string[] = [];
  for (let offset = 0; offset < expectedTotal; offset += 2) {
    const response = await request(`?paginated=true&limit=2&offset=${offset}`);
    expect(response.status).toBe(200);
    const page = await response.json() as any;
    expect(page.total).toBe(expectedTotal);
    expect(page.rows.length).toBe(Math.min(2, expectedTotal - offset));
    expect(page.has_more).toBe(offset + page.rows.length < expectedTotal);
    expect(page.rows.every((t: any) => t.state !== 'deprecated')).toBe(true);
    seen.push(...page.rows.map((t: any) => t.id));
  }
  expect(new Set(seen).size).toBe(expectedTotal);
  expect(ids.filter(id => seen.includes(id)).sort()).toEqual([
    fixtures.ready, fixtures.building, fixtures.failed, fixtures.globalReady,
  ].sort());
});

dbTest('exact-name and legacy list responses hide deleted and foreign templates', async () => {
  for (const key of ['deleted', 'globalDeleted', 'otherReady']) {
    expect(await (await request(`?name=${fixtures[key]}`)).json()).toEqual([]);
    const page = await (await request(`?paginated=true&name=${fixtures[key]}`)).json() as any;
    expect(page).toMatchObject({ rows: [], total: 0, has_more: false });
  }
  for (const key of ['ready', 'building', 'failed', 'globalReady']) {
    const rows = await (await request(`?name=${fixtures[key]}`)).json() as any[];
    expect(rows.map(t => t.id)).toEqual([fixtures[key]]);
  }
});

dbTest('DELETE disappears from HTTP lists while preserving the historical record and freeing its name', async () => {
  const id = await makeTemplate(pg);
  ids.push(id);
  await pg`UPDATE templates SET org_id = ${org} WHERE id = ${id}`;
  const before = await (await request('?paginated=true')).json() as any;
  expect((await request(`/${id}`, { method: 'DELETE' })).status).toBe(200);
  const after = await (await request('?paginated=true')).json() as any;
  expect(after.total).toBe(before.total - 1);
  expect(after.rows.some((t: any) => t.id === id)).toBe(false);
  expect(await (await request(`?name=${id}`)).json()).toEqual([]);
  const history = await (await request(`/${id}`)).json() as any;
  expect(history.id).toBe(id);
  expect(history.state).toBe('deprecated');
  expect(history.name).toStartWith(`${id}__deleted_`);
  const replacement = await makeTemplate(pg);
  ids.push(replacement);
  await pg`UPDATE templates SET org_id = ${org}, name = ${id} WHERE id = ${replacement}`;
  const rows = await (await request(`?name=${id}`)).json() as any[];
  expect(rows.map(t => t.id)).toEqual([replacement]);
});


dbTest('an in-use template stays visible after a rejected deletion', async () => {
  const id = await makeTemplate(pg);
  ids.push(id);
  await pg`UPDATE templates SET org_id = ${org} WHERE id = ${id}`;
  const sandboxId = `${id}_sandbox`;
  await pg`INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb)
    VALUES (${sandboxId}, ${org}, ${id}, 'stopped', 1, 512, 2)`;
  try {
    const response = await request(`/${id}`, { method: 'DELETE' });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'template_in_use', in_use: 1 });
    const rows = await (await request(`?name=${id}`)).json() as any[];
    expect(rows.map(t => t.id)).toEqual([id]);
    expect(rows[0].state).toBe('ready');
  } finally {
    await pg`DELETE FROM sandboxes WHERE id = ${sandboxId}`;
  }
});

dbTest('concurrent bulk deletions remove every selected template and update the total', async () => {
  const batch: string[] = [];
  for (let i = 0; i < 3; i++) {
    const id = await makeTemplate(pg);
    ids.push(id);
    batch.push(id);
    await pg`UPDATE templates SET org_id = ${org} WHERE id = ${id}`;
  }
  const before = await (await request('?paginated=true')).json() as any;
  const responses = await Promise.all(batch.map(id => request(`/${id}`, { method: 'DELETE' })));
  expect(responses.map(r => r.status)).toEqual([200, 200, 200]);
  const after = await (await request('?paginated=true')).json() as any;
  expect(after.total).toBe(before.total - 3);
  for (const id of batch) {
    expect(await (await request(`?name=${id}`)).json()).toEqual([]);
  }
});

dbTest('list and get say whether a template is global', async () => {
  for (const [key, global] of [['globalReady', true], ['ready', false]] as const) {
    const rows = await (await request(`?name=${fixtures[key]}`)).json() as any[];
    expect(rows.map((t) => [t.id, t.global])).toEqual([[fixtures[key], global]]);
    expect((await (await request(`/${fixtures[key]}`)).json() as any).global).toBe(global);
  }
});

// A plain list (no limit, no paginated) is every template the org can see. It was the 50 newest: on prod
// 2026-11-17 four orgs held 81-952 templates, so `client.templates.list()` (both SDKs, docs/templates.md
// `const all = …`), MCP template_list, `pt template ls` and the dashboard's New-sandbox picker never showed
// the older ones — pt-base sat at row 72 of 96 behind inline image builds, and `pt sandbox create` without -t
// fell back to the newest inline template instead of pt-base. limit/offset/paginated still page.
dbTest('a plain list returns every visible template, the global one behind 55 newer builds included', async () => {
  const batch: string[] = [];
  for (let i = 0; i < 55; i++) {
    const id = await makeTemplate(pg);
    ids.push(id);
    batch.push(id);
  }
  await pg`UPDATE templates SET org_id = ${org}, created_at = now() + interval '1 hour' WHERE id IN ${pg(batch.slice(0, 30))}`;
  // The other 25 share one created_at, as a burst of inline builds can: pages must still not overlap.
  await pg`UPDATE templates SET org_id = ${org}, created_at = now() + interval '2 hours' WHERE id IN ${pg(batch.slice(30))}`;
  await pg`UPDATE templates SET created_at = now() - interval '30 days' WHERE id = ${fixtures.globalReady}`;
  const { total } = await (await request('?paginated=true')).json() as any;
  expect(total).toBeGreaterThan(55);

  const all = await (await request('')).json() as any[];
  expect(all.length).toBe(total);
  expect(all.map((t) => t.id)).toContain(fixtures.globalReady);
  expect(all.map((t) => t.id)).toEqual(expect.arrayContaining(batch));

  // An explicit page is still a page.
  expect((await (await request('?limit=10')).json() as any[]).length).toBe(10);
  expect((await (await request('?limit=10&offset=10')).json() as any[]).map((t) => t.id))
    .toEqual(all.slice(10, 20).map((t) => t.id));
  const page = await (await request('?paginated=true')).json() as any;
  expect(page.rows.length).toBe(50);
  expect(page.has_more).toBe(true);
});

// PATCH answered the stored datacenter ('fr-par') where list and get answer the public region ('eu-west').
// Found by the docs E2E on Dev (2026-11-27): `region` read off a PATCH was a value no other route uses.
dbTest('PATCH answers the same public region as GET', async () => {
  const id = await makeTemplate(pg, { state: 'ready', region: 'fr-par' });
  ids.push(id);
  await pg`UPDATE templates SET org_id = ${org} WHERE id = ${id}`;
  const got = await (await request(`/${id}`)).json() as any;
  const r = await request(`/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ default_cpu: 2 }) });
  const patched = await r.json() as any;
  expect(r.status, JSON.stringify(patched).slice(0, 300)).toBe(200);
  expect(got.region).toBe('eu-west');
  expect(patched.region).toBe(got.region);
  expect(patched.defaultCpu).toBe(2);
});
