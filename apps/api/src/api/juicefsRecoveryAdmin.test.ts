import { afterAll, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { juicefsRecoveryAdminRoute } from './juicefsRecoveryAdmin';

const originalEnvironment = process.env.PT_JUICEFS_ENVIRONMENT;
afterAll(() => {
  if (originalEnvironment === undefined) delete process.env.PT_JUICEFS_ENVIRONMENT;
  else process.env.PT_JUICEFS_ENVIRONMENT = originalEnvironment;
});
function app(role?: string) {
  const root = new Hono();
  root.use('*', async (c: any, next) => { if (role) c.set('auth', { role }); await next(); });
  root.route('/v1/admin', juicefsRecoveryAdminRoute);
  return root;
}
test('recovery read and resume are super-admin only, even for org owners', async () => {
  process.env.PT_JUICEFS_ENVIRONMENT = 'development';
  for (const role of [undefined, 'owner', 'member']) {
    for (const suffix of ['', '/resume', '/verify-ack']) {
      const response = await app(role).request('/v1/admin/juicefs/filesystem-recovery' + suffix,
        { method: suffix ? 'POST' : 'GET' });
      expect(response.status).toBe(403);
    }
  }
});
test('recovery endpoints do not exist outside Development', async () => {
  process.env.PT_JUICEFS_ENVIRONMENT = 'production';
  expect((await app('admin').request('/v1/admin/juicefs/filesystem-recovery')).status).toBe(404);
  expect((await app('admin').request('/v1/admin/juicefs/filesystem-recovery/resume', { method: 'POST' })).status).toBe(404);
  expect((await app('admin').request('/v1/admin/juicefs/filesystem-recovery/verify-ack', { method: 'POST' })).status).toBe(404);
});
test('resume rejects missing identity, unknown override and unsafe fields before touching state', async () => {
  process.env.PT_JUICEFS_ENVIRONMENT = 'development';
  for (const body of [{}, { incident_id: 'incident', source_host_id: 'host' },
    { incident_id: 'incident', source_host_id: 'host', lease_id: 'lease', force: true },
    { incident_id: '../incident', source_host_id: 'host', lease_id: 'lease' }]) {
    for (const suffix of ['/resume', '/verify-ack']) {
      const response = await app('admin').request('/v1/admin/juicefs/filesystem-recovery' + suffix,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      expect(response.status).toBe(400);
    }
  }
});
