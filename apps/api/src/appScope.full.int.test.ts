// API keys bound to an app (appScope.ts), through the WHOLE server: whether a request is let through is decided by the
// /v1 scope middleware, which a harness of one router would stub. The walk below asks for every route that the server
// has, so a new one that such a key gets into fails here until it is opened on purpose.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type postgres from 'postgres';
import { createHash, randomBytes } from 'node:crypto';
import { ulid } from 'ulid';
import { OPEN, appKeyRefusal, boundApp } from './appScope';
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
const FLAGS = [K.APPS_ENABLED, K.AGENTS_ENABLED, K.BROWSERS_ENABLED, K.INFERENCE_ENABLED, K.RUNNERS_ENABLED, ...Object.entries(K).filter(([name]) => /^COMPAT_.*_ENABLED$/.test(name)).map(([, key]) => key)];
let ORG = '', OTHER = '', write = '', read = '', full = '';
const A = `app_${ulid()}`, B = `app_${ulid()}`, THEIRS = `app_${ulid()}`;

/** What a compatible API reads its key from, in place of the Authorization header. */
const KEY_HEADERS = ['x-api-key', 'x-pt-api-key', 'x-goog-api-key', 'x-bb-api-key', 'steel-api-key', 'x-browser-use-api-key', 'anchor-api-key', 'x-access-token'];
const call = (token: string, method: string, path: string, body?: unknown, more: Record<string, string> = {}) => fetch(`http://127.0.0.1:${srv.port}${path}`, {
  method, redirect: 'manual', headers: { authorization: `Bearer ${token}`, ...more, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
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
  // What is off answers everybody alike, and shows nothing.
  for (const flag of FLAGS) await setConfig(flag, true, 'app-key-test');
  await patchOrgOverride(ORG, { set: { apps: true } }, 'app-key-test');
  write = await keyOf([`app:${A}`]); read = await keyOf([`app:${A}:read`]); full = await keyOf(['*']);
  const server = await import('./server');
  srv = server.default as any;
  routes = server.serverRoutes().map(({ method, path }) => ({ method, path }));
}, 90_000);

afterAll(async () => {
  restoreStorage();
  if (!pg) return;
  try { srv?.stop?.(true); } catch { /* it is over */ }
  try {
    await pg`DELETE FROM api_keys WHERE org_id = ${ORG}`;
    await pg`DELETE FROM apps WHERE org_id IN (${ORG}, ${OTHER})`;
    await patchOrgOverride(ORG, { unset: ['apps'] }, 'app-key-test').catch(() => {});
    for (const flag of FLAGS) await resetConfig(flag, 'app-key-test').catch(() => {});
    await cleanupOrg(pg, ORG); await cleanupOrg(pg, OTHER);
  } finally { await pg.end(); }
});

/** A route's address with something in each of its parameters: the app under /v1/apps, and what is nowhere else. */
const at = (path: string, id: string) => path.replace(/:([A-Za-z_]+)(\{[^}]*\})?\??/g, (_, name) => (name === 'id' && path.startsWith('/v1/apps/') ? id : 'x1')).replaceAll('*', 'x1');
/** The open routes that name no app, each with what this key and the one that only reads are answered there, and why it may be open. */
const NAMES_NO_APP: Record<string, [write: number, read: number, why: string]> = {
  'GET /v1/apps': [200, 200, 'its own app alone: the next test'],
  'POST /v1/apps/static/presign': [200, 403, 'where to upload a site to: a key of the organization\'s store, and no app'],
  'POST /v1/templates/from-build/presign': [200, 403, 'where to upload a build to: the same'],
};
/** What is answered neither with a refusal nor as a key that nobody made is. */
const SAYS_MORE: Record<string, string> = {
  // The tools behind it call /v1 as the key, and get what it gets there.
  'GET /mcp': '405 method_not_allowed', 'POST /mcp': '406 ', 'PUT /mcp': '405 method_not_allowed', 'PATCH /mcp': '405 method_not_allowed', 'DELETE /mcp': '405 method_not_allowed',
};

dbTest('every route of the server is asked: only those of the list let such a key in, and those only for its own app', async () => {
  // A route that the router has for every method is asked with each of them; so is what stands before a group of routes.
  const all = [...new Set(routes.flatMap((r) => (r.method === 'ALL' ? ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] : [r.method]).map((method) => `${method} ${r.path}`)))];
  const open = OPEN.map(([method, path]) => `${method} ${path}`);
  // An entry of the list that names no route would open the next one of that name. One that names no app says why it may.
  expect(open.filter((r) => !all.includes(r))).toEqual([]);
  expect(open.filter((r) => !r.includes('/:id')).sort()).toEqual(Object.keys(NAMES_NO_APP).sort());

  const nobodys = `pt_live_nobody_${'0'.repeat(32)}`, wrong: Record<string, unknown> = {}, asked = new Set<string>();
  const ask = async (token: string, method: string, path: string) => {
    const r = await call(token, method, path, undefined, Object.fromEntries(KEY_HEADERS.map((h) => [h, token])));
    return `${r.status} ${((await r.json().catch(() => null)) as any)?.code ?? ''}`;
  };
  const walk = async (name: string) => {
    const [method, path] = name.split(' ') as [string, string];
    asked.add(name);
    if (NAMES_NO_APP[name]) {
      const got = [await ask(write, method, path), await ask(read, method, path)].map((a) => Number(a.slice(0, 3)));
      if (`${got}` !== `${NAMES_NO_APP[name]!.slice(0, 2)}`) wrong[name] = got;
      return;
    }
    if (open.includes(name)) {
      for (const id of [B, THEIRS, `app_${ulid()}`]) {
        const got = await ask(write, method, at(path, id));
        if (got !== '403 app_out_of_scope') wrong[name] = got;
      }
      return;
    }
    // Refused, or answered as a key that nobody made is: it says nothing there, and gets nothing for it.
    for (const token of [write, read]) {
      const got = await ask(token, method, at(path, A));
      if (got.startsWith('403 ')) continue;
      // A public form that has had enough of this address says so to whoever asks next.
      const theirs = await ask(nobodys, method, at(path, A));
      if (got !== theirs && !theirs.startsWith('429 ')) wrong[name] = got;
    }
  };
  const todo = [...all];
  await Promise.all(Array.from({ length: 8 }, async () => { for (let next = todo.shift(); next; next = todo.shift()) await walk(next); }));
  expect(wrong).toEqual(SAYS_MORE);
  expect(all.filter((r) => !asked.has(r))).toEqual([]);
}, 300_000);

dbTest('it sees its app and no other, and changes it only when it may', async () => {
  const ids = async (token: string) => ((await (await call(token, 'GET', '/v1/apps')).json()) as any[]).map((a) => a.id).sort();
  expect([await ids(write), await ids(read), await ids(full)]).toEqual([[A], [A], [A, B].sort()]);
  // In pages too: the one page is its app, and there is no next one to learn of.
  const page = async (token: string, query: string) => { const { apps, next_cursor } = (await (await call(token, 'GET', `/v1/apps?${query}`)).json()) as any; return [apps.map((a: any) => a.id), next_cursor]; };
  expect(await page(full, 'limit=1')).toEqual([[expect.any(String)], expect.any(String)]);
  for (const token of [write, read]) expect([await page(token, 'limit=1'), await page(token, 'limit=200')]).toEqual([[[A], null], [[A], null]]);
  for (const token of [write, read]) {
    expect((await call(token, 'GET', `/v1/apps/${A}`)).status).toBe(200);
    expect((await call(token, 'HEAD', `/v1/apps/${A}/deployments`)).status).toBe(200);
  }
  const name = async (token: string, to: string) => (await call(token, 'PATCH', `/v1/apps/${A}`, { name: to })).status;
  expect([await name(write, 'one'), await name(read, 'two')]).toEqual([200, 403]);
  expect((await pg`SELECT name FROM apps WHERE id = ${A}`)[0]!.name).toBe('one');
  for (const [method, path, needs] of OPEN) {
    if (needs === 'read') continue;
    const r = await call(read, method, at(path, A), method === 'GET' ? undefined : {});
    expect({ path, status: r.status, code: ((await r.json()) as any).code }).toEqual({ path, status: 403, code: 'insufficient_scope' });
  }
  // The same path written in another way is no way around it.
  for (const path of [`/v1/apps/${A}/`, `/v1/apps//${A}`, `/v1/apps/${A}/%64omains`, '/v1/apps/deployments', '/v1/apps/connections']) {
    expect([400, 403]).toContain((await call(write, 'GET', path)).status);
  }
}, 60_000);

test('what such a key holds is read from its tokens alone', () => {
  const held = (...scopes: string[]) => boundApp(scopes);
  expect([held('apps:write'), held('*'), held(), boundApp(undefined)]).toEqual([null, null, null, null]);
  expect([held('app:app_1'), held('app:app_1:read')]).toEqual([{ id: 'app_1', may: 'write' }, { id: 'app_1', may: 'read' }]);
  // One that names no app, or more than one, is still such a key, and opens none.
  for (const bad of [['app:'], ['app:app_1:write'], ['app::read'], ['app:app_1', 'app:app_2'], ['app:app_1:read', 'app:app_1']]) expect(held(...bad)).toEqual({ id: '', may: 'read' });
  // What comes with it and no such key is given opens no more for it.
  expect([held('sandboxes:*', 'app:app_1'), held('*', 'app:app_1:read')]).toEqual([{ id: 'app_1', may: 'write' }, { id: 'app_1', may: 'read' }]);
  expect(appKeyRefusal(held('app:')!, 'GET', '/v1/apps')).toBeNull();
  expect(appKeyRefusal(held('app:')!, 'GET', '/v1/apps/app_1')?.code).toBe('app_out_of_scope');
  expect(terminalScopeAllowed({ role: 'org', scopes: ['app:app_1'] })).toBe(false);
});
