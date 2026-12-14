// A block volume has one sync mode, drive, through the real routes against a
// real schema. Whatever a client sends as sync_mode ('git', 'drive',
// nothing, or anything else), the volume it creates or opens works the same
// way: POST and PUT make it drive (PUT opens it again under any other mode,
// never a 409), PATCH sync_mode is accepted and changes nothing, a private
// mount is sent the drive payload (synced into, change log), a commit is
// "save now", a head move sends the mount a volume.sync, health answers, and
// DELETE with missing_ok removes it. A fork is drive, and a mount pinned to a
// ref works on a drive volume. The database fences late Git writes
// without rejecting root disks. The test plays the host;
// object copies are stubbed.
process.env.PT_S3_BUCKET ??= 'block-drive-only-test';
process.env.PT_S3_ENDPOINT ??= 'http://127.0.0.1:9';
process.env.PT_S3_ACCESS_KEY ??= 'test';
process.env.PT_S3_SECRET_KEY ??= 'test';

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { objectStorageForFile } from '../test/objectStorage';
import { newCommitId, newVolumeId } from './paths';
objectStorageForFile();

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
let ORG = '', hostId = '', tpl = '', fp = '';
const emptyKeys: string[] = [];
const sbxIds: string[] = [];
const vols: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null, scopes: ['*'] });
  await next();
});

beforeAll(async () => {
  if (!DB_READY) return;
  const { volS3, volStorageFingerprint, __setVolCopyImpl } = await import('./s3');
  __setVolCopyImpl(async () => {});
  fp = volStorageFingerprint(volS3()!.cfg);
  ORG = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  // A current host: drive log, chunk reads (a format 2 volume's gateway).
  await pg`UPDATE hosts SET vol_v = 16, vol_config_fingerprint = ${fp}, internal_ip = '127.0.0.1', proxy_reachable = true,
             last_heartbeat = now(), metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 3}'::jsonb WHERE id = ${hostId}`;
  tpl = await makeTemplate(pg);
  const { patchOrgOverride, volLimits } = await import('../config');
  await patchOrgOverride(ORG, { set: { volMaxCount: 50 } }, 'blockDriveOnly.int');
  const { recordEmptyImage } = await import('./service');
  for (const gib of new Set([volLimits(ORG).volNewGiB, volLimits(ORG).volMaxGiB])) {
    await recordEmptyImage(fp, gib, sha('3'), sha('4'), hostId);
    emptyKeys.push(`vol.empty.${fp}.${gib}`);
  }
  const { sandboxVolumesRoute, volumesRoute } = await import('../api/volumes');
  app.route('/v1/sandboxes', sandboxVolumesRoute);
  app.route('/v1/volumes', volumesRoute);
}, 60_000);

afterAll(async () => {
  if (!DB_READY) return pg.end();
  const { __setVolCopyImpl } = await import('./s3');
  __setVolCopyImpl(null);
  const { patchOrgOverride } = await import('../config');
  await patchOrgOverride(ORG, { unset: ['volMaxCount'] }, 'blockDriveOnly.int').catch(() => {});
  if (vols.length) {
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id IN ${pg(vols)}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id IN ${pg(vols)}`;
    await pg`UPDATE volumes SET head_commit_id = NULL WHERE id IN ${pg(vols)}`;
    await pg`DELETE FROM volume_commits WHERE volume_id IN ${pg(vols)}`;
    await pg`DELETE FROM volumes WHERE id IN ${pg(vols)}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  if (emptyKeys.length) await pg`DELETE FROM region_state WHERE key IN ${pg(emptyKeys)}`;
  if (sbxIds.length) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg(sbxIds)}`;
    await pg`DELETE FROM sandboxes WHERE id IN ${pg(sbxIds)}`;
  }
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
}, 60_000);

const json = (method: string, path: string, body?: string) =>
  app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body }) });

/** A running sandbox with `volume` mounted private at /workspace (plus `extra` attach fields); the host's volume.mount payload. */
async function mount(volume: string, extra: Record<string, unknown> = {}): Promise<{ sbx: string; payload: any }> {
  const sbx = await makeSandbox(pg, { orgId: ORG, templateId: tpl, hostId }, { state: 'running' });
  sbxIds.push(sbx);
  const attaching = json('POST', `/v1/sandboxes/${sbx}/volumes/_`, JSON.stringify({ mount_path: '/workspace', volume, share: 'private', ...extra }));
  let payload: any = null;
  for (let i = 0; i < 200 && !payload; i++) {
    const done = await pg`UPDATE host_commands SET status = 'done', result = '{}'::jsonb
                           WHERE sandbox_id = ${sbx} AND op = 'volume.mount' AND status = 'pending' RETURNING id, payload`;
    for (const r of done) {
      await pg`UPDATE volume_mounts SET state = 'mounted' WHERE command_id = ${r.id}`;
      payload = r.payload;
    }
    if (!payload) await Bun.sleep(20);
  }
  const res = await attaching;
  expect(res.status, await res.clone().text()).toBe(201);
  return { sbx, payload };
}

/** A "save now": POST /v1/volumes/:v/commit, with the host finishing the mount's volume.commit. */
async function saveNow(volume: string, sbx: string): Promise<any> {
  const req = json('POST', `/v1/volumes/${volume}/commit`, '{}');
  for (let i = 0; i < 200; i++) {
    const done = await pg`UPDATE host_commands SET status = 'done', result = '{}'::jsonb, finished_at = now()
                           WHERE sandbox_id = ${sbx} AND op = 'volume.commit' AND status = 'pending' RETURNING id`;
    if (done.length) break;
    await Bun.sleep(20);
  }
  const res = await req;
  expect(res.status, await res.clone().text()).toBe(200);
  return res.json();
}

/** Head moves (another writer's merge landed); the mount is synced into. */
async function headMoves(volumeId: string, sbx: string): Promise<number> {
  const [v] = await pg`SELECT head_commit_id, commit_seq FROM volumes WHERE id = ${volumeId}`;
  const next = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, parent_id, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${next}, ${volumeId}, ${ORG}, ${Number(v!.commit_seq) + 1}, ${v!.head_commit_id}, true, 'fast', 'system', ${sha('7')}, ${sha('8')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${next}, commit_seq = commit_seq + 1 WHERE id = ${volumeId}`;
  const { scheduleDriveSync } = await import('./driveSync');
  await scheduleDriveSync(volumeId);
  const [n] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${sbx} AND op = 'volume.sync' AND status = 'pending'`;
  return n!.n;
}

/** The mount ends (its sandbox went), then DELETE ?missing_ok=true removes the volume, and a second one is a no-op. */
async function remove(volume: string, volumeId: string): Promise<void> {
  await pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE volume_id = ${volumeId}`;
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id IN ${pg(sbxIds)} AND deleted_at IS NULL`;
  const del = await json('DELETE', `/v1/volumes/${volume}?missing_ok=true`);
  expect(del.status, await del.clone().text()).toBeLessThan(300);
  const [row] = await pg`SELECT deleted_at FROM volumes WHERE id = ${volumeId}`;
  expect(row?.deleted_at ?? null).not.toBeNull();
  expect((await json('DELETE', `/v1/volumes/${volume}?missing_ok=true`)).status).toBe(204);
}

function expectDrivePayload(payload: any): void {
  expect(payload.mount.drive).toBe(true);
  expect(payload.mount.policy.driveLog).toBe(true);
  expect(payload.mount.view).toBeUndefined();
  expect(payload.mount.exclusive).toBeUndefined();
}

for (const [label, body] of [['{"sync_mode":"git"}', '{"sync_mode":"git"}'], ['{"sync_mode":"drive"}', '{"sync_mode":"drive"}'], ['{}', '{}']] as const) {
  dbTest(`PUT ${label}, then mount, save, sync, health and delete work the one way`, async () => {
    const name = `onemode-${label.replace(/[^a-z]/g, '') || 'empty'}-${Date.now().toString(36)}`;
    const created = await json('PUT', `/v1/volumes/${name}`, body);
    expect(created.status, await created.clone().text()).toBe(201);
    const v = await created.json() as any;
    vols.push(v.id);
    expect(v.type).toBe('block');
    expect(v.sync_mode).toBe('drive');
    // Opened again under every mode: the same volume, never a 409 sync_mode_mismatch.
    for (const again of ['{"sync_mode":"git"}', '{"sync_mode":"drive"}', '{}']) {
      const r = await json('PUT', `/v1/volumes/${name}`, again);
      expect(r.status).toBe(200);
      expect((await r.json() as any)).toMatchObject({ id: v.id, sync_mode: 'drive' });
    }
    // PATCH sync_mode is accepted and changes nothing.
    const patched = await json('PATCH', `/v1/volumes/${name}`, '{"sync_mode":"git"}');
    expect(patched.status).toBe(200);
    expect((await patched.json() as any).sync_mode).toBe('drive');

    const { sbx, payload } = await mount(name);
    expectDrivePayload(payload);
    const saved = await saveNow(name, sbx);
    expect(saved.head_commit_id ?? saved.commit_id).toBeTruthy();
    expect(await headMoves(v.id, sbx)).toBe(1);

    const health = await json('GET', `/v1/volumes/${name}/health?probe=false`);
    expect(health.status).toBe(200);
    expect((await health.json() as any).head.sync_mode).toBe('drive');
    await remove(name, v.id);
  }, 120_000);
}

/**
 * A block volume with an init head and no mounts. Its size is the org's new-volume size, so a fork of it is
 * not grown (service.ts forkVolume) and only copies (stubbed here).
 */
async function legacyVolume(root = false): Promise<{ id: string; name: string; head: string }> {
  const { volLimits } = await import('../config');
  const bytes = volLimits(ORG).volNewGiB * 1073741824;
  const id = newVolumeId();
  const name = `onemode-legacy-${root ? 'root' : 'drive'}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const head = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode, mount_path)
           VALUES (${id}, ${ORG}, ${name}, 'vol', 'vold', 'volume', 'available', ${bytes / 1073741824}, ${bytes}, ${fp}, ${hostId}, 2, 1, ${root ? 'git' : 'drive'}, ${root ? '/' : null})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, ${bytes}, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return { id, name, head };
}

dbTest('POST makes a drive block volume whatever sync_mode says; "git" or junk is never a 400', async () => {
  const stamp = Date.now().toString(36);
  for (const [i, mode] of (['git', 'drive', 'nope'] as const).entries()) {
    const r = await json('POST', '/v1/volumes', JSON.stringify({ name: `onemode-post-${i}-${stamp}`, sync_mode: mode }));
    expect(r.status, await r.clone().text()).toBe(201);
    const v = await r.json() as any;
    vols.push(v.id);
    // Naming a mode without a type still asks for a block volume.
    expect(v).toMatchObject({ type: 'block', sync_mode: 'drive' });
    expect((await pg`SELECT sync_mode FROM volumes WHERE id = ${v.id}`)[0]!.sync_mode).toBe('drive');
  }
  // PUT with junk is accepted too.
  const put = await json('PUT', `/v1/volumes/onemode-put-junk-${stamp}?sync_mode=nope`, '{}');
  expect(put.status, await put.clone().text()).toBe(201);
  const p = await put.json() as any;
  vols.push(p.id);
  expect(p.sync_mode).toBe('drive');
}, 60_000);

dbTest('a row inserted without sync_mode gets the column default, drive', async () => {
  const id = newVolumeId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes)
           VALUES (${id}, ${ORG}, ${`onemode-default-${Date.now().toString(36)}`}, 'vol', 'vold', 'volume', 'available', 1, 1073741824)`;
  expect((await pg`SELECT sync_mode FROM volumes WHERE id = ${id}`)[0]!.sync_mode).toBe('drive');
}, 30_000);

dbTest('a data fork of a root volume is drive', async () => {
  const src = await legacyVolume(true);
  const r = await json('POST', `/v1/volumes/${src.name}/fork`, JSON.stringify({ name: `${src.name}-f` }));
  expect(r.status, await r.clone().text()).toBe(201);
  const f = await r.json() as any;
  vols.push(f.id);
  expect(f.sync_mode).toBe('drive');
}, 60_000);

dbTest('a mount pinned to a ref of a drive volume shows its commit, and a head move passes it over', async () => {
  const { id, name, head } = await legacyVolume();
  const { sbx, payload } = await mount(name, { read_only: true, ref: head });
  expect(payload.mount.readOnly).toBe(true);
  expect(payload.mount.view).toBeUndefined();
  expect(payload.mount.commit.commitId).toBe(head);
  expect(await headMoves(id, sbx)).toBe(0);
  await remove(name, id);
}, 120_000);

dbTest('the drain guard rejects stale Git writes including when a root becomes a data volume', async () => {
  const data = await legacyVolume();
  const root = await legacyVolume(true);
  for (const id of [data.id, root.id]) {
    await expect(Promise.resolve(pg`UPDATE volumes SET mount_path = NULL, sync_mode = 'git' WHERE id = ${id}`)).rejects.toMatchObject({
      code: '23514', constraint_name: 'volumes_block_drive_ck',
    });
  }
  const recovery = await mount(root.name, { read_only: true });
  expect(recovery.payload.mount.view).toBeUndefined();
  expect(await headMoves(root.id, recovery.sbx)).toBe(0);
  // Format 1 data stays readable. A root mount of a data volume must never
  // receive a background sync, even without a root marker on the volume.
  await pg`UPDATE volumes SET vol_format = 1 WHERE id = ${data.id}`;
  const { sbx, payload } = await mount(data.name);
  expect(payload.mount.drive).toBe(true);
  expect(payload.mount.policy.format).toBeUndefined();
  await pg`UPDATE volume_mounts SET mount_path = '/' WHERE volume_id = ${data.id}`;
  expect(await headMoves(data.id, sbx)).toBe(0);
}, 120_000);
