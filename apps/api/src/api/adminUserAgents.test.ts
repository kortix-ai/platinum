import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import type { AuthCtx } from '../auth';
import { adminUserAgentsRoute } from './adminUserAgents';

function asCaller(auth: AuthCtx | undefined) {
  const app = new Hono<{ Variables: { auth: AuthCtx | undefined } }>();
  app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
  app.route('/internal/admin', adminUserAgentsRoute);
  return app;
}

describe('admin User-Agent authorization at the owning route', () => {
  const callers: Array<[string, AuthCtx | undefined]> = [
    ['anonymous', undefined],
    ['organization member', { role: 'org', orgRole: 'member', orgId: 'org_test', apiKeyId: null }],
    ['organization owner', { role: 'org', orgRole: 'owner', orgId: 'org_test', apiKeyId: null }],
    ['organization admin', { role: 'org', orgRole: 'admin', orgId: 'org_test', apiKeyId: null }],
    ['host', { role: 'host', hostId: 'host_test', orgId: 'org_test', apiKeyId: 'key_host' }],
    ['cache node', { role: 'cache', orgId: 'org_test', apiKeyId: 'key_cache' }],
  ];
  for (const [label, auth] of callers) {
    test(`${label} cannot obtain raw headers, with or without filters`, async () => {
      for (const query of ['', '?email=1&q=operator&limit=100', '?limit=invalid&offset=-1']) {
        const response = await asCaller(auth).request(`/internal/admin/user-agents.json${query}`);
        expect(response.status).toBe(403);
      }
    });
  }
});
