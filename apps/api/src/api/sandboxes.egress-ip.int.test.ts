import { beforeAll, afterAll, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import { authenticateRequest } from '../auth';
import { DB_READY, intPg } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';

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
  if (!DB_READY) throw new Error('The egress address contract requires a migrated test database');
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

test('the owner receives the host network address through real HTTP and bearer authentication', async () => {
  const response = await address(ownerToken);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({ ip: '198.51.100.21' });
});

test('another organization and an anonymous caller cannot read the address', async () => {
  const other = await address(otherToken);
  expect(other.status).toBe(404);
  expect(other.headers.get('cache-control')).toBe('no-store');
  expect((await address()).status).toBe(401);
});

test('sandbox metadata and caller headers cannot replace the host network address', async () => {
  await pg`UPDATE sandboxes SET metadata = '{"egress_ip":"192.0.2.9"}'::jsonb WHERE id = ${sandbox}`;
  const response = await fetch(`http://127.0.0.1:${server.port}/v1/sandboxes/${sandbox}/egress-ip`, {
    headers: { authorization: `Bearer ${ownerToken}`, 'cf-connecting-ip': '192.0.2.9', 'x-forwarded-for': '192.0.2.9' },
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ip: '198.51.100.21' });
});

test('a host move returns the current host address', async () => {
  try {
    await pg`UPDATE sandboxes SET host_id = ${movedHost} WHERE id = ${sandbox}`;
    expect(await (await address(ownerToken)).json()).toEqual({ ip: '198.51.100.22' });
  } finally {
    await pg`UPDATE sandboxes SET host_id = ${host} WHERE id = ${sandbox}`;
  }
});

test('an unavailable host address fails closed', async () => {
  try {
    for (const ip of ['', 'invalid-address']) {
      await pg`UPDATE hosts SET public_ip = ${ip} WHERE id = ${host}`;
      const response = await address(ownerToken);
      expect(response.status).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toMatchObject({ code: 'egress_ip_unavailable' });
    }
  } finally {
    await pg`UPDATE hosts SET public_ip = '198.51.100.21' WHERE id = ${host}`;
  }
});

test('a stopped or deleted sandbox cannot provide network proof', async () => {
  try {
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${sandbox}`;
    const stopped = await address(ownerToken);
    expect(stopped.status).toBe(409);
    expect(stopped.headers.get('cache-control')).toBe('no-store');
    await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${sandbox}`;
    const deleted = await address(ownerToken);
    expect(deleted.status).toBe(404);
    expect(deleted.headers.get('cache-control')).toBe('no-store');
  } finally {
    await pg`UPDATE sandboxes SET state = 'running', deleted_at = null WHERE id = ${sandbox}`;
  }
});
