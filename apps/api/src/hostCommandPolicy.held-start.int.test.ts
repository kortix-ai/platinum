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
    metadata = ${pg.json({ cpu_used_pct: 1, mem_used_pct: 1, s3Configured: true })} WHERE id = ${host}`;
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

dbTest('all-held preparation performs no repoint; terminal statement atomically publishes due rows and one command', async () => {
  const f = await heldFixture(); const before = await heldRow(f.mount);
  const real = db.execute.bind(db); const dialect = new PgDialect(); const texts: string[] = [];
  const spy = spyOn(db, 'execute').mockImplementation(((q: any) => { texts.push(dialect.sqlToQuery(q).sql); return real(q); }) as any);
  let wakes = 0;
  setRemoteWakeHook(() => { wakes++; });
  try {
    const p = await readPrepared(f.id);
    expect(await heldRow(f.mount)).toEqual(before);
    expect(await p.insertStartIfClaim(fence(f.token))).toBe(true);
    expect(wakes).toBe(1);
  } finally { spy.mockRestore(); setRemoteWakeHook(null); }
  expect(texts.filter((t) => t.includes('held_repointed'))).toHaveLength(1);
  expect(texts.filter((t) => /^update "volume_mounts"/i.test(t))).toHaveLength(0);
  expect((await command(f.id))!.payload.volMounts).toEqual([]);
  expect(await heldRow(f.mount)).toMatchObject({ state: 'pending', host_id: host, generation: 1 });
  expect(new Date((await heldRow(f.mount)).retry_at).getTime()).toBeLessThan(Date.now() + 1000);
});

dbTest('pending and failed held rows moved to host keep their state and retry deadline', async () => {
  for (const state of ['pending', 'failed']) {
    const f = await heldFixture(state, true); const before = await heldRow(f.mount);
    expect(await prepare(f.id).insertStartIfClaim(fence(f.token))).toBe(true);
    const after = await heldRow(f.mount);
    expect(after).toMatchObject({ state, host_id: host, generation: 1 });
    expect(after.retry_at).toEqual(before.retry_at);
  }
});

dbTest('already pending held rows on target need no repoint but still publish command', async () => {
  const f = await heldFixture('pending'); const before = await heldRow(f.mount);
  expect(await prepare(f.id).insertStartIfClaim(fence(f.token))).toBe(true);
  expect(await heldRow(f.mount)).toEqual(before); expect(await command(f.id)).toBeDefined();
});

dbTest('lost token, tombstone and lost state leave held rows unchanged and do not wake', async () => {
  let wakes = 0; setRemoteWakeHook(() => { wakes++; });
  try {
    for (const kind of ['token', 'deleted', 'state']) {
      const f = await heldFixture(); const before = await heldRow(f.mount); const p = await readPrepared(f.id);
      if (kind === 'token') await pg`UPDATE sandboxes SET lifecycle_claimed_at = now() WHERE id = ${f.id}`;
      if (kind === 'deleted') await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${f.id}`;
      if (kind === 'state') await pg`UPDATE sandboxes SET state = 'stopping' WHERE id = ${f.id}`;
      expect(await p.insertStartIfClaim(fence(f.token))).toBe(false);
      expect(await heldRow(f.mount)).toEqual(before); expect(await command(f.id)).toBeUndefined();
    }
    expect(wakes).toBe(0);
  } finally { setRemoteWakeHook(null); }
});

dbTest('state changes and detach after late read are never overwritten; zero updated rows still enqueue', async () => {
  for (const detach of [false, true]) {
    const f = await heldFixture(); const p = await readPrepared(f.id);
    await pg`UPDATE volume_mounts SET state = 'unmounting', unmounted_at = ${detach ? new Date().toISOString() : null} WHERE id = ${f.mount}`;
    const before = await heldRow(f.mount);
    expect(await p.insertStartIfClaim(fence(f.token))).toBe(true);
    expect(await heldRow(f.mount)).toEqual(before); expect(await command(f.id)).toBeDefined();
  }
});

dbTest('ordinary prepared insert makes held rows due before publishing', async () => {
  const f = await heldFixture(); await prepare(f.id).insert();
  expect(await heldRow(f.mount)).toMatchObject({ state: 'pending', host_id: host });
  expect((await command(f.id))!.payload.volMounts).toEqual([]);
});

dbTest('mixed held/device sets retain ordinary writes and ordered device payload', async () => {
  const f = await heldFixture(); const other = await fixture();
  await pg`UPDATE volume_mounts SET sandbox_id = ${f.id}, mount_path = '/device' WHERE id = ${other.mount}`;
  const p = await readPrepared(f.id);
  expect((await heldRow(f.mount)).state).toBe('pending');
  expect(await p.insertStartIfClaim(fence(f.token))).toBe(true);
  const c = (await command(f.id))!;
  expect(c.payload.volMounts).toHaveLength(1); expect(c.payload.volMounts[0].mountId).toBe(other.mount);
  expect((await heldRow(other.mount)).generation).toBe(2);
});

dbTest('command INSERT error rolls back held repoints and claim refresh; explicit retry succeeds', async () => {
  const f = await heldFixture(); const before = await heldRow(f.mount);
  const [sandboxBefore] = await pg`SELECT lifecycle_claimed_at FROM sandboxes WHERE id = ${f.id}`;
  const trigger = `held_start_fail_${process.pid}`;
  await pg.unsafe(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.sandbox_id = '${f.id}' THEN RAISE EXCEPTION 'held insert failed'; END IF; RETURN NEW; END $$`);
  await pg.unsafe(`CREATE TRIGGER ${trigger} BEFORE INSERT ON host_commands FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
  let wakes = 0; setRemoteWakeHook(() => { wakes++; });
  try {
    await expect(prepare(f.id).insertStartIfClaim(fence(f.token))).rejects.toThrow('held insert failed');
    expect(await heldRow(f.mount)).toEqual(before); expect(await command(f.id)).toBeUndefined(); expect(wakes).toBe(0);
    expect((await pg`SELECT lifecycle_claimed_at FROM sandboxes WHERE id = ${f.id}`)[0]).toEqual(sandboxBefore);
  } finally {
    setRemoteWakeHook(null); await pg.unsafe(`DROP TRIGGER ${trigger} ON host_commands`); await pg.unsafe(`DROP FUNCTION ${trigger}()`);
  }
  expect(await prepare(f.id).insertStartIfClaim(fence(f.token))).toBe(true);
  expect((await heldRow(f.mount)).state).toBe('pending');
});

dbTest('same-token simultaneous terminal calls admit one command and one wake', async () => {
  const f = await heldFixture(); let wakes = 0; setRemoteWakeHook(() => { wakes++; });
  try {
    const a = prepare(f.id), b = prepare(f.id);
    expect((await Promise.all([a.insertStartIfClaim(fence(f.token)), b.insertStartIfClaim(fence(f.token))])).sort()).toEqual([false, true]);
    expect(wakes).toBe(1);
    expect((await pg`SELECT id FROM host_commands WHERE sandbox_id = ${f.id}`).length).toBe(1);
    expect((await heldRow(f.mount)).state).toBe('pending');
  } finally { setRemoteWakeHook(null); }
});

dbTest('held UPDATE failure rejects terminal call, rolls back claim and never publishes or wakes', async () => {
  const f = await heldFixture(); const before = await heldRow(f.mount);
  const [sandboxBefore] = await pg`SELECT lifecycle_claimed_at FROM sandboxes WHERE id = ${f.id}`;
  const trigger = `held_update_fail_${process.pid}`;
  await pg.unsafe(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id = '${f.mount}' THEN RAISE EXCEPTION 'held update failed'; END IF; RETURN NEW; END $$`);
  await pg.unsafe(`CREATE TRIGGER ${trigger} BEFORE UPDATE ON volume_mounts FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
  let wakes = 0, unhandled = 0; const on = () => { unhandled++; };
  setRemoteWakeHook(() => { wakes++; }); process.on('unhandledRejection', on);
  try {
    const p = await readPrepared(f.id);
    await expect(p.insertStartIfClaim(fence(f.token))).rejects.toThrow('held update failed');
    expect(await heldRow(f.mount)).toEqual(before); expect(await command(f.id)).toBeUndefined();
    expect((await pg`SELECT lifecycle_claimed_at FROM sandboxes WHERE id = ${f.id}`)[0]).toEqual(sandboxBefore);
    expect(wakes).toBe(0); expect(unhandled).toBe(0);
  } finally {
    setRemoteWakeHook(null); process.off('unhandledRejection', on);
    await pg.unsafe(`DROP TRIGGER ${trigger} ON volume_mounts`); await pg.unsafe(`DROP FUNCTION ${trigger}()`);
  }
});

dbTest('explicit caller mount payload bypasses held work without changing the override', async () => {
  const f = await heldFixture(); const before = await heldRow(f.mount);
  expect(await prepare(f.id, { volMounts: [] }).insertStartIfClaim(fence(f.token))).toBe(true);
  expect(await heldRow(f.mount)).toEqual(before);
  expect((await command(f.id))!.payload.volMounts).toEqual([]);
});

dbTest('legacy host all-held preparation retains ordinary pre-enqueue metadata path', async () => {
  const f = await heldFixture(); const meta = await import('./vol/meta');
  const flush = spyOn(meta, 'flushVolumeMeta').mockResolvedValue(undefined);
  await pg`UPDATE hosts SET vol_v = 0 WHERE id = ${host}`;
  try {
    const p = await readPrepared(f.id);
    expect(flush).toHaveBeenCalledWith(f.vol);
    expect((await heldRow(f.mount)).state).toBe('pending');
    expect(await p.insertStartIfClaim(fence(f.token))).toBe(true);
  } finally { flush.mockRestore(); await pg`UPDATE hosts SET vol_v = 14 WHERE id = ${host}`; }
});

// Early preparation uses the same real fixtures with a completed-read barrier.
async function speculate(id: string) {
  const real = mounts.volMountsForCommand;
  let done!: () => void;
  const seen = new Promise<void>((resolve) => { done = resolve; });
  const spy = spyOn(mounts, 'volMountsForCommand').mockImplementation(async (...a) => {
    const result = await real(...a); done(); return result;
  });
  try {
    const p = policy.prepareHostCommand(args(id), { readOnlyStart: true, speculativeHeldStart: true });
    await seen;
    return p;
  } finally { spy.mockRestore(); }
}

dbTest('speculative held preparation takes no locks or writes and validates in the fenced publication', async () => {
  const f = await heldFixture(); const before = await heldRow(f.mount);
  const real = db.execute.bind(db), dialect = new PgDialect(), texts: string[] = [];
  const spy = spyOn(db, 'execute').mockImplementation(((q: any) => { texts.push(dialect.sqlToQuery(q).sql); return real(q); }) as any);
  try {
    const p = await speculate(f.id);
    expect(await heldRow(f.mount)).toEqual(before);
    expect(texts.join(' ')).not.toContain('FOR UPDATE');
    expect(await p.insertStartIfClaim(fence(f.token))).toBe(true);
    expect(texts.some((t) => t.includes('held_valid'))).toBe(true);
    expect(texts.filter((t) => t.includes('AS mounts'))).toHaveLength(1);
    expect((await heldRow(f.mount)).state).toBe('pending');
    expect((await command(f.id))!.payload.volMounts).toEqual([]);
  } finally { spy.mockRestore(); }
});

dbTest('speculative held retry or generation changes trigger late rebuild, not stale publication', async () => {
  for (const change of [sql`generation = generation + 1`, sql`retry_at = retry_at + interval '1 hour'`]) {
    const f = await heldFixture(); const p = await speculate(f.id);
    await db.execute(sql`UPDATE volume_mounts SET ${change} WHERE id = ${f.mount}`);
    const real = mounts.mountedStartContext, reads: boolean[] = [];
    const spy = spyOn(mounts, 'mountedStartContext').mockImplementation(async (...a) => { reads.push(!!a[3]); return real(...a); });
    try { expect(await p.insertStartIfClaim(fence(f.token))).toBe(true); }
    finally { spy.mockRestore(); }
    expect(reads).toEqual([false]);
    expect((await heldRow(f.mount)).state).toBe('pending');
    expect((await command(f.id))!.payload.volMounts).toEqual([]);
  }
});

dbTest('mount acquired a device after speculation is carried by the fresh late build', async () => {
  const f = await heldFixture(); const p = await speculate(f.id);
  await pg`UPDATE volume_mounts SET retry_at = NULL WHERE id = ${f.mount}`;
  expect(await p.insertStartIfClaim(fence(f.token))).toBe(true);
  expect((await command(f.id))!.payload.volMounts).toHaveLength(1);
});

dbTest('newly attached mount invalidates complete speculative live set', async () => {
  const f = await heldFixture(), g = await fixture(); const p = await speculate(f.id);
  await pg`UPDATE volume_mounts SET sandbox_id = ${f.id}, mount_path = '/new' WHERE id = ${g.mount}`;
  expect(await p.insertStartIfClaim(fence(f.token))).toBe(true);
  expect((await command(f.id))!.payload.volMounts).toHaveLength(1);
  expect((await command(f.id))!.payload.volMounts[0].mountId).toBe(g.mount);
});

dbTest('detach after speculative read does not resurrect a mount', async () => {
  const f = await heldFixture(); const p = await speculate(f.id);
  await pg`UPDATE volume_mounts SET unmounted_at = now(), state = 'unmounted' WHERE id = ${f.mount}`;
  expect(await p.insertStartIfClaim(fence(f.token))).toBe(true);
  expect((await heldRow(f.mount)).state).toBe('unmounted');
  expect((await command(f.id))!.payload.volMounts ?? []).toEqual([]);
});

dbTest('slow held speculation refreshes context even with unchanged mounts', async () => {
  const f = await heldFixture(); const p = await speculate(f.id); await Bun.sleep(110);
  const real = mounts.mountedStartContext, reads: boolean[] = [];
  const spy = spyOn(mounts, 'mountedStartContext').mockImplementation(async (...a) => { reads.push(!!a[3]); return real(...a); });
  try { expect(await p.insertStartIfClaim(fence(f.token))).toBe(true); } finally { spy.mockRestore(); }
  expect(reads).toEqual([false]);
});

dbTest('lost claim after held speculation writes nothing and does not build late', async () => {
  const f = await heldFixture(); const p = await speculate(f.id), before = await heldRow(f.mount);
  await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${f.id}`;
  const spy = spyOn(mounts, 'mountedStartContext');
  try {
    expect(await p.insertStartIfClaim(fence(f.token))).toBe(false);
    expect(spy).not.toHaveBeenCalled();
    expect(await heldRow(f.mount)).toEqual(before); expect(await command(f.id)).toBeUndefined();
  } finally { spy.mockRestore(); }
});

dbTest('twenty speculative same-token enqueues terminate with one winner and one wake', async () => {
  const f = await heldFixture(); const all = Array.from({ length: 20 }, () => policy.prepareHostCommand(args(f.id), { readOnlyStart: true, speculativeHeldStart: true }));
  let wakes = 0; setRemoteWakeHook(() => { wakes++; });
  try {
    const results = await Promise.all(all.map((p) => p.insertStartIfClaim(fence(f.token))));
    expect(results.filter(Boolean)).toHaveLength(1); expect(wakes).toBe(1);
    expect((await pg`SELECT id FROM host_commands WHERE sandbox_id = ${f.id}`).length).toBe(1);
  } finally { setRemoteWakeHook(null); }
});


dbTest('read-only held context emits no locking clause before capacity admission', async () => {
  const f = await heldFixture();
  const real = db.execute.bind(db), dialect = new PgDialect(), texts: string[] = [];
  const spy = spyOn(db, 'execute').mockImplementation(((q: any) => { texts.push(dialect.sqlToQuery(q).sql); return real(q); }) as any);
  try {
    const ctx = await mounts.mountedStartContext(db, f.id, host, true);
    expect(ctx.data.rows).toHaveLength(1);
    expect(texts.join(' ')).not.toContain('FOR UPDATE');
  } finally { spy.mockRestore(); }
});


dbTest('discardable held read does not wait for a concurrent mount writer', async () => {
  const f = await heldFixture();
  await pg.begin(async (writer) => {
    await writer`SELECT id FROM volume_mounts WHERE id = ${f.mount} FOR UPDATE`;
    // A real concurrent writer holds the row: read-only speculation must see
    // committed data without waiting. The ordinary late path must still lock.
    await db.transaction(async (reader) => {
      await reader.execute(sql`SET LOCAL lock_timeout = '100ms'`);
      const ctx = await mounts.mountedStartContext(reader, f.id, host, true);
      expect(ctx.data.rows).toHaveLength(1);
    });
  });
});
