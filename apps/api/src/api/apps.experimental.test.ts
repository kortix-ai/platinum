// Real Apps handlers, with only external identity/installation services stood in for.
import { afterEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { __setConfigValueForTest, K } from '../config';

let exchanges = 0;
const github = await import('../apps/github');
mock.module('../apps/github', () => ({
  ...github,
  githubAppConfigured: () => true,
  exchangeOAuthCode: async () => { exchanges++; return null; },
}));
const auth = await import('../auth');
mock.module('../auth', () => ({
  ...auth,
  authenticateRequest: async () => ({ userId: 'usr_experimental', orgId: 'org_experimental' }),
}));
const { appsRoute, handleGithubCallback, signState } = await import('./apps');
const { apiOnError } = await import('../apiOnError');
const app = new Hono<{ Variables: { auth: { role: 'org'; orgId: string } } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: 'org_experimental' });
  await next();
});
app.route('/v1/apps', appsRoute);
app.get('/github/callback', handleGithubCallback);
app.onError(apiOnError);
const callback = () => app.request('/github/callback?' + new URLSearchParams({
  installation_id: '42', code: 'synthetic-code', state: signState('org_experimental', 'usr_experimental'),
}));

afterEach(() => {
  __setConfigValueForTest(K.APPS_ENABLED, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  exchanges = 0;
});

test('Apps create is invisible without both opt-ins; opt-in reaches body validation, not a deployment', async () => {
  for (const flag of [undefined, false, true]) {
    __setConfigValueForTest(K.APPS_ENABLED, flag);
    for (const grant of [undefined, false, 0, true, 2]) {
      __setConfigValueForTest(K.ORG_OVERRIDES, { org_experimental: grant === undefined ? {} : { apps: grant } });
      const res = await app.request('/v1/apps', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      // Validation responds 400 once the real handler is exposed. It performs no DB write.
      expect(res.status, JSON.stringify({ flag, grant })).toBe(flag === true && (grant === true || grant === 2) ? 400 : 404);
    }
  }
});

test('GitHub callback rechecks the signed org grant before any external exchange', async () => {
  for (const flag of [undefined, false, true]) {
    __setConfigValueForTest(K.APPS_ENABLED, flag);
    for (const grant of [undefined, false, 0]) {
      __setConfigValueForTest(K.ORG_OVERRIDES, { org_experimental: grant === undefined ? {} : { apps: grant } });
      expect((await callback()).status, JSON.stringify({ flag, grant })).toBe(404);
    }
  }
  expect(exchanges).toBe(0);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_experimental: { apps: true } });
  expect((await callback()).status).toBe(403); // synthetic OAuth exchange refuses; nothing is bound
  expect(exchanges).toBe(1);
});
