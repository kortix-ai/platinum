// API keys bound to an app (appScope.ts), through the WHOLE server: whether a request is let through is decided by the
// /v1 scope middleware, which a harness of one router would stub. The walk below asks for every route that the server
// has, so a new one that such a key gets into fails here until it is opened on purpose.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type postgres from 'postgres';
import { createHash, randomBytes } from 'node:crypto';
import { ulid } from 'ulid';
import { EDITS, OPEN, appKeyRefusal, boundApp, editRefusal, sourceOutOfScope } from './appScope';
import { K, patchOrgOverride, resetConfig, setConfig } from './config';
import { terminalScopeAllowed } from './scopes';
import { encrypt } from './secrets';
import { cleanupOrg, makeOrg } from './test/factories';
import { DB_READY, dbTest, intPg } from './test/integration';
import { useFakeObjectStorage } from './test/objectStorage';

process.env.PORT = '0';
process.env.PT_SECRETS_KEY ??= 'a'.repeat(64);
// The walk is one organization asking for more than it may in a second.
process.env.PT_ORG_MUT_RATE = process.env.PT_ORG_MUT_BURST = '100000';
const restoreStorage = useFakeObjectStorage();
let pg: ReturnType<typeof postgres>;
let srv: { port: number; stop?: (force?: boolean) => void };
let routes: { method: string; path: string }[] = [];
const FLAGS = [K.APPS_ENABLED, K.AGENTS_ENABLED, K.BROWSERS_ENABLED, K.INFERENCE_ENABLED, K.RUNNERS_ENABLED, ...Object.entries(K).filter(([name]) => /^COMPAT_.*_ENABLED$/.test(name)).map(([, key]) => key)];
let ORG = '', OTHER = '', write = '', read = '', full = '';
/** A person of the organization, who made the keys. */
const MAKER = { id: `usr_${ulid()}`, email: `maker-${ulid().toLowerCase()}@example.test` };
const A = `app_${ulid()}`, B = `app_${ulid()}`, THEIRS = `app_${ulid()}`;

/** What a compatible API reads its key from, in place of the Authorization header. */
const KEY_HEADERS = ['x-api-key', 'x-pt-api-key', 'x-goog-api-key', 'x-bb-api-key', 'steel-api-key', 'x-browser-use-api-key', 'anchor-api-key', 'x-access-token'];
const call = (token: string, method: string, path: string, body?: unknown, more: Record<string, string> = {}) => fetch(`http://127.0.0.1:${srv.port}${path}`, {
  method, redirect: 'manual', headers: { authorization: `Bearer ${token}`, ...more, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
  body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000),
});
async function keyOf(scopes: string[]): Promise<string> {
  const pub = `ak${randomBytes(5).toString('hex')}`, token = `pt_live_${pub}_${randomBytes(16).toString('hex')}`;
  await pg`INSERT INTO api_keys (id, org_id, user_id, prefix, hash, scopes, name)
           VALUES (${`key_${pub}`}, ${ORG}, ${MAKER.id}, ${`pt_live_${pub}`}, ${createHash('sha256').update(token).digest('hex')}, ${pg.json(scopes)}, 'app key test')`;
  return token;
}
const appOf = (org: string, id: string) => pg`INSERT INTO apps (id, org_id, slug, source, port)
  VALUES (${id}, ${org}, ${id.replace('_', '-').toLowerCase()}, ${pg.json({ kind: 'image', image: '' })}, 3000)`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg); OTHER = await makeOrg(pg);
  await pg`INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at) VALUES (${MAKER.id}, 'Maker', ${MAKER.email}, true, now(), now())`;
  for (const org of [ORG, OTHER]) await pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at) VALUES (${`mem_${ulid()}`}, ${org}, ${MAKER.id}, 'owner', now())`;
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
    await pg`DELETE FROM oidc_trusts WHERE org_id = ${ORG}`;
    await pg`DELETE FROM apps WHERE org_id IN (${ORG}, ${OTHER})`;
    await pg`DELETE FROM git_connections WHERE org_id = ${ORG}`;
    await pg`DELETE FROM bauth_user WHERE id = ${MAKER.id}`;
    await patchOrgOverride(ORG, { unset: ['apps'] }, 'app-key-test').catch(() => {});
    for (const flag of FLAGS) await resetConfig(flag, 'app-key-test').catch(() => {});
    await cleanupOrg(pg, ORG); await cleanupOrg(pg, OTHER);
  } finally { await pg.end(); }
});

/** A route's address with something in each of its parameters: the app under /v1/apps, and what is nowhere else. */
const at = (path: string, id: string) => path.replace(/:([A-Za-z_]+)(\{[^}]*\})?\??/g, (_, name) => (name === 'id' && path.startsWith('/v1/apps/') ? id : 'x1')).replaceAll('*', 'x1');
/** The open routes that name no app, each with what this key and the one that only reads are answered there, and why it may be open. */
const NAMES_NO_APP: Record<string, [write: number, read: number, why: string]> = {
  'GET /v1/auth/me': [200, 200, 'which organization the key is of'],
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
  // One that should not be, as no such set is given, is held to its app all the same.
  const both = await keyOf(['*', `app:${A}`]);
  expect([(await call(both, 'GET', `/v1/apps/${A}`)).status, (await call(both, 'GET', `/v1/apps/${B}`)).status, (await call(both, 'GET', '/v1/sandboxes')).status]).toEqual([200, 403, 403]);
  // The same path written in another way is no way around it.
  for (const path of [`/v1/apps/${A}/`, `/v1/apps//${A}`, `/v1/apps/${A}/%64omains`, '/v1/apps/deployments', '/v1/apps/connections']) {
    expect([400, 403]).toContain((await call(write, 'GET', path)).status);
  }
}, 60_000);

/** The hosted tools, as a client that signs in with this key calls them. */
const mcp = async (token: string, method: string, params: object = {}) => {
  const r = await call(token, 'POST', '/mcp?toolsets=all&permissions=read,exec,write,manage', { jsonrpc: '2.0', id: 1, method, params }, { accept: 'application/json, text/event-stream' });
  const text = await r.text(), line = text.split('\n').find((l) => l.startsWith('data:'));
  return (JSON.parse(line ? line.slice(5) : text) as any).result;
};
/** An argument of every one that a tool must have, of the kind and the values that it takes. */
const filledIn = (schema: any): any => {
  if (schema.enum) return schema.enum[0];
  if (schema.const !== undefined) return schema.const;
  const one = schema.anyOf ?? schema.oneOf;
  if (one) return filledIn(one[0]);
  if (schema.type === 'object') return Object.fromEntries((schema.required ?? []).map((k: string) => [k, filledIn(schema.properties[k])]));
  if (schema.type === 'array') return [filledIn(schema.items ?? { type: 'string' })];
  return schema.type === 'number' || schema.type === 'integer' ? Math.max(1, schema.minimum ?? 1) : schema.type === 'boolean' ? true : 'x1';
};

dbTest('every tool of the MCP server is asked: none gives such a key more than its app', async () => {
  const was = (await pg`SELECT id, name, cpu, deleted_at, stopped_at FROM apps WHERE id = ANY(${[A, B]}) ORDER BY id`).map((a) => ({ ...a }));
  const { tools } = await mcp(write, 'tools/list'), got: Record<string, string> = {};
  expect(tools.length).toBeGreaterThan(50);
  // Each with what it must have, and with another app of the organization where it takes an app. The one tool that is answered lists its own app.
  const todo = [...tools];
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let t = todo.shift(); t; t = todo.shift()) {
      const args = filledIn({ type: 'object', ...t.inputSchema });
      if (t.name.startsWith('app_') && t.inputSchema.properties?.app_id) args.app_id = B;
      const r = await mcp(write, 'tools/call', { name: t.name, arguments: args });
      if (!r?.isError) got[t.name] = JSON.stringify(r);
    }
  }));
  expect(Object.keys(got)).toEqual(['app_list']);
  expect([got.app_list!.includes(A), got.app_list!.includes(B)]).toEqual([true, false]);
  // Who may do everything is answered by more of them: it is the key that they fail for.
  expect((await mcp(full, 'tools/call', { name: 'sandbox_list', arguments: {} })).isError).not.toBe(true);
  const own = await mcp(read, 'tools/call', { name: 'app_get', arguments: { ...filledIn({ type: 'object', ...tools.find((t: any) => t.name === 'app_get').inputSchema }), app_id: A } });
  expect([own.isError ?? false, JSON.stringify(own).includes(A)]).toEqual([false, true]);
  expect((await pg`SELECT id, name, cpu, deleted_at, stopped_at FROM apps WHERE id = ANY(${[A, B]}) ORDER BY id`).map((a) => ({ ...a }))).toEqual(was);
}, 180_000);

const made = async (token: string, scopes: string[]) => {
  const r = await call(token, 'POST', '/v1/auth/api-keys', { name: 'ci', scopes });
  return { status: r.status, ...((await r.json()) as { id: string; token: string; scopes?: string[]; code?: string; error?: string }) };
};
const slugOf = (id: string) => id.replace('_', '-').toLowerCase();
/** A preview of app A. */
async function previewOfA(): Promise<string> {
  const id = `app_${ulid()}`;
  await appOf(ORG, id);
  await pg`UPDATE apps SET preview_of = ${A}, preview_repository = 1, preview_number = 7 WHERE id = ${id}`;
  return id;
}

dbTest('who holds everything makes one, by id or by name, and it is for that app from then on', async () => {
  const by = await made(full, [`app:${slugOf(A)}`]), reads = await made(full, [`app:${slugOf(B)}:read`]);
  expect([by.status, by.scopes, reads.status, reads.scopes]).toEqual([200, [`app:${A}`], 200, [`app:${B}:read`]]);
  expect((await call(by.token, 'PATCH', `/v1/apps/${A}`, { name: 'x' })).status).toBe(200);
  expect([(await call(reads.token, 'GET', `/v1/apps/${B}`)).status, (await call(reads.token, 'PATCH', `/v1/apps/${B}`, { name: 'x' })).status]).toEqual([200, 403]);
  // The app once by its name and once by its id is one app.
  expect((await made(full, [`app:${slugOf(A)}`, `app:${A}`])).scopes).toEqual([`app:${A}`]);
  // The name goes to another app: the key does not go with it.
  await pg`UPDATE apps SET slug = ${`${slugOf(A)}-was`} WHERE id = ${A}`;
  await pg`UPDATE apps SET slug = ${slugOf(A)} WHERE id = ${B}`;
  expect((await call(by.token, 'PATCH', `/v1/apps/${B}`, { name: 'x' })).status).toBe(403);
  await pg`UPDATE apps SET slug = ${slugOf(B)} WHERE id = ${B}`;
  await pg`UPDATE apps SET slug = ${slugOf(A)} WHERE id = ${A}`;

  const preview = await previewOfA();
  // Another organization's app reads as one that nobody has.
  for (const [scopes, says] of [
    [[`app:${THEIRS}`], 'names no app'], [[`app:${slugOf(THEIRS)}`], 'names no app'], [['app:app_nowhere'], 'names no app'], [[`app:${preview}`], 'pull request'],
    [[`app:${A}`, 'apps:read'], 'cannot be combined'], [['*', `app:${A}`], 'cannot be combined'],
    [[`app:${slugOf(A)}`, `app:${B}`], 'binds a key to one app, and this names 2'], [[`app:${A}`, `app:${B}:read`], 'binds a key to one app'], [[`app:${A}`, `app:${slugOf(A)}:read`], 'name the app once'],
  ] as const) {
    const no = await made(full, [...scopes]);
    expect([no.status, no.code, no.error]).toEqual([400, 'bad_scope', expect.stringContaining(says)]);
  }
  // A key makes a key only with full access, so neither one that may change every app, nor one for this app.
  for (const token of [by.token, write, await keyOf(['apps:write'])]) expect((await made(token, [`app:${A}`])).status).toBe(403);
}, 60_000);

dbTest('a trust for a CI gives a key for one app, when who makes the trust holds everything', async () => {
  const trust = async (token: string, scopes: string[]) => {
    const r = await call(token, 'POST', '/v1/auth/oidc/trusts', { name: 'ci', issuer: 'https://token.actions.githubusercontent.com', audience: 'aud', subject_pattern: 'repo:acme/web:ref:refs/heads/main', scopes });
    return { status: r.status, ...((await r.json()) as any) };
  };
  const ok = await trust(full, [`app:${slugOf(A)}`]);
  expect([ok.status, (ok.trust ?? ok).scopes]).toEqual([expect.any(Number), [`app:${A}`]]);
  expect(ok.status).toBeLessThan(300);
  for (const scopes of [[`app:${THEIRS}`], [`app:${A}`, `app:${B}`]]) expect((await trust(full, scopes)).status).toBe(400);
  for (const token of [write, await keyOf(['apps:write'])]) expect((await trust(token, [`app:${A}`])).status).toBe(403);
}, 60_000);

dbTest('the key ends with its app, and works for no other organization', async () => {
  const [one, two] = [`app_${ulid()}`, `app_${ulid()}`];
  await appOf(ORG, one); await appOf(ORG, two);
  const writes = await made(full, [`app:${one}`]), reads = await made(full, [`app:${one}:read`]), others = await made(full, [`app:${two}`]);
  const status = async (key: { token: string }, id = one) => (await call(key.token, 'GET', `/v1/apps/${id}`)).status;
  expect([await status(writes), await status(reads), await status(others, two)]).toEqual([200, 200, 200]);
  // What makes such keys for a CI.
  const trusts: string[] = [];
  for (const scope of [`app:${one}`, `app:${one}:read`, `app:${two}`]) {
    const r = await call(full, 'POST', '/v1/auth/oidc/trusts', { name: 'ci', issuer: 'https://token.actions.githubusercontent.com', audience: 'aud', subject_pattern: 'repo:acme/web:ref:refs/heads/main', scopes: [scope] });
    const t = (await r.json()) as any;
    trusts.push((t.trust ?? t).id);
  }
  const gone = async () => new Set((await pg`SELECT id FROM api_keys WHERE org_id = ${ORG} AND revoked_at IS NOT NULL`).map((r) => r.id));

  expect((await call(full, 'DELETE', `/v1/apps/${one}`)).status).toBe(200);
  // Nor is another made for it: its trusts are over, and the other app's is not.
  expect((await pg`SELECT id FROM oidc_trusts WHERE id = ANY(${trusts}) AND deleted_at IS NULL`).map((r) => r.id)).toEqual([trusts[2]!]);
  // At once, though they were just used: revoked, not only without an app.
  expect([await status(writes), await status(reads), await status(others, two)]).toEqual([401, 401, 200]);
  expect(await gone()).toEqual(new Set([writes.id, reads.id]));
  expect((await pg`SELECT cache_key FROM auth_invalidations`).filter((r) => [writes, reads].some((k) => String(r.cache_key).includes(k.token.slice(0, 16)))).length).toBe(2);

  // An app that went to another organization is that one's.
  await pg`UPDATE apps SET org_id = ${OTHER} WHERE id = ${two}`;
  expect(await status(others, two)).toBe(404);
  await pg`UPDATE apps SET org_id = ${ORG} WHERE id = ${two}`;
  expect((await made(full, [`app:${one}`])).error).toContain('names no app');
  expect((await pg`SELECT 1 FROM api_keys WHERE org_id = ${ORG} AND scopes @> '["*"]'::jsonb AND revoked_at IS NULL`).length).toBeGreaterThan(0);
}, 60_000);

const REPO = 'https://github.com/acme/web';
/** An app with something in every place that has a variable of it, or a credential. */
async function filled(): Promise<{ id: string; release: string; connection: string }> {
  const id = `app_${ulid()}`, release = `dpl_${ulid()}`, connection = `gc_${ulid()}`;
  const env = { PLAIN: { value: 'a-plain-value' }, SECRET: { secret: encrypt('a-secret-value') } };
  await pg`INSERT INTO git_connections (id, org_id, kind, name, token_enc) VALUES (${connection}, ${ORG}, 'pat', 'the-connection', ${pg.json(encrypt('a-token') as any)})`;
  const source = { kind: 'git', repo: REPO, connection_id: connection };
  await pg`INSERT INTO apps (id, org_id, slug, source, port, runtime_env, build_env, access_mode, access_secret_enc, previews)
    VALUES (${id}, ${ORG}, ${id.replace('_', '-').toLowerCase()}, ${pg.json(source)}, 3000, ${pg.json(env as any)}, ${pg.json(env as any)}, 'password', ${pg.json(encrypt('an-access-secret') as any)},
      ${pg.json({ on_since: null, on_by: null, repo: { repositoryId: 1, installationId: 1 }, address: REPO, connection_id: connection, runtime_env: env, build_env: env } as any)})`;
  await pg`INSERT INTO app_deployments (id, app_id, org_id, seq, source, status, env_snapshot, build_env) VALUES (${release}, ${id}, ${ORG}, 1, ${pg.json(source)}, 'superseded', ${pg.json(env as any)}, ${pg.json(env as any)})`;
  return { id, release, connection };
}

dbTest('a key that only reads gets no value of a variable, and neither key a credential, or who made it', async () => {
  const { id, release } = await filled(), reads = await keyOf([`app:${id}:read`]), writes = await keyOf([`app:${id}`]);
  const shown: string[] = [];
  for (const [method, path] of OPEN.filter(([method]) => method === 'GET')) {
    const url = at(path, id).replace(/\/deployments\/x1/, `/deployments/${release}`);
    for (const token of [reads, writes]) {
      const r = await call(token, method, url), text = await r.text(), hook = JSON.parse(text || 'null')?.git_webhook;
      // The secret of its webhook is one that deploys it, to whoever has it.
      if (hook) expect(hook.secret).toBeNull();
      for (const not of ['a-secret-value', 'a-token', 'an-access-secret', 'the-connection', MAKER.email, 'Maker']) expect({ path, not: text.includes(not) && not }).toEqual({ path, not: false });
      if (token === reads) expect({ path, value: text.includes('a-plain-value') }).toEqual({ path, value: false });
      else if (text.includes('a-plain-value')) shown.push(path);
    }
  }
  expect(shown).toEqual(['/v1/apps', '/v1/apps/:id', '/v1/apps/:id/deployments', '/v1/apps/:id/deployments/:d', '/v1/apps/:id/previews']);
  expect(((await (await call(reads, 'GET', `/v1/apps/${id}`)).json()) as any).runtime_env).toEqual({ PLAIN: { secret: false }, SECRET: { secret: true } });
  expect(await (await call(writes, 'GET', '/v1/auth/me')).json()).toMatchObject({ orgId: ORG, activeOrg: { id: ORG }, userId: null, user: null, orgs: [], orgRole: null, orgLimit: null, app: { id, may: 'write' } });
  expect(await (await call(full, 'GET', '/v1/auth/me')).json()).toMatchObject({ userId: MAKER.id, user: { email: MAKER.email }, orgRole: 'owner' });
  expect(await (await call(full, 'GET', '/v1/auth/me')).json()).not.toHaveProperty('app');
}, 60_000);

dbTest('what it may change of its app, and what not', async () => {
  const { id, release, connection } = await filled(), token = await keyOf([`app:${id}`]);
  const row = async () => (await pg`SELECT * FROM apps WHERE id = ${id}`)[0]!, was = await row();
  const refused = async (method: string, path: string, body: unknown) => {
    const r = await call(token, method, `/v1/apps/${id}${path}`, body);
    expect({ body, status: r.status, code: ((await r.json()) as any).code }).toEqual({ body, status: 403, code: 'insufficient_scope' });
  };
  for (const edit of [{ access_mode: 'public' }, { access_secret: 'another-secret' }, { previews: { enabled: true } }, { volumes: { '/data': 'a-volume' } }, { name: 'x', volumes: { '/data': 'a-volume' } }]) await refused('PATCH', '', edit);
  // A stored connection opens more than the one repository, and another app's is not its own.
  const other = `gc_${ulid()}`;
  await pg`INSERT INTO git_connections (id, org_id, kind, token_enc) VALUES (${other}, ${ORG}, 'pat', ${pg.json(encrypt('t') as any)})`;
  for (const source of [{ kind: 'git', repo: 'https://github.com/acme/other', connection_id: connection }, { kind: 'git', repo: REPO, connection_id: other }]) {
    await refused('PATCH', '', { source });
    await refused('POST', '/deploy', { source });
  }
  expect(await row()).toEqual(was);
  // Nor does a release from before give it back what the app has no more.
  await pg`UPDATE app_deployments SET template_id = 'tpl_1' WHERE id = ${release}`;
  await pg`UPDATE apps SET source = ${pg.json({ kind: 'image', image: 'web:1' })} WHERE id = ${id}`;
  await refused('POST', '/rollback', { to_release: 1 });
  // A token of its own that was taken from the app, or changed, does not come back with one either.
  await pg`UPDATE app_deployments SET source = ${pg.json({ kind: 'git', repo: REPO, token_enc: encrypt('was') } as any)} WHERE id = ${release}`;
  for (const now of [{ kind: 'git', repo: REPO }, { kind: 'git', repo: REPO, token_enc: encrypt('now') }]) {
    await pg`UPDATE apps SET source = ${pg.json(now as any)} WHERE id = ${id}`;
    await refused('POST', '/rollback', { to_release: 1 });
  }
  // No repository is asked below.
  await pg`UPDATE apps SET source = ${pg.json({ kind: 'image', image: 'web:1' })} WHERE id = ${id}`;

  const r = await call(token, 'PATCH', `/v1/apps/${id}`, { runtime_env: { MINE: { value: 'x' } }, env_mode: 'merge', cpu: 2, health_path: '/up', health_cmd: ['true'] });
  expect(r.status).toBe(200);
  expect(await row()).toMatchObject({ cpu: 2, health_path: '/up', health_cmd: ['true'], runtime_env: { ...was.runtime_env, MINE: { value: 'x' } } });
}, 60_000);

/** The fields of an edit that such a key is refused, and why. */
const NOT_ITS_EDITS: Record<string, string> = {
  access_mode: 'who may open the app is for a person', access_secret: 'the same',
  previews: 'they are apps of their own',
  project_id: 'a project is the organization\'s',
  autoscale: 'not decided: the API takes none yet', start_timeout_minutes: 'the same', release_timeout_minutes: 'the same',
};
test('every field of an edit is open to such a key or refused, on purpose', async () => {
  const { PatchBody } = await import('./api/apps'), fields = Object.keys(PatchBody.shape);
  expect(fields.filter((f) => !EDITS.has(f)).sort()).toEqual(Object.keys(NOT_ITS_EDITS).sort());
  expect([...EDITS].filter((f) => !fields.includes(f))).toEqual([]);
  for (const f of fields) expect([f, !!editRefusal({ scopes: ['app:app_1'] }, { [f]: null }), editRefusal({ scopes: ['apps:write'] }, { [f]: null })]).toEqual([f, f in NOT_ITS_EDITS, null]);
});

test('a stored connection is for the repository that the app has it for', () => {
  const bound = { scopes: ['app:app_1'] }, token = { n: 'n', c: 'c' };
  const git = (repo: string, more: object = {}) => ({ kind: 'git' as const, repo, ...more });
  const has = git(REPO, { connection_id: 'gc_1', ref: 'main' });
  const no = (next: any, was: any = has, restored = false) => !!sourceOutOfScope(bound, was, next, restored);
  expect(no(git(REPO, { connection_id: 'gc_1', ref: 'next', subdir: 'web' }))).toBe(false);
  expect(no(git('https://github.com/acme/public'))).toBe(false);
  expect(no(git('https://github.com/acme/other', { token_enc: token }))).toBe(false);
  expect(no({ kind: 'image', image: 'web:2' })).toBe(false);
  expect([no(git('https://github.com/acme/other', { connection_id: 'gc_1' })), no(git(REPO, { connection_id: 'gc_2' })), no(has, git(REPO)), no(has, { kind: 'image', image: 'web:1' })]).toEqual([true, true, true, true]);
  // The token of an earlier release was given for the repository of that release, and is the app's only while the app has it.
  const [one, again, next] = [encrypt('one'), encrypt('one'), encrypt('next')], back = (to: object, now: any) => no(git(REPO, to), now, true);
  expect(no(git('https://github.com/acme/other', { token_enc: one }), git(REPO, { token_enc: one }), true)).toBe(true);
  expect([back({ token_enc: one }, git(REPO, { token_enc: again })), back({}, git(REPO, { token_enc: one }))]).toEqual([false, false]);
  expect([back({ token_enc: one }, git(REPO)), back({ token_enc: one }, git(REPO, { token_enc: next }))]).toEqual([true, true]);
  expect(sourceOutOfScope({ scopes: ['apps:write'] }, has, git(REPO, { connection_id: 'gc_2' }))).toBeNull();
  expect(sourceOutOfScope({}, has, git(REPO, { connection_id: 'gc_2' }))).toBeNull();
});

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
