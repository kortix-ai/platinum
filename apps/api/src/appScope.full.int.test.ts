// API keys bound to an app (appScope.ts), through the WHOLE server: whether a request is let through is decided by the
// /v1 scope middleware, which a harness of one router would stub. The walk below asks for every route that the server
// has, so a new one that such a key gets into fails here until it is opened on purpose.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type postgres from 'postgres';
import { createHash, randomBytes } from 'node:crypto';
import { ulid } from 'ulid';
import { OPEN, appKeyRefusal, scopedApps } from './appScope';
import { K, patchOrgOverride, resetConfig, setConfig } from './config';
import { terminalScopeAllowed } from './scopes';
import { cleanupOrg, makeOrg } from './test/factories';
import { DB_READY, dbTest, intPg } from './test/integration';
import { useFakeObjectStorage } from './test/objectStorage';

process.env.PORT = '0';
// The walk is one organization asking for more than it may in a second.
process.env.PT_ORG_MUT_RATE = process.env.PT_ORG_MUT_BURST = '100000';
const restoreStorage = useFakeObjectStorage();
let pg: ReturnType<typeof postgres>;
let srv: { port: number; stop?: (force?: boolean) => void };
let routes: { method: string; path: string }[] = [];
let ORG = '', OTHER = '', write = '', read = '', full = '';
const A = `app_${ulid()}`, B = `app_${ulid()}`, THEIRS = `app_${ulid()}`;

const call = (token: string, method: string, path: string, body?: unknown) => fetch(`http://127.0.0.1:${srv.port}${path}`, {
  method, redirect: 'manual', headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
  body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000),
});
async function keyOf(scopes: string[]): Promise<string> {
  const pub = `ak${randomBytes(5).toString('hex')}`, token = `pt_live_${pub}_${randomBytes(16).toString('hex')}`;
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name)
           VALUES (${`key_${pub}`}, ${ORG}, ${`pt_live_${pub}`}, ${createHash('sha256').update(token).digest('hex')}, ${pg.json(scopes)}, 'app key test')`;
  return token;
}
const appOf = (org: string, id: string) => pg`INSERT INTO apps (id, org_id, slug, source, port)
  VALUES (${id}, ${org}, ${id.replace('_', '-').toLowerCase()}, ${pg.json({ kind: 'image', image: '' })}, 3000)`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg); OTHER = await makeOrg(pg);
  await appOf(ORG, A); await appOf(ORG, B); await appOf(OTHER, THEIRS);
  await setConfig(K.APPS_ENABLED, true, 'app-key-test');
  await patchOrgOverride(ORG, { set: { apps: true } }, 'app-key-test');
  write = await keyOf([`app:${A}`]); read = await keyOf([`app:${A}:read`]); full = await keyOf(['*']);
  const server = await import('./server');
  srv = server.default as any;
  routes = server.serverRoutes().filter((r) => r.method !== 'ALL' || !r.path.endsWith('*')).map(({ method, path }) => ({ method, path }));
}, 90_000);

afterAll(async () => {
  restoreStorage();
  if (!pg) return;
  try { srv?.stop?.(true); } catch { /* it is over */ }
  try {
    await pg`DELETE FROM api_keys WHERE org_id = ${ORG}`;
    await pg`DELETE FROM apps WHERE org_id IN (${ORG}, ${OTHER})`;
    await patchOrgOverride(ORG, { unset: ['apps'] }, 'app-key-test').catch(() => {});
    await resetConfig(K.APPS_ENABLED, 'app-key-test').catch(() => {});
    await cleanupOrg(pg, ORG); await cleanupOrg(pg, OTHER);
  } finally { await pg.end(); }
});

/** A route's address with something in each of its parameters: the app under /v1/apps, and what is nowhere else. */
const at = (path: string, id: string) => path.replace(/:([A-Za-z_]+)(\{[^}]*\})?\??/g, (_, name) => (name === 'id' && path.startsWith('/v1/apps/') ? id : 'x1')).replaceAll('*', 'x1');
const OPENED = new Set(OPEN.map(([method, path]) => `${method} ${path}`));

dbTest('of all routes of the server only those of the list let such a key in, and those only for its own app', async () => {
  expect(routes.length).toBeGreaterThan(400);
  // An entry of the list that names no route would open the next one of that name.
  const there = new Set(routes.map((r) => `${r.method} ${r.path}`));
  expect([...OPENED].filter((r) => !there.has(r))).toEqual([]);

  const nobodys = `pt_live_nobody_${'0'.repeat(32)}`, wrong: Record<string, unknown> = {};
  const asked = async (token: string, method: string, path: string) => {
    const r = await call(token, method, path);
    return `${r.status} ${((await r.json().catch(() => null)) as any)?.code ?? ''}`;
  };
  const todo = routes.flatMap((r) => (r.method === 'ALL' ? ['GET', 'POST'] : [r.method]).map((method) => [method, r.path] as const));
  const ask = async ([method, path]: readonly [string, string]) => {
    const name = `${method} ${path}`;
    if (OPENED.has(name)) {
      if (!path.includes(':id')) return;
      for (const id of [B, THEIRS, `app_${ulid()}`]) {
        const got = await asked(write, method, at(path, id));
        if (got !== '403 app_out_of_scope') wrong[name] = got;
      }
      return;
    }
    // Refused, or answered as a key that nobody made is: it says nothing there, and gets nothing for it.
    for (const token of [write, read]) {
      const got = await asked(token, method, at(path, A));
      if (got.startsWith('403 ')) continue;
      // A public form that has had enough of this address says so to whoever asks next.
      const theirs = await asked(nobodys, method, at(path, A));
      if (got !== theirs && !theirs.startsWith('429 ')) wrong[name] = got;
    }
  };
  await Promise.all(Array.from({ length: 8 }, async () => { for (let next = todo.shift(); next; next = todo.shift()) await ask(next); }));
  // The tools behind /mcp call /v1 as the key, and get what it gets there.
  expect(wrong).toEqual({ 'GET /mcp': '405 method_not_allowed', 'POST /mcp': '406 ' });
}, 300_000);

dbTest('it sees its app and no other, and changes it only when it may', async () => {
  const ids = async (token: string) => ((await (await call(token, 'GET', '/v1/apps')).json()) as any[]).map((a) => a.id).sort();
  expect([await ids(write), await ids(read), await ids(full)]).toEqual([[A], [A], [A, B].sort()]);
  for (const token of [write, read]) {
    expect((await call(token, 'GET', `/v1/apps/${A}`)).status).toBe(200);
    expect((await call(token, 'HEAD', `/v1/apps/${A}/deployments`)).status).toBe(200);
  }
  const name = async (token: string, to: string) => (await call(token, 'PATCH', `/v1/apps/${A}`, { name: to })).status;
  expect([await name(write, 'one'), await name(read, 'two')]).toEqual([200, 403]);
  expect((await pg`SELECT name FROM apps WHERE id = ${A}`)[0]!.name).toBe('one');
  for (const [method, path, needs] of OPEN) {
    if (needs === 'read') continue;
    const r = await call(read, method, at(path, A), {});
    expect({ path, status: r.status, code: ((await r.json()) as any).code }).toEqual({ path, status: 403, code: 'insufficient_scope' });
  }
  // The same path written in another way is no way around it.
  for (const path of [`/v1/apps/${A}/`, `/v1/apps//${A}`, `/v1/apps/${A}/%64omains`, '/v1/apps/deployments', '/v1/apps/connections']) {
    expect([400, 403]).toContain((await call(write, 'GET', path)).status);
  }
}, 60_000);

test('what such a key holds is read from its tokens alone', () => {
  const held = (...scopes: string[]) => { const a = scopedApps(scopes); return a && [...a]; };
  expect(held('apps:write')).toBeNull();
  expect(held('*')).toBeNull();
  expect(held('app:app_1:read', 'app:app_1', 'app:app_2:read')).toEqual([['app_1', 'write'], ['app_2', 'read']]);
  expect(held('app:app_1', 'app:app_1:read')).toEqual([['app_1', 'write']]);
  // One that names nothing, or comes with what no such key is given, opens no more for it.
  for (const bad of [['app:'], ['app:app_1:write'], ['app::read']]) expect(held(...bad)).toEqual([]);
  expect(held('sandboxes:*', 'app:app_1')).toEqual([['app_1', 'write']]);
  expect(appKeyRefusal(new Map(), 'GET', '/v1/apps')).toBeNull();
  expect(appKeyRefusal(new Map(), 'GET', '/v1/apps/app_1')?.code).toBe('app_out_of_scope');
  expect(terminalScopeAllowed({ role: 'org', scopes: ['app:app_1'] })).toBe(false);
});
