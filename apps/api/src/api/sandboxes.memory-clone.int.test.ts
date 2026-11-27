// POST /:id/fork {"memory": true}: new sandboxes from the memory image a STOPPED
// sandbox's stop saved, on its host (sandbox.clone with memory: true). Refused while the flag is
// off, for a running sandbox, for a stop that saved only the disk, and for a count
// out of range; admitted forks are rows in `resuming` with one memory_clone each,
// and the source stays stopped.

import { afterAll, beforeAll, beforeEach, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { K, setConfig } from '../config';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let templateId = '';
let seq = 0;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
const fork = (id: string, body: unknown) => app.request(`/v1/sandboxes/${id}/fork`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

/** A sandbox in `state`; `memorySaved` writes the last stop's record as pause.go's completion does. */
async function box(state: 'running' | 'stopped', memorySaved: boolean | null) {
  const id = await makeSandbox(pg!, { orgId, templateId, hostId }, { state });
  const n = seq++;
  const lastStop = memorySaved === null ? null : { memory_saved: memorySaved, at: new Date(Date.now() - 60_000).toISOString() };
  await pg!`UPDATE sandboxes SET vsock_cid = ${730_000 + n}, internal_ip = ${`10.46.${Math.floor(n / 200)}.${10 + (n % 200)}`},
      cpu = 1, ram_mb = 512, disk_gb = 2, region = 'test-dc',
      started_at = now() - interval '1 hour', stopped_at = now() - interval '1 minute',
      metadata = ${pg!.json(lastStop ? { last_stop: lastStop } : {})}
    WHERE id = ${id}`;
  return id;
}

const clones = async (sourceId: string) =>
  await pg!`SELECT hc.sandbox_id, hc.payload FROM host_commands hc
    WHERE hc.op = 'sandbox.clone' AND (hc.payload->>'memory')::boolean IS TRUE AND hc.payload->>'sourceSandboxId' = ${sourceId}` as any[];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  orgId = await makeOrg(pg);
  templateId = await makeTemplate(pg, { state: 'ready' });
  await pg`UPDATE templates SET org_id = ${orgId} WHERE id = ${templateId}`;
  hostId = await makeHost(pg, { state: 'ready' });
  // A host /fork can place on: the same shape the start tests use (sandboxes.start-restore-signal.int.test.ts).
  await pg`UPDATE hosts SET
    state = 'ready', cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
    cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
    family = ${`memclone-${process.pid}`}, region = 'test-dc', secret_policy_v = 0, proxy_reachable = true,
    public_ip = '127.0.0.1', last_heartbeat = now(),
    metadata = jsonb_build_object('cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true,
      'diskUsage', jsonb_build_object('fsTotalBytes', 10000000000000, 'fsAvailBytes', 9000000000000))
    WHERE id = ${hostId}`;
});

afterAll(async () => {
  if (!pg) return;
  await setConfig(K.MEMORY_CLONE, false, 'memory-clone.int').catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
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
  await pg`UPDATE hosts SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0 WHERE id = ${hostId}`;
});

describe('memory fork of a stopped sandbox', () => {
  dbTest('refused while flags.memory_clone is off', async () => {
    await setConfig(K.MEMORY_CLONE, false, 'memory-clone.int');
    const id = await box('stopped', true);
    const res = await fork(id, { memory: true });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'memory_clone_not_enabled' });
    expect(await clones(id)).toHaveLength(0);
  });

  dbTest('refused for a running sandbox, a disk-only stop and a bad count', async () => {
    await setConfig(K.MEMORY_CLONE, true, 'memory-clone.int');
    const running = await box('running', null);
    let res = await fork(running, { memory: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'sandbox_not_stopped' });
    const diskOnly = await box('stopped', false);
    res = await fork(diskOnly, { memory: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'memory_not_saved' });
    const ok = await box('stopped', true);
    res = await fork(ok, { memory: true, count: 9 });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'invalid_count' });
    expect(await clones(ok)).toHaveLength(0);
  });

  dbTest('admits count forks, each a resuming row with one memory_clone of the source, and leaves the source stopped', async () => {
    await setConfig(K.MEMORY_CLONE, true, 'memory-clone.int');
    const id = await box('stopped', true);
    const res = await fork(id, { memory: true, count: 2 });
    expect(res.status).toBe(201);
    const body: any = await res.json();
    expect(body).toMatchObject({ forked_from: id, memory: true, requested: 2 });
    expect(body.forks).toHaveLength(2);
    const cmds = await clones(id);
    expect(cmds.map((c: any) => c.sandbox_id).sort()).toEqual(body.forks.map((f: any) => f.id).sort());
    for (const c of cmds) expect(c.payload).toMatchObject({ sourceSandboxId: id, memory: true, cpu: 1, ramMb: 512 });
    const rows = await pg!`SELECT state, forked_from_id FROM sandboxes WHERE id = ANY(${body.forks.map((f: any) => f.id)})` as any[];
    expect(rows.every((r: any) => r.state === 'resuming' && r.forked_from_id === id)).toBe(true);
    const [src] = await pg!`SELECT state FROM sandboxes WHERE id = ${id}` as any[];
    expect(src.state).toBe('stopped');
  });

  dbTest('the source cannot start, archive or delete while a memory fork still pins its stop image', async () => {
    await setConfig(K.MEMORY_CLONE, true, 'memory-clone.int');
    const id = await box('stopped', true);
    const res = await fork(id, { memory: true, count: 1 });
    expect(res.status).toBe(201);
    const [child] = ((await res.json()) as any).forks.map((f: any) => f.id);
    const call = (method: string, path: string) => app.request(`/v1/sandboxes/${id}${path}`, {
      method, headers: { 'content-type': 'application/json' }, body: method === 'DELETE' ? undefined : '{}',
    });
    for (const [method, path] of [['POST', '/start'], ['POST', '/archive'], ['DELETE', '']] as const) {
      const r = await call(method, path);
      expect(r.status, `${method} ${path || '/'}`).toBe(409);
      expect(await r.json()).toMatchObject({ code: 'memory_fork_in_progress' });
      expect(r.headers.get('retry-after')).toBe('2');
    }
    const [src] = await pg!`SELECT state, deleted_at FROM sandboxes WHERE id = ${id}` as any[];
    expect(src).toMatchObject({ state: 'stopped', deleted_at: null });
    // The fork pinned the image and runs: the source is its own again.
    await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${child}`;
    const archived = await call('POST', '/archive');
    expect(archived.status).toBe(200);
    expect(await archived.json()).toMatchObject({ state: 'archiving' });
  });

  dbTest('a fork without memory still takes the disk path', async () => {
    await setConfig(K.MEMORY_CLONE, true, 'memory-clone.int');
    const id = await box('stopped', true);
    const res = await fork(id, {});
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'sandbox_not_running' });
    expect(await clones(id)).toHaveLength(0);
  });
});
