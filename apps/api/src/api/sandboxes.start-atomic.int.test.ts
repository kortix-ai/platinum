// Final start admission publishes its token refresh and command as one fact.
import { beforeAll, afterAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { setRemoteWakeHook } from '../commandWake';
import { startVisibilityTimeoutS } from '../hostCommandPolicy';
import * as policy from '../hostCommandPolicy';
import * as admission from '../startAdmission';
import { K, setConfig, resetConfig } from '../config';
import { sandboxesRoute } from './sandboxes';

const pg = intPg();
let org = '', host = '', tpl = '';
const ids: string[] = [];
const guard = `start_atomic_${process.pid}`;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: org, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const start = (id: string) => app.request(`/v1/sandboxes/${id}/start`, { method: 'POST' });
const facts = async (id: string) => (await pg`SELECT state, deleted_at,
  extract(epoch from lifecycle_claimed_at)::text AS token,
  (SELECT count(*)::int FROM host_commands WHERE sandbox_id = s.id AND op = 'sandbox.start') AS commands
  FROM sandboxes s WHERE id = ${id}`)[0]!;
const tokenWhere = (token: string, state = 'starting') => sql`state = ${state} AND deleted_at IS NULL
  AND extract(epoch from lifecycle_claimed_at)::text = ${token}`;
async function fixture(state = 'starting') {
  const id = await makeSandbox(pg, { orgId: org, hostId: host, templateId: tpl }, { state });
  ids.push(id);
  await pg`UPDATE sandboxes SET cpu = 2, ram_mb = 1024, disk_gb = 4, vsock_cid = ${900000 + ids.length},
    lifecycle_claimed_at = now(), started_at = now() - interval '1 day', stopped_at = now() - interval '1 hour',
    region = 'test-dc', internal_ip = ${`10.42.8.${ids.length + 10}`} WHERE id = ${id}`;
  return id;
}
const prepare = (id: string) => policy.prepareHostCommand({ hostId: host, sandboxId: id, op: 'sandbox.start',
  payload: { sandboxId: id, runtime: 'microvm', orgId: org, envVars: { A: 'B' } } }, { readOnlyStart: true });
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg, { internal: true }); host = await makeHost(pg, { state: 'ready' }); tpl = await makeTemplate(pg);
  await pg`UPDATE hosts SET cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000,
    cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
    family = ${guard}, region = 'test-dc', secret_policy_v = 3, proxy_reachable = true, last_heartbeat = now(),
    metadata = ${pg.json({ cpu_used_pct: 1, mem_used_pct: 1, s3Configured: true })} WHERE id = ${host}`;
  await pg.unsafe(`CREATE FUNCTION ${guard}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.op = 'sandbox.start' AND NEW.sandbox_id IN (SELECT id FROM ${guard}) THEN
        RAISE EXCEPTION 'start atomic insert rejected';
      END IF;
      RETURN NEW;
    END $$`);
  await pg.unsafe(`CREATE TABLE ${guard} (id text PRIMARY KEY)`);
  await pg.unsafe(`CREATE TRIGGER ${guard} BEFORE INSERT ON host_commands FOR EACH ROW EXECUTE FUNCTION ${guard}()`);
});
afterAll(async () => {
  setRemoteWakeHook(null);
  if (!DB_READY) return pg.end();
  await pg.unsafe(`DROP TRIGGER IF EXISTS ${guard} ON host_commands`);
  await pg.unsafe(`DROP FUNCTION IF EXISTS ${guard}()`);
  await pg.unsafe(`DROP TABLE IF EXISTS ${guard}`);
  for (const id of ids) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg, org); await pg.end();
});

dbTest('a wake observes both committed claim and command, with normal shape, env and deadline', async () => {
  const id = await fixture(); const before = await facts(id);
  let wakes = 0; let seen: ReturnType<typeof facts> | undefined;
  setRemoteWakeHook((h) => { if (h === host) { wakes++; seen = facts(id); } });
  try {
    expect(await prepare(id).insertStartIfClaim(tokenWhere(before.token))).toBe(true);
    expect(wakes).toBe(1); expect((await seen!).commands).toBe(1);
    expect((await facts(id)).token).not.toBe(before.token);
    const [c] = await pg`SELECT payload, visibility_timeout_s, max_attempts FROM host_commands WHERE sandbox_id = ${id}`;
    expect(c!.payload).toMatchObject({ sandboxId: id, cpu: 2, ramMb: 1024, vsockCid: 900000 + ids.length, envVars: { A: 'B' } });
    expect(c!.visibility_timeout_s).toBe(startVisibilityTimeoutS(4)); expect(c!.max_attempts).toBe(1);
  } finally { setRemoteWakeHook(null); }
});
for (const change of ['token', 'state', 'deleted'] as const) {
  dbTest(`${change} changed during preparation: no command, no wake, no row rewrite`, async () => {
    const id = await fixture(); const before = await facts(id); const cmd = prepare(id);
    if (change === 'token') await pg`UPDATE sandboxes SET lifecycle_claimed_at = now() WHERE id = ${id}`;
    if (change === 'state') await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${id}`;
    if (change === 'deleted') await pg`UPDATE sandboxes SET state = 'stopping', deleted_at = now() WHERE id = ${id}`;
    const moved = await facts(id); let wakes = 0;
    setRemoteWakeHook(() => { wakes++; });
    try { expect(await cmd.insertStartIfClaim(tokenWhere(before.token))).toBe(false); }
    finally { setRemoteWakeHook(null); }
    expect(await facts(id)).toEqual(moved); expect(wakes).toBe(0);
  });
}
dbTest('an INSERT failure rolls back token refresh and can be retried with the original claim', async () => {
  const id = await fixture(); const before = await facts(id); let wakes = 0;
  await pg.unsafe(`INSERT INTO ${guard} VALUES ($1)`, [id]);
  setRemoteWakeHook(() => { wakes++; });
  try {
    await expect(prepare(id).insertStartIfClaim(tokenWhere(before.token))).rejects.toThrow('start atomic insert rejected');
    expect(await facts(id)).toEqual(before); expect(wakes).toBe(0);
    await pg.unsafe(`DELETE FROM ${guard} WHERE id = $1`, [id]);
    expect(await prepare(id).insertStartIfClaim(tokenWhere(before.token))).toBe(true);
    expect(wakes).toBe(1);
  } finally { setRemoteWakeHook(null); }
});
dbTest('unarchive claim moved to stopped without a new token can still publish once', async () => {
  const id = await fixture('unarchiving'); const before = await facts(id);
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${id}`;
  const where = sql`state IN ('unarchiving', 'stopped') AND deleted_at IS NULL
    AND extract(epoch from lifecycle_claimed_at)::text = ${before.token}`;
  const [a, b] = await Promise.all([prepare(id).insertStartIfClaim(where), prepare(id).insertStartIfClaim(where)]);
  expect([a, b].filter(Boolean).length).toBe(1); expect((await facts(id)).commands).toBe(1);
});
dbTest('route INSERT refusal releases the capacity and original claim; a retry queues once', async () => {
  const id = await fixture('stopped'); await pg.unsafe(`INSERT INTO ${guard} VALUES ($1)`, [id]);
  const [base] = await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`;
  const r = await start(id); expect(r.status).toBe(503);
  expect(await r.json()).toMatchObject({ code: 'start_enqueue_failed' });
  expect((await facts(id)).state).toBe('stopped'); expect((await facts(id)).commands).toBe(0);
  expect((await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`)[0]!.cpu_allocated).toBe(base!.cpu_allocated);
  await pg.unsafe(`DELETE FROM ${guard} WHERE id = $1`, [id]);
  expect((await start(id)).status).toBe(200); expect((await facts(id)).commands).toBe(1);
});
dbTest('route tombstone landing at final handoff releases booking without overwriting deletion', async () => {
  const id = await fixture('stopped');
  const [base] = await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`;
  const real = policy.prepareHostCommand;
  const spy = spyOn(policy, 'prepareHostCommand').mockImplementation(((args: any, opts: any) => {
    const p = real(args, opts);
    return { ...p, insertStartIfClaim: async (where: any) => {
      await pg`UPDATE sandboxes SET state = 'stopping', deleted_at = now() WHERE id = ${id}`;
      return p.insertStartIfClaim(where);
    } };
  }) as typeof real);
  try { expect((await start(id)).status).toBe(404); } finally { spy.mockRestore(); }
  const f = await facts(id); expect(f.deleted_at).not.toBeNull(); expect(f.state).toBe('stopping'); expect(f.commands).toBe(0);
  expect((await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`)[0]!.cpu_allocated).toBe(base!.cpu_allocated);
});

dbTest('a slow resident admission discards the early reads and freshly prepares before enqueue', async () => {
  await setConfig(K.START_ADMISSION_QUEUE, true, guard);
  const id = await fixture('stopped');
  const generation = '1786663000123-0123456789abcdef0123456789abcdef';
  const prefix = `snapshots/vms/${id}/generations/${generation}`;
  await pg`UPDATE sandboxes SET snap_refs_bucket = 'platinum-test',
    snap_refs_rootfs_key = ${`${prefix}/rootfs.manifest`}, snap_refs_rootfs_size = 4096,
    snap_refs_mem_key = ${`${prefix}/memory.manifest`}, snap_refs_mem_size = 8192,
    snap_refs_sidecar_key = ${`${prefix}/sidecar.tar`}, snap_refs_sidecar_size = 1024,
    snap_refs_descriptor_key = ${`${prefix}/resume-v2.json`}, snap_refs_descriptor_etag = 'etag',
    snap_refs_generation = ${generation}, snap_refs_uploaded_at = now() WHERE id = ${id}`;
  const realPrepare = policy.prepareHostCommand;
  const realReserve = admission.reserveResidentStart;
  const builds: boolean[] = [];
  const prepSpy = spyOn(policy, 'prepareHostCommand').mockImplementation(((args: any, opts: any) => {
    if (args.sandboxId === id) builds.push(opts?.readOnlyStart === true);
    return realPrepare(args, opts);
  }) as typeof realPrepare);
  const reserveSpy = spyOn(admission, 'reserveResidentStart').mockImplementation((async (...args: Parameters<typeof realReserve>) => {
    if (args[2].sandboxId === id) await Bun.sleep(130);
    return realReserve(...args);
  }) as typeof realReserve);
  try {
    expect((await start(id)).status).toBe(200);
    expect(builds).toEqual([true, false]);
    expect((await facts(id)).commands).toBe(1);
  } finally { prepSpy.mockRestore(); reserveSpy.mockRestore(); await resetConfig(K.START_ADMISSION_QUEUE, guard); }
});

dbTest('a failed speculative policy read cannot publish a command or leak a booking', async () => {
  const id = await fixture('stopped');
  const [base] = await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`;
  const real = policy.prepareHostCommand;
  const spy = spyOn(policy, 'prepareHostCommand').mockImplementation(((args: any, opts: any) => {
    if (args.sandboxId !== id) return real(args, opts);
    // A policy read rejection is consumed by the prepared handle, never a
    // background rejection; inject its terminal result at the handoff.
    return { ...real(args, opts), insertStartIfClaim: async () => { throw new Error('policy replay refused'); } };
  }) as typeof real);
  try {
    expect((await start(id)).status).toBe(503);
    expect((await facts(id)).state).toBe('stopped');
    expect((await facts(id)).commands).toBe(0);
    expect((await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`)[0]!.cpu_allocated).toBe(base!.cpu_allocated);
  } finally { spy.mockRestore(); }
});

const ready = async (id: string) => {
  const [s] = await pg`SELECT metadata, env_version AS "envVersion", host_id AS "hostId", cpu,
    ram_mb AS "ramMb", disk_gb AS "diskGb", vsock_cid AS "vsockCid" FROM sandboxes WHERE id = ${id}`;
  return { ...s!, hasLiveSecrets: false, hasVolMounts: false, secretPolicyV: 3, usedCpu: 0, usedRam: '0', usedDisk: 0 } as import('../sandboxStartClaim').ResidentReady;
};
const atomicPrepare = async (id: string) => policy.prepareHostCommand({ hostId: host, sandboxId: id, op: 'sandbox.start',
  payload: { sandboxId: id, runtime: 'microvm', orgId: org } }, { readOnlyStart: true, residentReady: await ready(id) });
const booking = { cpu: 2, ramMb: 1024, diskGb: 4, minSecretPolicyV: 0 };
const allocated = async () => Number((await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`)[0]!.cpu_allocated);
dbTest('atomic resident booking publishes command and capacity together; duplicate token cannot book twice', async () => {
  const id = await fixture(); const f = await facts(id); const base = await allocated();
  const cmd = await atomicPrepare(id);
  expect(await cmd.insertStartIfClaim(tokenWhere(f.token), booking)).toBe(true);
  expect(await allocated()).toBe(base + 2); expect((await facts(id)).commands).toBe(1);
  expect(await cmd.insertStartIfClaim(tokenWhere(f.token), booking)).toBe(false);
  expect(await allocated()).toBe(base + 2);
});
dbTest('atomic resident INSERT failure rolls back capacity and exact token', async () => {
  const id = await fixture(); const f = await facts(id); const base = await allocated();
  await pg.unsafe(`INSERT INTO ${guard} VALUES ($1)`, [id]);
  await expect((await atomicPrepare(id)).insertStartIfClaim(tokenWhere(f.token), booking)).rejects.toThrow('start atomic insert rejected');
  expect(await allocated()).toBe(base); expect(await facts(id)).toEqual(f);
});
for (const change of ['metadata', 'env', 'shape', 'token', 'delete', 'full', 'heartbeat', 'proxy'] as const) {
  dbTest(`atomic resident ${change} miss takes no booking and no command`, async () => {
    const id = await fixture(); const f = await facts(id); const base = await allocated(); const cmd = await atomicPrepare(id);
    if (change === 'metadata') await pg`UPDATE sandboxes SET metadata = '{"new":"policy"}' WHERE id = ${id}`;
    if (change === 'env') await pg`UPDATE sandboxes SET env_vars = '{"NEW":"value"}' WHERE id = ${id}`;
    if (change === 'shape') await pg`UPDATE sandboxes SET cpu = 4 WHERE id = ${id}`;
    if (change === 'token') await pg`UPDATE sandboxes SET lifecycle_claimed_at = now() WHERE id = ${id}`;
    if (change === 'delete') await pg`UPDATE sandboxes SET deleted_at = now(), state = 'stopping' WHERE id = ${id}`;
    if (change === 'full') await pg`UPDATE hosts SET cpu_total = 0 WHERE id = ${host}`;
    if (change === 'heartbeat') await pg`UPDATE hosts SET last_heartbeat = now() - interval '3 minutes' WHERE id = ${host}`;
    if (change === 'proxy') await pg`UPDATE hosts SET proxy_reachable = false WHERE id = ${host}`;
    const before = await facts(id);
    try {
      expect(await cmd.insertStartIfClaim(tokenWhere(f.token), booking)).toBe(false);
      expect(await allocated()).toBe(base); expect(await facts(id)).toEqual(before);
    } finally { await pg`UPDATE hosts SET cpu_total = 64, last_heartbeat = now(), proxy_reachable = true WHERE id = ${host}`; }
  });
}
dbTest('twenty atomic resident contenders cannot overbook one remaining slot', async () => {
  const boxes = await Promise.all(Array.from({ length: 20 }, () => fixture()));
  const base = await allocated(); await setConfig(K.CPU_ALLOC_RATIO, 1, guard); await pg`UPDATE hosts SET cpu_total = 2, cpu_allocated = 0 WHERE id = ${host}`;
  try {
    const out = await Promise.all(boxes.map(async id => {
      const f = await facts(id); return (await atomicPrepare(id)).insertStartIfClaim(tokenWhere(f.token), booking);
    }));
    expect(out.filter(Boolean)).toHaveLength(1); expect(await allocated()).toBe(2);
  } finally { await pg`UPDATE hosts SET cpu_total = 64, cpu_allocated = ${base} WHERE id = ${host}`; await resetConfig(K.CPU_ALLOC_RATIO, guard); }
});
