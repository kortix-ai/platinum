// POST /v1/sandboxes/:id/layout (ptxp-v2 P1, §9 step 6): a stopped
// root-volume box takes an exclusive work volume and a scratch disk for its
// next start. What the migration of an existing box (main2) needs: a create
// was the only way to get either.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'f'.repeat(64);
let ORG = '', HOST = '', TPL = '';
const vols: string[] = [];

const { sandboxVolumesRoute } = await import('../api/volumes');
const { K, setConfig } = await import('../config');
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, orgRole: 'owner', apiKeyId: 'key_layout', userId: null, scopes: null }); await next(); });
app.route('/v1/sandboxes', sandboxVolumesRoute);

async function volume(root: boolean): Promise<{ id: string; name: string; head: string }> {
  const id = newVolumeId();
  const head = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, mount_path, sync_mode)
           VALUES (${id}, ${ORG}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${HOST}, 2, 1,
             ${root ? '/' : null}, ${root ? 'git' : 'drive'})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return { id, name: id.toLowerCase(), head };
}

async function rootBox(state: string) {
  const root = await volume(true);
  const R = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state });
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, generation,
             base_commit_id, mounted_commit_id, state)
           VALUES (${newMountId()}, ${root.id}, ${ORG}, ${R}, ${HOST}, '/', '', false, 1, ${root.head}, ${root.head}, ${state === 'running' ? 'mounted' : 'parked'})`;
  return R;
}

const post = async (path: string, body: unknown) => {
  const res = await app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
};

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 1}'::jsonb, vol_v = 12, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1' WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg);
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  await setConfig(K.ORG_OVERRIDES, {}, 'int-test');
  await setConfig(K.PTXP, false, 'int-test');
  for (const v of vols) {
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM sandbox_scratch_disks WHERE org_id = ${ORG}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('PTXP-only: an org without PTXP gets the unknown-route 404, whatever else it has', async () => {
  await setConfig(K.ORG_OVERRIDES, { [ORG]: { rootVolume: true, exclusiveMounts: true, scratchDisk: true } }, 'int-test');
  const R = await rootBox('stopped');
  const w = await volume(false);
  for (const body of [{ work: { volume: w.name } }, { scratch_gb: 10 }, {}]) {
    const r = await post(`/v1/sandboxes/${R}/layout`, body);
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ error: 'no such route', code: 'not_found' });
  }
  // Not even whether the sandbox exists leaks through.
  const missing = await post('/v1/sandboxes/sbx_DOESNOTEXIST000000000000/layout', { scratch_gb: 10 });
  expect(missing.status).toBe(404);
  expect(missing.body).toEqual({ error: 'no such route', code: 'not_found' });
  // The org's explicit `ptxp: false` wins over the flag being on.
  await setConfig(K.PTXP, true, 'int-test');
  await setConfig(K.ORG_OVERRIDES, { [ORG]: { rootVolume: true, exclusiveMounts: true, scratchDisk: true, ptxp: false } }, 'int-test');
  expect((await post(`/v1/sandboxes/${R}/layout`, { scratch_gb: 10 })).status).toBe(404);
  await setConfig(K.PTXP, false, 'int-test');
});

dbTest('off unless the org has the flags', async () => {
  await setConfig(K.ORG_OVERRIDES, { [ORG]: { rootVolume: true, ptxp: true } }, 'int-test');
  const R = await rootBox('stopped');
  const w = await volume(false);
  expect((await post(`/v1/sandboxes/${R}/layout`, { work: { volume: w.name } })).status).toBe(404);
  expect((await post(`/v1/sandboxes/${R}/layout`, { scratch_gb: 100 })).status).toBe(404);
});

dbTest('a stopped root-volume box takes an exclusive /work and a scratch disk for its next start; again is the same', async () => {
  await setConfig(K.ORG_OVERRIDES, { [ORG]: { rootVolume: true, exclusiveMounts: true, scratchDisk: true, ptxp: true } }, 'int-test');
  const R = await rootBox('stopped');
  const w = await volume(false);
  const r = await post(`/v1/sandboxes/${R}/layout`, { work: { volume: w.name }, scratch_gb: 100 });
  expect(r.status).toBe(200);
  expect([r.body.work.volume_id, r.body.work.path, r.body.work.exclusive, r.body.scratch_gb, r.body.applies_at]).toEqual([w.id, '/work', true, 100, 'next_start']);
  const [m] = await pg`SELECT volume_id, mount_path, exclusive, state, read_only, sub_path FROM volume_mounts WHERE sandbox_id = ${R} AND mount_path = '/work' AND unmounted_at IS NULL`;
  expect([m!.volume_id, m!.exclusive, m!.state, m!.read_only, m!.sub_path]).toEqual([w.id, true, 'parked', false, '']);
  const [s] = await pg`SELECT size_gb, state FROM sandbox_scratch_disks WHERE id = ${R}`;
  expect([s!.size_gb, s!.state]).toEqual([100, 'pending']);
  const again = await post(`/v1/sandboxes/${R}/layout`, { work: { volume: w.name }, scratch_gb: 100 });
  expect([again.status, again.body.work.mount_id]).toEqual([200, r.body.work.mount_id]);
  // The next boot carries it as the box's exclusive mount.
  const { volMountsForCommand } = await import('./mounts');
  const { db } = await import('../db/client');
  const payload = await db.transaction((tx: any) => volMountsForCommand(tx, R, HOST, 'sandbox.create', true));
  const vm = ((payload as any).volMounts as any[]).find((x) => x.mountPath === '/work');
  expect([vm?.volumeId, vm?.exclusive]).toEqual([w.id, true]);
});

dbTest('refused while the box runs, for a box without a root volume, and for a volume another sandbox mounts', async () => {
  await setConfig(K.ORG_OVERRIDES, { [ORG]: { rootVolume: true, exclusiveMounts: true, scratchDisk: true, ptxp: true } }, 'int-test');
  const running = await rootBox('running');
  const w = await volume(false);
  const r1 = await post(`/v1/sandboxes/${running}/layout`, { work: { volume: w.name } });
  expect([r1.status, r1.body.code]).toEqual([409, 'sandbox_not_stopped']);
  const plain = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  const r2 = await post(`/v1/sandboxes/${plain}/layout`, { scratch_gb: 10 });
  expect([r2.status, r2.body.code]).toEqual([409, 'not_a_root_volume_sandbox']);
  const other = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${newMountId()}, ${w.id}, ${ORG}, ${other}, ${HOST}, '/data', '', false, 1, ${w.head}, ${w.head}, 'mounted')`;
  const R = await rootBox('stopped');
  const r3 = await post(`/v1/sandboxes/${R}/layout`, { work: { volume: w.name } });
  expect(r3.status).toBe(409);
  const rows = await pg`SELECT id FROM volume_mounts WHERE sandbox_id = ${R} AND mount_path = '/work'`;
  expect(rows.length).toBe(0);
  expect((await post(`/v1/sandboxes/${R}/layout`, { scratch_gb: 999 })).status).toBe(400);
});
