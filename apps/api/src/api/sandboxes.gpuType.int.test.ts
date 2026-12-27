// gpu_type against real Postgres: a sandbox only ever lands on, starts on and
// moves to a host whose GPUs are all the model it asked for, and a model no host
// has is refused apart from one whose hosts are busy. The hosts are a pool of
// their own, so no other file's sandbox or host takes part.
import { afterAll, beforeAll, beforeEach, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ZodError } from 'zod';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { invalidateSbx, sandboxesRoute } from './sandboxes';
import { hostsRoute } from './hosts';
import { clusterRoute } from './cluster';
import { K, __setConfigValueForTest } from '../config';
import { reconcileFailedColdBoots, reconcileLostHostSandboxes, reconcileRestoringFailures, restoreLostStopSnap, restorePhantomReaped } from '../reconciler';
import { flushAudit } from '../audit';
import { __resetBucketsForTest } from '../rateLimit';

const H100 = '10de:2330', RTX4090 = '10de:2684', UNKNOWN = '10de:fff1';
const POOL = `gputype${process.pid}`;
let pg: ReturnType<typeof postgres>;
let ORG = '', TPL = '';
const host = { h100: '', rtx: '', mixed: '', odd: '', lost: '' };
const FLEET: Array<[keyof typeof host, string[]]> = [['h100', [H100]], ['rtx', [RTX4090, RTX4090, RTX4090]], ['mixed', [H100, RTX4090]], ['odd', [UNKNOWN]], ['lost', [H100]]];

const as = (auth: () => Record<string, unknown>) => {
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => { c.set('auth', auth()); await next(); });
  app.route('/v1/sandboxes', sandboxesRoute).route('/h', hostsRoute).route('/v1/admin', clusterRoute);
  app.onError((e, c) => e instanceof ZodError ? c.json({ issues: e.issues }, 400) : c.json({ error: String(e) }, 500));
  return async (method: string, path: string, body?: unknown) => {
    const r = await app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: await r.json() as any };
  };
};
const org = as(() => ({ role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_gpu' }));
const admin = as(() => ({ role: 'admin', orgId: 'org_admin', apiKeyId: null }));
const agent = as(() => ({ role: 'host', hostId: host.h100, apiKeyId: 'k', orgId: 'org_admin' }));
const create = (extra: Record<string, unknown>) =>
  org('POST', '/v1/sandboxes', { template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, pool: POOL, pool_fallback: 'none', ...extra });
const hostOf = async (id: string) => (await pg`SELECT host_id FROM sandboxes WHERE id = ${id}`)[0].host_id as string;
const fill = (h: string, n: number) => pg`UPDATE hosts SET gpu_allocated = ${n} WHERE id = ${h}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  await pg`UPDATE bauth_organization SET metadata = ${pg.json({ gpuEnabled: true })} WHERE id = ${ORG}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET org_id = ${ORG}, manifest_s3_key = ${`templates/${TPL}/manifest.json`} WHERE id = ${TPL}`;
  for (const [k] of FLEET) host[k] = await makeHost(pg, { state: 'draining', region: 'fr-par' });
  __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { pools: [POOL], maxTotalGpus: 8 } });
});
beforeEach(async () => {
  __resetBucketsForTest(); // every create here comes from one IP: a fast run would spend its spawn burst
  if (!DB_READY) return;
  await clear();
  for (const [k, models] of FLEET) {
    const metadata = { cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true', gpus: models.map((model, i) => ({ bdf: `0000:0${i}:00.0`, model, state: 'free' })) };
    await pg`UPDATE hosts SET state = ${k === 'lost' ? 'lost' : 'ready'}, pool = ${POOL}, cpu_total = 40, ram_total_mb = 65536, disk_total_gb = 500, gpu_total = ${models.length},
               cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0, proxy_reachable = true,
               last_heartbeat = ${k === 'lost' ? new Date(Date.now() - 3_600_000) : new Date()}, metadata = ${pg.json(metadata)} WHERE id = ${host[k]}`;
  }
});
async function clear() {
  await pg`DELETE FROM host_commands WHERE host_id IN ${pg(Object.values(host))}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
}
afterAll(async () => {
  if (!pg) return;
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  await flushAudit();
  await clear();
  for (const t of ['billing_usage_segments', 'billing_events']) await pg`DELETE FROM ${pg(t)} WHERE org_id = ${ORG}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id IN ${pg(Object.values(host))}`;
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

dbTest('create lands on the model it names, by name or PCI id, and says which', async () => {
  const byName = await create({ gpus: 1, gpu_type: 'H100' });
  expect([byName.status, byName.body.gpu_type]).toEqual([201, 'h100']);
  expect(await hostOf(byName.body.id)).toBe(host.h100);
  expect((await org('GET', `/v1/sandboxes/${byName.body.id}`)).body).toMatchObject({ gpus: 1, gpuType: 'h100' });

  // Its one H100 is taken. The mixed host has one free, and no request by type may use it.
  const busy = await create({ gpus: 1, gpu_type: 'h100' });
  expect(busy.status).toBe(503);
  expect(busy.body).toMatchObject({ code: 'capacity', resource: 'gpu' });

  const byId = await create({ gpus: 1, gpu_type: UNKNOWN });
  expect([byId.status, await hostOf(byId.body.id)]).toEqual([201, host.odd]);
  // Untyped requests are as before: the mixed host serves them.
  await fill(host.rtx, 3);
  const any = await create({ gpus: 1 });
  expect([any.status, any.body.gpu_type, await hostOf(any.body.id)]).toEqual([201, undefined, host.mixed]);
});

dbTest('a model no host has is a 400 that names the valid ones, not a wait for capacity', async () => {
  const none = await create({ gpus: 1, gpu_type: 'l40s' });
  expect(none.status).toBe(400);
  expect(none.body).toMatchObject({ code: 'gpu_type_unavailable', valid_gpu_types: [UNKNOWN, 'h100', 'rtx-4090'] });
  await pg`UPDATE hosts SET pool = 'elsewhere' WHERE id IN (${host.h100}, ${host.lost})`;
  const mixed = await create({ gpus: 1, gpu_type: 'h100' });
  expect([mixed.status, mixed.body.code]).toEqual([400, 'gpu_type_unavailable']);
  expect(mixed.body.error).toContain('mix GPU models');
  // Its host being down is not the model being unknown.
  await pg`UPDATE hosts SET pool = ${POOL} WHERE id = ${host.lost}`;
  expect((await create({ gpus: 1, gpu_type: 'h100' })).status).toBe(503);
  expect((await create({ gpu_type: 'h100' })).status).toBe(400);
  expect((await create({ gpus: 1, gpu_type: "h100' OR 1=1" })).status).toBe(400);
});

dbTest('a quarantined GPU is not offered, and the host listing names each one', async () => {
  const gpus = [{ bdf: '0000:00:00.0', model: H100, state: 'quarantined', why: 'reset: input/output error' }];
  expect((await agent('POST', `/h/${host.h100}/heartbeat`, { cpuUsedPct: 5, gpuTotal: 0, gpus })).status).toBe(200);
  expect((await create({ gpus: 1, gpu_type: 'h100' })).status).toBe(503);
  const rows = (await admin('GET', '/v1/admin/hosts')).body as any[];
  expect(rows.find((h) => h.id === host.h100).gpus).toEqual([{ ...gpus[0], type: 'h100' }]);
  expect(rows.find((h) => h.id === host.odd).gpus[0].type).toBe(UNKNOWN);
});

dbTest('a stopped sandbox does not start on its host once that host has another model', async () => {
  const id = (await create({ gpus: 1, gpu_type: 'h100' })).body.id as string;
  await pg`UPDATE sandboxes SET state = 'stopped', stopped_at = now() WHERE id = ${id}`;
  await fill(host.h100, 0);
  const swap = (model: string) => pg`UPDATE hosts SET metadata = jsonb_set(metadata, '{gpus,0,model}', to_jsonb(${model}::text)) WHERE id = ${host.h100}`;
  await swap(RTX4090);
  invalidateSbx(id);
  for (const op of ['start', 'resume', 'resize']) {
    const r = await org('POST', `/v1/sandboxes/${id}/${op}`, op === 'resize' ? { cpu: 2 } : {});
    expect([op, r.status, r.body.code]).toEqual([op, 503, 'capacity']);
  }
  await swap(H100);
  expect((await org('POST', `/v1/sandboxes/${id}/start`)).status).toBe(200);
});

dbTest('a host whose card list is missing or unreadable is unknown: no typed sandbox, and nothing breaks', async () => {
  const listed = async () => (await pg`SELECT metadata->'gpus' AS gpus FROM hosts WHERE id = ${host.h100}`)[0].gpus;
  const beat = (gpus?: unknown) => agent('POST', `/h/${host.h100}/heartbeat`, { cpuUsedPct: 5, gpuTotal: 1, gpus });
  const good = [{ bdf: '0000:00:00.0', model: H100, state: 'free' }];
  const register = (metadata: object) => agent('POST', '/h/register', {
    id: host.h100, region: 'fr-par', zone: 'z', publicIp: '203.0.113.97', cpuTotal: 40, ramTotalMb: 65536, diskTotalGb: 500, gpuTotal: 1, agentVersion: 'v', metadata });
  await pg`UPDATE hosts SET pool = 'elsewhere' WHERE id = ${host.lost}`;
  for (const [how, forget] of [
    ['an agent from before the list', () => register({ gpuPCIs: ['0000:00:00.0'] })], ['a bad list at registration', () => register({ gpus: [null] })],
    ['a bad list in a heartbeat', () => beat([null])], ['no list in a heartbeat', () => beat()],
  ] as const) {
    expect((await beat(good)).status).toBe(200);
    expect(await listed()).toEqual(good);
    const r = await forget();
    expect([how, r.status, await listed()]).toEqual([how, 200, null]);
    expect([how, (await create({ gpus: 1, gpu_type: 'h100' })).status]).toEqual([how, 400]);
  }
  expect((await register({ gpus: good })).status).toBe(200);
  expect(await listed()).toEqual(good);

  // A bad list already on a row.
  await pg`UPDATE hosts SET metadata = jsonb_set(metadata, '{gpus}', '[null]') WHERE id = ${host.odd}`;
  expect((await admin('GET', '/v1/admin/hosts')).body.find((h: any) => h.id === host.odd).gpus).toBeUndefined();
  expect((await create({ gpus: 1, gpu_type: UNKNOWN })).body.code).toBe('gpu_type_unavailable');
  expect((await create({ gpus: 1, gpu_type: 'h100' })).status).toBe(201);
});

dbTest('a boot queued before the cards changed is not delivered', async () => {
  const poll = async () => (await agent('POST', `/h/${host.h100}/commands/poll`)).body as any[];
  const rowOf = async (id: string) => (await pg`SELECT state, host_id, error_message FROM sandboxes WHERE id = ${id}`)[0];
  const held = async () => Number((await pg`SELECT gpu_allocated FROM hosts WHERE id = ${host.h100}`)[0].gpu_allocated);
  const swap = (model: string) => pg`UPDATE hosts SET metadata = jsonb_set(metadata, '{gpus,0,model}', to_jsonb(${model}::text)) WHERE id = ${host.h100}`;
  const id = (await create({ gpus: 1, gpu_type: 'h100' })).body.id as string;
  // Delivered once and never acked: the redelivery is checked as well.
  const [first] = await poll();
  expect([first.op, 'sandbox_gpu_type' in first]).toEqual(['sandbox.create', false]);
  await pg`UPDATE host_commands SET picked_at = now() - interval '1 minute' WHERE id = ${first.id}`;
  await swap(RTX4090);
  expect(await poll()).toEqual([]);
  expect(await rowOf(id)).toMatchObject({ state: 'failed-start', error_message: expect.stringContaining('gpu_type_mismatch') });
  expect(await held()).toBe(0);
  // It never ran, so the reconciler boots it where its model is.
  await pg`UPDATE hosts SET state = 'ready', last_heartbeat = now() WHERE id = ${host.lost}`;
  await reconcileFailedColdBoots();
  expect(await rowOf(id)).toMatchObject({ state: 'provisioning', host_id: host.lost });

  // A start and a restore too; the restore stays one the reconciler re-places.
  await swap(H100);
  for (const [state, op, after] of [['starting', 'sandbox.start', 'failed-start'], ['restoring', 'sandbox.restore_from_backup', 'restoring']] as const) {
    const s = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: host.h100 }, { state });
    await pg`UPDATE sandboxes SET gpus = 1, gpu_type = 'h100' WHERE id = ${s}`;
    const cmd = await makeHostCommand(pg, { hostId: host.h100, sandboxId: s }, { op, status: 'pending' });
    await swap(RTX4090);
    expect(await poll()).toEqual([]);
    expect([op, (await rowOf(s)).state, (await pg`SELECT status FROM host_commands WHERE id = ${cmd}`)[0].status]).toEqual([op, after, 'failed']);
    await swap(H100);
  }
});

dbTest('a template pinned to a host offers only the model of that host', async () => {
  const template = await makeTemplate(pg, { state: 'ready', hostId: host.rtx });
  await pg`UPDATE templates SET org_id = ${ORG} WHERE id = ${template}`;
  try {
    const other = await create({ template, gpus: 1, gpu_type: 'h100' });
    expect([other.status, other.body.code, other.body.valid_gpu_types]).toEqual([400, 'gpu_type_unavailable', ['rtx-4090']]);
    const own = await create({ template, gpus: 1, gpu_type: 'rtx-4090' });
    expect([own.status, await hostOf(own.body.id)]).toEqual([201, host.rtx]);

    // Its host's cards change before it boots. Another host has the model, but not the template: it stays put.
    const swap = (h: string, model: string) => pg`UPDATE hosts SET metadata = jsonb_set(metadata, '{gpus}', ${pg.json([{ bdf: '0000:00:00.0', model, state: 'free' }])}) WHERE id = ${h}`;
    await swap(host.rtx, H100);
    await swap(host.h100, RTX4090);
    const rtxAgent = as(() => ({ role: 'host', hostId: host.rtx, apiKeyId: 'k', orgId: 'org_admin' }));
    expect((await rtxAgent('POST', `/h/${host.rtx}/commands/poll`)).body).toEqual([]);
    await reconcileFailedColdBoots();
    const [row] = await pg`SELECT state, host_id, error_message FROM sandboxes WHERE id = ${own.body.id}`;
    expect(row).toMatchObject({ state: 'failed-start', host_id: host.rtx, error_message: expect.stringContaining('gpu_type_mismatch') });
    expect((await pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${own.body.id} AND finished_at IS NULL`)[0].n).toBe(0);
  } finally {
    await clear();
    await pg`DELETE FROM templates WHERE id = ${template}`;
  }
});

describe('a sandbox moved off a dead host', () => {
  const backup = (id: string) => pg`UPDATE sandboxes SET backup_state = 'completed', backup_s3_key = ${`backups/${id}.tar.zst`}, last_backup_at = now() - interval '1 minute', backup_interval_min = 60 WHERE id = ${id}`;
  const failedWith = (id: string, error: string) => pg`UPDATE sandboxes SET error_message = ${error}, stopped_at = now() WHERE id = ${id}`;
  const command = (id: string, op: string) => makeHostCommand(pg, { hostId: host.lost, sandboxId: id }, { op, status: 'failed', errorMessage: 'ch api.sock never reached pingable state' });
  // Each path, the state it picks a row up in, and what drives it.
  const paths: Array<[string, string, (id: string) => Promise<unknown>, (id: string) => Promise<unknown>]> = [
    ['restore-from-backup', 'stopped', backup, (id) => org('POST', `/v1/sandboxes/${id}/restore-from-backup`)],
    ['failover', 'running', backup, (id) => reconcileLostHostSandboxes(id)],
    ['a reaped sandbox', 'failed-start', async (id) => { await backup(id); await failedWith(id, 'reaped: VM not in host ownedSandboxes for >60s (host=h1)'); }, () => restorePhantomReaped()],
    ['a lost stop image', 'failed-start', async (id) => { await backup(id); await failedWith(id, 'read stop-meta: open /x/stop-snap/stop-meta.json: no such file or directory'); }, () => restoreLostStopSnap()],
    ['a failed restore', 'restoring', async (id) => { await backup(id); await command(id, 'sandbox.restore_from_backup'); }, () => reconcileRestoringFailures()],
    ['a failed first boot', 'failed-start', async (id) => { await failedWith(id, 'ch api.sock never reached pingable state'); await command(id, 'sandbox.create'); }, () => reconcileFailedColdBoots()],
  ];
  for (const [name, state, seed, drive] of paths) {
    dbTest(`${name}: waits for its own model`, async () => {
      const id = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: host.lost }, { state });
      await pg`UPDATE sandboxes SET gpus = 1, gpu_type = 'h100', region = 'fr-par', pool = ${POOL}, pool_fallback = 'none', started_at = NULL WHERE id = ${id}`;
      await seed(id);
      await fill(host.h100, 1);
      await drive(id);
      expect(await hostOf(id)).toBe(host.lost);
      await fill(host.h100, 0);
      await drive(id);
      expect(await hostOf(id)).toBe(host.h100);
    });
  }

  for (const home of ['lost', 'rtx'] as const) dbTest(`unarchive: leaves a home that is ${home === 'lost' ? 'down' : 'another model now'} for its own model`, async () => {
    const id = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: host[home] }, { state: 'archived' });
    await pg`UPDATE sandboxes SET gpus = 1, gpu_type = 'h100', region = 'fr-par', pool = ${POOL}, pool_fallback = 'none',
               vsock_cid = 990001, archive_s3_key = ${`archives/${id}.tar.zst`}, archived_at = now() WHERE id = ${id}`;
    if (home === 'rtx') {
      // With every H100 taken it stays archived, and never goes back to the wrong card.
      await fill(host.h100, 1);
      const none = await org('POST', `/v1/sandboxes/${id}/start`);
      expect([none.status, none.body.code, none.body.state]).toEqual([503, 'capacity', 'archived']);
      expect((await pg`SELECT state FROM sandboxes WHERE id = ${id}`)[0].state).toBe('archived');
      await fill(host.h100, 0);
    }
    // Any other host here has more room, so only the model can choose this one.
    await pg`UPDATE hosts SET ram_allocated_mb = 50000 WHERE id = ${host.h100}`;
    const start = org('POST', `/v1/sandboxes/${id}/start`);
    let cmd: any;
    for (let i = 0; i < 100 && !cmd; i++) {
      [cmd] = await pg`SELECT id, host_id FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.unarchive'`;
      if (!cmd) await Bun.sleep(50);
    }
    expect(cmd?.host_id).toBe(host.h100);
    // The route waits for the command: end it, so nothing of it outlives the test.
    await pg`UPDATE host_commands SET status = 'in_progress', attempts = max_attempts WHERE id = ${cmd.id}`;
    await agent('POST', `/h/${host.h100}/commands/complete`, { commandId: cmd.id, status: 'failed', errorMessage: 'end of test' });
    await start;
  });
});
