// All-held late START repoints share the fenced terminal statement.
import { beforeAll, afterAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { db } from './db/client';
import * as mounts from './vol/mounts';
import * as policy from './hostCommandPolicy';
import { newCommitId, newMountId, newVolumeId } from './vol/paths';
import { setRemoteWakeHook } from './commandWake';
import { claimResidentStart } from './sandboxStartClaim';
import { sandboxesRoute } from './api/sandboxes';

const pg = intPg();
let org = '', host = '', tpl = '';
const ids: string[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: org, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const start = (id: string) => app.request(`/v1/sandboxes/${id}/start`, { method: 'POST' });
const meta = { egress: { mode: 'deny', cidrs: ['1.1.1.1/32'] } };
async function fixture(state = 'starting') {
  const id = await makeSandbox(pg, { orgId: org, hostId: host, templateId: tpl }, { state });
  ids.push(id);
  await pg`UPDATE sandboxes SET cpu = 2, ram_mb = 1024, disk_gb = 4, vsock_cid = ${950000 + ids.length},
    metadata = ${pg.json(meta)}, lifecycle_claimed_at = now(), stopped_at = now() - interval '1 hour',
    started_at = now() - interval '1 day', region = 'test-dc', internal_ip = ${`10.42.9.${ids.length + 10}`} WHERE id = ${id}`;
  const vol = newVolumeId(), commit = newCommitId(), mount = newMountId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, gateway_host_id, vol_format, commit_seq, sync_mode)
    VALUES (${vol}, ${org}, ${vol.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${'d'.repeat(64)}, ${host}, 1, 1, 'git')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
    VALUES (${commit}, ${vol}, ${org}, 1, true, 'init', 'system', ${'a'.repeat(64)}, ${'b'.repeat(64)}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${commit} WHERE id = ${vol}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, state, generation, base_commit_id, mounted_commit_id)
    VALUES (${mount}, ${vol}, ${org}, ${id}, ${host}, '/data', 'mounted', 1, ${commit}, ${commit})`;
  const [s] = await pg`SELECT extract(epoch from lifecycle_claimed_at)::text AS token FROM sandboxes WHERE id = ${id}`;
  return { id, vol, commit, mount, token: s!.token as string };
}
const args = (id: string, payload: Record<string, unknown> = {}) => ({ hostId: host, sandboxId: id,
  op: 'sandbox.start' as const, payload: { sandboxId: id, envVars: { A: 'B' }, ...payload } });
const prepare = (id: string, payload?: Record<string, unknown>) => policy.prepareHostCommand(args(id, payload), { mountedStart: true });
const fence = (token: string) => sql`state = 'starting' AND deleted_at IS NULL AND extract(epoch from lifecycle_claimed_at)::text = ${token}`;
const command = async (id: string) => (await pg`SELECT payload, visibility_timeout_s FROM host_commands WHERE sandbox_id = ${id}`)[0];
const mountRow = async (id: string) => (await pg`SELECT state, generation, unmounted_at FROM volume_mounts WHERE id = ${id}`)[0]!;
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); host = await makeHost(pg, { state: 'ready' }); tpl = await makeTemplate(pg);
  await pg`UPDATE hosts SET cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000,
    cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
    family = ${`mounted_start_${process.pid}`}, region = 'test-dc', secret_policy_v = 3, vol_v = 14,
    proxy_reachable = true, last_heartbeat = now(), vol_config_fingerprint = ${'d'.repeat(64)},
    metadata = ${pg.json({ cpu_used_pct: 1, mem_used_pct: 1, s3Configured: true, volChunkV: 1 })} WHERE id = ${host}`;
});
afterAll(async () => {
  setRemoteWakeHook(null);
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM sandbox_secret_bindings WHERE org_id = ${org}`;
  await pg`DELETE FROM org_secrets WHERE org_id = ${org}`;
  await pg`DELETE FROM host_commands WHERE sandbox_id IN ${pg(ids)}`;
  await pg`DELETE FROM volume_mounts WHERE org_id = ${org}`;
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
  await pg`UPDATE volumes SET head_commit_id = NULL WHERE org_id = ${org}`;
  await pg`DELETE FROM volume_commits WHERE org_id = ${org}`;
  await pg`DELETE FROM volumes WHERE org_id = ${org}`;
  // The volume DELETE closes its billing interval via a trigger.
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg, org); await pg.end();
});

async function heldFixture(state = 'parked', moveHost = false) {
  const f = await fixture();
  await pg`UPDATE volume_mounts SET required = false, retry_at = now() + interval '1 day',
    state = ${state}, host_id = ${moveHost ? null : host} WHERE id = ${f.mount}`;
  return f;
}
const heldRow = async (id: string) => (await pg`SELECT state, host_id, retry_at, updated_at, generation FROM volume_mounts WHERE id = ${id}`)[0]!;

// Wait on the completed real boot preparation, not elapsed wall time. Races
// below must happen after its snapshot/descriptors, before the final statement.
async function readPrepared(id: string) {
  const real = mounts.volMountsForCommand;
  let done!: () => void, fail!: (e: unknown) => void;
  const seen = new Promise<void>((resolve, reject) => { done = resolve; fail = reject; });
  const spy = spyOn(mounts, 'volMountsForCommand').mockImplementation(async (...a) => {
    try { const result = await real(...a); done(); return result; }
    catch (e) { fail(e); throw e; }
  });
  try { const p = prepare(id); await seen; return p; }
  finally { spy.mockRestore(); }
}


async function atomicHeld(f: Awaited<ReturnType<typeof heldFixture>>) {
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${f.id}`;
  const out = await claimResidentStart(f.id, sql`UPDATE sandboxes SET state = 'starting', lifecycle_claimed_at = now()
    WHERE id = ${f.id} AND state = 'stopped' RETURNING id, state, extract(epoch from lifecycle_claimed_at)::text AS claim_token`, true);
  return { ready: out.ready!, token: out.claimed[0].claim_token as string };
}
const reserve = { cpu: 2, ramMb: 1024, diskGb: 4, minVolV: 1, volFingerprint: 'd'.repeat(64) };
const allocation = async () => (await pg`SELECT cpu_allocated AS cpu, ram_allocated_mb AS ram, disk_allocated_gb AS disk FROM hosts WHERE id = ${host}`)[0]!;
const atomicPrepare = (id: string, ready: Awaited<ReturnType<typeof atomicHeld>>['ready']) =>
  policy.prepareHostCommand(args(id), { readOnlyStart: true, heldReady: ready });

dbTest('atomic held tail: preparation reads only committed context; one statement books, repoints and publishes', async () => {
  const f = await heldFixture(); const { ready, token } = await atomicHeld(f);
  const before = await heldRow(f.mount), alloc = await allocation();
  const real = db.execute.bind(db), dialect = new PgDialect(), texts: string[] = [];
  const spy = spyOn(db, 'execute').mockImplementation(((q: any) => { texts.push(dialect.sqlToQuery(q).sql); return real(q); }) as any);
  let wakes = 0; setRemoteWakeHook(() => { wakes++; });
  try {
    const p = atomicPrepare(f.id, ready);
    await Bun.sleep(120); // Not an age-based preparation: content is validated.
    expect(texts).toEqual([]);
    expect(await heldRow(f.mount)).toEqual(before); expect(await allocation()).toEqual(alloc);
    expect(await p.insertStartIfClaim(fence(token), reserve)).toBe(true);
    expect(texts).toHaveLength(1); expect(texts[0]).toContain('booked AS');
    expect(texts[0]).toContain('held_repointed'); expect(wakes).toBe(1);
    expect(await allocation()).toEqual({ cpu: alloc.cpu + 2, ram: alloc.ram + 1024, disk: alloc.disk + 4 });
    expect((await command(f.id))!.payload).toMatchObject({ cpu: 2, ramMb: 1024, volMounts: [], egress: meta.egress });
    expect((await command(f.id))!.visibility_timeout_s).toBe(policy.startVisibilityTimeoutS(4) + policy.VOL_FLUSH_EXTRA_S);
    expect((await heldRow(f.mount)).state).toBe('pending');
  } finally { spy.mockRestore(); setRemoteWakeHook(null); }
});

for (const change of ['token', 'deleted', 'policy', 'env', 'shape', 'secret_epoch', 'mount', 'scratch', 'capacity', 'capability'] as const) {
  dbTest(`atomic held tail: ${change} miss leaves capacity, mounts and command untouched`, async () => {
    const f = await heldFixture(); const { ready, token } = await atomicHeld(f);
    const p = atomicPrepare(f.id, ready); await Bun.sleep(1);
    if (change === 'token') await pg`UPDATE sandboxes SET lifecycle_claimed_at = now() WHERE id = ${f.id}`;
    if (change === 'deleted') await pg`UPDATE sandboxes SET state = 'stopping', deleted_at = now() WHERE id = ${f.id}`;
    if (change === 'policy') await pg`UPDATE sandboxes SET metadata = '{}' WHERE id = ${f.id}`;
    if (change === 'env') await pg`UPDATE sandboxes SET env_vars = '{"NEW":"v"}' WHERE id = ${f.id}`;
    if (change === 'shape') await pg`UPDATE sandboxes SET cpu = 3 WHERE id = ${f.id}`;
    if (change === 'secret_epoch') await pg`UPDATE sandboxes SET secrets_epoch = secrets_epoch + 1 WHERE id = ${f.id}`;
    if (change === 'mount') await pg`UPDATE volume_mounts SET generation = generation + 1 WHERE id = ${f.mount}`;
    if (change === 'scratch') await pg`INSERT INTO sandbox_scratch_disks (id, org_id, size_gb, host_id, state) VALUES (${f.id}, ${org}, 1, ${host}, 'pending')`;
    if (change === 'capacity') await pg`UPDATE hosts SET cpu_allocated = cpu_total * 100 WHERE id = ${host}`;
    if (change === 'capability') await pg`UPDATE hosts SET vol_v = 1 WHERE id = ${host}`;
    const before = await heldRow(f.mount), alloc = await allocation();
    let wakes = 0; setRemoteWakeHook(() => { wakes++; });
    try {
      expect(await p.insertStartIfClaim(fence(token), reserve)).toBe(false);
      expect(await allocation()).toEqual(alloc); expect(await heldRow(f.mount)).toEqual(before);
      expect(await command(f.id)).toBeUndefined(); expect(wakes).toBe(0);
    } finally {
      setRemoteWakeHook(null);
      await pg`DELETE FROM sandbox_scratch_disks WHERE id = ${f.id}`;
      await pg`UPDATE hosts SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, vol_v = 14 WHERE id = ${host}`;
    }
  });
}

dbTest('atomic held tail: INSERT failure rolls back booking, claim refresh and repoint', async () => {
  const f = await heldFixture(); const { ready, token } = await atomicHeld(f);
  const before = await heldRow(f.mount), alloc = await allocation();
  const trigger = `atomic_held_fail_${process.pid}`;
  await pg.unsafe(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.sandbox_id = '${f.id}' THEN RAISE EXCEPTION 'atomic held insert failed'; END IF; RETURN NEW; END $$`);
  await pg.unsafe(`CREATE TRIGGER ${trigger} BEFORE INSERT ON host_commands FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
  let wakes = 0; setRemoteWakeHook(() => { wakes++; });
  try {
    await expect(atomicPrepare(f.id, ready).insertStartIfClaim(fence(token), reserve)).rejects.toThrow('atomic held insert failed');
    expect(await allocation()).toEqual(alloc); expect(await heldRow(f.mount)).toEqual(before); expect(wakes).toBe(0);
    expect((await pg`SELECT extract(epoch from lifecycle_claimed_at)::text AS token FROM sandboxes WHERE id = ${f.id}`)[0]!.token).toBe(token);
  } finally {
    setRemoteWakeHook(null);
    await pg.unsafe(`DROP TRIGGER ${trigger} ON host_commands`); await pg.unsafe(`DROP FUNCTION ${trigger}()`);
  }
});

dbTest('atomic held tail: twenty same-token enqueues finish with one booking and wake', async () => {
  const f = await heldFixture(); const { ready, token } = await atomicHeld(f), alloc = await allocation();
  let wakes = 0; setRemoteWakeHook(() => { wakes++; });
  try {
    const results = await Promise.all(Array.from({ length: 20 }, () => atomicPrepare(f.id, ready).insertStartIfClaim(fence(token), reserve)));
    expect(results.filter(Boolean)).toHaveLength(1); expect(wakes).toBe(1);
    expect(await allocation()).toEqual({ cpu: alloc.cpu + 2, ram: alloc.ram + 1024, disk: alloc.disk + 4 });
  } finally { setRemoteWakeHook(null); }
}, 15000);

for (const lock of ['owner', 'mount'] as const) dbTest(`atomic held tail: locked ${lock} misses promptly without a stale snapshot`, async () => {
  const f = await heldFixture(); const { ready, token } = await atomicHeld(f), alloc = await allocation();
  await pg.begin(async tx => {
    if (lock === 'owner') await tx`SELECT id FROM sandboxes WHERE id = ${f.id} FOR UPDATE`;
    else await tx`SELECT id FROM volume_mounts WHERE id = ${f.mount} FOR UPDATE`;
    expect(await atomicPrepare(f.id, ready).insertStartIfClaim(fence(token), reserve)).toBe(false);
    expect(await allocation()).toEqual(alloc); expect(await command(f.id)).toBeUndefined();
    if (lock === 'owner') await tx`UPDATE sandboxes SET metadata = '{}' WHERE id = ${f.id}`;
    else await tx`UPDATE volume_mounts SET generation = generation + 1 WHERE id = ${f.mount}`;
  });
  expect(await atomicPrepare(f.id, ready).insertStartIfClaim(fence(token), reserve)).toBe(false);
});

dbTest('atomic held tail: real START route bypasses separate reservation and late mount reads', async () => {
  const f = await heldFixture(); await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${f.id}`;
  const generation = '1786663000123-0123456789abcdef0123456789abcdef', prefix = `snapshots/vms/${f.id}/generations/${generation}`;
  await pg`UPDATE sandboxes SET snap_refs_bucket = 'platinum-test',
    snap_refs_rootfs_key = ${`${prefix}/rootfs.manifest`}, snap_refs_rootfs_size = 4096,
    snap_refs_mem_key = ${`${prefix}/memory.manifest`}, snap_refs_mem_size = 8192,
    snap_refs_sidecar_key = ${`${prefix}/sidecar.tar`}, snap_refs_sidecar_size = 1024,
    snap_refs_descriptor_key = ${`${prefix}/resume-v2.json`}, snap_refs_descriptor_etag = 'etag',
    snap_refs_generation = ${generation}, snap_refs_uploaded_at = now() WHERE id = ${f.id}`;
  const admission = await import('./startAdmission');
  const reserveSpy = spyOn(admission, 'reserveResidentStart');
  const bootSpy = spyOn(mounts, 'mountedStartContext');
  const alloc = await allocation();
  try {
    const response = await start(f.id);
    expect(response.status).toBe(200);
    expect(reserveSpy).not.toHaveBeenCalled(); expect(bootSpy).not.toHaveBeenCalled();
    expect((await command(f.id))!.payload.volMounts).toEqual([]);
    expect((await heldRow(f.mount)).state).toBe('pending');
    expect(await allocation()).toEqual({ cpu: alloc.cpu + 2, ram: alloc.ram + 1024, disk: alloc.disk + 4 });
  } finally { reserveSpy.mockRestore(); bootSpy.mockRestore(); }
});

for (const unsuitable of ['required', 'device', 'root', 'secret', 'scratch'] as const) {
  dbTest(`atomic held tail: ${unsuitable} context is not eligible`, async () => {
    const f = await heldFixture(); const { ready } = await atomicHeld(f);
    const rows = structuredClone(ready.heldMounts) as any[];
    if (unsuitable === 'required') rows[0].required = true;
    if (unsuitable === 'device') rows[0].retry_at = null;
    if (unsuitable === 'root') rows[0].mount_path = '/';
    expect(mounts.residentHeldStartContext(f.id, { ...ready, heldMounts: rows,
      hasLiveSecrets: unsuitable === 'secret', noScratch: unsuitable !== 'scratch' })).toBeUndefined();
  });
}
