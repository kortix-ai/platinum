// volumes:false on a cell was declared and enforced nowhere. The runtime gate
// lives on sandboxesRoute, but server.ts registers sandboxVolumesRoute first,
// so /:id/volumes* never reached it; and the create path mounted `volumes`
// whatever the runtime. These run both routers in server.ts's order.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { ZodError } from 'zod';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { sandboxVolumesRoute } from './volumes';
import { sandboxesRoute } from './sandboxes';
import { K, setConfig, loadConfig } from '../config';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes need object storage configured, or volumeGate answers 503 before the
// runtime is ever asked.
objectStorageForFile();

const pg = intPg();
let ORG = '', HOST = '', TPL = '', CELL = '', VM = '';
let wasEnabled: unknown = false;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: 'u_cell_vol' }); await next(); });
app.route('/v1/sandboxes', sandboxVolumesRoute);   // server.ts order
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => e instanceof ZodError ? c.json({ error: 'invalid body', issues: e.issues }, 400) : c.json({ error: String(e) }, 500));

const req = (method: string, path: string, body?: unknown) => app.request(path, {
  method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
});
const mountCommands = (sbx: string) => pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${sbx} AND op = 'volume.mount'`.then((r) => r[0].n);

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  TPL = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET name = 'pt-celld', org_id = ${ORG} WHERE id = ${TPL}`;
  CELL = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running', runtime: 'cell' });
  await pg`UPDATE sandboxes SET worker = 'shop' WHERE id = ${CELL}`;
  VM = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running', runtime: 'microvm' });
  await loadConfig();
  const [row] = await pg`SELECT value FROM app_config WHERE key = ${K.CELL_RUNTIME}`;
  wasEnabled = row?.value ?? false;
  await setConfig(K.CELL_RUNTIME, true, 'volumes.cellGate.int.test');
});

afterAll(async () => {
  if (!DB_READY) return;
  await setConfig(K.CELL_RUNTIME, wasEnabled, 'volumes.cellGate.int.test');
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

dbTest('attaching, committing or pulling a volume on a cell answers 501 and enqueues no mount', async () => {
  for (const [path, body] of [
    [`/v1/sandboxes/${CELL}/volumes/_`, { volume: 'anything', mount_path: '/data' }],
    [`/v1/sandboxes/${CELL}/volumes/%2Fdata`, { volume: 'anything' }],
    [`/v1/sandboxes/${CELL}/volumes/%2Fdata/commit`, {}],
    [`/v1/sandboxes/${CELL}/volumes/%2Fdata/pull`, {}],
  ] as const) {
    const res = await req('POST', path, body);
    const j = await res.json() as any;
    expect(res.status, `${path}: ${JSON.stringify(j)}`).toBe(501);
    expect(j.code).toBe('runtime_capability_unsupported');
    expect(j.capability).toBe('volumes');
    expect(j.runtime).toBe('cell');
  }
  expect(await mountCommands(CELL)).toBe(0);
});

dbTest('the gate speaks only about runtimes: a microVM attach is not refused by it, and a cell can still list and detach', async () => {
  const vm = await req('POST', `/v1/sandboxes/${VM}/volumes/_`, { volume: 'no-such-volume', mount_path: '/data' });
  expect(vm.status).not.toBe(501);
  expect((await req('GET', `/v1/sandboxes/${CELL}/volumes`)).status).not.toBe(501);
  expect((await req('DELETE', `/v1/sandboxes/${CELL}/volumes/%2Fdata`)).status).not.toBe(501);
});

dbTest('creating a cell with volumes or a root volume is refused (400) before any volume work', async () => {
  for (const extra of [{ volumes: { '/data': { volume: 'v' } } }, { root_volume: true }]) {
    const res = await req('POST', '/v1/sandboxes', { runtime: 'cell', worker: 'shop', ...extra });
    const j = await res.json() as any;
    expect(res.status, JSON.stringify(extra)).toBe(400);
    expect(j.code).toBe('runtime_capability_unsupported');
    expect(j.capability).toBe('volumes');
  }
  const [n] = await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`;
  expect(n.n).toBe(2);
});
