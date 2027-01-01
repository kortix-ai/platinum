import { beforeAll, afterAll, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import { authenticateRequest } from '../auth';
import { DB_READY, intPg } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { generateOpenApi } from '../openapi/generate';

let pg: ReturnType<typeof intPg>;
let owner = '', other = '', template = '', host = '', movedHost = '', sandbox = '';
let ownerToken = '', otherToken = '';
let server: ReturnType<typeof Bun.serve>;

async function key(orgId: string): Promise<string> {
  const prefix = `pt_live_${randomBytes(12).toString('hex')}`;
  const token = `${prefix}_${randomBytes(24).toString('hex')}`;
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name)
    VALUES (${prefix}, ${orgId}, ${prefix}, ${createHash('sha256').update(token).digest('hex')},
      ${pg.json(['sandboxes:read'])}, 'Synthetic network verification')`;
  return token;
}

beforeAll(async () => {
  if (!DB_READY) throw new Error('The endpoint removal requires a migrated test database');
  pg = intPg();
  owner = await makeOrg(pg);
  other = await makeOrg(pg);
  template = await makeTemplate(pg);
  host = await makeHost(pg, { state: 'ready' });
  movedHost = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET public_ip = '198.51.100.21' WHERE id = ${host}`;
  await pg`UPDATE hosts SET public_ip = '198.51.100.22' WHERE id = ${movedHost}`;
  sandbox = await makeSandbox(pg, { orgId: owner, templateId: template, hostId: host });
  ownerToken = await key(owner);
  otherToken = await key(other);
  const app = new Hono<{ Variables: { auth: NonNullable<Awaited<ReturnType<typeof authenticateRequest>>> } }>();
  app.use('*', async (c, next) => {
    const auth = await authenticateRequest(c.req.header('authorization'), c.req.header('cookie'), c.req.raw);
    if (!auth) return c.json({ error: 'unauthorized' }, 401);
    c.set('auth', auth);
    await next();
  });
  app.route('/v1/sandboxes', sandboxesRoute);
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
});

afterAll(async () => {
  server?.stop(true);
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sandbox}`;
  await pg`DELETE FROM sandboxes WHERE id = ${sandbox}`;
  await pg`DELETE FROM templates WHERE id = ${template}`;
  await pg`DELETE FROM api_keys WHERE org_id IN (${owner}, ${other})`;
  await cleanupOrg(pg, owner);
  await cleanupOrg(pg, other);
  await pg`DELETE FROM hosts WHERE id IN (${host}, ${movedHost})`;
  await pg.end();
});

function address(token?: string) {
  return fetch(`http://127.0.0.1:${server.port}/v1/sandboxes/${sandbox}/egress-ip`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

test('the removed endpoint returns 404 without a host address to an authenticated owner', async () => {
  const response = await address(ownerToken);
  expect(response.status).toBe(404);
  const body = await response.text();
  expect(body).not.toContain('198.51.100.21');
  expect(body).not.toContain('198.51.100.22');
});

test('the removed endpoint stays absent for another organization and preserves authentication', async () => {
  expect((await address(otherToken)).status).toBe(404);
  expect((await address()).status).toBe(401);
});

test('the removed endpoint is absent from the live OpenAPI contract', () => {
  const app = new Hono().route('/v1/sandboxes', sandboxesRoute);
  expect((generateOpenApi(app) as { paths: Record<string, unknown> }).paths)
    .not.toHaveProperty('/v1/sandboxes/{id}/egress-ip');
});
