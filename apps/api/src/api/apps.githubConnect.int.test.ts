// Finishing a GitHub App install: the callback GitHub sends the browser to, over
// a real Postgres. Stood in for: GitHub (its OAuth and installation answers) and
// the browser's session. Run: bun test src/api/apps.githubConnect.int.test.ts
import { afterAll, afterEach, beforeAll, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import { cleanupOrg, makeOrg } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';

const pg = intPg(4);
const USER = 'usr_github_connect', INSTALLATION = 51_204_118;
let org = '';
const github = { ...await import('../apps/github') };
mock.module('../apps/github', () => ({
  ...github,
  githubAppConfigured: () => true,
  exchangeOAuthCode: async () => 'user-token',
  userHasInstallation: async (_: string, id: number) => id === INSTALLATION,
  installationAccount: async () => ({ login: 'acme', type: 'Organization' }),
}));
const auth = { ...await import('../auth') };
mock.module('../auth', () => ({ ...auth, authenticateRequest: async () => ({ userId: USER, orgId: org, role: 'org', apiKeyId: null }) }));
const { handleGithubCallback, signState } = await import('./apps');
const { K, __setConfigValueForTest } = await import('../config');
const app = new Hono().get('/callback', handleGithubCallback);
const finish = () => app.request('/callback?' + new URLSearchParams({ installation_id: String(INSTALLATION), code: 'c', setup_action: 'install', state: signState(org, USER) }));
const live = () => pg`SELECT id, account_login, created_by FROM git_connections WHERE org_id = ${org} AND installation_id = ${INSTALLATION} AND deleted_at IS NULL`;

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  __setConfigValueForTest(K.APPS_ENABLED, true);
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { apps: true } });
});
afterEach(async () => { if (DB_READY) await pg`DELETE FROM git_connections WHERE org_id = ${org}`; });
afterAll(async () => {
  __setConfigValueForTest(K.APPS_ENABLED, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  if (DB_READY) await cleanupOrg(pg, org);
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
