// A CREATE NEVER FAILS BECAUSE A SHARE "node" MOUNT FELL BACK TO PRIVATE.
//
// A node mount takes no disk; a private one does, and a sandbox has room for
// volMaxMountsPerSandbox (8) of those. A client that asks for many node mounts
// cannot know that this org or host serves them private (flag_off,
// host_too_old, replica_elsewhere). Refusing its create would turn a host
// detail into a failed boot. So the fallbacks past the cap are created parked
// (still asking for node) and the create answers 201; mounts that ASKED to be
// private past the cap stay the caller's error (403).
import { expect, beforeAll, afterAll, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from '../test/factories';
import { K, setConfig } from '../config';
import { newCommitId, newVolumeId } from '../vol/paths';
import { GUEST_VOL_CAP } from '../vol/mounts';
import { sandboxesRoute } from './sandboxes';
import * as hostCommandPolicy from '../hostCommandPolicy';
import { sql } from 'drizzle-orm';
import * as commandWake from '../commandWake';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '', VOL = '';
const FP = 'd'.repeat(64);
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FLAGS = [K.VOLUMES_ENABLED, K.VOL_V1_ENABLED, K.VOL_NODE_SHARE] as const;
let flagsBefore: Array<{ key: string; value: unknown }> = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_nodefb', scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));

const create = (volumes: Record<string, unknown>) => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, volumes }),
});
const mounts = (n: number, prefix: string, extra: Record<string, unknown> = {}) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`/${prefix}${i}`, { volume: VOL, read_only: true, ...extra }]));

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  flagsBefore = await pg`SELECT key, value FROM app_config WHERE key IN ${pg(FLAGS as unknown as string[])}` as any;
  await setConfig(K.VOLUMES_ENABLED, true, 'create-node-fallback.int');
  await setConfig(K.VOL_V1_ENABLED, true, 'create-node-fallback.int');
  // Node share off: every share "node" request falls back (flag_off).
  await setConfig(K.VOL_NODE_SHARE, false, 'create-node-fallback.int');
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = 32768, disk_total_gb = 500, vol_v = 1, vol_config_fingerprint = ${FP},
                            metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: HOST });
  await pg`UPDATE templates SET org_id = ${ORG}, guest_caps = ${pg.json([GUEST_VOL_CAP])}, guest_caps_at = now() WHERE id = ${TPL}`;
  const id = newVolumeId(), head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${id}, ${ORG}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${HOST}, 1, 1, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  VOL = id.toLowerCase();
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volume_mounts WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM volume_commits WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM volumes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg`DELETE FROM app_config WHERE key IN ${pg(FLAGS as unknown as string[])}`;
  for (const r of flagsBefore) await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${r.key}, ${pg.json(r.value as any)}, 'create-node-fallback.int')`;
  await pg.end();
});

dbTest('8 private mounts + 4 share "node" mounts that fall back: 201, the 4 are created parked and still ask for node', async () => {
  const res = await create({ ...mounts(8, 'p'), ...mounts(4, 'n', { share: 'node' }) });
  expect(res.status, await res.clone().text()).toBe(201);
  const sbx = (await res.json() as any).id as string;
  const rows = await pg!`SELECT mount_path, state, share_requested, share_effective, replica_id, error FROM volume_mounts
                         WHERE sandbox_id = ${sbx} AND unmounted_at IS NULL ORDER BY mount_path`;
  expect(rows).toHaveLength(12);
  const nodeRows = rows.filter((r: any) => r.mount_path.startsWith('/n'));
  for (const r of nodeRows) {
    expect([r.state, r.share_requested, r.share_effective, r.replica_id]).toEqual(['parked', 'node', 'node', null]);
    expect(r.error).toContain('no room');
    expect(r.error).toContain('share "node" runs private here');
  }
  expect(rows.filter((r: any) => r.mount_path.startsWith('/p')).every((r: any) => r.state === 'pending')).toBe(true);
  // The boot payload carries 8 disks, not 12.
  const [cmd] = await pg!`SELECT payload FROM host_commands WHERE sandbox_id = ${sbx} AND op = 'sandbox.create'`;
  expect((cmd.payload.volMounts ?? []).length).toBe(8);
});

dbTest('fallbacks fill the room the private mounts leave: 6 private + 4 node fallbacks → 2 run private, 2 parked', async () => {
  const res = await create({ ...mounts(6, 'p'), ...mounts(4, 'n', { share: 'node' }) });
  expect(res.status, await res.clone().text()).toBe(201);
  const sbx = (await res.json() as any).id as string;
  const states = await pg!`SELECT state, share_effective FROM volume_mounts WHERE sandbox_id = ${sbx} AND mount_path LIKE '/n%' AND unmounted_at IS NULL`;
  expect(states.filter((r: any) => r.state === 'parked')).toHaveLength(2);
  expect(states.filter((r: any) => r.state === 'pending' && r.share_effective === 'private')).toHaveLength(2);
});

dbTest('9 mounts that asked to be private stay a 403 — that is the caller\'s error, nothing is created', async () => {
  const before = (await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n;
  const res = await create(mounts(9, 'p'));
  expect(res.status).toBe(403);
  expect(await res.json()).toMatchObject({ code: 'quota_exceeded', limit: 'mounts', max: 8 });
  expect((await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n).toBe(before);
});

// A caller that would rather not boot than run a mount private says so with
// share_fallback "refuse": the create answers 409 share_unavailable and
// nothing is created, no sandbox and no mount row.
dbTest('share_fallback "refuse" on a node mount that would run private: 409 share_unavailable, nothing is created', async () => {
  const sbxBefore = (await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n;
  const rowsBefore = (await pg!`SELECT count(*)::int AS n FROM volume_mounts WHERE org_id = ${ORG}`)[0].n;
  const res = await create({ ...mounts(1, 'p'), '/n0': { volume: VOL, read_only: true, share: 'node', share_fallback: 'refuse' } });
  expect(res.status, await res.clone().text()).toBe(409);
  expect(await res.json()).toMatchObject({ code: 'share_unavailable', reason: 'flag_off', share_fallback: 'refuse' });
  expect((await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n).toBe(sbxBefore);
  expect((await pg!`SELECT count(*)::int AS n FROM volume_mounts WHERE org_id = ${ORG}`)[0].n).toBe(rowsBefore);
  // The same create asking to fall back boots, the mount private with its reason.
  const ok = await create({ '/n0': { volume: VOL, read_only: true, share: 'node', share_fallback: 'private' } });
  expect(ok.status, await ok.clone().text()).toBe(201);
  const body = await ok.json() as any;
  const m = body.volume_mounts?.[0];
  expect([m?.share_effective, m?.share_fallback_reason, m?.durability]).toEqual(['private', 'flag_off', 'commit']);
});

// The same refusal on an OPTIONAL mount holds that mount and boots the rest.
// While node share is off the refusal is decided with no statement and no
// savepoint (vol/nodeShare.ts platformOffShareColumns): the create's
// transaction must still be whole after it, and the other mount written.
dbTest('share_fallback "refuse" on an optional node mount while node share is off: 201, that mount held, the other boots', async () => {
  const res = await create({
    '/req': { volume: VOL, read_only: true },
    '/opt': { volume: VOL, read_only: true, share: 'node', share_fallback: 'refuse', required: false },
  });
  expect(res.status, await res.clone().text()).toBe(201);
  const body = await res.json() as any;
  const opt = body.volume_mounts.find((m: any) => m.mount_path === '/opt');
  const req = body.volume_mounts.find((m: any) => m.mount_path === '/req');
  expect(opt).toMatchObject({ required: false, code: 'share_unavailable' });
  expect(req).toMatchObject({ required: true, code: null });
  const rows = await pg!`SELECT mount_path, required FROM volume_mounts WHERE sandbox_id = ${body.id} AND unmounted_at IS NULL ORDER BY mount_path` as any[];
  expect(rows.map((r) => r.mount_path)).toContain('/req');
  const [cmd] = await pg!`SELECT payload FROM host_commands WHERE sandbox_id = ${body.id} AND op = 'sandbox.create'` as any[];
  expect((cmd?.payload?.volMounts ?? []).map((m: any) => m.mountPath)).toEqual(['/req']);
});


dbTest('terminal mounted enqueue: failed final batch rolls back mount, sandbox and watermark together', async () => {
  const counts = async () => (await pg!`SELECT
    (SELECT count(*)::int FROM sandboxes WHERE org_id = ${ORG}) AS s,
    (SELECT count(*)::int FROM volume_mounts WHERE org_id = ${ORG}) AS m,
    (SELECT count(*)::int FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})) AS w,
    (SELECT count(*)::int FROM host_commands WHERE host_id = ${HOST}) AS c`)[0];
  const before = await counts();
  const orig = hostCommandPolicy.enqueueSpawnAndCommit;
  let calls = 0;
  const spy = spyOn(hostCommandPolicy, 'enqueueSpawnAndCommit').mockImplementation(async (args, tx, dispatched) => {
    calls++;
    const send = tx.send.bind(tx);
    tx.send = (queries, opts) => send([sql`SELECT 1/0`, ...queries], opts);
    return orig(args, tx, dispatched);
  });
  let res: Response;
  try { res = await create(mounts(1, 'atomic')); } finally { spy.mockRestore(); }
  expect(res.status).toBeGreaterThanOrEqual(500);
  expect(calls).toBe(1);
  expect(await counts()).toEqual(before);
});

dbTest('terminal mounted enqueue: rows become visible together only after the final batch', async () => {
  const orig = hostCommandPolicy.enqueueSpawnAndCommit;
  let calls = 0;
  const wake = spyOn(commandWake, 'wakeHost').mockImplementation(() => {});
  const spy = spyOn(hostCommandPolicy, 'enqueueSpawnAndCommit').mockImplementation(async (args, tx, dispatched) => {
    calls++;
    expect(wake).not.toHaveBeenCalled();
    expect(await pg!`SELECT id FROM sandboxes WHERE id = ${args.sandboxId!}`).toHaveLength(0);
    const id = await orig(args, tx, dispatched);
    expect(await pg!`SELECT id FROM sandboxes WHERE id = ${args.sandboxId!}`).toHaveLength(1);
    expect(await pg!`SELECT sandbox_id FROM sandbox_billing_watermark WHERE sandbox_id = ${args.sandboxId!}`).toHaveLength(1);
    expect(await pg!`SELECT id FROM volume_mounts WHERE sandbox_id = ${args.sandboxId!}`).toHaveLength(1);
    expect(await pg!`SELECT id FROM host_commands WHERE id = ${id}`).toHaveLength(1);
    expect(wake).not.toHaveBeenCalled();
    return id;
  });
  let res: Response;
  try {
    res = await create(mounts(1, 'atomic'));
    expect(wake.mock.calls.filter(([host]) => host === HOST)).toHaveLength(1);
  } finally { spy.mockRestore(); wake.mockRestore(); }
  expect(res.status, await res.clone().text()).toBe(201);
  expect(calls).toBe(1);
});
