// Whether a stop saved memory, said at stop time.
//
// The host downgrades a stop to disk-only on its own (a resumed sandbox whose
// prefault was not confirmed, a wedged guest, a filesystem that would not freeze,
// a low data-disk reserve, ...) and the stop still answered plain `stopped`: the
// owner learned only on the next /start, from restore="disk_only". The host now
// reports `memorySaved` in the sandbox.stop result; the control plane keeps it in
// metadata.last_stop (in the write that makes the row stopped), drops it when the
// box runs again, and GET, list, the waited /stop and the sandbox.state_updated
// webhook carry it as memory_saved. An older agent that says nothing reads as
// null, never as false.

import { afterAll, beforeAll, beforeEach, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { hostsRoute } from './hosts';
import { sandboxesRoute } from './sandboxes';
import { memorySavedFromRow, stopFieldsFromRecord, stopMemorySavedFromResult } from '../startRestore';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let templateId = '';
let hostAuth: any;
let seq = 0;

const hostApp = new Hono<{ Variables: { auth: any } }>();
hostApp.use('*', async (c, next) => { c.set('auth', hostAuth); await next(); });
hostApp.route('/', hostsRoute);

const userApp = new Hono<{ Variables: { auth: any } }>();
userApp.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
userApp.route('/v1/sandboxes', sandboxesRoute);

const complete = (body: any) => {
  hostAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId, scopes: ['host:*'] };
  return hostApp.request(`/${hostId}/commands/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
};

/** The host completes a sandbox.stop as `stopped`, with `result` (omitted = an older agent). */
const stopped = (sandboxId: string, commandId: string, result?: unknown) => complete({
  commandId, status: 'done', ...(result === undefined ? {} : { result }),
  sandboxStateUpdate: { sandboxId, state: 'stopped', snapCaptureToken: commandId },
});

const lastStop = async (id: string) =>
  ((await pg!`SELECT metadata FROM sandboxes WHERE id = ${id}`)[0] as any)?.metadata?.last_stop;

const getSbx = async (id: string) => {
  const res = await userApp.request(`/v1/sandboxes/${id}`);
  expect(res.status).toBe(200);
  return await res.json() as any;
};

const listed = async (id: string) => {
  const res = await userApp.request('/v1/sandboxes?limit=200');
  expect(res.status).toBe(200);
  return ((await res.json()) as any[]).find((s) => s.id === id);
};

async function runningBox() {
  const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'running' });
  const n = seq++;
  await pg!`UPDATE sandboxes SET vsock_cid = ${710_000 + n}, internal_ip = ${`10.44.${Math.floor(n / 200)}.${10 + (n % 200)}`},
      cpu = 1, ram_mb = 512, disk_gb = 2, started_at = now() - interval '1 hour'
    WHERE id = ${sandboxId}`;
  return sandboxId;
}

/** A box the host is stopping: row `stopping`, its sandbox.stop claimed by the host. */
async function stoppingBox() {
  const sandboxId = await runningBox();
  await pg!`UPDATE sandboxes SET state = 'stopping' WHERE id = ${sandboxId}`;
  const commandId = await makeHostCommand(pg!, { hostId, sandboxId }, {
    op: 'sandbox.stop', status: 'in_progress', maxAttempts: 1,
  });
  await pg!`UPDATE host_commands SET payload = ${pg!.json({ sandboxId })},
    picked_at = now(), acked_at = now() WHERE id = ${commandId}`;
  return { sandboxId, commandId };
}

/** Play the host agent: claim the pending `op` of `sandboxId`. */
async function claim(sandboxId: string, op: string) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const [cmd] = await pg!`SELECT id FROM host_commands
      WHERE sandbox_id = ${sandboxId} AND op = ${op} AND status = 'pending' LIMIT 1` as any[];
    if (cmd) {
      await pg!`UPDATE host_commands SET status = 'in_progress', picked_at = now(), acked_at = now() WHERE id = ${cmd.id}`;
      return cmd.id as string;
    }
    await Bun.sleep(25);
  }
  throw new Error(`no ${op} was enqueued`);
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  orgId = await makeOrg(pg);
  templateId = await makeTemplate(pg, { state: 'ready' });
  await pg`UPDATE templates SET org_id = ${orgId} WHERE id = ${templateId}`;
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET
    state = 'ready', cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
    cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
    family = ${`stopmem-${process.pid}`}, region = 'test-dc', secret_policy_v = 0, proxy_reachable = true,
    last_heartbeat = now(),
    metadata = jsonb_build_object('cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true,
      'diskUsage', jsonb_build_object('fsTotalBytes', 10000000000000, 'fsAvailBytes', 9000000000000))
    WHERE id = ${hostId}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM host_events WHERE host_id = ${hostId}`;
  const ids = (await pg`SELECT id FROM sandboxes WHERE org_id = ${orgId}` as any[]).map((r) => r.id);
  for (const id of ids) await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

beforeEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`UPDATE hosts SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
                            last_heartbeat = now() WHERE id = ${hostId}`;
});

describe('the host-reported stop', () => {
  dbTest('a disk-only stop is memory_saved=false on the row, GET and list', async () => {
    const { sandboxId, commandId } = await stoppingBox();
    const res = await stopped(sandboxId, commandId, { memorySaved: false });
    expect(res.status).toBe(200);
    expect(await lastStop(sandboxId)).toMatchObject({ memory_saved: false, command_id: commandId });
    const got = await getSbx(sandboxId);
    expect(got.state).toBe('stopped');
    expect(got.memory_saved).toBe(false);
    expect((await listed(sandboxId))?.memory_saved).toBe(false);
  });

  dbTest('a memory stop is memory_saved=true', async () => {
    const { sandboxId, commandId } = await stoppingBox();
    await stopped(sandboxId, commandId, { memorySaved: true });
    expect(await lastStop(sandboxId)).toMatchObject({ memory_saved: true, command_id: commandId });
    expect((await getSbx(sandboxId)).memory_saved).toBe(true);
    expect((await listed(sandboxId))?.memory_saved).toBe(true);
  });

  dbTest('an older agent that reports nothing is null, and drops an earlier stop\'s record', async () => {
    const { sandboxId, commandId } = await stoppingBox();
    await pg!`UPDATE sandboxes SET metadata = jsonb_build_object('last_stop',
      jsonb_build_object('memory_saved', false, 'command_id', 'cmd_old', 'at', now()::text), 'keep', 1)
      WHERE id = ${sandboxId}`;
    await stopped(sandboxId, commandId); // no result at all
    expect(await lastStop(sandboxId)).toBeUndefined();
    const got = await getSbx(sandboxId);
    expect(got.state).toBe('stopped');
    expect(got.memory_saved).toBeNull();
    expect(got.metadata.keep).toBe(1);
  });

  dbTest('a result without a boolean memorySaved is unknown, never disk-only', async () => {
    const { sandboxId, commandId } = await stoppingBox();
    await stopped(sandboxId, commandId, { memorySaved: 'no' });
    expect(await lastStop(sandboxId)).toBeUndefined();
    expect((await getSbx(sandboxId)).memory_saved).toBeNull();
  });

  dbTest('a stale stop that lost the causal guard records nothing', async () => {
    const { sandboxId, commandId } = await stoppingBox();
    await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${sandboxId}`;
    await stopped(sandboxId, commandId, { memorySaved: false });
    expect(await lastStop(sandboxId)).toBeUndefined();
    expect((await getSbx(sandboxId)).memory_saved).toBeNull();
  });

  dbTest('the next start clears it', async () => {
    const { sandboxId, commandId } = await stoppingBox();
    await stopped(sandboxId, commandId, { memorySaved: false });
    expect((await getSbx(sandboxId)).memory_saved).toBe(false);
    const res = await userApp.request(`/v1/sandboxes/${sandboxId}/start`, { method: 'POST' });
    expect(res.status).toBe(200);
    const startId = await claim(sandboxId, 'sandbox.start');
    await complete({
      commandId: startId, status: 'done', result: { ok: true, restore: 'disk_only', ramRestored: false },
      sandboxStateUpdate: { sandboxId, state: 'running', internalIp: '10.44.99.9' },
    });
    expect(await lastStop(sandboxId)).toBeUndefined();
    const got = await getSbx(sandboxId);
    expect(got.state).toBe('running');
    expect(got.memory_saved).toBeNull();
    expect(got.metadata.last_start).toMatchObject({ restore: 'disk_only' });
  });
});

describe('the stop\'s own answer', () => {
  dbTest('/stop?wait_for_state=stopped answers memory_saved of its own stop', async () => {
    const sandboxId = await runningBox();
    await pg!`UPDATE sandboxes SET metadata = ${pg!.json({
      payload: 'x'.repeat(16_000), memory_saved: true,
    })} WHERE id = ${sandboxId}`;
    const resP = userApp.request(`/v1/sandboxes/${sandboxId}/stop?wait_for_state=stopped&wait_timeout_ms=5000`, { method: 'POST' });
    const cmd = await claim(sandboxId, 'sandbox.stop');
    await stopped(sandboxId, cmd, { memorySaved: false });
    const res = await resP;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: sandboxId, state: 'stopped', memory_saved: false });
  });

  dbTest('/pause?wait_for_state=paused answers memory_saved, null from an older agent', async () => {
    const sandboxId = await runningBox();
    const resP = userApp.request(`/v1/sandboxes/${sandboxId}/pause?wait_for_state=paused&wait_timeout_ms=5000`, { method: 'POST' });
    const cmd = await claim(sandboxId, 'sandbox.stop');
    await stopped(sandboxId, cmd);
    const body = await (await resP).json() as any;
    expect(body).toMatchObject({ id: sandboxId, state: 'stopped' });
    expect(body.memory_saved).toBeNull();
  });

  dbTest('a stop still stopping carries no memory_saved', async () => {
    const sandboxId = await runningBox();
    const res = await userApp.request(`/v1/sandboxes/${sandboxId}/stop?wait_for_state=stopped&wait_timeout_ms=300`, { method: 'POST' });
    expect(res.status).toBe(202);
    expect('memory_saved' in (await res.json() as any)).toBe(false);
  });
});

describe('stop memory parsing (unit)', () => {
  dbTest('results, records and rows map to true, false or null', async () => {
    expect(stopMemorySavedFromResult({ memorySaved: false })).toBe(false);
    expect(stopMemorySavedFromResult({ memorySaved: true })).toBe(true);
    expect(stopMemorySavedFromResult(null)).toBeNull();
    expect(stopMemorySavedFromResult({ ok: true })).toBeNull();
    const rec = { memory_saved: false, command_id: 'cmd_a', at: new Date(2000).toISOString() };
    expect(stopFieldsFromRecord(rec, 'cmd_a')).toEqual({ memory_saved: false });
    expect(stopFieldsFromRecord(rec, 'cmd_b')).toEqual({ memory_saved: null });
    expect(memorySavedFromRow({ metadata: { last_stop: rec }, startedAt: new Date(1000) })).toBe(false);
    // The box ran after that stop (a running transition that did not drop the record).
    expect(memorySavedFromRow({ metadata: { last_stop: rec }, startedAt: new Date(3000) })).toBeNull();
    expect(memorySavedFromRow({ metadata: {}, startedAt: null })).toBeNull();
  });
});

// POST /stop {"memory":"discard"} (or ?memory=discard) asks the host for a stop
// without a memory image; an unknown value is refused before anything stops.
describe('the stop route: memory option', () => {
  const stopPayload = async (id: string) =>
    ((await pg!`SELECT payload FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.stop'`) as any[]).map((r) => r.payload);

  dbTest('an unknown value answers 400 invalid_memory and the box keeps running, with no stop queued', async () => {
    const id = await runningBox();
    const res = await userApp.request(`/v1/sandboxes/${id}/stop`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ memory: 'bogus' }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).code).toBe('invalid_memory');
    expect(((await pg!`SELECT state FROM sandboxes WHERE id = ${id}`)[0] as any).state).toBe('running');
    expect(await stopPayload(id)).toHaveLength(0);
  });

  dbTest('"discard" in the body or the query reaches the host command; a plain stop does not carry it', async () => {
    const body = await runningBox();
    const query = await runningBox();
    const plain = await runningBox();
    expect((await userApp.request(`/v1/sandboxes/${body}/stop`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ memory: 'discard' }),
    })).status).toBeLessThan(300);
    expect((await userApp.request(`/v1/sandboxes/${query}/stop?memory=discard`, { method: 'POST' })).status).toBeLessThan(300);
    expect((await userApp.request(`/v1/sandboxes/${plain}/stop`, { method: 'POST' })).status).toBeLessThan(300);
    expect(await stopPayload(body)).toEqual([expect.objectContaining({ discardMemory: true })]);
    expect(await stopPayload(query)).toEqual([expect.objectContaining({ discardMemory: true })]);
    expect((await stopPayload(plain))[0]).not.toHaveProperty('discardMemory');
  });
});
