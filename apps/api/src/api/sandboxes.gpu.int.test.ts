// A sandbox with a GPU, end to end at the routes against real Postgres: the
// org gate, the count on the host, every lifecycle call (works, or is refused
// with a typed error and nothing changed), and the host's GPU heartbeat.
import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ZodError } from 'zod';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeTemplate } from '../test/factories';
import { sandboxesRoute, invalidateSbx } from './sandboxes';
import { hostsRoute } from './hosts';
import { migrateSandbox } from '../migration';
import { flushAudit } from '../audit';

let pg: ReturnType<typeof postgres>;
let ORG = '', HOST = '', TPL = '', SBX = '';

const org = new Hono<{ Variables: { auth: any } }>();
org.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_gpu' }); await next(); });
org.route('/v1/sandboxes', sandboxesRoute);
org.onError((e, c) => e instanceof ZodError ? c.json({ error: 'invalid body', issues: e.issues }, 400) : c.json({ error: String(e) }, 500));
const host = new Hono<{ Variables: { auth: any } }>();
host.use('*', async (c, next) => { c.set('auth', { role: 'host', hostId: HOST, apiKeyId: 'key_test', orgId: 'org_admin' }); await next(); });
host.route('/h', hostsRoute);
const edge = new Hono<{ Variables: { auth: any } }>();
edge.use('*', async (c, next) => { c.set('auth', { role: 'host', hostId: HOST, apiKeyId: 'key_test', orgId: 'org_admin' }); await next(); });
edge.route('/v1/sandboxes', sandboxesRoute);

const post = (app: typeof org, path: string, body: unknown = {}) => app.request(path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const create = (gpus: number) => post(org, '/v1/sandboxes', { template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, gpus });
const call = async (op: string, body?: unknown) => {
  const r = await post(org, `/v1/sandboxes/${SBX}/${op}`, body);
  return { status: r.status, body: await r.json() as any };
};
const gpusHeld = async () => Number((await pg`SELECT gpu_allocated FROM hosts WHERE id = ${HOST}`)[0].gpu_allocated);
const stateOf = async () => (await pg`SELECT state FROM sandboxes WHERE id = ${SBX}`)[0].state as string;
const access = (on: boolean) => pg`UPDATE bauth_organization SET metadata = ${pg.json({ gpuEnabled: on })} WHERE id = ${ORG}`;
const lastCommand = async () => (await pg`SELECT id, op, payload FROM host_commands WHERE sandbox_id = ${SBX} ORDER BY created_at DESC, id DESC LIMIT 1`)[0] as any;
/** The host's agent finished the newest command and reports the state. */
async function hostReports(state: string) {
  const cmd = await lastCommand();
  await pg`UPDATE host_commands SET status = 'in_progress' WHERE id = ${cmd.id}`;
  const r = await post(host, `/h/${HOST}/commands/complete`, { commandId: cmd.id, status: 'done', sandboxStateUpdate: { sandboxId: SBX, state } });
  expect(r.status, await r.clone().text()).toBe(200);
  invalidateSbx(SBX);
  return cmd;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  TPL = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET org_id = ${ORG}, manifest_s3_key = ${`templates/${TPL}/manifest.json`} WHERE id = ${TPL}`;
});
beforeEach(async () => {
  if (!DB_READY) return;
  await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = 65536, disk_total_gb = 500, gpu_total = 1, last_heartbeat = now(),
             metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })} WHERE id = ${HOST}`;
});
afterAll(async () => {
  if (!pg) return;
  await flushAudit();
  for (const t of ['billing_usage_segments', 'billing_events']) await pg`DELETE FROM ${pg(t)} WHERE org_id = ${ORG}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

dbTest('create: refused without access, then takes the host\'s only GPU; a second finds none', async () => {
  const no = await create(1);
  expect(no.status).toBe(403);
  expect((await no.json() as any).code).toBe('gpu_not_enabled');
  await access(true);
  const ok = await create(1);
  expect(ok.status, await ok.clone().text()).toBe(201);
  SBX = (await ok.json() as any).id;
  expect(await gpusHeld()).toBe(1);
  const cmd = await hostReports('running');
  expect([cmd.op, cmd.payload.gpus]).toEqual(['sandbox.create', 1]);
  const full = await create(1);
  expect(full.status).toBe(503);
  expect(await full.json()).toMatchObject({ code: 'capacity', resource: 'gpu' });
});

dbTest('what needs a memory image is refused before anything changes', async () => {
  const before = (await lastCommand()).id;
  const calls: Array<[string, unknown?]> = [
    ['snapshot'], ['fork'], ['fork', { memory: true }], ['clone'], ['restore'],
    ['stop', { memory: 'keep' }], ['pause', { memory: 'keep' }], ['resize', { cpu: 2 }],
  ];
  for (const [op, body] of calls) {
    const r = await call(op, body);
    expect([op, r.status, r.body.code, r.body.gpus]).toEqual([op, 409, 'gpu_unsupported', 1]);
  }
  await expect(migrateSandbox(SBX, { targetHostId: 'host_other' })).rejects.toThrow('with a GPU cannot be migrated');
  expect(await stateOf()).toBe('running');
  expect((await lastCommand()).id).toBe(before);
  expect(await gpusHeld()).toBe(1);
});

dbTest('stop gives the GPU back without a memory image; start claims one again', async () => {
  const stop = await call('stop');
  expect(stop.status, JSON.stringify(stop.body)).toBe(200);
  expect((await hostReports('stopped')).payload.discardMemory).toBe(true);
  expect([await stateOf(), await gpusHeld()]).toEqual(['stopped', 0]);

  // An org whose access ended keeps the box, and starts nothing.
  await access(false);
  for (const op of ['start', 'resume', 'resize']) {
    const r = await call(op, op === 'resize' ? { cpu: 2 } : {});
    expect([op, r.status, r.body.code]).toEqual([op, 403, 'gpu_not_enabled']);
  }
  await access(true);

  // Another sandbox took the host's GPU meanwhile: refused, still stopped, nothing leaked.
  await pg`UPDATE hosts SET gpu_allocated = 1 WHERE id = ${HOST}`;
  for (const op of ['start', 'resume']) {
    const busy = await call(op);
    expect([op, busy.status, busy.body.code]).toEqual([op, 503, 'capacity']);
    expect(busy.body.error).toContain('1 GPU(s)');
    expect([await stateOf(), await gpusHeld()]).toEqual(['stopped', 1]);
  }
  await pg`UPDATE hosts SET gpu_allocated = 0 WHERE id = ${HOST}`;

  // /start, /resume, and the host edge's wake on a request to a stopped box all book the GPU.
  const boots: Array<[string, () => Promise<{ status: number; body: any }>]> = [
    ['start', () => call('start')], ['resume', () => call('resume')],
    ['edge', async () => { const r = await post(edge, `/v1/sandboxes/${SBX}/resume`); return { status: r.status, body: await r.json() }; }],
  ];
  for (const [who, boot] of boots) {
    const r = await boot();
    expect([who, r.status, r.body.code]).toEqual([who, 200, undefined]);
    expect([who, await gpusHeld()]).toEqual([who, 1]);
    const cmd = await hostReports('running');
    expect([who, cmd.op, cmd.payload.gpus]).toEqual([who, 'sandbox.start', 1]);
    if (who === 'edge') break;
    await call('stop');
    await hostReports('stopped');
  }
  expect([await stateOf(), await gpusHeld()]).toEqual(['running', 1]);
});

dbTest('a GPU its host quarantined leaves the capacity within a heartbeat', async () => {
  const beat = await post(host, `/h/${HOST}/heartbeat`, { gpuTotal: 0, gpus: [{ bdf: '0000:01:00.0', model: '10de:2330', state: 'quarantined', why: 'reset: input/output error' }] });
  expect(beat.status, await beat.clone().text()).toBe(200);
  const [h] = await pg`SELECT gpu_total, metadata->'gpus'->0->>'why' AS why FROM hosts WHERE id = ${HOST}`;
  expect([Number(h.gpu_total), h.why]).toEqual([0, 'reset: input/output error']);
  // A host without GPUs sends neither key, and its count stays.
  expect((await post(host, `/h/${HOST}/heartbeat`, {})).status).toBe(200);
  expect(Number((await pg`SELECT gpu_total FROM hosts WHERE id = ${HOST}`)[0].gpu_total)).toBe(0);
});
