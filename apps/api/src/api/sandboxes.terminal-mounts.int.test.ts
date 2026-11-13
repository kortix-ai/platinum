// Private mount passes may consume a server-resolved host, but JS boot bytes
// must use its concrete identity only AFTER successful optional-lock recovery.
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
const templateName = `terminal-mounts-${process.pid}`;
const fp = 'd'.repeat(64);
const flags = [K.VOL_NODE_SHARE, K.VOL_NODE_SHARE_DRAIN, K.ORG_OVERRIDES, K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX, K.BILLING_ENFORCED];
let saved: any[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, apiKeyId: 'terminal-mounted-key', scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
function create(opts: { optional?: boolean; name?: string; key?: string; two?: boolean; share?: string; fallback?: string } = {}) {
  const name = opts.name ?? `private-${process.pid}-${++seq}`;
  const key = opts.key ?? `key-${name}`;
  const m = { volume: vol, required: !opts.optional, share: opts.share ?? 'node', ...(opts.fallback ? { share_fallback: opts.fallback } : {}) };
  return app.request('/v1/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key },
    body: JSON.stringify({ template: templateName, name, cpu: 1, ram_mb: 512, disk_gb: 2, wait: false,
      volumes: { '/data': m, ...(opts.two ? { '/other': m } : {}) } }),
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
    metadata = ${pg.json({ s3Configured: true, cpu_used_pct: 1, mem_used_pct: 1, load1: 0, guestCaps: ['vol'], volChunkV: 1 })} WHERE id = ${host}`;
  vol = newVolumeId(); head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, gateway_host_id, vol_format, commit_seq, sync_mode, delete_with_sandbox)
    VALUES (${vol}, ${org}, ${vol.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${fp}, ${host}, 1, 1, 'drive', false)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
    VALUES (${head}, ${vol}, ${org}, 1, true, 'init', 'system', ${'1'.repeat(64)}, ${'2'.repeat(64)}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${vol}`;
  saved = await pg`SELECT key, value FROM app_config WHERE key = ANY(${flags})`;
  await setConfig(K.ORG_OVERRIDES, { ...(saved.find(r => r.key === K.ORG_OVERRIDES)?.value ?? {}), [org]: { tier: 'enterprise', inflight: 1000 } }, 'terminal-mounts');
  for (const k of [K.SPAWN_SKIP_LOCK_UNLIMITED_ORGS, K.SPAWN_RESERVE_BEFORE_TX, K.COLLAPSE_SPAWN_TX]) await setConfig(k, true, 'terminal-mounts');
  for (const k of [K.BILLING_ENFORCED, K.VOL_NODE_SHARE, K.VOL_NODE_SHARE_DRAIN]) await setConfig(k, false, 'terminal-mounts');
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
for (const fallback of [undefined, 'private']) dbTest(`terminal platform-off node mounts fallback=${fallback} commit concrete host and byte-complete boot entries`, async () => {
  const reserve = spyOn(scheduler, 'reserveHost');
  try {
    const r = await create({ optional: true, two: true, fallback }); expect(r.status, await r.clone().text()).toBe(201);
    expect(reserve).not.toHaveBeenCalled();
    const id = (await r.json() as any).id;
    const [s] = await pg`SELECT s.host_id, c.host_id AS command_host, c.payload FROM sandboxes s JOIN host_commands c ON c.sandbox_id = s.id WHERE s.id = ${id}`;
    expect(s.host_id).toBe(host); expect(s.command_host).toBe(host);
    expect(s.payload.volMounts.map((m: any) => m.mountPath)).toEqual(['/data', '/other']);
    expect(s.payload.volMounts.every((m: any) => m.commit.commitId === head)).toBe(true);
    expect(JSON.stringify(s.payload)).not.toContain('queryChunks');
    expect((await pg`SELECT host_id FROM volume_mounts WHERE sandbox_id = ${id}`).every(r => r.host_id === host)).toBe(true);
    expect((await counts()).admissions).toBe(0);
    expect((await pg`SELECT required, share_requested, share_effective, share_fallback_reason FROM volume_mounts WHERE sandbox_id = ${id}`).every(r => r.required === false && r.share_requested === 'node' && r.share_effective === 'private' && r.share_fallback_reason === 'flag_off')).toBe(true);
  } finally { reserve.mockRestore(); }
});
dbTest('mounted terminal keyed replay and mismatch preserve exactly one durable create', async () => {
  const name = `replay-${process.pid}-${++seq}`, key = `k-${name}`;
  const r = await create({ name, key, optional: true }); expect(r.status).toBe(201);
  const before = await counts();
  const replay = await create({ name, key, optional: true }); expect(replay.status).toBe(200);
  expect((await replay.json() as any).id).toBe((await r.json() as any).id);
  expect(await counts()).toEqual(before);
  expect((await create({ name, key, optional: false })).status).toBe(422);
  expect(await counts()).toEqual(before);
});
dbTest('ownership-changing mounts retain concrete-host external reservation', async () => {
  await pg`UPDATE volumes SET delete_with_sandbox = true WHERE id = ${vol}`;
  const reserve = spyOn(scheduler, 'reserveHost');
  try {
    const r = await create({ optional: true }); expect(r.status, await r.clone().text()).toBe(201);
    expect(reserve).toHaveBeenCalledTimes(1);
  } finally { reserve.mockRestore(); await pg`UPDATE volumes SET delete_with_sandbox = false WHERE id = ${vol}`; }
});
for (const retryable of [false, true]) dbTest(`mounted downstream SQL failure retryable=${retryable} preserves pass atomicity`, async () => {
  const real = commands.enqueueSpawnAndCommit, before = await counts();
  const [capacity] = await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`;
  let calls = 0;
  const enqueue = spyOn(commands, 'enqueueSpawnAndCommit').mockImplementation(async (args, tx, dispatched) => {
    if (++calls === 1) await tx.execute((await import('drizzle-orm')).sql.raw(`DO $$ BEGIN RAISE EXCEPTION 'mounted terminal failure' USING ERRCODE = '${retryable ? '40001' : '22012'}'; END $$`));
    return real(args, tx, dispatched);
  });
  try {
    const r = await create({ optional: true }); expect(r.status, await r.clone().text()).toBe(retryable ? 201 : 500);
    expect(calls).toBe(retryable ? 2 : 1);
    const n = Number(retryable);
    expect(await counts()).toEqual({ boxes: before.boxes+n, anchors: before.anchors+n, commands: before.commands+n, mounts: before.mounts+n, keys: before.keys+n, admissions: 0 });
    expect((await pg`SELECT cpu_allocated FROM hosts WHERE id = ${host}`)[0].cpu_allocated).toBe(capacity.cpu_allocated+n);
  } finally { enqueue.mockRestore(); }
});
for (const landed of [false, true]) dbTest(`mounted lost terminal COMMIT acknowledgement landed=${landed} never retries or wakes`, async () => {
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
    const r = await create({ optional: true }); expect(r.status).toBe(500); expect(calls).toBe(1);
    expect(signal).not.toHaveBeenCalled();
    const n = Number(landed);
    expect(await counts()).toEqual({ boxes: before.boxes+n, anchors: before.anchors+n, commands: before.commands+n, mounts: before.mounts+n, keys: before.keys+n, admissions: 0 });
  } finally { enqueue.mockRestore(); signal.mockRestore(); }
});
dbTest('mounted terminal distinct keys same name retain one winner and rollback every loser', async () => {
  const name = `race-${process.pid}-${++seq}`, before = await counts();
  const rs = await Promise.all([1, 2, 3].map(i => create({ name, key: `race-${name}-${i}`, optional: true })));
  expect(rs.map(r => r.status).sort()).toEqual([201, 409, 409]);
  expect(await counts()).toEqual({ boxes: before.boxes + 1, anchors: before.anchors + 1, commands: before.commands + 1, mounts: before.mounts + 1, keys: before.keys + 1, admissions: 0 });
});
async function withVolumeLock<T>(fn: () => Promise<T>): Promise<T> {
  let unlock!: () => void, locked!: () => void;
  const ready = new Promise<void>(r => { locked = r; });
  const release = new Promise<void>(r => { unlock = r; });
  const held = pg.begin(async t => { await t`SELECT pg_advisory_xact_lock(hashtext(${`rootvol:${vol}`}))`; locked(); await release; });
  await ready;
  try { return await fn(); } finally { unlock(); await held; }
}
dbTest('terminal optional lock timeout recovers child scope and commits a held mount with no device', async () => {
  const reserve = spyOn(scheduler, 'reserveHost');
  try {
    await withVolumeLock(async () => {
      const r = await create({ optional: true }); expect(r.status, await r.clone().text()).toBe(201);
      expect(reserve).not.toHaveBeenCalled();
      const id = (await r.json() as any).id;
      const [m] = await pg`SELECT host_id, retry_at, error_code FROM volume_mounts WHERE sandbox_id = ${id}`;
      expect(m.host_id).toBe(host); expect(m.retry_at).not.toBeNull(); expect(m.error_code).toBe('volume_locked');
      const [c] = await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${id}`;
      // Held-only creates have no boot devices; the ordinary replayKnown
      // path omits volMounts rather than emitting an empty device list.
      expect(c.payload.volMounts).toBeUndefined();
    });
  } finally { reserve.mockRestore(); }
}, 15000);

for (const extra of [{ optional: false }, { optional: true, share: 'private' }, { optional: true, fallback: 'refuse' }]) dbTest(`nonterminal mount eligibility ${JSON.stringify(extra)}`, async () => {
  const reserve = spyOn(scheduler, 'reserveHost');
  try {
    const r = await create(extra); expect(r.status, await r.clone().text()).toBe(201);
    expect(reserve).toHaveBeenCalledTimes(1);
    if (extra.fallback === 'refuse') {
      const id = (await r.json() as any).id;
      const [m] = await pg`SELECT error_code, retry_at FROM volume_mounts WHERE sandbox_id = ${id}`;
      expect(m.error_code).toBe('share_unavailable'); expect(m.retry_at).not.toBeNull();
    }
  } finally { reserve.mockRestore(); }
});

dbTest('node-enabled optional requests retain ordinary concrete-host placement', async () => {
  await setConfig(K.VOL_NODE_SHARE, true, 'terminal-node-on');
  const reserve = spyOn(scheduler, 'reserveHost');
  try {
    const r = await create({ optional: true }); expect(r.status, await r.clone().text()).toBe(201);
    expect(reserve).toHaveBeenCalledTimes(1);
  } finally { reserve.mockRestore(); await setConfig(K.VOL_NODE_SHARE, false, 'terminal-node-off'); }
});
