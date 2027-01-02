// The org's GPU limit (maxTotalGpus) at the routes, against real Postgres: whatever
// makes a sandbox hold GPUs counts them once, two requests for the last one admit
// one, a refusal changes nothing, and a sandbox without GPUs never meets it. The
// hosts are a pool of their own with GPUs to spare, so only the limit refuses.
import { afterAll, beforeAll, beforeEach, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ZodError } from 'zod';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeTemplate } from '../test/factories';
import { invalidateSbx, sandboxesRoute } from './sandboxes';
import { K, __setConfigValueForTest } from '../config';
import { hostsRoute, oneTripCompletionCounts } from './hosts';
import { orgGpusHeld, orgGpuViolation, resetRegionSupplyCache } from '../orgPool';
import { db } from '../db/client';
import { reapExpiredHostCommands, releasePreviousAgentClaims } from '../hostCommandReaper';
import * as billing from '../billingFinalize';
import * as scheduler from '../scheduler';
import * as rootVolume from '../vol/rootVolume';
import { reconcileLostHostSandboxes, restoreLostStopSnap, revertStaleStartWithoutCommand } from '../reconciler';
import { flushAudit } from '../audit';
import { __resetBucketsForTest } from '../rateLimit';

const POOL = `gpulimit${process.pid}`;
let pg: ReturnType<typeof postgres>;
let ORG = '', TPL = '', HOST = '', OTHER = '';

const app = new Hono<{ Variables: { auth: any; clientRequest: boolean } }>();
let role = 'org';
app.use('*', async (c, next) => { c.set('auth', { role, orgId: ORG, apiKeyId: null, userId: 'u_gpu' }); c.set('clientRequest', true); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => e instanceof ZodError ? c.json({ issues: e.issues }, 400) : c.json({ error: String(e) }, 500));
const post = async (path: string, body: unknown = {}, headers: Record<string, string> = {}) => {
  const r = await app.request(`/v1/sandboxes${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() as any };
};
const create = (extra: Record<string, unknown> = {}, headers?: Record<string, string>) =>
  post('', { template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, gpus: 1, pool: POOL, pool_fallback: 'none', ...extra }, headers);
const limit = (n?: number) => __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { pools: [POOL], ...(n ? { maxTotalGpus: n } : {}) } });
const booked = async () => Number((await pg`SELECT gpu_allocated FROM hosts WHERE id = ${HOST}`)[0].gpu_allocated);
const stateOf = async (id: string) => (await pg`SELECT state FROM sandboxes WHERE id = ${id}`)[0].state as string;
const commands = async (id: string) => Number((await pg`SELECT count(*) AS n FROM host_commands WHERE sandbox_id = ${id}`)[0].n);
const full = (used: number, cap: number, adding = 1) => ({ status: 429, body: { code: 'pool_exceeded', resource: 'gpus', used, adding, cap } });
/** Put a sandbox in a state, its GPUs given back when that state holds none. */
async function put(id: string, state: string, set: Record<string, unknown> = {}) {
  await pg`UPDATE sandboxes SET ${pg({ state, stopped_at: new Date(), started_at: new Date(), ...set })} WHERE id = ${id}`;
  await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
  await pg`UPDATE hosts SET gpu_allocated = (SELECT COALESCE(sum(gpus), 0) FROM sandboxes WHERE host_id = ${HOST} AND state NOT IN ('stopped', 'archived', 'failed-start')) WHERE id = ${HOST}`;
  invalidateSbx(id);
}
const made = async (n: number, state?: string, set?: Record<string, unknown>) => {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const r = await create();
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    if (state) await put(r.body.id, state, set);
    ids.push(r.body.id);
  }
  return ids;
};
async function onRootVolume(id: string) {
  await pg`INSERT INTO volumes (id, org_id, name, region, size_gb, state) VALUES (${`vol_${id}`}, ${ORG}, ${`root-${id}`}, 'fr-par', 2, 'available')`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, mount_path, state, exclusive) VALUES (${`mnt_${id}`}, ${`vol_${id}`}, ${ORG}, ${id}, '/', 'pending', true)`;
}
/** One admitted, the rest refused for the limit. */
const oneOf = (rs: Array<{ status: number; body: any }>) => {
  expect(rs.map((r) => r.status).sort()).toEqual([rs.some((r) => r.status === 201) ? 201 : 200, ...rs.slice(1).map(() => 429)]);
  for (const r of rs.filter((x) => x.status === 429)) expect(r.body).toMatchObject({ code: 'pool_exceeded', resource: 'gpus' });
};

async function clear() {
  await pg`DELETE FROM host_commands WHERE host_id IN (${HOST}, ${OTHER})`;
  await pg`DELETE FROM volume_mounts WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volumes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
}
beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  await pg`UPDATE bauth_organization SET metadata = ${pg.json({ gpuEnabled: true })} WHERE id = ${ORG}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET org_id = ${ORG}, manifest_s3_key = ${`templates/${TPL}/manifest.json`} WHERE id = ${TPL}`;
  HOST = await makeHost(pg, { state: 'draining', region: 'fr-par' });
  OTHER = await makeHost(pg, { state: 'draining', region: 'fr-par' });
});
beforeEach(async () => {
  __resetBucketsForTest();
  role = 'org';
  if (!DB_READY) return;
  limit();
  __setConfigValueForTest(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, false);
  await clear();
  const gpus = Array.from({ length: 8 }, (_, i) => ({ bdf: `0000:0${i}:00.0`, model: '10de:2330', state: 'free' }));
  await pg`UPDATE hosts SET state = 'ready', pool = ${POOL}, cpu_total = 40, ram_total_mb = 65536, disk_total_gb = 500, gpu_total = 8,
             cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0, proxy_reachable = true, last_heartbeat = now(),
             metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true', gpus })} WHERE id = ${HOST}`;
});
afterAll(async () => {
  if (!pg) return;
  __setConfigValueForTest(K.COMPLETE_PIPELINED, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  __setConfigValueForTest(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, undefined);
  await flushAudit();
  await clear();
  for (const t of ['billing_usage_segments', 'billing_events']) await pg`DELETE FROM ${pg(t)} WHERE org_id = ${ORG}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id IN (${HOST}, ${OTHER})`;
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

dbTest('create: two GPUs by default, a third is a 429 that books nothing; an override raises it', async () => {
  await made(2);
  const third = await create();
  expect(third).toMatchObject(full(2, 2));
  expect(third.body.error).toContain('2/2 GPU(s) in use');
  expect(await booked()).toBe(2);
  expect((await pg`SELECT 1 FROM sandboxes WHERE org_id = ${ORG}`).length).toBe(2);
  // No role is exempt, and a sandbox without GPUs is not asked.
  role = 'admin';
  expect(await create()).toMatchObject(full(2, 2));
  role = 'org';
  expect((await create({ gpus: 0 })).status).toBe(201);
  limit(3);
  expect((await create()).status).toBe(201);
  expect(await create()).toMatchObject(full(3, 3));
});

dbTest('create: several GPUs at once count as many', async () => {
  limit(3);
  expect((await create({ gpus: 2 })).status).toBe(201);
  expect(await create({ gpus: 2 })).toMatchObject(full(2, 3, 2));
  expect((await create({ gpus: 1 })).status).toBe(201);
});

for (const [how, skipLock, as] of [['with the spawn lock', false, 'org'], ['without it', true, 'org'], ['by an admin', false, 'admin']] as const) {
  dbTest(`create, ${how}: of six at once for the last GPU, one gets it`, async () => {
    __setConfigValueForTest(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, skipLock);
    await made(1);
    role = as;
    oneOf(await Promise.all(Array.from({ length: 6 }, () => create())));
    expect(await booked()).toBe(2);
    expect((await pg`SELECT 1 FROM sandbox_spawn_admissions WHERE org_id = ${ORG}`).length).toBe(0);
  });
}

dbTest('create: the same Idempotency-Key twice at once for the last GPU is one sandbox, not a refusal', async () => {
  for (const skipLock of [false, true]) {
    await clear();
    __setConfigValueForTest(K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, skipLock);
    await made(1);
    const key = { 'idempotency-key': `gpu-${skipLock}-${Date.now()}` };
    const [a, b] = await Promise.all([create({ name: `twin-${skipLock}` }, key), create({ name: `twin-${skipLock}` }, key)]);
    expect([a!.status < 300, b!.status < 300], JSON.stringify([a, b])).toEqual([true, true]);
    expect(a!.body.id).toBe(b!.body.id);
  }
});

dbTest('start, resume and resize: at the limit refused, the sandbox left as it was', async () => {
  const [stopped, failed, archived] = await made(1, 'stopped')
    .then(async ([a]) => [a!, (await made(1, 'failed-start'))[0]!, (await made(1, 'archived'))[0]!]);
  await made(2);
  for (const [id, op, state, body] of [
    [stopped, 'start', 'stopped'], [stopped, 'resume', 'stopped'], [stopped, 'resize', 'stopped', { cpu: 2 }],
    [failed, 'start', 'failed-start'], [failed, 'resize', 'failed-start', { cpu: 2 }],
    [archived, 'start', 'archived'], [archived, 'resume', 'archived'],
  ] as const) {
    const r = await post(`/${id}/${op}`, body);
    expect([op, state, r.status, r.body.resource]).toEqual([op, state, 429, 'gpus']);
    expect([await stateOf(id), await commands(id)]).toEqual([state, 0]);
  }
  expect(await booked()).toBe(2);
});

dbTest('start and resize: a sandbox does not count its own GPU twice, and two at once for the last one start one', async () => {
  const [a, b, c] = await made(1, 'stopped').then(async ([x]) => [x!, (await made(1, 'stopped'))[0]!, (await made(1, 'stopped'))[0]!]);
  await made(1);
  oneOf(await Promise.all([post(`/${a}/start`), post(`/${b}/start`), post(`/${c}/resume`)]));
  expect((await Promise.all([a, b, c].map(stateOf))).sort()).toEqual(['starting', 'stopped', 'stopped']);
  expect(await booked()).toBe(2);
  // Its own GPU is the second of two: it stops and starts within the limit.
  const on = (await Promise.all([a, b, c].map(async (id) => [id, await stateOf(id)]))).find(([, s]) => s === 'starting')![0]!;
  await put(on, 'stopped');
  expect((await post(`/${on}/resize`, { cpu: 2 })).status).toBe(200);
});

dbTest('restore-from-backup: refused at the limit, and two at once for the last GPU restore one', async () => {
  const backup = { backup_s3_key: 'b/k', backup_state: 'completed' };
  const [a] = await made(1, 'stopped', backup), [b] = await made(1, 'failed-start', backup);
  const [x, y] = await made(2);
  expect(await post(`/${a}/restore-from-backup`)).toMatchObject(full(2, 2));
  expect([await stateOf(a!), await commands(a!), await booked()]).toEqual(['stopped', 0, 2]);
  await put(y!, 'stopped');
  oneOf(await Promise.all([post(`/${a}/restore-from-backup`), post(`/${b}/restore-from-backup`)]));
  expect(await booked()).toBe(2);
  // One that still counts is not counted twice.
  await put(a!, 'stopped'); await put(b!, 'stopped'); await put(y!, 'running'); await pg`UPDATE sandboxes SET ${pg(backup)} WHERE id = ${x!}`;
  expect((await post(`/${x}/restore-from-backup`)).status).toBe(200);
});

dbTest('restart: allowed at the limit, refused before the stop once the limit is lower', async () => {
  limit(3);
  const [id, other] = await made(3, 'running');
  await onRootVolume(id!);
  await onRootVolume(other!);
  expect((await post(`/${id}/restart`)).status).toBe(202);
  limit(2);
  expect(await post(`/${other}/restart`)).toMatchObject(full(2, 2));
  expect([await stateOf(other!), await commands(other!)]).toEqual(['running', 0]);
});

dbTest('clone and fork of a root volume: refused at the limit before the volume is copied', async () => {
  const [id] = await made(2, 'stopped');
  await made(2);
  await onRootVolume(id!);
  for (const op of ['clone', 'fork']) expect(await post(`/${id}/${op}`)).toMatchObject(full(2, 2));
  expect((await pg`SELECT 1 FROM volumes WHERE org_id = ${ORG}`).length).toBe(1);
});

/** The host's answer to a sandbox's boot command, as its agent sends it. */
async function answer(sandboxId: string, commandId: string, up: boolean, error = 'boom') {
  await pg`UPDATE host_commands SET status = 'in_progress', picked_at = now(), acked_at = now() WHERE id = ${commandId} AND finished_at IS NULL`;
  const agent = new Hono<{ Variables: { auth: any } }>();
  agent.use('*', async (c, next) => { c.set('auth', { role: 'host', hostId: HOST, orgId: 'org_admin', scopes: ['host:*'] }); await next(); });
  agent.route('/', hostsRoute);
  const r = await agent.request(`/${HOST}/commands/complete`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(up
      ? { commandId, status: 'done', result: { ok: true }, sandboxStateUpdate: { sandboxId, state: 'running', internalIp: '10.9.0.9' } }
      : { commandId, status: 'failed', errorMessage: error, sandboxStateUpdate: { sandboxId, state: 'failed-start', errorMessage: error } }) });
  expect(r.status, await r.clone().text()).toBe(200);
  invalidateSbx(sandboxId);
}
const boot = async (id: string) => (await pg`SELECT id FROM host_commands WHERE sandbox_id = ${id} AND finished_at IS NULL`)[0]!.id as string;

for (const [how, pipelined] of [['ordinary', false], ['one-trip', true]] as const) {
  dbTest(`a start written off before its host answered keeps its GPU, and the late report stays within the limit (${how})`, async () => {
    __setConfigValueForTest(K.COMPLETE_PIPELINED, pipelined);
    const [late, other] = await made(1, 'stopped').then(async ([a]) => [a!, (await made(1, 'stopped'))[0]!]);
    await made(1, 'running');
    expect((await post(`/${late}/start`)).status).toBe(200);
    // What the reconciler and a death report write while the command is still out.
    await pg`UPDATE sandboxes SET state = 'failed-start', stopped_at = now() WHERE id = ${late}`;
    invalidateSbx(late);
    expect(await create()).toMatchObject(full(2, 2));
    expect(await post(`/${other}/start`)).toMatchObject(full(2, 2));
    const trips = oneTripCompletionCounts.committed;
    await answer(late, await boot(late), true);
    expect(oneTripCompletionCounts.committed - trips).toBe(pipelined ? 1 : 0);
    expect([await stateOf(late), await orgGpusHeld(db, ORG)]).toEqual(['running', 2]);
  });
}

dbTest('a boot written off frees its GPU once its host says it failed, or once the sandbox has left it', async () => {
  const [a] = await made(2);
  const cmd = await boot(a!);
  await pg`UPDATE sandboxes SET state = 'failed-start', stopped_at = now() WHERE id = ${a!}`;
  expect(await create()).toMatchObject(full(2, 2));
  // A stopped row takes a late create's report too; one that left the host takes none.
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${a!}`;
  expect(await orgGpusHeld(db, ORG)).toBe(2);
  await pg`UPDATE sandboxes SET host_id = NULL WHERE id = ${a!}`;
  expect(await orgGpusHeld(db, ORG)).toBe(1);
  await pg`UPDATE sandboxes SET host_id = ${HOST}, state = 'failed-start' WHERE id = ${a!}`;
  await answer(a!, cmd, false);
  expect(await stateOf(a!)).toBe('failed-start');
  expect((await create()).status).toBe(201);
});

/** What the reconciler reads of a start claim older than its grace with no boot command yet. */
const staleRow = async (id: string) => ({ id, state: 'starting', cmd_op: 'sandbox.stop', cmd_status: 'done', claim_fresh: false,
  ...(await pg`SELECT host_id, extract(epoch from lifecycle_claimed_at)::text AS claim,
                      (SELECT c.id FROM host_commands c WHERE c.sandbox_id = s.id AND op IN ('sandbox.stop', 'sandbox.start', 'sandbox.resize_boot')
                        ORDER BY c.created_at DESC, c.id DESC LIMIT 1) AS cmd_id
                 FROM sandboxes s WHERE s.id = ${id}`)[0] as { host_id: string; claim: string; cmd_id?: string } });
const revert = async (id: string) => revertStaleStartWithoutCommand(await staleRow(id));
const held = () => orgGpusHeld(db, ORG);

dbTest('resize: held up past its claim, it finds the GPU given to another sandbox and boots nothing', async () => {
  const [id] = await made(1, 'stopped');
  await made(1);
  const real = billing.finalizeInterval;
  let other = 0;
  const slow = spyOn(billing, 'finalizeInterval').mockImplementation(async (args) => {
    slow.mockRestore();
    await revert(id!);
    other = (await create()).status;
    return real(args);
  });
  try {
    const r = await post(`/${id}/resize`, { cpu: 2 });
    expect([other, r.status, r.body.code]).toEqual([201, 409, 'operation_in_progress']);
  } finally { slow.mockRestore(); }
  expect([await stateOf(id!), await commands(id!), await held(), await booked()]).toEqual(['stopped', 0, 2, 2]);
  expect((await pg`SELECT cpu, metadata->'resize_prev' AS prev FROM sandboxes WHERE id = ${id!}`)[0]).toMatchObject({ cpu: 1, prev: null });
});

dbTest('resize: its boot goes out between the reconciler\'s read and its write, and goes on', async () => {
  const [id] = await made(1, 'stopped');
  const real = billing.finalizeInterval;
  let read: Awaited<ReturnType<typeof staleRow>>;
  const slow = spyOn(billing, 'finalizeInterval').mockImplementation(async (args) => { slow.mockRestore(); read = await staleRow(id!); return real(args); });
  try { expect((await post(`/${id}/resize`, { cpu: 2 })).status).toBe(200); } finally { slow.mockRestore(); }
  await revertStaleStartWithoutCommand(read!);
  expect([await stateOf(id!), await commands(id!), await held()]).toEqual(['starting', 1, 1]);
});

for (const [what, lands] of [['landed', true], ['did not land', false]] as const) {
  dbTest(`resize: the answer to its boot's commit is lost, and it ${what}: its room is ${lands ? 'kept' : 'given back'}`, async () => {
    const [id] = await made(1, 'stopped');
    const real = billing.finalizeInterval, transaction = db.transaction.bind(db) as any;
    // The transaction after the billing flush is the one that queues the boot.
    const flush = spyOn(billing, 'finalizeInterval').mockImplementation(async (args) => {
      flush.mockRestore();
      const flushed = await real(args);
      const publish = spyOn(db, 'transaction').mockImplementationOnce((async (run: any, ...o: any[]) => {
        publish.mockRestore();
        const lost = () => { throw new Error('write CONNECTION_CLOSED'); };
        await transaction(async (tx: any) => { const r = await run(tx); if (!lands) lost(); return r; }, ...o);
        lost();
      }) as any);
      return flushed;
    });
    try {
      const r = await post(`/${id}/resize`, { cpu: 2 });
      expect([r.status, r.body.state ?? r.body.code]).toEqual(lands ? [200, 'starting'] : [500, 'resize_failed']);
    } finally { flush.mockRestore(); }
    expect([await stateOf(id!), await commands(id!), await held(), await booked()]).toEqual(lands ? ['starting', 1, 1, 1] : ['stopped', 0, 0, 0]);
    expect((await pg`SELECT cpu FROM sandboxes WHERE id = ${id!}`)[0]!.cpu).toBe(lands ? 2 : 1);
  });
}

dbTest('start of a root volume: held up past its claim, it boots nothing either', async () => {
  const [id] = await made(1, 'stopped');
  await onRootVolume(id!);
  await made(1);
  await pg`UPDATE hosts SET vol_v = 1 WHERE id = ${HOST}`;
  let other = 0;
  const spies = [
    spyOn(rootVolume, 'repointRootMount').mockImplementation(async () => { await revert(id!); other = (await create()).status; }),
    spyOn(rootVolume, 'repointExclusiveMounts').mockImplementation(async () => 0),
  ];
  try {
    const r = await post(`/${id}/start`);
    expect([r.status, r.body.code, other]).toEqual([409, 'conflict', 201]);
  } finally { for (const s of spies) s.mockRestore(); }
  expect([await stateOf(id!), await commands(id!), await held(), await booked()]).toEqual(['stopped', 0, 2, 2]);
});

/** The restore an archived sandbox's start waits for, once queued. */
async function restoreOf(id: string) {
  for (let i = 0; i < 200; i++) {
    const [r] = await pg`SELECT id FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.unarchive'`;
    if (r) return r.id as string;
    await Bun.sleep(10);
  }
  throw new Error('no restore was queued');
}
const restored = (cmd: string) => pg`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${cmd}`;

for (const op of ['start', 'resume']) {
  dbTest(`${op} of an archived sandbox: the GPU taken once its restore left it stopped, it is refused`, async () => {
    const [id] = await made(1, 'archived', { archive_s3_key: 'archives/gpu-limit' });
    await made(1);
    const started = post(`/${id}/${op}`);
    const cmd = await restoreOf(id!);
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${id!}`; // reconcileStuckArchive
    expect((await create()).status).toBe(201);
    await restored(cmd);
    expect(await started).toMatchObject(full(2, 2));
    expect([await stateOf(id!), await held()]).toEqual(['stopped', 2]);
  });

  dbTest(`${op} of an archived sandbox: once restored it boots, counted once`, async () => {
    const [id] = await made(1, 'archived', { archive_s3_key: 'archives/gpu-limit' });
    await made(1);
    const started = post(`/${id}/${op}`);
    await restored(await restoreOf(id!));
    expect((await started).status).toBeLessThan(300);
    expect([await stateOf(id!), await held()]).toEqual(['starting', 2]);
    expect((await pg`SELECT 1 FROM host_commands WHERE sandbox_id = ${id!} AND op = 'sandbox.start'`).length).toBe(1);
  });
}

const lose = () => pg`UPDATE hosts SET state = 'lost', last_heartbeat = now() - interval '20 minutes' WHERE id = ${HOST}`;
for (const state of ['failed-start', 'stopped', 'provisioning', 'starting']) {
  dbTest(`a lost host's unanswered boot ends with a ${state} sandbox's stay there: its GPU is free and a late report changes nothing`, async () => {
    const [id] = await made(1);
    const cmd = await boot(id!);
    await pg`UPDATE host_commands SET created_at = now() - interval '2 days', op = ${state === 'provisioning' ? 'sandbox.create' : 'sandbox.start'} WHERE id = ${cmd}`;
    await pg`UPDATE sandboxes SET state = ${state}, started_at = now() - interval '3 days', stopped_at = now() WHERE id = ${id!}`;
    expect(await held()).toBe(1);
    await reconcileLostHostSandboxes(id!); // the host still answers
    expect(await held()).toBe(1);
    await lose();
    await reconcileLostHostSandboxes(id!);
    expect((await pg`SELECT status, finished_at IS NOT NULL AS ended FROM host_commands WHERE id = ${cmd}`)[0]).toMatchObject({ status: 'failed', ended: true });
    if (state === 'provisioning') await pg`UPDATE sandboxes SET state = 'failed-start' WHERE id = ${id!}`; // reconcileProvisioningRows
    expect(await held()).toBe(0);
    const after = await stateOf(id!);
    await answer(id!, cmd, true);
    expect([await stateOf(id!), await held()]).toEqual([after, 0]);
  });
}

/** A sandbox starting on a host that is lost, with a backup made at `at`. */
async function startingOnLostHost(at: Date | null) {
  const [id] = await made(1);
  const cmd = await boot(id!);
  await pg`UPDATE sandboxes SET state = 'starting', backup_s3_key = 'backups/gpu-limit', backup_interval_min = 60, last_backup_at = ${at} WHERE id = ${id!}`;
  return [id!, cmd] as const;
}
const ended = async (cmd: string) => (await pg`SELECT finished_at IS NOT NULL AS ended FROM host_commands WHERE id = ${cmd}`)[0]!.ended as boolean;

dbTest('a lost host, the backup too old: the boot ends with the sandbox', async () => {
  const [id, cmd] = await startingOnLostHost(null);
  await lose();
  await reconcileLostHostSandboxes(id);
  expect([await stateOf(id), await ended(cmd), await held()]).toEqual(['failed-start', true, 0]);
  await answer(id, cmd, true);
  expect([await stateOf(id), await held()]).toEqual(['failed-start', 0]);
});

dbTest('a lost host, restored on another: the old boot ends in that move, and only if the move happens', async () => {
  const [id, cmd] = await startingOnLostHost(new Date());
  const [gone, goneCmd] = await startingOnLostHost(new Date());
  await lose();
  const placed = { hostId: OTHER, vsockCid: 4242 } as any;
  const schedule = spyOn(scheduler, 'schedule').mockImplementation(async () => placed);
  try {
    await reconcileLostHostSandboxes(id);
    schedule.mockImplementation(async () => { await pg`UPDATE sandboxes SET state = 'stopping' WHERE id = ${gone}`; return placed; });
    await reconcileLostHostSandboxes(gone);
  } finally { schedule.mockRestore(); }
  expect([await stateOf(id), await ended(cmd), await stateOf(gone), await ended(goneCmd), await held()]).toEqual(['restoring', true, 'stopping', false, 2]);
  await answer(id, cmd, true);
  expect((await pg`SELECT state, host_id FROM sandboxes WHERE id = ${id}`)[0]).toMatchObject({ state: 'restoring', host_id: OTHER });
});

/** The host reports the VMs it has up; what it is told to kill. */
async function beat(owned: string[], agentSays: object = { staleReapV: 1 }): Promise<string[]> {
  const agent = new Hono<{ Variables: { auth: any } }>();
  agent.use('*', async (c, next) => { c.set('auth', { role: 'host', hostId: HOST, orgId: 'org_admin', scopes: ['host:*'] }); await next(); });
  agent.route('/', hostsRoute);
  const [was] = await pg`SELECT metadata, pool, state FROM hosts WHERE id = ${HOST}`;
  const r = await agent.request(`/${HOST}/heartbeat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ownedSandboxes: owned, ...agentSays }) });
  expect(r.status, await r.clone().text()).toBe(200);
  await pg`UPDATE hosts SET metadata = ${pg.json(was!.metadata)}, pool = ${was!.pool}, state = ${was!.state}, proxy_reachable = true WHERE id = ${HOST}`; // a bare beat reports no GPUs
  return ((await r.json()) as any).stale;
}

/** How the control plane ends a boot its host never answered. */
const givesUp: Record<string, (id: string, cmd: string) => Promise<unknown>> = {
  'its host is lost': async (id) => { await lose(); await reconcileLostHostSandboxes(id); await pg`UPDATE hosts SET state = 'ready', last_heartbeat = now() WHERE id = ${HOST}`; },
  'its visibility timeout': async (_, cmd) => { await pg`UPDATE host_commands SET picked_at = now() - interval '1 day', max_attempts = 1 WHERE id = ${cmd}`; await reapExpiredHostCommands(); },
  'its agent restarts': async (_, cmd) => { await pg`UPDATE host_commands SET picked_at = now() - interval '1 minute', max_attempts = 1 WHERE id = ${cmd}`; await releasePreviousAgentClaims(HOST); },
  // Past the commands' retention: nothing is left to tell by.
  'its host is lost, over a week ago': async (id, cmd) => { await givesUp['its host is lost']!(id, cmd); await pg`DELETE FROM host_commands WHERE id = ${cmd}`; },
};
for (const [how, giveUp] of Object.entries(givesUp)) {
  dbTest(`the VM of a boot given up on is killed when its host reports it, and a later start's is not: ${how}`, async () => {
    const [id] = await made(1);
    const cmd = await boot(id!);
    await pg`UPDATE host_commands SET status = 'in_progress', picked_at = now(), acked_at = now() WHERE id = ${cmd}`;
    await pg`UPDATE sandboxes SET state = 'stopped', stopped_at = now() WHERE id = ${id!}`;
    expect(await beat([id!])).toEqual([]); // the boot is still running
    await giveUp(id!, cmd);
    expect(await held()).toBe(0);
    await answer(id!, cmd, true);
    expect([await stateOf(id!), await beat([id!])]).toEqual(['stopped', [id!]]);
    invalidateSbx(id!);
    expect((await post(`/${id}/start`)).status).toBeLessThan(300);
    expect(await beat([id!])).toEqual([]);
    await answer(id!, await boot(id!), true);
    expect([await stateOf(id!), await beat([id!])]).toEqual(['running', []]);
  });
}

dbTest('a stopped sandbox with GPUs is left to a boot or teardown its host has yet to finish; one without GPUs may be hot-paused', async () => {
  const [id] = await made(1);
  await pg`DELETE FROM host_commands WHERE sandbox_id = ${id!}`;
  const cpu = (await create({ gpus: 0 })).body.id as string;
  await pg`DELETE FROM host_commands WHERE sandbox_id = ${cpu}`;
  for (const state of ['stopped', 'archiving', 'archived']) {
    await pg`UPDATE sandboxes SET state = ${state} WHERE id IN (${id!}, ${cpu})`;
    expect(await beat([id!, cpu]), state).toEqual([id!]);
  }
  for (const op of ['sandbox.stop', 'sandbox.archive', 'sandbox.start']) for (const status of ['pending', 'in_progress']) {
    const cmd = await makeHostCommand(pg, { hostId: HOST, sandboxId: id! }, { op, status });
    expect(await beat([id!, cpu]), `${op} ${status}`).toEqual([]);
    await pg`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${cmd}`;
    expect(await beat([id!, cpu]), op).toEqual([id!]);
  }
});

// An agent that goes by the id alone could kill the VM of a later start, and kills a guest without syncing its disk.
dbTest('only an agent that says it reaps the VM it reported is told of a stopped sandbox with GPUs', async () => {
  const [down, gone] = await made(2);
  await pg`DELETE FROM host_commands WHERE sandbox_id IN (${down!}, ${gone!})`;
  await pg`UPDATE sandboxes SET state = 'failed-start' WHERE id = ${gone!}`;
  for (const state of ['stopped', 'archiving', 'archived']) {
    await pg`UPDATE sandboxes SET state = ${state} WHERE id = ${down!}`;
    for (const older of [{}, { staleReapV: 0 }]) expect(await beat([down!, gone!], older), state).toEqual([gone!]);
    expect(await beat([down!, gone!], { staleReapV: 1 }), state).toEqual([down!, gone!]);
  }
});

dbTest('a sandbox with GPUs never hot-pauses, where one without does', async () => {
  __setConfigValueForTest(K.HOT_PAUSE, true);
  __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { pools: [POOL], hotPause: 30, hotPauseStop: true } });
  try {
    for (const op of ['stop', 'pause']) for (const gpus of [1, 0]) {
      const id = (await create({ gpus })).body.id as string;
      await answer(id, await boot(id), true);
      expect((await post(`/${id}/${op}`)).status, op).toBeLessThan(300);
      const [stop] = await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.stop'`;
      expect(stop!.payload.hotPauseSec, `${op}, ${gpus} GPUs`).toBe(gpus ? undefined : 30);
    }
  } finally { __setConfigValueForTest(K.HOT_PAUSE, undefined); }
});

/** Run the lost-host pass for a sandbox, and `meanwhile` once it has read the row and waits for the boot's command. */
async function whileThePassWaits(id: string, cmd: string, meanwhile: () => Promise<unknown>) {
  let pass: Promise<unknown> = Promise.resolve();
  await pg.begin(async (tx) => {
    await tx`SELECT 1 FROM host_commands WHERE id = ${cmd} FOR UPDATE`; // the host's report, being written
    const [me] = await tx`SELECT pg_backend_pid() AS pid`;
    pass = reconcileLostHostSandboxes(id);
    for (let i = 0; !(await pg`SELECT 1 FROM pg_stat_activity WHERE ${me!.pid} = ANY(pg_blocking_pids(pid))`).length; i++) {
      if (i > 200) throw new Error('the pass never waited for the command');
      await Bun.sleep(10);
    }
    await meanwhile();
  });
  await pass;
}

for (const [backup, at] of [['too old', new Date(0)], ['fresh', new Date()], ['missing', null]] as const) {
  dbTest(`a sandbox that left its lost host, or was started again, while the pass waited is not touched: backup ${backup}`, async () => {
    for (const moved of [true, false]) {
      const [id, cmd] = await startingOnLostHost(at);
      if (backup === 'missing') await pg`UPDATE sandboxes SET backup_s3_key = NULL WHERE id = ${id}`;
      await lose();
      const schedule = spyOn(scheduler, 'schedule').mockImplementation(async () => ({ hostId: OTHER, vsockCid: 4242 }) as any);
      try {
        await whileThePassWaits(id, cmd, () => moved
          ? pg`UPDATE sandboxes SET host_id = ${OTHER}, state = 'running' WHERE id = ${id}`
          : pg`UPDATE sandboxes SET lifecycle_claimed_at = now() WHERE id = ${id}`);
      } finally { schedule.mockRestore(); }
      expect((await pg`SELECT state, host_id FROM sandboxes WHERE id = ${id}`)[0]).toMatchObject(moved ? { state: 'running', host_id: OTHER } : { state: 'starting', host_id: HOST });
      expect(await ended(cmd)).toBe(false);
      await pg`UPDATE hosts SET state = 'ready', last_heartbeat = now() WHERE id = ${HOST}`;
    }
  });
}

for (const state of ['provisioning', 'starting', 'running']) {
  dbTest(`a lost host that is back before a ${state} sandbox's boot could be ended keeps it`, async () => {
    const [id] = await made(1);
    const cmd = await boot(id!);
    await pg`UPDATE sandboxes SET state = ${state}, started_at = now() - interval '3 days' WHERE id = ${id!}`;
    await lose();
    await whileThePassWaits(id!, cmd, () => pg`UPDATE hosts SET state = 'ready', last_heartbeat = now() WHERE id = ${HOST}`);
    expect([await stateOf(id!), await ended(cmd), await held()]).toEqual([state, false, 1]);
    await answer(id!, cmd, true);
    expect(await stateOf(id!)).toBe('running');
  });
}

dbTest('a recovery held up while the sandbox is started again and fails the same way restores nothing; the next one restores the new backup', async () => {
  const error = 'read stop-meta: open /x/stop-meta.json: no such file or directory';
  const [id] = await made(1, 'failed-start', { stopped_at: new Date(Date.now() - 300_000), error_message: error, backup_s3_key: 'b/old', backup_interval_min: 60, last_backup_at: new Date() });
  const downAt = async () => (await pg`SELECT stopped_at::text AS at, error_message FROM sandboxes WHERE id = ${id!}`)[0];
  const before = await downAt();
  const real = scheduler.schedule;
  const slow = spyOn(scheduler, 'schedule').mockImplementation(async (req) => {
    slow.mockRestore();
    expect((await post(`/${id}/start`)).status).toBeLessThan(300);
    await answer(id!, await boot(id!), false, error);
    await pg`UPDATE sandboxes SET backup_s3_key = 'b/new' WHERE id = ${id!}`;
    return real(req);
  });
  const restores = async () => (await pg`SELECT payload->>'s3Key' AS key FROM host_commands WHERE sandbox_id = ${id!} AND op = 'sandbox.restore_from_backup'`).map((c) => c.key);
  try { await restoreLostStopSnap(); } finally { slow.mockRestore(); }
  expect([await stateOf(id!), await downAt(), await restores(), await booked()]).toEqual(['failed-start', before, [], 0]);
  await restoreLostStopSnap();
  expect([await stateOf(id!), await restores(), await booked()]).toEqual(['restoring', ['b/new'], 1]);
});

dbTest('the count under the lock asks for no second connection', async () => {
  resetRegionSupplyCache();
  const second = spyOn(db, 'execute');
  try {
    expect(await db.transaction((tx) => orgGpuViolation(tx, ORG, 3))).toMatchObject({ used: 0, cap: 2, share_ceiling: null });
    expect(second).not.toHaveBeenCalled();
  } finally { second.mockRestore(); }
});

dbTest('a sandbox without GPUs sends no count', async () => {
  expect(await orgGpuViolation({ execute: () => { throw new Error('asked'); } }, ORG, 0)).toBeNull();
});
