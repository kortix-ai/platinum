// The `cell` runtime and Workers are granted per org: flags.cell_runtime_enabled,
// with limits.org_overrides[orgId].cell winning in both directions. These run
// against real config rows and ask every surface the one question.
//
// Run:
//   DATABASE_URL=... bun test src/cellFlag.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeOrg, makeTemplate } from './test/factories';
import { cellRuntimeEnabled, cellRuntimeOrgs, K, loadConfig, setConfig } from './config';
import { adminRoute } from './api/admin';
import { authRoute } from './api/auth';
import { templatesRoute } from './api/templates';
import { orgRuntimes, workersGate } from './runtimeAccess';

const ACTOR = 'cellFlag.int';
const CFG_KEYS = [K.ORG_OVERRIDES, K.CELL_RUNTIME] as const;
let pg: ReturnType<typeof postgres> | null = null;
let saved: Array<{ key: string; value: unknown; updated_by: string | null }> = [];
let ON = '', OFF = '', tpl = '', hadGlobal: string[] = [];

function orgApp(orgId: string) {
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => {
    c.set('auth', { orgId, role: 'member', orgRole: 'owner', apiKeyId: 'key_cell_flag', scopes: ['*'] });
    await next();
  });
  app.route('/v1/auth', authRoute);
  app.route('/v1/templates', templatesRoute);
  app.use('/v1/workers', workersGate);
  app.use('/v1/workers/*', workersGate);
  app.get('/v1/workers', (c) => c.json({ workers: [] }));
  return app;
}
const meSays = async (orgId: string) =>
  ((await (await orgApp(orgId).request('/v1/auth/me')).json()) as any).features?.cellRuntimeEnabled;
const lists = (orgId: string | null) => orgRuntimes(orgId).some((r) => r.key === 'cell');

const adminApp = new Hono<{ Variables: { auth: any } }>();
adminApp.use('*', async (c, next) => {
  c.set('auth', { role: 'admin', orgId: 'org_admin', userId: 'usr_cell_flag', apiKeyId: 'key_cell_flag_admin', scopes: ['*'] });
  await next();
});
adminApp.route('/a', adminRoute);
const patch = (orgId: string, body: unknown) => adminApp.request(`/a/org-overrides/${orgId}`, {
  method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  saved = await pg`SELECT key, value, updated_by FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`;
  ON = await makeOrg(pg);
  OFF = await makeOrg(pg);
  // The global runner template every org would otherwise be listed.
  hadGlobal = (await pg`SELECT id FROM templates WHERE org_id IS NULL AND name = 'pt-celld'`).map((r) => r.id);
  tpl = await makeTemplate(pg);
  if (!hadGlobal.length) await pg`UPDATE templates SET name = 'pt-celld', org_id = NULL WHERE id = ${tpl}`;
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`;
  await loadConfig();
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`;
  for (const r of saved) {
    await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${r.key}, ${pg.json(r.value as any)}, ${r.updated_by})`;
  }
  await loadConfig();
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await cleanupOrg(pg, ON); await cleanupOrg(pg, OFF);
  await pg.end();
});

dbTest('off by default: no org has it, and nothing lists it', async () => {
  expect(cellRuntimeEnabled(ON)).toBe(false);
  expect(cellRuntimeEnabled(null)).toBe(false);
  expect(await meSays(ON)).toBe(false);
  expect(lists(ON)).toBe(false);
});

dbTest('the admin grant turns on exactly one org, on every surface', async () => {
  const r = await patch(ON, { set: { cell: true } });
  expect(r.status).toBe(200);
  await loadConfig();

  expect(cellRuntimeEnabled(ON)).toBe(true);
  expect(await meSays(ON)).toBe(true);
  expect(lists(ON)).toBe(true);
  expect((await orgApp(ON).request('/v1/workers')).status).toBe(200);

  expect(cellRuntimeEnabled(OFF)).toBe(false);
  expect(await meSays(OFF)).toBe(false);
  expect(lists(OFF)).toBe(false);
  const refused = await orgApp(OFF).request('/v1/workers');
  expect(refused.status).toBe(404);
  expect(((await refused.json()) as any).code).toBe('not_found');
  expect((await orgApp(OFF).request('/v1/workers/x/versions')).status).toBe(404);
});

dbTest('the global runner template is listed only to an org that has cells', async () => {
  const names = async (orgId: string) =>
    ((await (await orgApp(orgId).request('/v1/templates?name=pt-celld')).json()) as any[]).map((t) => t.name);
  expect(await names(ON)).toContain('pt-celld');
  expect(await names(OFF)).toEqual([]);
});

dbTest('a `false` override keeps one org off while the flag is on for everyone', async () => {
  await setConfig(K.CELL_RUNTIME, true, ACTOR);
  expect(cellRuntimeEnabled(OFF)).toBe(true);
  expect((await patch(OFF, { set: { cell: false } })).status).toBe(200);
  await loadConfig();
  expect(cellRuntimeEnabled(OFF)).toBe(false);
  expect(await meSays(OFF)).toBe(false);
  expect((await orgApp(OFF).request('/v1/workers')).status).toBe(404);
  expect(cellRuntimeEnabled(ON)).toBe(true);
  await setConfig(K.CELL_RUNTIME, false, ACTOR);
});

dbTest('only a boolean is a grant: {"cell": 1} is refused, not read as absent', async () => {
  expect((await patch(ON, { set: { cell: 1 } })).status).toBe(400);
  await loadConfig();
  expect(cellRuntimeEnabled(ON)).toBe(true);
});

// recreateHostManagedReaped asks the set in its query: it must give the same
// answer as cellRuntimeEnabled for every org, with the flag off and on.
dbTest('cellRuntimeOrgs is cellRuntimeEnabled as a set, flag off and on', async () => {
  const has = (o: string) => { const s = cellRuntimeOrgs(); return 'only' in s ? s.only.includes(o) : !s.except.includes(o); };
  const NONE = 'org_cellflag_no_override';
  // At this point ON has `true` and OFF has `false`.
  for (const flag of [false, true]) {
    await setConfig(K.CELL_RUNTIME, flag, ACTOR);
    await loadConfig();
    for (const o of [ON, OFF, NONE]) expect(has(o), `${o} with the flag ${flag}`).toBe(cellRuntimeEnabled(o));
  }
  const on = cellRuntimeOrgs();
  expect('except' in on && on.except.includes(OFF) && !on.except.includes(ON)).toBe(true);
  await setConfig(K.CELL_RUNTIME, false, ACTOR);
  await loadConfig();
  const off = cellRuntimeOrgs();
  expect('only' in off && off.only.includes(ON) && !off.only.includes(OFF)).toBe(true);
});
