import { test, expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeHost, cleanupOrg } from './test/factories';
import { ZodError } from 'zod';
import { sandboxesRoute } from './api/sandboxes';
import { BACKENDS } from './backends';

// A WORKER IS A FOLDER UNDER THE ORG PREFIX — and it is the control plane
// that tells the host which one. Three things have to hold: the column round-
// trips and filters; a worker on a runtime the host does not manage storage
// for is refused by name; and the host payloads carry it, or a cell created
// with one would boot at the org root anyway and serve the wrong deployment.
let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', templateId = '', hostId = '', piId = '', shopId = '', vmId = '';
const app = new Hono();
app.use('*', async (c: any, next: any) => { c.set('auth', { orgId, apiKeyId: null, role: 'org' }); await next(); });
// The product maps a body-shape failure to 400 in server.ts; a bare route needs the same.
app.onError((e, c) => e instanceof ZodError ? c.json({ error: 'invalid body', issues: e.issues }, 400) : c.json({ error: String(e) }, 500));
app.route('/', sandboxesRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  piId   = await makeSandbox(pg, { orgId, templateId }, { runtime: 'cell' });
  shopId = await makeSandbox(pg, { orgId, templateId }, { runtime: 'cell' });
  vmId   = await makeSandbox(pg, { orgId, templateId });
  await pg`UPDATE sandboxes SET worker = 'pi-agent' WHERE id = ${piId}`;
  await pg`UPDATE sandboxes SET worker = 'shop' WHERE id = ${shopId}`;
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE sandbox_id IN (${piId}, ${shopId}, ${vmId})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

const list = async (qs: string) => {
  const res = await app.request(`/${qs}`);
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  return (Array.isArray(body) ? body : body.sandboxes ?? body.items) as any[];
};

dbTest('?worker= lists exactly that worker\'s cells, and the row carries the name', async () => {
  const pi = await list('?worker=pi-agent');
  expect(pi.map((s) => s.id)).toEqual([piId]);
  expect(pi[0].worker).toBe('pi-agent');
  expect(pi[0].runtime).toBe('cell');
  const all = await list('?runtime=cell');
  expect(all.map((s) => s.id).sort()).toEqual([piId, shopId].sort());
  const vm = all.concat(await list('')).find((s) => s.id === vmId);
  expect(vm.worker ?? null).toBeNull();
});

dbTest('a worker on a runtime whose storage the host does not manage is refused by name, before anything is created', async () => {
  const res = await app.request('/', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ template: 'anything', runtime: 'microvm', worker: 'pi-agent' }) });
  expect(res.status).toBe(400);
  const body = await res.json() as any;
  expect(body.code).toBe('worker_requires_cell');
  expect(body.runtime).toBe('microvm');
});

dbTest('a worker name is one plain path segment', async () => {
  for (const bad of ['../pi', 'Pi', 'pi agent', '-pi', 'a'.repeat(64)]) {
    const res = await app.request('/', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ template: 'anything', runtime: 'cell', worker: bad }) });
    expect([400, 501]).toContain(res.status);            // 400 from the shape; 501 only if the runtime is gated first
    if (res.status === 400) expect(JSON.stringify(await res.json())).toMatch(/worker/);
  }
});

dbTest('the cell backend puts the worker on sandbox.create and sandbox.start — the host roots CELLD_BUCKET on it', async () => {
  const ref = { id: piId, orgId, hostId, vsockCid: 4242, worker: 'pi-agent' };
  await BACKENDS.cell!.provision(ref as any, { runtime: 'cell', cpu: 2, ramMb: 4096, diskGb: 10, templateId, kernelPath: '/k', rootfsPath: '/r', env: {} } as any);
  await BACKENDS.cell!.start(ref as any);
  const rows = await pg!`SELECT op, payload FROM host_commands WHERE sandbox_id = ${piId} ORDER BY created_at`;
  const byOp = Object.fromEntries(rows.map((r: any) => [r.op, r.payload]));
  expect(byOp['sandbox.create']?.worker).toBe('pi-agent');
  expect(byOp['sandbox.start']?.worker).toBe('pi-agent');
  expect(byOp['sandbox.start']?.orgId).toBe(orgId);
});
