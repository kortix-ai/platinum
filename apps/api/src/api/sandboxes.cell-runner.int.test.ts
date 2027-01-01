// A CELL BOOTS PLATINUM'S RUNNER, AND A KEY CONFINED TO ONE SANDBOX CREATES NONE.
//
// Found by the 2026-11-15 abuse audit, both on the create path:
//  - The runner was resolved by name, own org first, so any member who could
//    build a template could name it pt-celld, and every new cell of the org, in
//    any Worker, booted that image instead of celld: holding the Worker's
//    storage grant and peered with its other nodes.
//  - A `sandbox:<id>` key could create a cell, naming any Worker of the org: a
//    node it could stop, delete and read the logs of, inside someone else's
//    Worker. Creating a cell is Worker access and needs a full-access key
//    (scopes.ts workerAccessAllowed, #3417); this pins it for a confined key.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ZodError } from 'zod';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { K, setConfig, loadConfig } from '../config';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', GLOBAL = '', OWN = '', ROOT = '';
let wasEnabled: unknown = false;

const appAs = (scopes?: string[]) => {
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => {
    c.set('auth', { role: 'org', orgId: ORG, apiKeyId: scopes ? 'key_cellrunner' : null, userId: 'u_cellrunner', ...(scopes ? { scopes } : {}) });
    await next();
  });
  app.route('/v1/sandboxes', sandboxesRoute);
  app.onError((e, c) => e instanceof ZodError ? c.json({ error: 'invalid body', issues: e.issues }, 400) : c.json({ error: String(e) }, 500));
  return app;
};
const create = (body: Record<string, unknown>, scopes?: string[]) => appAs(scopes).request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ runtime: 'cell', cpu: 1, ram_mb: 512, disk_gb: 2, ...body }),
});
const templateOf = async (id: string) => (await pg!`SELECT template_id FROM sandboxes WHERE id = ${id}`)[0]?.template_id as string | undefined;
const cellCount = async () => Number((await pg!`SELECT count(*)::int n FROM sandboxes WHERE org_id = ${ORG} AND runtime = 'cell'`)[0].n);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = 32768, disk_total_gb = 500,
      ram_allocated_mb = 0, cpu_allocated = 0, disk_allocated_gb = 0,
      metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true', runnerKinds: ['microvm', 'isolate'] })}
    WHERE id = ${HOST}`;
  // The platform's runner, and an org row of the same name built later: by a
  // by-name lookup the org's row wins (own org first, then newest).
  GLOBAL = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET name = 'pt-celld', org_id = NULL, created_at = now() - interval '1 day',
      manifest_s3_key = ${`templates/${GLOBAL}/manifest.json`}, rootfs_path = '/var/platinum/data/templates/pt-celld/rootfs.ext4'
    WHERE id = ${GLOBAL}`;
  OWN = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET name = 'pt-celld', org_id = ${ORG}, created_at = now(),
      manifest_s3_key = ${`templates/${OWN}/manifest.json`}, rootfs_path = ${`/var/platinum/data/templates/${ORG.toLowerCase()}__pt-celld/rootfs.ext4`}
    WHERE id = ${OWN}`;
  await loadConfig();
  const [row] = await pg`SELECT value FROM app_config WHERE key = ${K.CELL_RUNTIME}`;
  wasEnabled = row?.value ?? false;
  await setConfig(K.CELL_RUNTIME, true, 'sandboxes.cell-runner.int.test');
});
afterAll(async () => {
  if (!pg) return;
  await setConfig(K.CELL_RUNTIME, wasEnabled, 'sandboxes.cell-runner.int.test');
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id IN (${GLOBAL}, ${OWN})`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

dbTest('a cell gets the global runner, not the org\'s newer row of the same name', async () => {
  for (const body of [{ worker: 'shop' }, { worker: 'shop', template: 'pt-celld' }]) {
    const res = await create(body);
    const text = await res.clone().text();
    expect(res.status, text).toBe(201);
    expect(await templateOf((await res.json() as any).id), `${JSON.stringify(body)}: booted the org's own row`).toBe(GLOBAL);
  }
});

dbTest('naming the org\'s runner by id is refused, and nothing is created', async () => {
  const before = await cellCount();
  const res = await create({ worker: 'shop', template: OWN });
  const body = await res.json() as any;
  expect(res.status, JSON.stringify(body)).toBe(400);
  expect(body.code).toBe('cell_runner_managed');
  expect(body.template).toBe(GLOBAL);
  expect(await cellCount()).toBe(before);
});

dbTest('with no global runner (Dev builds its runners per org) the org\'s own is used', async () => {
  await pg!`UPDATE templates SET state = 'deprecated' WHERE id = ${GLOBAL}`;
  try {
    const res = await create({ worker: 'blog' });
    expect(res.status, await res.clone().text()).toBe(201);
    expect(await templateOf((await res.json() as any).id)).toBe(OWN);
  } finally {
    await pg!`UPDATE templates SET state = 'ready' WHERE id = ${GLOBAL}`;
  }
});

dbTest('a key confined to one sandbox creates no cell, in any Worker; it still creates its microVM children', async () => {
  // A live microVM the key is confined to.
  const vm = await appAs().request('/v1/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ template: GLOBAL, runtime: 'microvm', cpu: 1, ram_mb: 512, disk_gb: 2 }),
  });
  // The microVM create may or may not fit this fixture's host; the confinement
  // under test needs only a row id to name in the scope.
  ROOT = vm.status === 201 ? (await vm.json() as any).id : 'sbx_cellrunner_root';
  const scopes = [`sandbox:${ROOT}`];
  const before = await cellCount();
  for (const body of [{ worker: 'shop' }, { worker: 'brand-new' }, { worker: 'shop', parent_id: ROOT }]) {
    const res = await create(body, scopes);
    const out = await res.json() as any;
    expect(res.status, `${JSON.stringify(body)}: ${JSON.stringify(out)}`).toBe(403);
    expect(out.code).toBe('insufficient_scope');
  }
  expect(await cellCount(), 'a refused create left a row').toBe(before);
  // The refusal is about cells: a microVM create by the same key is not met with it.
  const child = await appAs(scopes).request('/v1/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ template: GLOBAL, runtime: 'microvm', cpu: 1, ram_mb: 512, disk_gb: 2 }),
  });
  expect(((await child.json().catch(() => ({}))) as any).code).not.toBe('insufficient_scope');
});
