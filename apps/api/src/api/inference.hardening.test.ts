import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { inferenceRoute } from './inference';

describe('inferenceRoute path and method allowlist', () => {
  const makeApp = () => {
    const app = new Hono<{ Variables: { auth: any } }>();
    app.use('*', async (c, next) => {
      c.set('auth', { orgId: 'org_test', role: 'user', orgRole: 'member', userId: 'usr_1' });
      await next();
    });
    app.route('/v1/inference', inferenceRoute);
    return app;
  };

  test('blocks upstream admin/control endpoints (model load/unload, lora, arbitrary DELETE/PUT)', async () => {
    const app = makeApp();
    for (const [method, path] of [
      ['POST', '/v1/inference/model/unload'],
      ['POST', '/v1/inference/model/load'],
      ['POST', '/v1/inference/lora/load'],
      ['DELETE', '/v1/inference/models/foo'],
      ['PUT', '/v1/inference/chat/completions'],
      ['GET', '/v1/inference/metrics'],
      ['GET', '/v1/inference/admin/config'],
    ] as const) {
      const r = await app.request(path, { method });
      expect(r.status).toBe(404);
    }
  });

  test('blocks path traversal and encoded dot/slash sequences', async () => {
    const app = makeApp();
    for (const path of [
      '/v1/inference/%2e%2e/admin',
      '/v1/inference/models/%2e%2e%2fmetrics',
      '/v1/inference/chat/completions%2f..%2fadmin',
      '/v1/inference/models/%252e%252e/admin',
      '/v1/inference/models\\..\\admin',
    ]) {
      const r = await app.request(path, { method: 'GET' });
      expect([400, 404]).toContain(r.status);
    }
  });
});
