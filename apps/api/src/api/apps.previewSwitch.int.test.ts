// PATCH /v1/apps/:id with `previews`: an app's previews turned on and off, and the variables they are given, over a real
// Postgres. GitHub is stood in for, at fetch. What the leader makes of it is apps/previewPass.int.test.ts.
// Run: bun test src/api/apps.previewSwitch.int.test.ts
import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, spyOn } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { Hono } from 'hono';
import { cleanupOrg, makeOrg } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';

process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
process.env.PT_PUBLIC_API_URL = 'https://api.test'; // where this control plane is
let home = true;
const region = { ...await import('../cpRegion') };
mock.module('../cpRegion', () => ({ ...region, isHomeRegion: () => home }));
const { appsRoute } = await import('./apps');
const { authRoute } = await import('./auth');
const { apiOnError } = await import('../apiOnError');
const { SWITCH } = await import('../apps/previewSwitch');
const { K, __setConfigValueForTest: set } = await import('../config');

const pg = intPg(4), WEB = 700, API = 701, INSTALLED = 90, SETTINGS = 'https://github.com/settings/installations/90';
const FROM = { kind: 'git', repo: 'https://github.com/acme/web.git', connection_id: 'gc_switch' }, ELSEWHERE = { ...FROM, repo: 'https://github.com/acme/api' };

/** What GitHub says; null: that there is no such thing, undefined: nothing, and a function comes to nothing or to an answer that is of use. */
const usual = () => ({
  app: { events: ['push', 'pull_request'], permissions: { statuses: 'write', pull_requests: 'write' } } as object | undefined,
  hook: { url: 'https://api.test/v1/apps/github/webhook', content_type: 'json' },
  installation: { id: INSTALLED, suspended_at: null, permissions: { statuses: 'write', pull_requests: 'write' }, html_url: SETTINGS } as object | null | undefined,
  repo: async (name: string): Promise<object | null | undefined> => ({ id: name === 'acme/web' ? WEB : API }),
});
let says = usual(), asked: string[] = [], n = 0;
const real = globalThis.fetch;
const github = spyOn(globalThis, 'fetch').mockImplementation((async (to: any, init: any) => {
  const u = new URL(String(to?.url ?? to)), p = u.pathname, [, name, whose] = /^\/repos\/([^/]+\/[^/]+)(\/installation)?$/.exec(p) ?? [];
  if (u.hostname !== 'api.github.com') return real(to, init);
  asked.push(p);
  if (p === `/app/installations/${INSTALLED}/access_tokens`) return Response.json({ token: 'a-token', expires_at: new Date(Date.now() + 3_600_000).toISOString() });
  const said = p === '/app' ? says.app : p === '/app/hook/config' ? says.hook : whose ? says.installation : await says.repo(name!);
  return said ? Response.json(said) : Response.json({ message: 'no' }, { status: said === null ? 404 : 500 });
}) as any);

let acme = '', other = '', user = 'usr_ada';
const web = new Hono<{ Variables: { auth: any } }>();
web.use('*', async (c, next) => { c.set('auth', { orgId: acme, role: 'org', userId: user, apiKeyId: null }); await next(); });
web.route('/v1/apps', appsRoute); web.route('/v1/auth', authRoute);
web.onError(apiOnError);
const call = async (method: string, path: string, body?: object) => {
  const r = await web.request(path, { method, ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
  return { status: r.status, body: await r.json() as any };
};
const send = (id: string, previews: object, rest: object = {}) => call('PATCH', `/v1/apps/${id}`, { previews, ...rest });
const look = async (id: string) => (await call('GET', `/v1/apps/${id}/previews`)).body;
const row = async (id: string) => (await pg`SELECT * FROM apps WHERE id = ${id}`)[0]!;
const kept = async (id: string) => (await row(id)).previews;

const on = (repositoryId: number) => ({ on_since: '2026-12-01T00:00:00.000Z', on_by: null, repo: { repositoryId, installationId: INSTALLED }, address: FROM.repo, connection_id: FROM.connection_id, runtime_env: {}, build_env: {} });
async function app(over: Record<string, unknown> = {}): Promise<string> {
  const id = `app_${process.pid}_${++n}`, { source = FROM, previews = null, ...rest } = over;
  await pg`INSERT INTO apps ${pg({ id, org_id: acme, slug: id.replaceAll('_', '-'), source: pg.json(source as any), port: 80, previews: previews && pg.json(previews as any), ...rest } as any)}`;
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  [acme, other] = [await makeOrg(pg), await makeOrg(pg)];
  set(K.APPS_ENABLED, true);
  set(K.ORG_OVERRIDES, { [acme]: { apps: true } });
  for (const k of [K.GITHUB_APP_SLUG, K.GITHUB_APP_CLIENT_ID, K.GITHUB_APP_CLIENT_SECRET, K.GITHUB_WEBHOOK_SECRET]) set(k, 'previews');
  set(K.GITHUB_APP_PRIVATE_KEY, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const app = { kind: 'github_app_installation', installation_id: INSTALLED };
  for (const c of [{ id: FROM.connection_id, ...app }, { id: 'gc_gone', ...app, deleted_at: new Date() }, { id: 'gc_token', kind: 'pat' }, { id: 'gc_theirs', ...app, org_id: other }]) {
    await pg`INSERT INTO git_connections ${pg({ org_id: acme, provider: 'github', ...c } as any)}`;
  }
});
beforeEach(() => { SWITCH.open = home = true; user = 'usr_ada'; says = usual(); asked = []; ask(); });
/** What GitHub said before of the App and its installation is not asked of this one. */
const ask = () => set(K.GITHUB_APP_ID, `app-${++n}`);
afterEach(async () => { if (DB_READY) for (const t of ['app_deployments', 'apps']) for (const org of [acme, other]) await pg`DELETE FROM ${pg(t)} WHERE org_id = ${org}`; });
afterAll(async () => {
  SWITCH.open = false;
  github.mockRestore();
  for (const k of [K.APPS_ENABLED, K.ORG_OVERRIDES, K.GITHUB_APP_ID, K.GITHUB_APP_SLUG, K.GITHUB_APP_CLIENT_ID, K.GITHUB_APP_CLIENT_SECRET, K.GITHUB_WEBHOOK_SECRET, K.GITHUB_APP_PRIVATE_KEY]) set(k, undefined);
  if (DB_READY) for (const org of [acme, other]) { await pg`DELETE FROM git_connections WHERE org_id = ${org}`; await cleanupOrg(pg, org); }
  await pg.end();
});

dbTest('turned on they are for what the app is built from, and nothing is deployed; turned off, what was chosen is kept', async () => {
  // Another port than its release has: anything that ships this app ships that.
  const id = await app({ port: 81 });
  await pg`INSERT INTO app_deployments ${pg({ id: `dpl_${id}`, app_id: id, org_id: acme, seq: 1, source: pg.json(FROM), status: 'live', config: pg.json({ port: 80 }) } as any)}`;
  const was = await row(id), [{ now }] = await pg`SELECT now()` as any;
  const r = await send(id, { enabled: true, runtime_env: { STAGE: { value: 'preview' }, KEY: { value: 'a-key-for-previews', secret: true } } });
  expect([r.status, r.body.redeploy_queued, 'previews' in r.body]).toEqual([200, false, false]);
  const first = await kept(id), chosen = { runtime_env: { STAGE: { value: 'preview' }, KEY: { secret: { n: expect.any(String), c: expect.any(String) } } }, build_env: {} };
  expect(first).toEqual({ on_since: expect.any(String), on_by: 'usr_ada', repo: { repositoryId: WEB, installationId: INSTALLED }, address: FROM.repo, connection_id: FROM.connection_id, ...chosen });
  expect(new Date(first.on_since).getTime() - now.getTime()).toBeWithin(-1, 5_000);
  expect(await row(id)).toEqual({ ...was, previews: first, updated_at: expect.any(Date) });
  expect(await pg`SELECT 1 FROM app_deployments WHERE app_id = ${id}`).toHaveLength(1);
  expect(await look(id)).toMatchObject({ enabled: true, paused_by: null, runtime_env: { STAGE: { secret: false, value: 'preview' }, KEY: { secret: true } } });

  // On already: nothing begins again, whoever asks.
  user = 'usr_bob';
  expect((await send(id, { enabled: true })).status).toBe(200);
  expect(await kept(id)).toEqual(first);
  expect((await send(id, { enabled: false })).status).toBe(200);
  expect(await kept(id)).toEqual({ ...first, on_since: null });
  expect(await look(id)).toMatchObject({ enabled: false, paused_by: null, runtime_env: { KEY: { secret: true } } });
  await send(id, { enabled: true });
  const again = await kept(id);
  expect([again.on_by, new Date(again.on_since) > new Date(first.on_since)]).toEqual(['usr_bob', true]);
  const audited = await pg`SELECT actor_user_id, metadata FROM audit_events WHERE resource_id = ${id} AND action = 'app.update' ORDER BY created_at, id`;
  expect(audited.map((e) => [e.actor_user_id, e.metadata?.previews])).toEqual([['usr_ada', 'on'], ['usr_bob', undefined], ['usr_bob', 'off'], ['usr_bob', 'on']]);
});

dbTest('why an app cannot have any is said, and nothing is written', async () => {
  const from = (source: object) => ({ of: { source } }), no = (reason: string, approve_url?: string) => [409, 'previews_unavailable', reason, approve_url], silent = [502, 'git_unreachable', undefined, undefined];
  const cases: [string, { of?: Record<string, unknown>; github?: object; rest?: object }, unknown[], boolean][] = [
    ['it is built from an image', from({ kind: 'image', image: 'web:1' }), no('no_repository'), false],
    ['from a repository elsewhere', from({ ...FROM, repo: 'https://git.example/acme/web' }), no('no_repository'), false],
    ['through no connection', from({ kind: 'git', repo: FROM.repo }), no('no_connection'), false],
    ['through a token', from({ ...FROM, connection_id: 'gc_token' }), no('no_connection'), false],
    ["through another organization's connection", from({ ...FROM, connection_id: 'gc_theirs' }), no('no_connection'), false],
    ['through one that was removed', from({ ...FROM, connection_id: 'gc_gone' }), no('disconnected'), false],
    ['it is too large', { of: { cpu: 16 } }, no('too_large'), false],
    ['it is to be too large', { rest: { ram_mb: 32768 } }, no('too_large'), false],
    ['the App was not given the repository', { github: { installation: null } }, no('no_access'), true],
    ['it was, with another installation than the one of the connection', { github: { installation: { ...usual().installation, id: INSTALLED + 1 } } }, no('no_access'), true],
    ['the App is not told of pull requests', { github: { app: { ...usual().app, events: ['push'] } } }, no('no_access'), true],
    ['it waits for a permission', { github: { installation: { ...usual().installation, permissions: { statuses: 'write' } } } }, no('permission', SETTINGS), true],
    ['GitHub does not say', { github: { installation: undefined } }, silent, true],
    ['nor which repository it is', { github: { repo: async () => undefined } }, silent, true],
    ['nor anything of use', { github: { repo: async () => ({ full_name: 'acme/web' }) } }, silent, true],
    ['nor anything at all', { github: { repo: async () => { throw new TypeError('socket closed'); } } }, silent, true],
    ['the repository is gone by then', { github: { repo: async () => null } }, no('no_access'), true],
  ];
  const got: unknown[] = [];
  for (const [what, { of, github, rest }] of cases) {
    says = { ...usual(), ...github }; asked = []; ask();
    const id = await app(of), was = await row(id), { status, body } = await send(id, { enabled: true, runtime_env: { A: { value: '1' } } }, rest);
    expect([what, await row(id)]).toEqual([what, was]);
    got.push([what, [status, body.code, body.reason, body.approve_url], asked.length > 0]);
  }
  expect(got).toEqual(cases.map(([what, , want, asks]) => [what, want, asks]));
  // One that is too large is not when it is made smaller with it.
  says = usual();
  const large = await app({ cpu: 16 });
  expect([(await send(large, { enabled: true }, { cpu: 2 })).status, (await row(large)).cpu]).toEqual([200, 2]);
});

dbTest('they are for the source that comes with them, and never for one that nobody asked GitHub about', async () => {
  using _ = spyOn(await import('../apps/git'), 'resolveCommit').mockResolvedValue(null);
  const id = await app(), its = async () => { const { repo, address, on_since } = await kept(id); return [repo.repositoryId, address, on_since]; };
  expect((await send(id, { enabled: true }, { source: ELSEWHERE })).status).toBe(200);
  const [number, address, since] = await its();
  expect([number, address]).toEqual([API, ELSEWHERE.repo]);
  // Another source alone: they are paused, until somebody turns them on for it.
  expect((await call('PATCH', `/v1/apps/${id}`, { source: FROM })).status).toBe(200);
  expect([await its(), (await look(id)).paused_by]).toEqual([[API, ELSEWHERE.repo, since], 'moved']);
  expect((await send(id, { enabled: true })).status).toBe(200);
  expect([await its(), (await look(id)).enabled]).toEqual([[WEB, FROM.repo, expect.any(String)], true]);
  expect(new Date((await its())[2]) > new Date(since)).toBe(true);
  // The repository of that name is another one since.
  says.repo = async () => ({ id: 702 });
  await send(id, { enabled: true });
  expect((await its())[0]).toBe(702);

  for (const now of [ELSEWHERE, { ...FROM, connection_id: 'gc_new' }, { kind: 'image', image: 'web:1' }]) {
    const moves = await app();
    says.repo = async () => { await pg`UPDATE apps SET source = ${pg.json(now)} WHERE id = ${moves}`; return { id: WEB }; };
    const { status, body } = await send(moves, { enabled: true });
    expect([now, status, body.code, await kept(moves)]).toEqual([now, 409, 'source_changed', null]);
  }
});

dbTest('20 apps of an organization have them on for one repository at most, also when two are turned on at once', async () => {
  for (let i = 0; i < 19; i++) await app({ previews: on(WEB) });
  // None of these is one of them.
  for (const not of [{ previews: on(API) }, { previews: { ...on(WEB), on_since: null } }, { previews: on(WEB), org_id: other }, { previews: on(WEB), deleted_at: new Date() }]) await app(not);
  const two = [await app(), await app()], gate = Promise.withResolvers<void>(), held = Promise.withResolvers<void>();
  const holder = pg.begin(async (tx) => { await tx`SELECT pg_advisory_xact_lock(hashtext('app-previews'))`; held.resolve(); await gate.promise; });
  await held.promise;
  const both = Promise.all(two.map((id) => send(id, { enabled: true })));
  // Both have done all they do before that lock.
  try {
    for (let i = 0; ; i++) {
      const [{ waiting }] = await pg`SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())` as any;
      if (waiting === 2) break;
      if (i === 200) throw new Error(`${waiting} of the two wait for the other`);
      await Bun.sleep(20);
    }
  } finally { gate.resolve(); await holder; }
  const done = await both, last = two[done.findIndex((r) => r.status === 200)]!;
  expect(done.map((r) => [r.status, r.body.reason]).sort()).toEqual([[200, undefined], [409, 'too_many_apps']]);
  // The 20th is not one more than itself.
  expect((await send(last, { enabled: true })).status).toBe(200);
  await send(last, { enabled: false });
  expect((await send(two.find((id) => id !== last)!, { enabled: true })).status).toBe(200);
});

dbTest('variables are chosen before previews are on too, and edited as the app\'s own, which they never touch', async () => {
  const id = await app({ runtime_env: pg.json({ STAGE: { value: 'production' } }) }), was = await row(id);
  SWITCH.open = false; // They can be written down before that as well.
  const { on_since, on_by, repo, address, connection_id } = on(0), never = { on_since: null, on_by, repo: { repositoryId: 0, installationId: 0 }, address: '', connection_id: '' };
  for (const nothing of [{}, { enabled: false }]) { expect((await send(id, nothing)).status).toBe(200); expect(await kept(id)).toBeNull(); }
  await send(id, { runtime_env: { STAGE: { value: 'preview' }, KEY: { value: 'k1', secret: true } }, build_env: { NPM_TOKEN: { value: 't1', secret: true }, CHANNEL: { value: 'next' } } });
  const first = await kept(id), sealed = { secret: { n: expect.any(String), c: expect.any(String) } };
  expect(first).toEqual({ ...never, runtime_env: { STAGE: { value: 'preview' }, KEY: sealed }, build_env: { NPM_TOKEN: sealed, CHANNEL: { value: 'next' } } });
  // What it does not name: a secret stays, the rest goes. With merge all of it stays.
  await send(id, { runtime_env: { MODE: { value: 'x' } } });
  expect(await kept(id)).toEqual({ ...first, runtime_env: { KEY: first.runtime_env.KEY, MODE: { value: 'x' } } });
  await send(id, { build_env: { CHANNEL: { value: 'beta' }, NPM_TOKEN: null }, runtime_env: { KEY: { keep: true }, B: { value: '2' } } }, { env_mode: 'merge' });
  expect(await kept(id)).toEqual({ ...never, runtime_env: { KEY: first.runtime_env.KEY, MODE: { value: 'x' }, B: { value: '2' } }, build_env: { CHANNEL: { value: 'beta' } } });
  const refused = await Promise.all([send(id, { runtime_env: { GONE: { keep: true } } }), send(id, { runtime_env: { 'not a name': { value: '1' } } }), send(id, { enabled: 'yes' }), send(id, { variables: {} }), call('PATCH', `/v1/apps/${id}`, { previews: null })]);
  expect(refused.map((r) => [r.status, r.body.code ?? r.body.error])).toEqual([[400, 'env_key_not_stored'], ...Array(4).fill([400, 'bad_request'])]);
  expect([await look(id), await row(id)]).toMatchObject([{ enabled: false, paused_by: null, total: 0, missing: { runtime_env: ['STAGE'] } }, { runtime_env: was.runtime_env, build_env: was.build_env }]);
  expect(asked).toEqual([]);
});

dbTest('none can be turned on yet, in another region, or for a preview; turned off they can be, and only where there can be some the dashboard is told', async () => {
  const id = await app({ previews: on(WEB) }), preview = await app({ preview_of: id, preview_repository: WEB, preview_number: 7 });
  const said = async (of: string, previews: object) => { const { status, body } = await send(of, previews); return [status, body.code, body.reason]; };
  const shown = async () => (await call('GET', '/v1/auth/me')).body.features.appPreviews;
  expect(await shown()).toBe(true);
  expect([await said(preview, { enabled: true }), await said(preview, { runtime_env: {} }), asked]).toEqual([...Array(2).fill([409, 'app_is_preview', undefined]), []]);
  home = false;
  expect([await shown(), await said(id, { enabled: true }), await said(id, { runtime_env: {} }), (await kept(id)).on_since]).toEqual([undefined, ...Array(2).fill([409, 'region_unsupported', undefined]), on(WEB).on_since]);
  expect([await said(id, { enabled: false }), (await kept(id)).on_since]).toEqual([[200, undefined, undefined], null]);
  home = true; SWITCH.open = false;
  expect([await shown(), await said(id, { enabled: true }), asked]).toEqual([undefined, [409, 'previews_unavailable', 'not_yet'], []]);
  SWITCH.open = true; set(K.GITHUB_APP_CLIENT_SECRET, '');
  expect(await shown()).toBeUndefined();
  set(K.GITHUB_APP_CLIENT_SECRET, 'previews'); set(K.ORG_OVERRIDES, { [acme]: { apps: false } });
  try { expect(await shown()).toBeUndefined(); } finally { set(K.ORG_OVERRIDES, { [acme]: { apps: true } }); }
});
