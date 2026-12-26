// "Connect GitHub" is offered only where an install can be finished.
import { afterEach, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { appsRoute, handleGithubCallback } from '../api/apps';
import { K, __setConfigValueForTest } from '../config';
import { githubAppConfigured } from './github';

const KEYS = [K.GITHUB_APP_ID, K.GITHUB_APP_SLUG, K.GITHUB_APP_PRIVATE_KEY, K.GITHUB_APP_CLIENT_ID, K.GITHUB_APP_CLIENT_SECRET];
const ALL = [...KEYS, K.APPS_ENABLED, K.ORG_OVERRIDES];
afterEach(() => { for (const k of ALL) __setConfigValueForTest(k, undefined); });

test('with any one of the install\'s settings missing it is not offered, not started and not finished', async () => {
  __setConfigValueForTest(K.APPS_ENABLED, true);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { apps: true } });
  const api = new Hono<any>();
  api.get('/callback', handleGithubCallback);
  api.use('*', async (c: any, next: any) => { c.set('auth', { orgId: 'org_a', userId: 'usr_a', role: 'org' }); await next(); });
  api.route('/', appsRoute);
  const seen = async () => [githubAppConfigured(), (await api.request('/github/install')).status, (await api.request('/callback')).status];

  for (const k of KEYS) __setConfigValueForTest(k, 'set');
  expect(await seen()).toEqual([true, 200, 400]); // 400: a callback with no state
  for (const missing of KEYS) {
    __setConfigValueForTest(missing, '');
    expect([missing, ...await seen()]).toEqual([missing, false, 400, 404]);
    __setConfigValueForTest(missing, 'set');
  }
});
