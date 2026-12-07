// Mounted START combines replay and boot facts only at the late preparation boundary.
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
    VALUES (${vol}, ${org}, ${vol.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${'d'.repeat(64)}, ${host}, 2, 1, 'git')`;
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
    metadata = ${pg.json({ volChunkV: 1, cpu_used_pct: 1, mem_used_pct: 1, s3Configured: true })} WHERE id = ${host}`;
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

dbTest('late replay and boot facts share one statement and the passed transaction', async () => {
  const f = await fixture(); let count = 0;
  const ex = { execute: (q: any) => { count++; return db.execute(q); } } as any;
  const ctx = await mounts.mountedStartContext(ex, f.id, host);
  expect(count).toBe(1); expect(ctx.data.startReplay).toEqual({ metadata: meta, secretPolicyV: 3, hasLiveSecrets: false, hasVolMounts: true, orgId: org }); // orgId: the org's disk limits ride on this read (withDiskLimits), never in the payload
  expect(ctx.data.rows.map((r) => r.id)).toEqual([f.mount]);
  await db.transaction(async (tx) => {
    await tx.execute(sql`UPDATE hosts SET secret_policy_v = 91 WHERE id = ${host}`);
    expect((await mounts.mountedStartContext(tx, f.id, host)).data.startReplay!.secretPolicyV).toBe(91);
    await tx.execute(sql`UPDATE hosts SET secret_policy_v = 3 WHERE id = ${host}`);
  });
  expect((await mounts.mountedStartContext(db, f.id, 'host_missing_mounted_start')).data.startReplay!.secretPolicyV).toBeNull();
  expect((await mounts.mountedStartContext(db, 'sbx_missing_mounted_start', host)).data.startReplay).toBeUndefined();
});

dbTest('late preparation retains policy, shape, env, mount generation and flush deadline', async () => {
  const f = await fixture(); const p = prepare(f.id);
  expect(await p.insertStartIfClaim(fence(f.token))).toBe(true);
  const c = (await command(f.id))!;
  expect(c.payload).toMatchObject({ sandboxId: f.id, cpu: 2, ramMb: 1024, vsockCid: 950000 + ids.length, envVars: { A: 'B' }, egress: { mode: 'deny' } });
  expect(c.payload.volMounts).toHaveLength(1); expect(c.payload.volMounts[0].generation).toBe(2);
  expect(c.visibility_timeout_s).toBe(policy.startVisibilityTimeoutS(4) + policy.VOL_FLUSH_EXTRA_S);
  expect((await mountRow(f.mount)).generation).toBe(2);
});

dbTest('explicit caller egress and volume payloads still win without re-pointing mounts', async () => {
  const f = await fixture(); const egress = { mode: 'allow', cidrs: ['8.8.8.8/32'] };
  expect(await prepare(f.id, { egress, volMounts: [] }).insertStartIfClaim(fence(f.token))).toBe(true);
  expect((await command(f.id))!.payload).toMatchObject({ egress, volMounts: [] });
  expect((await mountRow(f.mount)).generation).toBe(1);
});

dbTest('fresh live-secret policy refusal precedes mount mutations, even for explicit egress', async () => {
  const f = await fixture(); const sec = `sec_mounted_${ids.length}_${process.pid}`;
  await pg`INSERT INTO org_secrets (id, org_id, name) VALUES (${sec}, ${org}, ${sec.toLowerCase()})`;
  await pg`INSERT INTO sandbox_secret_bindings (id, sandbox_id, org_id, secret_id, env_name, placeholder)
    VALUES (${`sb_${sec}`}, ${f.id}, ${org}, ${sec}, 'TOKEN', ${`pt_secret_${sec}`})`;
  await pg`UPDATE hosts SET secret_policy_v = 0 WHERE id = ${host}`;
  try {
    expect((await mounts.mountedStartContext(db, f.id, host)).data.startReplay!.hasLiveSecrets).toBe(true);
    await expect(prepare(f.id, { egress: { mode: 'allow' } }).insert()).rejects.toThrow('live org-secret bindings require');
    expect(await command(f.id)).toBeUndefined(); expect((await mountRow(f.mount)).generation).toBe(1);
  } finally { await pg`UPDATE hosts SET secret_policy_v = 3 WHERE id = ${host}`; }
  await pg`UPDATE sandbox_secret_bindings SET revoked_at = now() WHERE sandbox_id = ${f.id}`;
  expect((await mounts.mountedStartContext(db, f.id, host)).data.startReplay!.hasLiveSecrets).toBe(false);
});

dbTest('detach after combined read cannot be overwritten or booted by the guarded re-point', async () => {
  const f = await fixture(); const real = mounts.mountedStartContext;
  const spy = spyOn(mounts, 'mountedStartContext').mockImplementation(async (...a) => {
    const ctx = await real(...a);
    await pg`UPDATE volume_mounts SET state = 'unmounting' WHERE id = ${f.mount}`;
    return ctx;
  });
  try { expect(await prepare(f.id).insertStartIfClaim(fence(f.token))).toBe(true); }
  finally { spy.mockRestore(); }
  expect((await command(f.id))!.payload.volMounts).toEqual([]);
  expect(await mountRow(f.mount)).toMatchObject({ state: 'unmounting', generation: 1 });
});

dbTest('mounts detached before late preparation do not reuse opening mount truth', async () => {
  const f = await fixture();
  await pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE id = ${f.mount}`;
  expect(await prepare(f.id).insertStartIfClaim(fence(f.token))).toBe(true);
  expect((await command(f.id))!.payload.volMounts).toBeUndefined();
});

dbTest('missing sandbox and changed claim publish no command and never wake', async () => {
  const f = await fixture(); let wakes = 0; setRemoteWakeHook(() => { wakes++; });
  try {
    await pg`UPDATE sandboxes SET lifecycle_claimed_at = now(), deleted_at = now(), state = 'stopping' WHERE id = ${f.id}`;
    expect(await prepare(f.id).insertStartIfClaim(fence(f.token))).toBe(false);
    expect(await prepare('sbx_missing_mounted_start').insertStartIfClaim(fence(f.token))).toBe(false);
    expect(await command(f.id)).toBeUndefined(); expect(wakes).toBe(0);
  } finally { setRemoteWakeHook(null); }
});

dbTest('failed boot-context read is surfaced without mount/command mutation or unhandled rejection', async () => {
  const f = await fixture(); let unhandled = 0; const on = () => { unhandled++; };
  const spy = spyOn(mounts, 'mountedStartContext').mockRejectedValue(new Error('late boot unavailable'));
  process.on('unhandledRejection', on);
  try {
    const p = prepare(f.id); await Bun.sleep(15);
    await expect(p.insert()).rejects.toThrow('late boot unavailable');
    expect(await command(f.id)).toBeUndefined(); expect((await mountRow(f.mount)).generation).toBe(1);
    expect(unhandled).toBe(0);
  } finally { spy.mockRestore(); process.off('unhandledRejection', on); }
});

dbTest('independent shape read failure retains unknown-size deadline without hiding replay', async () => {
  const f = await fixture(); const real = db.execute.bind(db); const dialect = new PgDialect();
  const spy = spyOn(db, 'execute').mockImplementation(((q: any) => {
    if (dialect.sqlToQuery(q).sql.includes('ram_mb AS "ramMb"')) return Promise.reject(new Error('shape unavailable'));
    return real(q);
  }) as any);
  try { expect(await prepare(f.id).insertStartIfClaim(fence(f.token))).toBe(true); }
  finally { spy.mockRestore(); }
  expect((await command(f.id))!.visibility_timeout_s).toBe(policy.startVisibilityTimeoutS(null) + policy.VOL_FLUSH_EXTRA_S);
  expect((await command(f.id))!.payload).toMatchObject({ egress: { mode: 'deny' }, volMounts: expect.any(Array) });
});

dbTest('context ownership and early/create contracts stay distinct', async () => {
  const f = await fixture(); const ctx = await mounts.mountedStartContext(db, f.id, host);
  for (const [id, h, op] of [[f.id, host, 'sandbox.create'], [f.id + '_other', host, 'sandbox.start'], [f.id, host + '_other', 'sandbox.start']]) {
    await expect(mounts.volMountsForCommand(db, id!, h!, op!, true, undefined, ctx)).rejects.toThrow('boot context does not belong');
  }
  expect(() => policy.prepareHostCommand(args(f.id), { mountedStart: true, readOnlyStart: true })).toThrow('late sandbox.start');
  expect(() => policy.prepareHostCommand({ ...args(f.id), op: 'sandbox.create' }, { mountedStart: true })).toThrow('late sandbox.start');
});

dbTest('mounted route chooses combined context after admission and enqueues once', async () => {
  const f = await fixture('stopped'); const real = mounts.mountedStartContext; let calls = 0;
  const spy = spyOn(mounts, 'mountedStartContext').mockImplementation(async (...a) => { calls++; return real(...a); });
  try { expect((await start(f.id)).status).toBe(200); } finally { spy.mockRestore(); }
  expect(calls).toBe(1); expect((await command(f.id))!.payload.volMounts).toHaveLength(1);
});

dbTest('mounted route context failure releases original claim and capacity; retry succeeds', async () => {
  const f = await fixture('stopped');
  const [before] = await pg`SELECT cpu_allocated, ram_allocated_mb, disk_allocated_gb FROM hosts WHERE id = ${host}`;
  const spy = spyOn(mounts, 'mountedStartContext').mockRejectedValue(new Error('late route failure'));
  try { expect((await start(f.id)).status).toBe(503); } finally { spy.mockRestore(); }
  expect(await command(f.id)).toBeUndefined(); expect((await mountRow(f.mount)).generation).toBe(1);
  expect((await pg`SELECT state FROM sandboxes WHERE id = ${f.id}`)[0]!.state).toBe('stopped');
  expect((await pg`SELECT cpu_allocated, ram_allocated_mb, disk_allocated_gb FROM hosts WHERE id = ${host}`)[0]).toEqual(before);
  expect((await start(f.id)).status).toBe(200);
});
