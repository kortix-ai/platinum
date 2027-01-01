import { expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import type { AuthCtx } from '../auth';
let until = 0, reads = 0;
mock.module('../config', () => ({ cfgNumber: () => until }));
mock.module('../dbWaitRuntime', () => ({ dbWaitHistory: () => { reads++; return { scope: 'this_process', samples: [] }; } }));
const { dbWaitMetrics } = await import('./adminDbWaitMetrics');
function caller(auth?: AuthCtx) {
  const app = new Hono<{ Variables: { auth: AuthCtx } }>();
  app.use('*', async (c, next) => { if (auth) c.set('auth', auth); await next(); });
  return app.get('/internal/admin/metrics.json', dbWaitMetrics);
}
test('existing admin read is local, off by default, denies nonadmins, and is never cached', async () => {
  for (const auth of [undefined, { role: 'org', orgId: 'private-org', orgRole: 'owner', apiKeyId: null } satisfies AuthCtx]) {
    expect((await caller(auth).request('/internal/admin/metrics.json?dbWait=1')).status).toBe(403);
  }
  const admin = caller({ role: 'admin', orgId: 'test-org', apiKeyId: null });
  expect((await admin.request('/internal/admin/metrics.json?dbWait=1')).status).toBe(404);
  expect(reads).toBe(0);
  until = Date.now()+60000;
  const response = await admin.request('/internal/admin/metrics.json?dbWait=1');
  expect(response.status).toBe(200); expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({ dbWait: { scope: 'this_process', samples: [] } });
  expect(reads).toBe(1);
});
