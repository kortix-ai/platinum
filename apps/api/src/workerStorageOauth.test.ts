// A Worker storage credential is not minted through an OAuth grant: it named
// only the client, so the gateway refused it on every request (dead on arrival),
// and revoking the app could never have reached it. Told, not handed a dud.
import { test, expect } from 'bun:test';
import { Hono } from 'hono';
import { workersRoute } from './api/workers';

const appWith = (auth: Record<string, unknown>) => {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => { c.set('auth', { orgId: 'org_oauth_test', role: 'org', userId: 'u_x', ...auth }); await next(); });
  app.route('/v1/workers', workersRoute);
  return app;
};
const mint = (auth: Record<string, unknown>) => appWith(auth).request('/v1/workers/shop/storage-credentials', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
});

test('an OAuth grant cannot mint a Worker storage credential', async () => {
  for (const auth of [{ oauth: true, apiKeyId: 'oauth:client_x' }, { apiKeyId: 'oauth:client_y' }]) {
    const res = await mint(auth);
    const body = await res.json() as any;
    expect(res.status, JSON.stringify(body)).toBe(403);
    expect(body.code).toBe('oauth_storage_credential');
    expect(body.accessKeyId ?? body.access_key_id).toBeUndefined();
  }
});

test('an API key or a session is not refused by that rule', async () => {
  for (const auth of [{ apiKeyId: 'key_123' }, { apiKeyId: null }]) {
    const res = await mint(auth);
    expect((await res.json() as any).code).not.toBe('oauth_storage_credential');
  }
});
