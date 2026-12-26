import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { browserCredentialsRoute, canManageBrowserCredentials } from './browserCredentials';

describe('browserCredentialsRoute org-role gate', () => {
  test('canManageBrowserCredentials enforces org owner/admin for user-bound credentials while preserving org API keys', () => {
    expect(canManageBrowserCredentials({ orgId: 'o1', apiKeyId: null, role: 'admin' })).toBe(true);
    expect(canManageBrowserCredentials({ orgId: 'o1', apiKeyId: null, role: 'org', userId: 'u1', orgRole: 'owner' })).toBe(true);
    expect(canManageBrowserCredentials({ orgId: 'o1', apiKeyId: null, role: 'org', userId: 'u1', orgRole: 'admin' })).toBe(true);
    expect(canManageBrowserCredentials({ orgId: 'o1', apiKeyId: 'key_1', role: 'org', scopes: ['secrets:write'] })).toBe(true);

    expect(canManageBrowserCredentials({ orgId: 'o1', apiKeyId: null, role: 'org', userId: 'u1', orgRole: 'member' })).toBe(false);
    expect(canManageBrowserCredentials({ orgId: 'o1', apiKeyId: null, role: 'org', userId: 'u1' })).toBe(false);
    expect(canManageBrowserCredentials({ orgId: 'o1', apiKeyId: 'key_h', role: 'host', hostId: 'h1' })).toBe(false);
    expect(canManageBrowserCredentials({ orgId: 'o1', apiKeyId: 'key_c', role: 'cache' })).toBe(false);
  });

  test('route rejects plain org members on mutating endpoints', async () => {
    const app = new Hono<{ Variables: { auth: any } }>();
    app.use('*', async (c, next) => {
      c.set('auth', { orgId: 'org_member_test', userId: 'usr_1', role: 'org', orgRole: 'member' });
      await next();
    });
    app.route('/v1/browsers/credentials', browserCredentialsRoute);

    for (const [method, path] of [
      ['POST', '/v1/browsers/credentials'],
      ['PATCH', '/v1/browsers/credentials/bcr_1'],
      ['DELETE', '/v1/browsers/credentials/bcr_1'],
    ] as const) {
      const r = await app.request(path, {
        method,
        headers: { 'content-type': 'application/json' },
        body: method === 'DELETE' ? undefined : JSON.stringify({}),
      });
      expect([403, 404]).toContain(r.status);
    }
  });
});
