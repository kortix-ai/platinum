// A sandbox with a GPU, end to end at the routes against real Postgres: the
// org gate, the count on the host, every lifecycle call (works, or is refused
// with a typed error and nothing changed), and the host's GPU heartbeat.
import { afterAll, beforeAll, beforeEach, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ZodError } from 'zod';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { sandboxesRoute, invalidateSbx } from './sandboxes';
import { hostsRoute } from './hosts';
import { migrateSandbox } from '../migration';
import { __setConfigValueForTest, K, loadConfig } from '../config';
import { reconcileFailedColdBoots, reconcileLostHostSandboxes, reconcileRestoringFailures, restoreLostStopSnap, restorePhantomReaped } from '../reconciler';
import { claimAndEnqueueSandboxStop } from '../sandboxStopAdmission';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { db } from '../db/client';
import { flushAudit } from '../audit';
import { billingSamplerCounters } from '../billingSamplerCounters';
import { __resetBucketsForTest } from '../rateLimit';

let pg: ReturnType<typeof postgres>;
/** What an agent that can hand out GPUs lists in its heartbeat. */
const DEVICES = [{ bdf: '0000:01:00.0', model: '10de:2330', state: 'free' }];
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
  __resetBucketsForTest(); // every create here comes from one IP: a fast run would spend its spawn burst
  if (!DB_READY) return;
  await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = 65536, disk_total_gb = 500, gpu_total = 1, last_heartbeat = now(),
             metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true', gpus: DEVICES })} WHERE id = ${HOST}`;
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

dbTest('bigger with a GPU than without: created, started and resized at the ceilings, and refused past them', async () => {
  const make = async (spec: Record<string, number>) => {
    const r = await post(org, '/v1/sandboxes', { template: TPL, disk_gb: 40, ...spec });
    return { status: r.status, body: await r.json() as any };
  };
  await pg`UPDATE hosts SET cpu_total = 200, ram_total_mb = 1048576 WHERE id = ${HOST}`;
  await access(true);
  __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { tier: 'enterprise', maxCpu: 64, maxRamMb: 262144 } });
  try {
    const refused: Array<[Record<string, number>, string, number]> = [
      [{ cpu: 17, ram_mb: 1024 }, 'cpu', 16], [{ cpu: 1, ram_mb: 32769 }, 'ram_mb', 32768],
      [{ cpu: 1, ram_mb: 1024, disk_gb: 101, gpus: 1 }, 'disk_gb', 100],
    ];
    for (const [spec, field, cap] of refused) expect((await make(spec)).body).toMatchObject({ code: 'spec_over_tier_cap', field, cap });
    expect((await make({ cpu: 65, ram_mb: 1024, gpus: 1 })).status).toBe(400);
    // Refused before an inline image is built for it: no template, so no build and no charge.
    const built = async () => Number((await pg`SELECT count(*) AS n FROM templates WHERE org_id = ${ORG}`)[0].n);
    const before = await built();
    for (const spec of [{ cpu: 17 }, { ram_mb: 32769 }, { disk_gb: 101 }]) {
      const r = await post(org, '/v1/sandboxes', { image: { base_image: 'python:3.12-slim' }, ...spec });
      expect([r.status, (await r.json() as any).code]).toEqual([400, 'spec_over_tier_cap']);
    }
    expect(await built()).toBe(before);

    const big = await make({ cpu: 64, ram_mb: 262144, gpus: 1 });
    expect(big.status, JSON.stringify(big.body)).toBe(201);
    SBX = big.body.id;
    const cmd = await hostReports('running');
    expect([cmd.payload.cpu, cmd.payload.ramMb]).toEqual([64, 262144]);
    await call('stop');
    await hostReports('stopped');
    expect((await call('start')).status).toBe(200);
    // Two boot attempts of 30 s and a second per GiB each, on the host (gpuReadyTimeout).
    const [start] = await pg`SELECT visibility_timeout_s AS s FROM host_commands WHERE sandbox_id = ${SBX} AND op = 'sandbox.start'`;
    expect(Number(start.s)).toBeGreaterThan(2 * (30 + 256));
    await hostReports('running');
    await call('stop');
    await hostReports('stopped');
    const shrunk = await call('resize', { cpu: 32, ram_mb: 131072 });
    expect([shrunk.status, shrunk.body.cpu, shrunk.body.ram_mb]).toEqual([200, 32, 131072]);
    await hostReports('running');
    await call('stop');
    await hostReports('stopped');
    // The org's own cap still applies on top.
    __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { tier: 'enterprise' } });
    expect((await call('resize', { cpu: 17 })).body).toMatchObject({ code: 'spec_over_tier_cap', field: 'cpu', cap: 16 });
  } finally {
    __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
    await pg`UPDATE bauth_organization SET metadata = NULL WHERE id = ${ORG}`;
  }
});

dbTest('create: refused without access, then takes the host\'s only GPU; a second finds none', async () => {
  for (const grant of [undefined, false]) {
    await pg`UPDATE bauth_organization SET metadata = ${grant === undefined ? null : pg.json({ gpuEnabled: grant })} WHERE id = ${ORG}`;
    const before = Number((await pg`SELECT count(*) AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n);
    const no = await create(1);
    expect(no.status).toBe(403);
    expect((await no.json() as { code: string }).code).toBe('gpu_not_enabled');
    expect(await gpusHeld()).toBe(0);
    expect(Number((await pg`SELECT count(*) AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n)).toBe(before);
  }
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

/** A sandbox with a GPU as an earlier one left it, on HOST. */
async function seedGpu(state: string, set: Record<string, unknown> = {}) {
  SBX = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state });
  await pg`UPDATE sandboxes SET ${pg({ gpus: 1, region: 'fr-par', started_at: new Date(), ...set } as any)} WHERE id = ${SBX}`;
}
/** Nothing else on the host, its one GPU free. */
async function emptyHost() {
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE org_id = ${ORG}`;
  await pg`UPDATE hosts SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0 WHERE id = ${HOST}`;
}

dbTest('stop A, start B, delete A: B keeps the host\'s only GPU booked', async () => {
  await emptyHost();
  const boot = async () => { SBX = (await (await create(1)).json() as any).id; await hostReports('running'); return SBX; };
  const a = await boot();
  await call('stop');
  await hostReports('stopped');
  const b = await boot();
  SBX = a;
  expect((await org.request(`/v1/sandboxes/${a}`, { method: 'DELETE' })).status).toBe(200);
  await hostReports('deleted');
  expect(await gpusHeld()).toBe(1);
  expect((await create(1)).status).toBe(503);
  SBX = b;
});

dbTest('restore-from-backup books its GPU once, however often it is asked', async () => {
  await emptyHost();
  await pg`UPDATE hosts SET gpu_total = 3 WHERE id = ${HOST}`;
  await seedGpu('stopped', { backup_s3_key: 'b/x', backup_state: 'completed' });
  const all = await Promise.all([0, 1, 2].map(() => call('restore-from-backup')));
  expect(all.map((r) => r.status).sort()).toEqual([200, 409, 409]);
  expect((await call('restore-from-backup')).body.code).toBe('restore_in_progress');
  expect(await gpusHeld()).toBe(1);
});

dbTest('the passes that restore a failed sandbox ask for GPU access, and book the GPU', async () => {
  const failed = [
    ['read stop-meta: open /x/stop-meta.json: no such file or directory', restoreLostStopSnap],
    ['reaped: VM not in host ownedSandboxes for >60s (host=h1)', restorePhantomReaped],
  ] as const;
  for (const [error_message, pass] of failed) {
    await emptyHost();
    await seedGpu('failed-start', { error_message, backup_s3_key: 'b/x', backup_state: 'completed', backup_interval_min: 60,
      last_backup_at: new Date(Date.now() - 600_000), stopped_at: new Date(Date.now() - 300_000) });
    await access(false);
    await pass();
    expect([await stateOf(), await gpusHeld()]).toEqual(['failed-start', 0]);
    await access(true);
    await pass();
    expect([await stateOf(), await gpusHeld()]).toEqual(['restoring', 1]);
  }
});

dbTest('a host with more GPUs booked than it has left still takes sandboxes without one', async () => {
  await emptyHost();
  await seedGpu('running');
  await pg`UPDATE hosts SET gpu_total = 0, gpu_allocated = 1 WHERE id = ${HOST}`;
  expect((await create(1)).status).toBe(503);
  const cpu = await create(0);
  expect(cpu.status, await cpu.clone().text()).toBe(201);
  // And one that lives there starts again.
  SBX = (await cpu.json() as any).id;
  await hostReports('running');
  await call('stop');
  await hostReports('stopped');
  expect((await call('start')).status).toBe(200);
});

dbTest('a device address or model that PCI would not write is dropped, not the heartbeat', async () => {
  const good = { bdf: '0000:01:00.0', model: '10de:2330', state: 'free' };
  await pg`UPDATE hosts SET last_heartbeat = now() - interval '1 hour' WHERE id = ${HOST}`;
  for (const bad of [{ bdf: '0000:01\u0000:00.0' }, { model: '10de\u00002330' }, { bdf: 'x' }]) {
    const beat = await post(host, `/h/${HOST}/heartbeat`, { gpuTotal: 1, gpus: [good, { ...good, ...bad }] });
    expect(beat.status, await beat.clone().text()).toBe(200);
  }
  const [h] = await pg`SELECT last_heartbeat > now() - interval '1 minute' AS live, metadata::text LIKE '%\\u0000%' AS nul FROM hosts WHERE id = ${HOST}`;
  expect([h.live, h.nul]).toEqual([true, false]);
});

dbTest('a copy is refused for its GPU before credit, spawn budget or pool, and before a volume is copied', async () => {
  await emptyHost();
  await seedGpu('stopped');
  await pg`INSERT INTO app_config (key, value, updated_by, updated_at) VALUES (${K.ORG_OVERRIDES}, ${pg.json({ [ORG]: { maxTotalCpu: 1 } })}, 'gpu-test', now())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' }); // the pool is full
  await loadConfig();
  try {
    for (const [op, body] of [['clone'], ['fork'], ['fork', { memory: true }]] as Array<[string, unknown?]>) {
      const r = await call(op, body);
      expect([op, r.status, r.body.code]).toEqual([op, 409, 'gpu_unsupported']);
    }
    // One whose root disk is a volume can be copied, by an org with GPU access.
    await pg`INSERT INTO volumes (id, org_id, name, region, size_gb, state) VALUES (${`vol_gpu_${SBX}`}, ${ORG}, ${`root-${SBX}`}, 'fr-par', 2, 'available')`;
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, mount_path, state, exclusive) VALUES (${`mnt_${SBX}`}, ${`vol_gpu_${SBX}`}, ${ORG}, ${SBX}, '/', 'pending', true)`;
    await access(false);
    for (const op of ['clone', 'fork']) {
      const r = await call(op);
      expect([op, r.status, r.body.code]).toEqual([op, 403, 'gpu_not_enabled']);
    }
    expect(Number((await pg`SELECT count(*) AS n FROM volumes WHERE org_id = ${ORG}`)[0].n)).toBe(1);
  } finally {
    await access(true);
    await pg`DELETE FROM app_config WHERE key = ${K.ORG_OVERRIDES}`;
    await loadConfig();
    await pg`DELETE FROM volume_mounts WHERE sandbox_id = ${SBX}`;
    await pg`DELETE FROM volumes WHERE org_id = ${ORG}`;
  }
});

dbTest('GPU work goes only to an agent that lists its devices; the rest of its work is as before', async () => {
  await emptyHost();
  await seedGpu('stopped');
  // An agent from before GPUs registered a count and lists nothing; its heartbeat also ends an earlier list.
  expect((await post(host, `/h/${HOST}/heartbeat`, { cpuUsedPct: 5, memUsedPct: 20 })).status).toBe(200);
  expect((await pg`SELECT metadata ? 'gpus' AS listed FROM hosts WHERE id = ${HOST}`)[0].listed).toBe(false);
  expect((await create(1)).status).toBe(503);
  expect((await call('start')).status).toBe(503);
  expect([await stateOf(), await gpusHeld()]).toEqual(['stopped', 0]);
  expect((await create(0)).status).toBe(201);
  // The agent is upgraded.
  expect((await post(host, `/h/${HOST}/heartbeat`, { cpuUsedPct: 5, memUsedPct: 20, gpuTotal: 1, gpus: DEVICES })).status).toBe(200);
  expect((await call('start')).status).toBe(200);
});

dbTest('whoever stops a sandbox with a GPU, the stop takes no memory', async () => {
  await emptyHost();
  for (const [gpus, discard] of [[1, true], [0, undefined]] as const) {
    await seedGpu('running', { gpus });
    // The idle, budget, restart and drain stops: no word on memory. A browser's asks to keep it.
    for (const hints of [undefined, { guestHung: true }, { keepForkMemory: true }]) {
      await pg`UPDATE sandboxes SET state = 'running', metadata = ${pg.json({ browser_id: 'brw_gpu' })} WHERE id = ${SBX}`;
      await claimAndEnqueueSandboxStop(db, { sandboxId: SBX, hostId: HOST, hints });
      const { payload } = await lastCommand();
      expect([gpus, payload.discardMemory]).toEqual([gpus, discard]);
      if (gpus) expect(payload.keepForkMemory).toBeUndefined();
    }
    // The reconciler sends a stop again with nothing but the id.
    await enqueueHostCommand({ hostId: HOST, sandboxId: SBX, op: 'sandbox.stop', payload: { sandboxId: SBX } });
    expect((await lastCommand()).payload.discardMemory).toBe(discard);
  }
});

dbTest('a restore or a boot tried again elsewhere asks for GPU access too', async () => {
  const other = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  const heldOther = async () => Number((await pg`SELECT gpu_allocated FROM hosts WHERE id = ${other}`)[0].gpu_allocated);
  const failed = (op: string, error: string) => pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, finished_at, error_message)
    VALUES (${`cmd_${op}_${SBX}`}, ${HOST}, ${SBX}, ${op}, '{}', 'failed', now(), ${error})`;
  const cases = [
    ['a failed restore', 'restoring', { backup_s3_key: 'b/x' }, () => failed('sandbox.restore_from_backup', 'boom'), reconcileRestoringFailures, 'failed-start', 'restoring'],
    ['a failed first boot', 'failed-start', { started_at: null, stopped_at: new Date(), error_message: "in-VM agent didn't respond within 30s" },
      () => failed('sandbox.create', "in-VM agent didn't respond within 30s"), reconcileFailedColdBoots, 'failed-start', 'provisioning'],
  ] as const;
  try {
    for (const [what, state, set, before, pass, off, on] of cases) {
      for (const allowed of [false, true]) {
        await emptyHost();
        await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = 65536, disk_total_gb = 500, gpu_total = 1, gpu_allocated = 0, last_heartbeat = now(), proxy_reachable = true,
                   metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true', gpus: DEVICES })} WHERE id = ${other}`;
        await seedGpu(state, set);
        if (state === 'restoring') await pg`UPDATE hosts SET gpu_allocated = 1 WHERE id = ${HOST}`;
        await before();
        await access(allowed);
        await pass();
        expect([what, allowed, await stateOf(), await gpusHeld(), await heldOther()]).toEqual([what, allowed, allowed ? on : off, 0, allowed ? 1 : 0]);
      }
    }
    // Its host lost while it ran: nothing boots, and what it ran is billed to the end.
    for (const allowed of [false, true]) {
      await emptyHost();
      await pg`UPDATE hosts SET gpu_allocated = 0 WHERE id = ${other}`;
      const from = new Date(Date.now() - 600_000);
      await seedGpu('running', { started_at: from, backup_s3_key: 'b/x', backup_state: 'completed', backup_interval_min: 60, last_backup_at: from });
      // 100,000 s owed, against a bound of 86,400: the rest is written off, once.
      const owed = new Date(Date.now() - 100_000_000), before = billingSamplerCounters().forgivenSecs;
      await pg`UPDATE sandboxes SET billable_since = ${owed} WHERE id = ${SBX}`;
      await pg`UPDATE sandbox_billing_watermark SET billed_through = ${owed}, storage_billed_through = ${owed} WHERE sandbox_id = ${SBX}`;
      await pg`UPDATE hosts SET state = 'lost', last_heartbeat = now() - interval '20 minutes', gpu_allocated = 1 WHERE id = ${HOST}`;
      await access(allowed);
      await reconcileLostHostSandboxes(SBX);
      expect([allowed, await stateOf(), await gpusHeld(), await heldOther()]).toEqual([allowed, allowed ? 'restoring' : 'failed-start', 0, allowed ? 1 : 0]);
      const [{ secs }] = await pg`SELECT floor(extract(epoch FROM billed_through - ${owed}))::int AS secs FROM sandbox_billing_watermark WHERE sandbox_id = ${SBX}`;
      expect(secs).toBeGreaterThanOrEqual(98_000);
      expect(billingSamplerCounters().forgivenSecs - before).toBe(secs - 86_400);
      if (allowed) continue;
      // Access back, it is restored from the backup that was kept.
      await access(true);
      await restorePhantomReaped();
      expect([await stateOf(), await heldOther()]).toEqual(['restoring', 1]);
    }
  } finally {
    await access(true);
    await pg`UPDATE hosts SET state = 'ready' WHERE id = ${HOST}`;
    await emptyHost();
    await pg`DELETE FROM host_commands WHERE host_id = ${other}`;
    await pg`UPDATE sandboxes SET host_id = NULL, prev_host_id = NULL WHERE host_id = ${other}`;
    await pg`DELETE FROM hosts WHERE id = ${other}`;
  }
});

dbTest('only the devices an agent lists now make its host take GPU work', async () => {
  await emptyHost();
  const listed = async () => (await pg`SELECT metadata->'gpus' AS gpus FROM hosts WHERE id = ${HOST}`)[0].gpus;
  const places = async () => {
    await pg`UPDATE hosts SET last_heartbeat = now(), gpu_total = 1, metadata = metadata || ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })} WHERE id = ${HOST}`;
    const r = await create(1);
    if (r.status === 201) { await emptyHost(); return true; }
    expect(r.status, await r.text()).toBe(503); // no room, and nothing else that would read as no
    return false;
  };
  const list = () => pg`UPDATE hosts SET metadata = metadata || ${pg.json({ gpus: DEVICES })} WHERE id = ${HOST}`;
  const beat = async (body: unknown) => expect((await post(host, `/h/${HOST}/heartbeat`, body)).status).toBe(200);
  const register = async (metadata: unknown) => {
    const r = await post(host, '/h/register', { id: HOST, region: 'fr-par', zone: 'z', publicIp: '203.0.113.97', cpuTotal: 40, ramTotalMb: 65536, diskTotalGb: 500, agentVersion: 'v', gpuTotal: 1, metadata });
    expect(r.status, await r.clone().text()).toBeLessThan(300);
  };
  const bad = [{ ...DEVICES[0], bdf: '0000:01\u0000:00.0' }];
  const says: Array<[string, () => Promise<unknown>, boolean]> = [
    ['registers without a list', () => register({}), false],
    ['registers with a malformed one', () => register({ gpus: bad }), false],
    ['registers with none', () => register({ gpus: null }), false],
    ['registers its devices', () => register({ gpus: DEVICES }), true],
    ['beats with nothing at all', () => beat({}), false],
    ['beats without a list', () => beat({ cpuUsedPct: 5 }), false],
    ['beats with a malformed one', () => beat({ cpuUsedPct: 5, gpus: bad }), false],
    ['beats with an empty one', () => beat({ cpuUsedPct: 5, gpus: [] }), false],
    ['beats with its devices', () => beat({ cpuUsedPct: 5, gpus: DEVICES }), true],
  ];
  for (const [what, say, takes] of says) {
    await list();
    await say();
    expect([what, await places()]).toEqual([what, takes]);
    if (!takes) expect((await listed()) ?? []).toEqual([]);
  }
});

dbTest('sandboxes of an org without access do not keep others from being restored or booted again', async () => {
  const stuck = 55;   // more than any pass reads at once
  const passes = [
    ['sandbox.restore_from_backup', { error_message: 'read stop-meta: open /x/stop-meta.json: no such file or directory', stopped_at: new Date(Date.now() - 300_000) }, restoreLostStopSnap],
    ['sandbox.restore_from_backup', { error_message: 'reaped: VM not in host ownedSandboxes for >60s (host=h1)', stopped_at: new Date(Date.now() - 300_000) }, restorePhantomReaped],
    ['sandbox.create', { error_message: "in-VM agent didn't respond within 30s", stopped_at: new Date(), started_at: null }, reconcileFailedColdBoots],
  ] as const;
  const other = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = 65536, disk_total_gb = 500, proxy_reachable = true,
             metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })} WHERE id = ${other}`;
  try {
    await access(false);
    for (const [op, set, pass] of passes) {
      await emptyHost();
      await pg`DELETE FROM host_commands WHERE host_id = ${other}`;
      const backup = { backup_s3_key: 'b/x', backup_state: 'completed', backup_interval_min: 60, last_backup_at: new Date(Date.now() - 600_000) };
      for (let i = 0; i <= stuck; i++) {
        await seedGpu('failed-start', { ...(op === 'sandbox.create' ? {} : backup), ...set, gpus: i < stuck ? 1 : 0 });
        if (op === 'sandbox.create') await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, finished_at, error_message)
          VALUES (${`cmd_f_${SBX}`}, ${HOST}, ${SBX}, ${op}, '{}', 'failed', now(), ${set.error_message})`;
      }
      await pass();
      const queued = await pg`SELECT sandbox_id FROM host_commands WHERE op = ${op} AND status = 'pending' AND sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`;
      expect([pass.name, queued.map((r) => r.sandbox_id)]).toEqual([pass.name, [SBX]]);
    }
  } finally {
    await access(true);
    await emptyHost();
    await pg`DELETE FROM host_commands WHERE host_id = ${other}`;
    await pg`UPDATE sandboxes SET host_id = NULL, prev_host_id = NULL WHERE host_id = ${other}`;
    await pg`DELETE FROM hosts WHERE id = ${other}`;
  }
}, 60_000);

dbTest('a queued GPU boot is not delivered to an agent that has come back without a device list', async () => {
  const poll = async () => (await (await post(host, `/h/${HOST}/commands/poll?max=8`)).json()) as any[];
  const list = (on: boolean) => pg`UPDATE hosts SET metadata = ${on ? pg`metadata || ${pg.json({ gpus: DEVICES })}` : pg`metadata - 'gpus'`} WHERE id = ${HOST}`;
  await emptyHost();
  await seedGpu('stopped', { stopped_at: new Date() });
  expect((await call('start')).status).toBe(200);
  await list(false);   // an older agent registered: api/hosts.ts drops the list
  expect(await poll()).toEqual([]);
  const [cmd] = await pg`SELECT status, error_message FROM host_commands WHERE sandbox_id = ${SBX} AND op = 'sandbox.start'`;
  expect(cmd.status).toBe('failed');
  expect(cmd.error_message).toContain('gpu_host_unsupported');
  expect(await stateOf()).toBe('failed-start');
  expect(await gpusHeld()).toBe(0);

  // Its stop and a sandbox without GPUs are delivered as before; with the list back, so is the boot, with its GPU.
  await list(true);
  invalidateSbx(SBX);
  expect((await call('start')).status).toBe(200);
  const [boot] = await poll();
  expect([boot.op, boot.payload.gpus, 'sandbox_gpus' in boot, 'sandbox_facts' in boot]).toEqual(['sandbox.start', 1, false, false]);
  await hostReports('running');
  await list(false);
  await call('stop');
  expect((await poll()).map((c) => c.op)).toEqual(['sandbox.stop']);
});

dbTest('a claim with no GPU boot in it asks nothing about the host', async () => {
  await emptyHost();
  expect((await create(0)).status).toBe(201);
  const log: string[] = [];
  const execute = db.select.bind(db);
  const spy = spyOn(db, 'select').mockImplementation(((...a: any[]) => { if (a[0]?.gpus) log.push('gpus'); return (execute as any)(...a); }) as any);
  try { expect(((await (await post(host, `/h/${HOST}/commands/poll?max=8`)).json()) as any[]).length).toBe(1); } finally { spy.mockRestore(); }
  expect(log).toEqual([]);
});
