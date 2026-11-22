// POST /v1/sandboxes/:id/move is retired with node-shared block mounts: a
// caller still sending it gets 410 gone with the reason, never a 500 or a
// bare route miss.
import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import { sandboxesRoute } from './sandboxes';

test('POST /:id/move answers 410 gone', async () => {
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: 'org_move_retired', apiKeyId: 'key_x', scopes: undefined }); await next(); });
  app.route('/v1/sandboxes', sandboxesRoute);
  for (const body of ['{}', '{"to":"replica"}', '{"to":"host_abc"}']) {
    const r = await app.request('/v1/sandboxes/sbx_retired/move', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    expect(r.status).toBe(410);
    const j = await r.json() as any;
    expect(j.code).toBe('gone');
    expect(j.error).toContain('retired');
  }
});
