// Finishing a GitHub App install: the callback GitHub sends the browser to, over
// a real Postgres. Stood in for: GitHub (below, at fetch) and the browser's
// session. Run: bun test src/api/apps.githubConnect.int.test.ts
import { afterAll, afterEach, beforeEach, expect, mock, spyOn } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { Hono } from 'hono';
import { cleanupOrg, makeOrg } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';

const pg = intPg(4);
const USER = 'usr_github_connect', INSTALLATION = 51_204_118;
let org = '';
const auth = { ...await import('../auth') };
mock.module('../auth', () => ({ ...auth, authenticateRequest: async () => ({ userId: USER, orgId: org, role: 'org', apiKeyId: null }) }));
const { appsRoute, handleGithubCallback, signState } = await import('./apps');
const { K, __setConfigValueForTest: set } = await import('../config');
const app = new Hono().get('/callback', handleGithubCallback);
const finish = () => app.request('/callback?' + new URLSearchParams({ installation_id: String(INSTALLATION), code: 'c', setup_action: 'install', state: signState(org, USER) }));
const live = () => pg`SELECT id, account_login, created_by FROM git_connections WHERE org_id = ${org} AND installation_id = ${INSTALLATION} AND deleted_at IS NULL`;

// ── GitHub ─────────────────────────────────────────────────────────────────
const TOKEN = `/app/installations/${INSTALLATION}/access_tokens`, HELD = '/installation/repositories', SEEN = `/user/installations/${INSTALLATION}/repositories`;
const repo = (id: number, admin = true) => ({ id, full_name: `acme/r${id}`, permissions: { admin } });
const many = (n: number) => Array.from({ length: n }, (_, i) => repo(i + 1));
/** The repositories the installation holds, and those of them that the person finishing the install sees. */
let holds = many(3), sees = holds;
/** What it answers instead, by path, and every path it was asked for. */
let instead: Record<string, (page: number) => Response> = {}, asked: string[] = [];
const no = (status: number) => Response.json({ message: 'no' }, { status });
function github(p: string, page: number, sent: string): Response {
  asked.push(p);
  if (instead[p]) return instead[p]!(page);
  const list = (all: object[], token: string) => sent !== `Bearer ${token}` ? no(401) : Response.json({ total_count: all.length, repositories: all.slice((page - 1) * 100, page * 100) });
  switch (p) {
    case '/login/oauth/access_token': return Response.json({ access_token: 'person' });
    case '/user/installations': return Response.json({ installations: [{ id: INSTALLATION }] });
    // Over by the next question, so that none is reused.
    case TOKEN: return Response.json({ token: 'installation', expires_at: new Date().toISOString() });
    case `/app/installations/${INSTALLATION}`: return Response.json({ account: { login: 'acme', type: 'Organization' } });
    case HELD: return list(holds, 'installation');
    case SEEN: return list(sees, 'person');
    default: return no(404);
  }
}
const real = globalThis.fetch;
const spy = spyOn(globalThis, 'fetch').mockImplementation((async (to: any, init: any) => {
  const u = new URL(to?.url ?? String(to));
  if (!['github.com', 'api.github.com'].includes(u.hostname)) return real(to, init);
  return github(u.pathname, Number(u.searchParams.get('page') ?? 1), new Headers(init?.headers).get('authorization') ?? '');
}) as any);

const CONFIG: Record<string, unknown> = {
  [K.APPS_ENABLED]: true, [K.GITHUB_APP_ID]: '1', [K.GITHUB_APP_SLUG]: 'platinum-test', [K.GITHUB_APP_CLIENT_ID]: 'Iv1.test', [K.GITHUB_APP_CLIENT_SECRET]: 'secret',
  [K.GITHUB_APP_PRIVATE_KEY]: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
};
beforeEach(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  for (const [k, v] of Object.entries(CONFIG)) set(k, v);
  set(K.ORG_OVERRIDES, { [org]: { apps: true } });
  holds = sees = many(3); instead = {}; asked = [];
});
afterEach(async () => {
  if (!DB_READY) return;
  await pg`DELETE FROM git_connections WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
});
afterAll(async () => {
  spy.mockRestore();
  for (const k of [...Object.keys(CONFIG), K.ORG_OVERRIDES]) set(k, undefined);
  await pg.end();
});

dbTest('an installation is connected once, and who did it is on the row and in the audit log', async () => {
  for (let i = 0; i < 2; i++) expect((await finish()).status).toBe(200);
  const rows = await live();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ account_login: 'acme', created_by: USER });
  expect([...await pg`SELECT action, actor_user_id, resource_id FROM audit_events WHERE org_id = ${org}`])
    .toEqual([{ action: 'git_connection.create', actor_user_id: USER, resource_id: rows[0]!.id }]);
});

dbTest('several windows finishing at once leave one connection', async () => {
  const held = await pg.reserve();
  try {
    // Reads pass and writes wait, so each has looked before any has added.
    await held`BEGIN`;
    await held`LOCK TABLE git_connections IN EXCLUSIVE MODE`;
    const all = Promise.all(Array.from({ length: 4 }, finish));
    for (const by = Date.now() + 5000; Number((await pg`SELECT count(*) AS n FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE NOT l.granted AND a.datname = current_database()`)[0]!.n) < 4 && Date.now() < by;) await Bun.sleep(10);
    await held`COMMIT`;
    expect((await all).map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(await live()).toHaveLength(1);
  } finally { await held`ROLLBACK`.catch(() => {}); held.release(); }
});

dbTest('connecting takes an admin of every repository the installation holds', async () => {
  for (const [who, held, seen, says] of [
    ['reads one of them', many(3), [repo(1), repo(2, false), repo(3)], 'not an admin of 1 of the 3 repositories'],
    ['is not shown one', many(3), many(2), 'not an admin of 1 of the 3 repositories'],
    ['is shown none', many(3), [], 'not an admin of 3 of the 3 repositories'],
    ['reads one on the second page', many(150), [...many(149), repo(150, false)], 'not an admin of 1 of the 150 repositories'],
    ['has yet to choose any', [], [], 'holds no repositories yet'],
  ] as const) {
    holds = [...held]; sees = [...seen];
    const r = await finish();
    expect([who, r.status, await r.text(), (await live()).length]).toEqual([who, 403, expect.stringContaining(says), 0]);
  }
  holds = sees = many(150);
  expect([(await finish()).status, (await live()).length]).toEqual([200, 1]);
});

dbTest('nothing is connected unless GitHub lists the repositories whole, both all of them and the person\'s', async () => {
  const log = spyOn(console, 'warn').mockImplementation(() => {});
  holds = sees = many(150);
  let total = 1000;
  const part = (page: number, of = 150) => Response.json({ total_count: of, repositories: page === 1 ? many(100) : [] });
  const not: Record<string, (page: number) => Response> = {
    'refuses': () => no(403),
    'is down': () => no(503),
    'is not reached': () => { throw new TypeError('closed'); },
    'breaks off': () => new Response('{"total_count":150,"repositories":['),
    'has less than it counts': (page) => part(page),
    'has no second page': (page) => page === 1 ? part(1) : no(502),
    'changes all the time': (page) => part(page, total++),
    'has more than are read': () => part(1, 5001),
  };
  try {
    for (const [what, answer] of Object.entries(not)) for (const path of [TOKEN, HELD, SEEN]) {
      instead = { [path]: answer };
      const r = await finish();
      expect([what, path, r.status, await r.text()]).toEqual([what, path, 403, expect.stringContaining('did not list every repository')]);
    }
  } finally { log.mockRestore(); }
  expect(await live()).toHaveLength(0);
});

dbTest('one that is connected stays, whoever finishes its install again', async () => {
  const rows = () => pg`SELECT * FROM git_connections WHERE org_id = ${org}`;
  await finish();
  const was = [...await rows()];
  expect(was).toHaveLength(1);
  sees = []; asked = [];
  expect((await finish()).status).toBe(200);
  expect([...await rows()]).toEqual(was);
  expect(asked).not.toContain(SEEN);
  // Once it is removed, connecting it again takes an admin again.
  await pg`UPDATE git_connections SET deleted_at = now() WHERE org_id = ${org}`;
  expect([(await finish()).status, (await live()).length]).toEqual([403, 0]);
});

dbTest('all connected accounts are listed, newest first, also when there are more than 100', async () => {
  const ids = Array.from({ length: 101 }, (_, i) => `gc_${org}_${String(i).padStart(3, '0')}`);
  await pg`INSERT INTO git_connections (id, org_id, kind, created_at) SELECT id, ${org}, 'pat', '2026-12-01T10:00:00Z'::timestamptz + n * interval '1 minute' FROM unnest(${ids}::text[]) WITH ORDINALITY v(id, n)`;
  const api = new Hono<{ Variables: { auth: any } }>();
  api.use('*', async (c, next) => { c.set('auth', { orgId: org, role: 'org', apiKeyId: null }); await next(); });
  const { connections } = (await (await api.route('/v1/apps', appsRoute).request('/v1/apps/connections')).json()) as any;
  expect(connections.map((c: any) => c.id)).toEqual(ids.reverse());
});
