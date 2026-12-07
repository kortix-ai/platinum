// Required legacy-array private mounts retain whole-create atomicity and ordinary boot bytes.
import { beforeAll, afterAll, beforeEach, expect, spyOn } from 'bun:test';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();
const { Hono } = await import('hono');
const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { makeOrg, makeHost, makeTemplate, cleanupOrg } = await import('../test/factories');
const { K, setConfig } = await import('../config');
const scheduler = await import('../scheduler');
const commands = await import('../hostCommandPolicy');
const wake = await import('../commandWake');
const { sandboxesRoute } = await import('./sandboxes');
const { newCommitId, newVolumeId } = await import('../vol/paths');
const { __resetBucketsForTest } = await import('../rateLimit');
const { flushAudit } = await import('../audit');
const pg = intPg();
let org = '', host = '', tpl = '', vol = '', head = '', seq = 0;
const templateName = `required-plan-${process.pid}`;
const fp = 'd'.repeat(64);
const flags = [K.ORG_OVERRIDES, K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX, K.BILLING_ENFORCED];
let saved: any[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, apiKeyId: 'terminal-mounted-key', scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
function create(opts: { name?: string; key?: string; two?: boolean } = {}) {
  const name = opts.name ?? `private-${process.pid}-${++seq}`;
  const key = opts.key ?? `key-${name}`;
  return app.request('/v1/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key },
    body: JSON.stringify({ template: templateName, name, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false,
      volumes: [{ volume_id: vol, mount_path: '/data' }, ...(opts.two ? [{ volume_id: vol, mount_path: '/other' }] : [])] }),
  });
}
async function counts() {
  const [r] = await pg`SELECT
    (SELECT count(*)::int FROM sandboxes WHERE org_id = ${org}) AS boxes,
    (SELECT count(*)::int FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})) AS anchors,
    (SELECT count(*)::int FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})) AS commands,
    (SELECT count(*)::int FROM volume_mounts WHERE org_id = ${org}) AS mounts,
    (SELECT count(*)::int FROM sandbox_idempotency_keys WHERE org_id = ${org}) AS keys,
    (SELECT count(*)::int FROM sandbox_spawn_admissions WHERE org_id = ${org}) AS admissions`;
  return r;
}
beforeEach(() => __resetBucketsForTest());
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); host = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  tpl = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET org_id = ${org}, name = ${templateName}, manifest_s3_key = ${`templates/${tpl}/manifest.json`} WHERE id = ${tpl}`;
  await pg`UPDATE hosts SET vol_v = 14, vol_config_fingerprint = ${fp}, cpu_total = 1000, ram_total_mb = 1048576,
    disk_total_gb = 100000, proxy_reachable = true, last_heartbeat = now(),
    metadata = ${pg.json({ volChunkV: 1, s3Configured: true, cpu_used_pct: 1, mem_used_pct: 1, load1: 0, guestCaps: ['vol'] })} WHERE id = ${host}`;
  vol = newVolumeId(); head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, gateway_host_id, vol_format, commit_seq, sync_mode, delete_with_sandbox)
    VALUES (${vol}, ${org}, ${vol.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${fp}, ${host}, 2, 1, 'drive', false)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
    VALUES (${head}, ${vol}, ${org}, 1, true, 'init', 'system', ${'1'.repeat(64)}, ${'2'.repeat(64)}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${vol}`;
  saved = await pg`SELECT key, value FROM app_config WHERE key = ANY(${flags})`;
  await setConfig(K.ORG_OVERRIDES, { ...(saved.find(r => r.key === K.ORG_OVERRIDES)?.value ?? {}), [org]: { tier: 'enterprise', inflight: 1000 } }, 'terminal-mounts');
  for (const k of [K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX]) await setConfig(k, true, 'terminal-mounts');
  for (const k of [K.BILLING_ENFORCED]) await setConfig(k, false, 'terminal-mounts');
});
afterAll(async () => {
  if (!DB_READY) return pg.end();
  await flushAudit();
  await pg`DELETE FROM volume_mounts WHERE org_id = ${org}`;
  await pg`DELETE FROM volume_commits WHERE volume_id = ${vol}`;
  await pg`DELETE FROM volumes WHERE id = ${vol}`;
  await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${org}`;
  await pg`DELETE FROM sandbox_spawn_admissions WHERE org_id = ${org}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`; await pg`DELETE FROM hosts WHERE id = ${host}`;
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
  for (const k of flags) {
    const r = saved.find(r => r.key === k);
    if (r) await setConfig(k, r.value, 'terminal-mounts-restore'); else await pg`DELETE FROM app_config WHERE key = ${k}`;
  }
  await pg.end();
});
// The terminal plan replaces a reply barrier, not the authoritative SQL checks.
const terminalMounts = await import('../vol/terminalCreateMounts');
const { sql } = await import('drizzle-orm');
const { inOrder } = await import('../db/pipeline');
const { db } = await import('../db/client');
const { volMountsForCommand } = await import('../vol/mounts');

dbTest('required plain private mounts carry exactly the ordinary boot payload', async () => {
  const reserve = spyOn(scheduler, 'reserveHost');
  try {
  const r = await create({ two: true }); expect(r.status, await r.clone().text()).toBe(201);
  expect(reserve).not.toHaveBeenCalled();
  const id = (await r.json() as any).id;
  const rows = await pg`SELECT required, share_requested, share_effective, share_fallback_reason FROM volume_mounts WHERE sandbox_id = ${id}`;
  expect(rows.length).toBe(2);
  expect(rows.every(m => m.required && m.share_requested === null && m.share_effective === null && m.share_fallback_reason === null)).toBe(true);
  const [c] = await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${id}`;
  const ordinary = await db.transaction(tx => volMountsForCommand(tx, id, host, 'sandbox.create', true));
  expect(c.payload.volMounts).toEqual(ordinary.volMounts);
  } finally { reserve.mockRestore(); }
});

for (const changed of ['bytes', 'commit-id', 'whole-folder', 'volume-mode']) dbTest(`optimistic plan ${changed} refusal fully rolls back then uses ordinary mount preparation`, async () => {
  const real = terminalMounts.terminalCreateMountPlan, before = await counts();
  const [capacity] = await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`;
  let attempts = 0;
  const planner = spyOn(terminalMounts, 'terminalCreateMountPlan').mockImplementation((id, org, host, prepared) => {
    attempts++;
    const stale = prepared.map(p => ({ ...p, vol: { ...p.vol }, commit: { ...p.commit } }));
    if (changed === 'bytes') stale[0]!.commit.imageSha = 'a'.repeat(64);
    if (changed === 'commit-id') stale[0]!.commit.commitId = newCommitId();
    if (changed === 'whole-folder') stale[0]!.commit.subPath = 'not-this-whole-volume';
    if (changed === 'volume-mode') stale[0]!.vol.syncMode = 'git';
    return real(id, org, host, stale);
  });
  try {
    const r = await create({}); expect(r.status, await r.clone().text()).toBe(201);
    expect(attempts).toBe(1);
    const id = (await r.json() as any).id;
    const [c] = await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${id}`;
    expect(c.payload.volMounts[0].commit).toEqual({ commitId: head, imageSha: '1'.repeat(64), indexSha: '2'.repeat(64), sizeBytes: 1073741824 });
    expect(await counts()).toEqual({ boxes: before.boxes+1, anchors: before.anchors+1, commands: before.commands+1, mounts: before.mounts+1, keys: before.keys+1, admissions: 0 });
    expect((await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`)[0].cpu_allocated).toBe(capacity.cpu_allocated+1);
  } finally { planner.mockRestore(); }
});

for (const v of [2, 16, 20]) dbTest(`terminal mount policy selects live host vol_v=${v}, not an opening capability`, async () => {
  const real = terminalMounts.writeTerminalCreateMounts;
  const write = spyOn(terminalMounts, 'writeTerminalCreateMounts').mockImplementation((tx, plan) => {
    const [update] = inOrder(tx, [sql`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 1}'::jsonb, vol_v = ${v} WHERE id = (SELECT host_id FROM sandboxes WHERE id = ${plan.sandboxId})`]);
    update!.catch(() => {});
    const mounted = real(tx, plan);
    return Promise.allSettled([update, mounted]).then(results => {
      for (const r of results) if (r.status === 'rejected') throw r.reason;
    });
  });
  try {
    const r = await create({}); expect(r.status, await r.clone().text()).toBe(201);
    const id = (await r.json() as any).id;
    const [c] = await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${id}`;
    expect(c.payload.volMounts).toEqual((await db.transaction(tx => volMountsForCommand(tx, id, host, 'sandbox.create', true))).volMounts);
  } finally { write.mockRestore(); await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 1}'::jsonb, vol_v = 14 WHERE id = ${host}`; }
});

dbTest('a queued late SQL error before terminal COMMIT leaves no optimistic create residue', async () => {
  const real = terminalMounts.writeTerminalCreateMounts, before = await counts();
  const [capacity] = await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`;
  let calls = 0;
  const write = spyOn(terminalMounts, 'writeTerminalCreateMounts').mockImplementation((tx, plan) => {
    calls++;
    const mounted = real(tx, plan);
    const [bad] = inOrder(tx, [sql`SELECT 1 / 0`]);
    bad!.catch(() => {});
    return Promise.allSettled([mounted, bad]).then(results => {
      for (const r of results) if (r.status === 'rejected') throw r.reason;
    });
  });
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const r = await create({}); expect(r.status).toBe(500);
    expect(calls).toBe(1); expect(signal).not.toHaveBeenCalled();
    expect(await counts()).toEqual(before);
    expect((await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`)[0].cpu_allocated).toBe(capacity.cpu_allocated);
  } finally { write.mockRestore(); signal.mockRestore(); }
});

// Required mounts must never become held devices after a lock timeout.
dbTest('required lock timeout rolls back every terminal write then returns503', async () => {
  const before = await counts();
  const [capacity] = await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`;
  let unlock!: () => void, ready!: () => void;
  const locked = new Promise<void>(r => { ready = r; });
  const released = new Promise<void>(r => { unlock = r; });
  const holding = pg.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`rootvol:${vol}`}))`;
    ready(); await released;
  });
  await locked;
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const r = await create(); expect(r.status, await r.clone().text()).toBe(503);
    expect((await r.json() as any).code).toBe('volume_locked');
    expect(signal).not.toHaveBeenCalled(); expect(await counts()).toEqual(before);
    expect((await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`)[0].cpu_allocated).toBe(capacity.cpu_allocated);
  } finally { unlock(); await holding; signal.mockRestore(); }
}, 15000);

for (const retryable of [false, true]) dbTest(`required private downstream SQL failure retryable=${retryable} preserves pass atomicity`, async () => {
  const real = commands.enqueueSpawnAndCommit, before = await counts();
  const [capacity] = await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`;
  let calls = 0;
  const enqueue = spyOn(commands, 'enqueueSpawnAndCommit').mockImplementation(async (args, tx, dispatched) => {
    if (++calls === 1) await tx.execute((await import('drizzle-orm')).sql.raw(`DO $$ BEGIN RAISE EXCEPTION 'required private terminal failure' USING ERRCODE = '${retryable ? '40001' : '22012'}'; END $$`));
    return real(args, tx, dispatched);
  });
  try {
    const r = await create({}); expect(r.status, await r.clone().text()).toBe(retryable ? 201 : 500);
    expect(calls).toBe(retryable ? 2 : 1);
    const n = Number(retryable);
    expect(await counts()).toEqual({ boxes: before.boxes+n, anchors: before.anchors+n, commands: before.commands+n, mounts: before.mounts+n, keys: before.keys+n, admissions: 0 });
    expect((await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`)[0].cpu_allocated).toBe(capacity.cpu_allocated+n);
  } finally { enqueue.mockRestore(); }
});
for (const landed of [false, true]) dbTest(`required private lost terminal COMMIT acknowledgement landed=${landed} never retries or wakes`, async () => {
  const real = commands.enqueueSpawnAndCommit, before = await counts();
  let calls = 0;
  const enqueue = spyOn(commands, 'enqueueSpawnAndCommit').mockImplementation(async (args, tx, dispatched) => {
    calls++;
    const send = tx.send.bind(tx);
    tx.send = async (queries: any, opts: any) => {
      expect(opts?.commit).toBe(true);
      if (landed) await send(queries, opts);
      throw Object.assign(new Error('commit acknowledgement lost'), { code: 'CONNECTION_CLOSED' });
    };
    return real(args, tx, dispatched);
  });
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const r = await create({}); expect(r.status).toBe(500); expect(calls).toBe(1);
    expect(signal).not.toHaveBeenCalled();
    const n = Number(landed);
    expect(await counts()).toEqual({ boxes: before.boxes+n, anchors: before.anchors+n, commands: before.commands+n, mounts: before.mounts+n, keys: before.keys+n, admissions: 0 });
  } finally { enqueue.mockRestore(); signal.mockRestore(); }
});
dbTest('required private terminal distinct keys same name retain one winner and rollback every loser', async () => {
  const name = `race-${process.pid}-${++seq}`, before = await counts();
  const rs = await Promise.all([1, 2, 3].map(i => create({ name, key: `race-${name}-${i}` })));
  expect(rs.map(r => r.status).sort()).toEqual([201, 409, 409]);
  expect(await counts()).toEqual({ boxes: before.boxes + 1, anchors: before.anchors + 1, commands: before.commands + 1, mounts: before.mounts + 1, keys: before.keys + 1, admissions: 0 });
});

dbTest('required private replay preserves the durable key, rows and audit identity', async () => {
  const name = `replay-${process.pid}-${++seq}`, key = `key-${name}`;
  const first = await create({ name, key }); expect(first.status).toBe(201);
  const id = (await first.json() as any).id, before = await counts();
  const replay = await create({ name, key }); expect(replay.status).toBe(200);
  expect((await replay.json() as any).id).toBe(id); expect(await counts()).toEqual(before);
  expect((await create({ name, key, two: true })).status).toBe(422);
  expect(await counts()).toEqual(before);
  await flushAudit();
  const [audit] = await pg`SELECT count(*)::int AS n FROM audit_events WHERE org_id = ${org} AND action = 'sandbox.create' AND resource_id = ${id}`;
  expect(audit.n).toBe(1);
});

for (const exclusive of [false, true]) dbTest(`required mount rejects live ${exclusive ? 'exclusive' : 'root'} holder without residue`, async () => {
  const r = await create(); expect(r.status).toBe(201);
  const id = (await r.json() as any).id;
  await pg`UPDATE volume_mounts SET mount_path = ${exclusive ? '/data' : '/'}, exclusive = ${exclusive} WHERE sandbox_id = ${id}`;
  const before = await counts();
  const [capacity] = await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`;
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const blocked = await create(); expect(blocked.status, await blocked.clone().text()).toBe(409);
    expect((await blocked.json() as any).code).toBe(exclusive ? 'volume_in_use' : 'root_volume_in_use');
    expect(signal).not.toHaveBeenCalled(); expect(await counts()).toEqual(before);
    expect((await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`)[0].cpu_allocated).toBe(capacity.cpu_allocated);
  } finally {
    signal.mockRestore();
    await pg`UPDATE volume_mounts SET mount_path = '/data', exclusive = false WHERE sandbox_id = ${id}`;
  }
});
