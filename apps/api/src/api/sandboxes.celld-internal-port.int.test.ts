// CELLD'S INTERNAL LISTENER IS NEVER PUBLISHED.
//
// A cell's :8090 serves celld's peer protocol and operator API, and most of
// that API authenticates no one: /do/<id> reads and writes any ordinary Durable
// Object, POST /shutdown stops the node (celld docs/security.md, v0.6.2: "Never
// expose it to the public internet"). The fleet's peers and the host reach it;
// an expose would hand it to every holder of the preview URL. Refused on both
// paths that publish a port — POST /:id/expose and the inline expose on create —
// and only for a cell: a microVM's 8090 is just a port.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ZodError } from 'zod';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { K, setConfig, loadConfig } from '../config';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '', CELL = '', VM = '';
let wasEnabled: unknown = false;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_celld_port' }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => e instanceof ZodError ? c.json({ error: 'invalid body', issues: e.issues }, 400) : c.json({ error: String(e) }, 500));

const post = (path: string, body: unknown) => app.request(path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  TPL = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET name = 'pt-celld', org_id = ${ORG} WHERE id = ${TPL}`;
  CELL = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running', runtime: 'cell' });
  await pg`UPDATE sandboxes SET worker = 'shop', internal_ip = '10.42.1.9' WHERE id = ${CELL}`;
  VM = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running', runtime: 'microvm' });
  await pg`UPDATE sandboxes SET internal_ip = '10.42.1.10' WHERE id = ${VM}`;
  await loadConfig();
  const [row] = await pg`SELECT value FROM app_config WHERE key = ${K.CELL_RUNTIME}`;
  wasEnabled = row?.value ?? false;
  await setConfig(K.CELL_RUNTIME, true, 'sandboxes.celld-internal-port.int.test');
});

afterAll(async () => {
  if (!pg) return;
  await setConfig(K.CELL_RUNTIME, wasEnabled, 'sandboxes.celld-internal-port.int.test');
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

dbTest('POST /:id/expose refuses a cell\'s internal listener, public or not, and writes nothing', async () => {
  for (const body of [{ port: 8090 }, { port: 8090, public: true }, { port: 8091 }]) {
    const res = await post(`/v1/sandboxes/${CELL}/expose`, body);
    expect(res.status, JSON.stringify(body)).toBe(400);
    expect((await res.json() as any).code).toBe('celld_internal_port');
  }
  const [row] = await pg!`SELECT exposed_ports FROM sandboxes WHERE id = ${CELL}`;
  expect(row.exposed_ports ?? []).not.toContain(8090);
  expect(row.exposed_ports ?? []).not.toContain(8091);
});

dbTest('the same port on a microVM is not this rule\'s business', async () => {
  const res = await post(`/v1/sandboxes/${VM}/expose`, { port: 8090 });
  const body = await res.json() as any;
  expect(body.code, `status ${res.status}: ${JSON.stringify(body)}`).not.toBe('celld_internal_port');
});

dbTest('an inline expose of the internal listener refuses the create before anything exists', async () => {
  const before = (await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n;
  const res = await post('/v1/sandboxes', {
    template: 'pt-celld', runtime: 'cell', worker: 'shop', cpu: 1, ram_mb: 512, disk_gb: 2,
    expose: [{ port: 8080 }, { port: 8090 }],
  });
  expect(res.status, await res.clone().text()).toBe(400);
  expect((await res.json() as any).code).toBe('celld_internal_port');
  const after = (await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n;
  expect(after).toBe(before);
});
