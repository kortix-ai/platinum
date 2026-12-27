// sandboxes.gpu_model, the model a sandbox's GPUs are priced by: stamped from its host at every start (drizzle 0286).
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { sandboxesRoute } from './api/sandboxes';
import { flushAudit } from './audit';
import { GPU_TYPE_NAMES, gpuModelsOf } from './gpuModels';

const H100 = '10de:2330', L4 = '10de:27b8';
let pg: ReturnType<typeof postgres>;
let ORG = '', TPL = '';
const hosts: string[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, scopes: ['*'], userId: 'u_gpu' }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

async function host(...models: (string | null)[]) {
  const id = await makeHost(pg, { state: 'ready' });
  hosts.push(id);
  const gpus = models.map((model, i) => ({ bdf: `0000:0${i}:00.0`, state: 'free', ...(model ? { model } : {}) }));
  await pg`UPDATE hosts SET gpu_total = ${models.length}, metadata = ${pg.json(models.length ? { gpus } : {})} WHERE id = ${id}`;
  return id;
}
/** A sandbox placed on `hostId` that has not started. */
async function placed(hostId: string, gpus = 1) {
  const id = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId }, { state: 'provisioning', createdBy: 'u_gpu' });
  await pg`UPDATE sandboxes SET gpus = ${gpus}, started_at = NULL WHERE id = ${id}`;
  return id;
}
const start = (id: string) => pg`UPDATE sandboxes SET state = 'running', started_at = clock_timestamp() WHERE id = ${id}`;
const model = async (id: string) => (await pg`SELECT gpu_model FROM sandboxes WHERE id = ${id}`)[0].gpu_model;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
});
afterAll(async () => {
  if (!pg) return;
  await flushAudit();
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM hosts WHERE id = ANY(${hosts})`;
  await pg.end();
});

dbTest('a start stamps the model of the host it runs on, and a move only at the next start', async () => {
  const a = await host('10DE:2330', H100), b = await host(L4);
  const id = await placed(a);
  expect(await model(id)).toBeNull();
  await start(id);
  expect(await model(id)).toBe(H100);
  // A failover: what ran on the old host is settled after host_id moved.
  await pg`UPDATE sandboxes SET host_id = ${b}, state = 'restoring' WHERE id = ${id}`;
  expect(await model(id)).toBe(H100);
  await start(id);
  expect(await model(id)).toBe(L4);
  // Kept once it is off every host: a deleted sandbox's last seconds are still priced.
  await pg`UPDATE sandboxes SET host_id = NULL, state = 'deleted', deleted_at = now() WHERE id = ${id}`;
  expect(await model(id)).toBe(L4);
});

dbTest('no model is claimed without one: a mixed host, a host that lists none, a device without a model, no GPU', async () => {
  for (const [h, gpus] of [[await host(H100, L4), 1], [await host(), 1], [await host(H100, null), 1], [await host(H100), 0]] as const) {
    const id = await placed(h, gpus);
    await start(id);
    expect(await model(id)).toBeNull();
  }
});

dbTest('a host with several boards of one named type stamps the name: every type of gpuModels.ts that has several', async () => {
  const types = GPU_TYPE_NAMES.map((type) => [type, gpuModelsOf(type)] as const).filter(([, ids]) => ids.length > 1);
  expect(types.map(([type]) => type)).toContain('h100');
  for (const [type, ids] of types) {
    const id = await placed(await host(...ids, ids[0]!.toUpperCase()));
    await start(id);
    expect(await model(id)).toBe(type);
  }
  const [{ map }] = await pg`SELECT pg_get_functiondef('sandbox_stamp_gpu_model'::regproc) AS map`;
  const listed = [...(map as string).matchAll(/\('([^']+)', '([0-9a-f]{4}:[0-9a-f]{4})'\)/g)].map((m) => `${m[1]} ${m[2]}`);
  expect(listed.sort()).toEqual(types.flatMap(([type, ids]) => ids.map((id) => `${type} ${id}`)).sort());
});

dbTest('list and detail return the model it was placed on as gpu_model, by name, beside the type it asked for', async () => {
  const [byName, unnamed, mixed, none] = [await placed(await host(H100)), await placed(await host('10de:ffff')), await placed(await host(H100, L4)), await placed(await host(H100), 0)];
  const waiting = await placed(await host(H100));
  for (const id of [byName, unnamed, mixed, none]) await start(id);
  const want = [[byName, 'h100'], [unnamed, '10de:ffff'], [mixed, null], [none, null], [waiting, null]] as const;
  const list = await (await app.request('/v1/sandboxes')).json() as any;
  const rows: any[] = Array.isArray(list) ? list : list.data ?? list.sandboxes;
  for (const [id, name] of want) {
    const one = await (await app.request(`/v1/sandboxes/${id}`)).json() as any;
    for (const row of [one, rows.find((r) => r.id === id)]) {
      expect([row.gpu_model, row.gpuType]).toEqual([name, null]);
      expect(row).not.toHaveProperty('gpuModel');
    }
  }
});
