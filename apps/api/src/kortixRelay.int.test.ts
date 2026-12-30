import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import { authenticateRequest } from './auth';
import { hostConfinementDenial } from './hostConfinement';
import { createKortixRelay } from './kortixRelay';
import { relaySnapshot, readRelayBinding } from './kortixRelayControlPlane';
import { sandboxesRoute } from './api/sandboxes';
import { makeHost, makeOrg, makeSandbox, makeTemplate, cleanupOrg } from './test/factories';
import { DB_READY, intPg } from './test/integration';

let pg: ReturnType<typeof intPg>;
let org = '', other = '', host = '', template = '', sandbox = '';
let token = '', otherToken = '';
let server: ReturnType<typeof Bun.serve>;
let poll: ReturnType<typeof setInterval>;
let generation = '1';
let completed = 0;
const previous = { origin: process.env.PT_KORTIX_RELAY_ORIGIN, token: process.env.PLATINUM_SECRET_RELAY_TOKEN, orgs: process.env.PT_KORTIX_RELAY_ORGS };
async function key(id: string) {
  const prefix = `pt_live_${randomBytes(12).toString('hex')}`;
  const value = `${prefix}_${randomBytes(24).toString('hex')}`;
  await pg`INSERT INTO api_keys (id,org_id,prefix,hash,scopes,name) VALUES
    (${prefix},${id},${prefix},${createHash('sha256').update(value).digest('hex')},${pg.json(['sandboxes:write'])},'Synthetic relay')`;
  return value;
}
beforeAll(async () => {
  if (!DB_READY) throw new Error('relay tests require a migrated synthetic PostgreSQL');
  pg = intPg(); org = await makeOrg(pg); other = await makeOrg(pg);
  host = await makeHost(pg, { state: 'ready' }); template = await makeTemplate(pg);
  sandbox = await makeSandbox(pg, { orgId: org, templateId: template, hostId: host });
  token = await key(org); otherToken = await key(other);
  process.env.PT_KORTIX_RELAY_ORIGIN = 'https://dev-api.kortix.com';
  process.env.PLATINUM_SECRET_RELAY_TOKEN = 'synthetic-never-sent';
  process.env.PT_KORTIX_RELAY_ORGS = org;
  const app = new Hono<{ Variables: { auth: NonNullable<Awaited<ReturnType<typeof authenticateRequest>>> } }>();
  app.use('*', async (c, next) => {
    const auth = await authenticateRequest(c.req.header('authorization'), undefined, c.req.raw);
    if (!auth) return c.json({ error: 'unauthorized' }, 401);
    if (hostConfinementDenial(auth, c.req.method, c.req.path)) return c.json({ error: 'forbidden' }, 403);
    c.set('auth', auth); await next();
  });
  app.route('/v1/sandboxes', sandboxesRoute);
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
  // Synthetic host completes the real durable command; no module mocking.
  poll = setInterval(() => { void (async () => {
    const rows = await pg`UPDATE host_commands SET status='done',finished_at=now(),result=${pg.json({v:1,sandbox_id:sandbox,agent_instance_id:'synthetic_agent',generation})}
      WHERE host_id=${host} AND sandbox_id=${sandbox} AND op='sandbox.kortix_relay_binding' AND status='pending'
      RETURNING payload`;
    for (const row of rows) { expect(row.payload).toEqual({ sandboxId: sandbox }); completed++; }
  })(); }, 20);
});
afterAll(async () => {
  clearInterval(poll); server?.stop(true);
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id=${host}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id=${sandbox}`;
  await pg`DELETE FROM sandboxes WHERE id=${sandbox}`;
  await pg`DELETE FROM templates WHERE id=${template}`;
  await pg`DELETE FROM api_keys WHERE org_id IN (${org},${other})`;
  await cleanupOrg(pg, org); await cleanupOrg(pg, other);
  await pg`DELETE FROM hosts WHERE id=${host}`; await pg.end();
  for (const [k,v] of Object.entries({PT_KORTIX_RELAY_ORIGIN:previous.origin,PLATINUM_SECRET_RELAY_TOKEN:previous.token,PT_KORTIX_RELAY_ORGS:previous.orgs})) {
    if(v===undefined) delete process.env[k]; else process.env[k]=v;
  }
});
function call(path: string, value = token, body?: unknown) {
  return fetch(`http://127.0.0.1:${server.port}/v1/sandboxes/${sandbox}/kortix-relay/${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${value}`, 'content-type':'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
test('real bearer/org route and durable queue verify current host tuple', async () => {
  const response = await call('binding'); expect(response.status).toBe(200);
  expect(await response.json()).toEqual({v:1,sandbox_id:sandbox,agent_instance_id:'synthetic_agent',generation:'1'});
  const verified = await call('verify',token,{v:1,agent_instance_id:'synthetic_agent',generation:'1'});
  expect(verified.status).toBe(200); expect(await verified.text()).toBe(''); expect(completed).toBe(2);
});
test('same org stale tuple denied, another org cannot create a read', async () => {
  generation='2';
  expect((await call('verify',token,{v:1,agent_instance_id:'synthetic_agent',generation:'1'})).status).toBe(409);
  const n=completed; expect((await call('binding',otherToken)).status).toBe(404); expect(completed).toBe(n);
  expect((await call('binding','invalid')).status).toBe(401);
});
test('not-running denies before any queue work; lifecycle snapshot retains microseconds', async () => {
  await pg`UPDATE sandboxes SET state='stopped',lifecycle_claimed_at='2026-12-30 12:00:00.123456+00' WHERE id=${sandbox}`;
  const n=completed; expect((await call('binding')).status).toBe(409); expect(completed).toBe(n);
  expect((await relaySnapshot(sandbox))?.lifecycle).toEndWith('.123456');
});
