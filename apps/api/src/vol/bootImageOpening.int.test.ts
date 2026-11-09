// START's carried mount identities are not boot authority: settlement still
// resolves the current volume head, and enqueue still reads/locks live mounts.
import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { db } from '../db/client';
import * as opening from '../sandboxStartOpening';
import { bootImageMountColumns, bootImageMountWhere, type BootImageMount } from './bootImageOpening';
import * as mounts from './mounts';
import { newCommitId, newMountId, newVolumeId } from './paths';
import { sandboxesRoute } from '../api/sandboxes';
import { sandboxVolumesRoute } from '../api/volumes';
import { K, setConfig } from '../config';
import * as billing from '../billingGate';
import { roundTrips } from '../test/roundTrips';

const pg = intPg();
const FP = 'b'.repeat(64), sha = 'c'.repeat(64);
let org = '', other = '', host = '', tpl = '';
const ids: string[] = [], vols: string[] = [];
const flags = [K.VOLUMES_ENABLED, K.VOL_V1_ENABLED] as const;
let savedFlags: Array<{ key: string; value: unknown }> = [];
let beforeRoute: (id: string) => Promise<void> = async () => {};
let stale = false;
let clock = 0;
let ready = Promise.resolve();
let seen: readonly BootImageMount[] | undefined;
let settleCalls = 0;
let settleWaitMs = 0;
const realSettle = mounts.settleBootImages;
const store = opening.createStartOpeningStore((org, id, cross) => {
  const answer = opening.readSandboxStartOpening(org, id, cross);
  ready = answer.then(() => {}); return answer;
}, () => clock);
const spies: Array<{ mockRestore(): void }> = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: org, apiKeyId: null, orgRole: 'owner' });
  if (c.req.path.endsWith('/start')) {
    clock = performance.now(); store.prefetch(c.req.raw, org); await ready;
    await beforeRoute(c.req.path.split('/')[3]!);
    // +1: (a + 250) - a rounds below 250 for many fractional clocks (3.6% under 10 s), which read as fresh.
    if (stale) clock += opening.START_OPENING_REUSE_MS + 1;
  }
  await next();
});
app.route('/v1/sandboxes', sandboxVolumesRoute);
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const start = (id: string) => app.request(`/v1/sandboxes/${id}/start`, { method: 'POST' });
const command = async (id: string) => (await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.start'`)[0]?.payload;

async function sandbox(state = 'stopped', owner = org) {
  const id = await makeSandbox(pg, { orgId: owner, hostId: host, templateId: tpl }, { state }); ids.push(id);
  await pg`UPDATE sandboxes SET cpu = 1, ram_mb = 512, disk_gb = 2, region = 'test-dc',
    vsock_cid = ${880000 + ids.length}, internal_ip = ${`10.42.19.${ids.length + 10}`},
    started_at = now() - interval '1 day', stopped_at = now() - interval '1 hour' WHERE id = ${id}`;
  return id;
}
async function volume() {
  const id = newVolumeId(), c1 = newCommitId(), c2 = newCommitId(); vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes,
    storage_config_fingerprint, gateway_host_id, vol_format, commit_seq, sync_mode)
    VALUES (${id}, ${org}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${host}, 1, 2, 'drive')`;
  for (const [i, c] of [c1, c2].entries()) await pg`INSERT INTO volume_commits
    (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
    VALUES (${c}, ${id}, ${org}, ${i + 1}, true, 'init', 'system', ${sha}, ${sha}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${c1} WHERE id = ${id}`;
  return { id, c1, c2 };
}
async function mount(sbx: string, v: Awaited<ReturnType<typeof volume>>, opts: {
  sub?: string; required?: boolean; pinned?: boolean; ended?: boolean; served?: string | null;
} = {}) {
  const id = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path,
    state, generation, mounted_commit_id, pinned_commit_id, required, unmounted_at)
    VALUES (${id}, ${v.id}, ${org}, ${sbx}, ${host}, ${`/data/${id}`}, ${opts.sub ?? '/Folder'}, 'parked', 1,
    ${opts.served === undefined ? v.c1 : opts.served}, ${opts.pinned ? v.c1 : null}, ${opts.required ?? true}, ${opts.ended ? new Date() : null})`;
  return id;
}
async function image(v: string, c: string, sub = '/Folder') {
  await pg`INSERT INTO volume_subimages (volume_id, commit_id, sub_path, image_sha, index_sha, size_bytes)
    VALUES (${v}, ${c}, ${sub}, ${sha}, ${sha}, 1024)`;
}
const derivations = async (v: string) => pg`SELECT payload FROM host_commands WHERE op = 'volume.gateway.subimage' AND payload->>'volumeId' = ${v}`;

beforeAll(async () => {
  if (!DB_READY) return;
  savedFlags = await pg`SELECT key, value FROM app_config WHERE key IN ${pg([...flags])}` as any;
  for (const key of flags) await setConfig(key, true, 'bootImageOpening.int');
  org = await makeOrg(pg); other = await makeOrg(pg); host = await makeHost(pg, { state: 'ready' }); tpl = await makeTemplate(pg);
  await pg`UPDATE hosts SET cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000,
    cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
    family = ${`boot_open_${process.pid}`}, region = 'test-dc', vol_v = 14, vol_config_fingerprint = ${FP},
    secret_policy_v = 3, internal_ip = '127.0.0.1', proxy_reachable = true, last_heartbeat = now(),
    metadata = ${pg.json({ s3Configured: true, cpu_used_pct: 1, mem_used_pct: 1 })} WHERE id = ${host}`;
  await pg`UPDATE templates SET guest_caps = ${pg.json([mounts.GUEST_VOL_CAP])}, guest_caps_at = now() WHERE id = ${tpl}`;
  spies.push(spyOn(opening, 'consumeSandboxStartOpening').mockImplementation(store.consume));
  spies.push(spyOn(mounts, 'settleBootImages').mockImplementation(async (id, _wait, rows) => {
    settleCalls++; seen = rows; await realSettle(id, settleWaitMs, rows);
  }));
});
afterAll(async () => {
  for (const spy of spies) spy.mockRestore();
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM host_commands WHERE host_id = ${host}`;
  await pg`DELETE FROM volume_mounts WHERE org_id = ${org}`;
  for (const id of vols) {
    await pg`DELETE FROM volume_subimages WHERE volume_id = ${id}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${id}`;
    await pg`DELETE FROM volumes WHERE id = ${id}`;
  }
  for (const id of ids) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${tpl}`; await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg, org); await cleanupOrg(pg, other);
  for (const key of flags) {
    const before = savedFlags.find(f => f.key === key);
    if (before) await setConfig(key, before.value, 'bootImageOpening.int restore');
    else { await setConfig(key, false, 'bootImageOpening.int restore'); await pg`DELETE FROM app_config WHERE key = ${key}`; }
  }
  await pg.end();
});

dbTest('real prepared projection equals fresh settlement selection, including all exclusions and null served commit', async () => {
  const id = await sandbox(), foreign = await sandbox('stopped', other), v = await volume();
  await mount(id, v); await mount(id, v, { sub: '/Second', served: null });
  await mount(id, v, { required: false }); await mount(id, v, { pinned: true });
  await mount(id, v, { ended: true }); await mount(id, v, { sub: '' }); await mount(foreign, v);
  const fresh = await db.select(bootImageMountColumns).from((await import('../db/schema')).volumeMounts).where(bootImageMountWhere(id));
  const row = await opening.readSandboxStartOpening(org, id);
  expect(row?.bootImageMounts).toEqual(expect.arrayContaining(fresh)); expect(row?.bootImageMounts.length).toBe(2);
  expect(row?.bootImageMounts.some(m => m.mountedCommitId === null)).toBe(true);
  expect(await opening.readSandboxStartOpening(other, id)).toBeUndefined();
  expect((await opening.readSandboxStartOpening(other, id, true))?.bootImageMounts).toEqual(row?.bootImageMounts);
  expect((await opening.readSandboxStartOpening(org, await sandbox()))?.bootImageMounts).toEqual([]);
});

dbTest('empty supplied opening does not re-read; standalone omitted opening keeps its fresh query', async () => {
  const id = await sandbox();
  expect((await roundTrips(() => realSettle(id, 0, []))).stmts).toEqual([]);
  const fallback = await roundTrips(() => realSettle(id, 0));
  expect(fallback.stmts.length).toBe(1); expect(fallback.stmts[0]!.sql).toContain('volume_mounts');
});

dbTest('carried identities resolve the current head, and still request missing required images', async () => {
  const id = await sandbox(), v = await volume(); await mount(id, v, { served: null });
  const row = await opening.readSandboxStartOpening(org, id);
  await pg`UPDATE volumes SET head_commit_id = ${v.c2} WHERE id = ${v.id}`;
  await realSettle(id, 0, row!.bootImageMounts);
  const derives = await derivations(v.id);
  expect(derives.length).toBe(1); expect(derives[0]!.payload.commit.commitId).toBe(v.c2);
});

dbTest('last-served image fallback avoids a derive even after head advances', async () => {
  const id = await sandbox(), v = await volume(); await mount(id, v); await image(v.id, v.c1);
  const row = await opening.readSandboxStartOpening(org, id);
  await pg`UPDATE volumes SET head_commit_id = ${v.c2} WHERE id = ${v.id}`;
  await realSettle(id, 0, row!.bootImageMounts);
  expect((await derivations(v.id)).length).toBe(0);
});

dbTest('route carries required folder mounts through settlement before enqueue; missing images stay visibly held', async () => {
  const id = await sandbox(), v = await volume(); await mount(id, v, { served: null });
  const r = await start(id); expect(r.status, await r.clone().text()).toBe(200);
  expect(seen).toEqual([{ volumeId: v.id, orgId: org, subPath: '/Folder', mountedCommitId: null }]);
  expect((await derivations(v.id)).length).toBe(1);
  expect((await command(id)).volMounts ?? []).toEqual([]);
  const [row] = await pg`SELECT state, error_code, required FROM volume_mounts WHERE sandbox_id = ${id}`;
  expect(row).toMatchObject({ state: 'pending', error_code: 'sub_path_deriving', required: true });
});

dbTest('required image settlement is awaited before the start command can enqueue', async () => {
  const id = await sandbox(), v = await volume(); await mount(id, v, { served: null });
  settleWaitMs = 2000;
  const response = start(id);
  try {
    for (let i = 0; i < 100 && !(await derivations(v.id)).length; i++) await Bun.sleep(10);
    expect((await derivations(v.id)).length).toBe(1);
    expect(await command(id)).toBeUndefined();
    await image(v.id, v.c1);
    expect((await response).status).toBe(200);
    expect((await command(id)).volMounts.length).toBe(1);
  } finally { settleWaitMs = 0; await response; }
});

for (const state of ['archived', 'failed-start']) dbTest(`${state} enters the same required image gate before credit refusal`, async () => {
  const id = await sandbox(state), v = await volume(); await mount(id, v, { served: null });
  // Refuse after the gate so archived starts need no stand-in unarchive host.
  const credit = spyOn(billing, 'creditGateBlockReason').mockResolvedValue('insufficient_credits');
  try {
    const n = settleCalls;
    const r = await start(id);
    expect(r.status, await r.clone().text()).toBe(402);
    expect(settleCalls).toBe(n + 1); expect((await derivations(v.id)).length).toBe(1);
    expect(await command(id)).toBeUndefined();
  } finally { credit.mockRestore(); }
});

dbTest('a stopping opening re-reads folder identities when the stop settles', async () => {
  const id = await sandbox('stopping'), v = await volume(); await image(v.id, v.c1);
  beforeRoute = async () => { await mount(id, v); await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${id}`; };
  try {
    expect((await start(id)).status).toBe(200);
    expect(seen?.map(m => m.volumeId)).toEqual([v.id]);
    expect((await command(id)).volMounts.length).toBe(1);
  } finally { beforeRoute = async () => {}; }
});

dbTest('an expired auth opening falls back to the fresh folder set', async () => {
  const id = await sandbox(), v = await volume(); await image(v.id, v.c1);
  beforeRoute = async () => { await mount(id, v); }; stale = true;
  try { expect((await start(id)).status).toBe(200); expect(seen?.map(m => m.volumeId)).toEqual([v.id]); }
  finally { beforeRoute = async () => {}; stale = false; }
});

dbTest('a detached opening mount is not resurrected by the live enqueue path', async () => {
  const id = await sandbox(), v = await volume(); const mid = await mount(id, v); await image(v.id, v.c1);
  beforeRoute = async () => { await pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE id = ${mid}`; };
  try {
    expect((await start(id)).status).toBe(200); expect(seen?.length).toBe(1);
    expect((await command(id)).volMounts ?? []).toEqual([]);
    expect((await pg`SELECT state FROM volume_mounts WHERE id = ${mid}`)[0]!.state).toBe('unmounted');
  } finally { beforeRoute = async () => {}; }
});

dbTest('native attach cannot add a required folder to the stopped set between opening and settlement', async () => {
  const id = await sandbox(), v = await volume();
  const r = await app.request(`/v1/sandboxes/${id}/volumes/data`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ volume: v.id, mount_path: '/data', subdir: '/Folder' }) });
  expect(r.status).toBe(409); expect((await r.json() as any).code).toBe('sandbox_not_running');
  expect((await opening.readSandboxStartOpening(org, id))?.bootImageMounts).toEqual([]);
});

dbTest('already-running and missing boxes never enter image settlement', async () => {
  const id = await sandbox('running'), v = await volume(); await mount(id, v);
  const n = settleCalls;
  expect((await start(id)).status).toBe(200); expect((await start(id + '_missing')).status).toBe(404);
  expect(settleCalls).toBe(n); expect((await derivations(v.id)).length).toBe(0);
});
