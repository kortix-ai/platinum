// One sync mode for block volumes, behind its switch (config.ts oneSyncMode:
// flags.vol_one_sync_mode, limits.org_overrides[org].volOneSyncMode; default
// off), through the real routes against a real schema.
//
// Switch off (every org until an operator turns it on): sync_mode is the
// request's choice as it always was. PUT and POST honour it (absent: drive),
// PUT answers 409 sync_mode_mismatch when it differs from an existing
// volume's, PATCH changes it, a fork keeps its source's mode, a pinned mount
// on a drive volume is refused, and the converter refuses to move the org's
// volumes unless forced. The CompanyOS opens (workspace git, drive drive,
// apps with no mode) get what they always got.
//
// Switch on: whatever a client sends as sync_mode
// ('git', 'drive' or nothing), the volume it opens works the same way: PUT opens or creates it (and opens
// it again under any other mode, never a 409), a private mount is sent the
// drive payload (synced into, change log), a commit is "save now", a head
// move sends the mount a volume.sync, health answers, and DELETE with
// missing_ok removes it. A volume made before in 'git' mode keeps syncing as
// git until the converter (convertSyncMode.ts) moves it, which it does only
// while the volume is quiet; then it mounts and syncs the one way, and a
// rollback moves it back. The test plays the host; object copies are stubbed.
process.env.PT_S3_BUCKET ??= 'one-sync-mode-test';
process.env.PT_S3_ENDPOINT ??= 'http://127.0.0.1:9';
process.env.PT_S3_ACCESS_KEY ??= 'test';
process.env.PT_S3_SECRET_KEY ??= 'test';

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { objectStorageForFile } from '../test/objectStorage';
import { newCommitId, newMergeJobId, newVolumeId } from './paths';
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
  await patchOrgOverride(ORG, { set: { volMaxCount: 50 } }, 'oneSyncMode.int');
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
  await patchOrgOverride(ORG, { unset: ['volMaxCount', 'volOneSyncMode'] }, 'oneSyncMode.int').catch(() => {});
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

/** Turn the org's one-sync-mode switch on, or back to the default (off). */
async function oneMode(on: boolean): Promise<void> {
  const { patchOrgOverride, oneSyncMode } = await import('../config');
  if (on) await patchOrgOverride(ORG, { set: { volOneSyncMode: true } }, 'oneSyncMode.int');
  else await patchOrgOverride(ORG, { unset: ['volOneSyncMode'] }, 'oneSyncMode.int');
  expect(oneSyncMode(ORG)).toBe(on);
}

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
  dbTest(`switch on: PUT ${label}, then mount, save, sync, health and delete work the one way`, async () => {
    await oneMode(true);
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
 * A volume as one made before the one mode, in `mode` (default git): an init
 * head, no mounts. Its size is the org's new-volume size, so a fork of it is
 * not grown (service.ts forkVolume) and only copies (stubbed here).
 */
async function legacyVolume(mode: 'git' | 'drive' = 'git'): Promise<{ id: string; name: string; head: string }> {
  const { volLimits } = await import('../config');
  const bytes = volLimits(ORG).volNewGiB * 1073741824;
  const id = newVolumeId();
  const name = `onemode-legacy-${mode}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const head = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${id}, ${ORG}, ${name}, 'vol', 'vold', 'volume', 'available', ${bytes / 1073741824}, ${bytes}, ${fp}, ${hostId}, 2, 1, ${mode})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, ${bytes}, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return { id, name, head };
}
const legacyGitVolume = () => legacyVolume('git');

dbTest('switch off: PUT and POST honour sync_mode, a different one is a 409, PATCH changes it', async () => {
  await oneMode(false);
  const name = `onemode-off-${Date.now().toString(36)}`;
  const created = await json('PUT', `/v1/volumes/${name}`, '{"sync_mode":"git"}');
  expect(created.status, await created.clone().text()).toBe(201);
  const v = await created.json() as any;
  vols.push(v.id);
  expect(v).toMatchObject({ type: 'block', sync_mode: 'git' });
  // The other mode is a 409 sync_mode_mismatch, in the body or the query; no mode opens whatever exists.
  const other = await json('PUT', `/v1/volumes/${name}`, '{"sync_mode":"drive"}');
  expect(other.status).toBe(409);
  expect((await other.json() as any).code).toBe('sync_mode_mismatch');
  expect((await json('PUT', `/v1/volumes/${name}?sync_mode=drive`, '{}')).status).toBe(409);
  expect((await json('PUT', `/v1/volumes/${name}`, '{"sync_mode":"git"}')).status).toBe(200);
  const none = await json('PUT', `/v1/volumes/${name}`, '{}');
  expect(none.status).toBe(200);
  expect((await none.json() as any)).toMatchObject({ id: v.id, sync_mode: 'git' });
  expect((await json('PUT', `/v1/volumes/${name}`, '{"sync_mode":"nope"}')).status).toBe(400);
  // Mounted while git: the git payload, and a head move sends no sync.
  const { sbx, payload } = await mount(name);
  expect(payload.mount.drive).toBeUndefined();
  expect(payload.mount.policy.driveLog).toBeUndefined();
  expect(await headMoves(v.id, sbx)).toBe(0);
  await pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE volume_id = ${v.id}`;
  // PATCH changes the mode, both ways; a bad one is a 400.
  const toDrive = await json('PATCH', `/v1/volumes/${name}`, '{"sync_mode":"drive"}');
  expect(toDrive.status, await toDrive.clone().text()).toBe(200);
  expect((await toDrive.json() as any).sync_mode).toBe('drive');
  expect((await pg`SELECT sync_mode FROM volumes WHERE id = ${v.id}`)[0]!.sync_mode).toBe('drive');
  const toGit = await json('PATCH', `/v1/volumes/${name}`, '{"sync_mode":"git"}');
  expect((await toGit.json() as any).sync_mode).toBe('git');
  expect((await json('PATCH', `/v1/volumes/${name}`, '{"sync_mode":"nope"}')).status).toBe(400);
  // POST: the asked mode; a bad one is a 400.
  const postGit = await json('POST', '/v1/volumes', JSON.stringify({ name: `${name}-p`, sync_mode: 'git' }));
  expect(postGit.status, await postGit.clone().text()).toBe(201);
  const p = await postGit.json() as any;
  vols.push(p.id);
  expect(p).toMatchObject({ type: 'block', sync_mode: 'git' });
  expect((await json('POST', '/v1/volumes', JSON.stringify({ name: `${name}-q`, sync_mode: 'nope' }))).status).toBe(400);
  await remove(name, v.id);
}, 120_000);

dbTest('switch off: the CompanyOS opens get what they always did (workspace git, drive drive, apps with no mode drive)', async () => {
  await oneMode(false);
  const stamp = Date.now().toString(36);
  const cases = [
    ['workspace', '{"sync_mode":"git"}', 'git'],
    ['drive', '{"sync_mode":"drive"}', 'drive'],
    // No mode: a new volume's default, drive (parseSyncMode, as before the switch).
    ['apps', '{}', 'drive'],
  ] as const;
  for (const [kind, body, want] of cases) {
    const name = `cos-${kind}-${stamp}`;
    const r = await json('PUT', `/v1/volumes/${name}`, body);
    expect(r.status, await r.clone().text()).toBe(201);
    const v = await r.json() as any;
    vols.push(v.id);
    expect(v).toMatchObject({ type: 'block', sync_mode: want });
    // Opened again the same way: the same volume.
    const again = await json('PUT', `/v1/volumes/${name}`, body);
    expect(again.status).toBe(200);
    expect((await again.json() as any)).toMatchObject({ id: v.id, sync_mode: want });
  }
}, 60_000);

dbTest('a fork keeps its source\'s mode with the switch off, and is drive with it on', async () => {
  const src = await legacyGitVolume();
  await oneMode(false);
  const off = await json('POST', `/v1/volumes/${src.name}/fork`, JSON.stringify({ name: `${src.name}-f0` }));
  expect(off.status, await off.clone().text()).toBe(201);
  const f0 = await off.json() as any;
  vols.push(f0.id);
  expect(f0.sync_mode).toBe('git');
  await oneMode(true);
  const on = await json('POST', `/v1/volumes/${src.name}/fork`, JSON.stringify({ name: `${src.name}-f1` }));
  expect(on.status, await on.clone().text()).toBe(201);
  const f1 = await on.json() as any;
  vols.push(f1.id);
  expect(f1.sync_mode).toBe('drive');
}, 60_000);

dbTest('a mount pinned to a ref of a drive volume is refused with the switch off, and shows its commit with it on', async () => {
  const { id, name, head } = await legacyVolume('drive');
  await oneMode(false);
  const sbx = await makeSandbox(pg, { orgId: ORG, templateId: tpl, hostId }, { state: 'running' });
  sbxIds.push(sbx);
  const refused = await json('POST', `/v1/sandboxes/${sbx}/volumes/_`, JSON.stringify({ mount_path: '/workspace', volume: name, read_only: true, ref: head }));
  expect(refused.status, await refused.clone().text()).toBe(409);
  expect(await refused.text()).toContain('syncs as a drive');
  await oneMode(true);
  const { sbx: pinnedSbx, payload } = await mount(name, { read_only: true, ref: head });
  expect(payload.mount.readOnly).toBe(true);
  expect(payload.mount.view).toBeUndefined();
  expect(payload.mount.commit.commitId).toBe(head);
  // A head move passes it over.
  expect(await headMoves(id, pinnedSbx)).toBe(0);
  await remove(name, id);
}, 120_000);

dbTest('switch off: the converter refuses the org\'s volumes unless forced; rollback is not gated', async () => {
  const { convertSyncModeBatch, convertVolumeSyncMode, listSyncModeCandidates, syncModeReport } = await import('./convertSyncMode');
  await oneMode(false);
  const { id, name } = await legacyGitVolume();
  expect(await convertVolumeSyncMode(id)).toMatchObject({ outcome: 'blocked', blocker: 'one_sync_mode_off' });
  expect(await convertVolumeSyncMode(id, 'drive', { dryRun: true })).toMatchObject({ outcome: 'blocked', blocker: 'one_sync_mode_off' });
  const listed = (await listSyncModeCandidates([ORG], { only: [id] }))[0]!;
  expect(listed.blocker).toBe('one_sync_mode_off');
  expect(syncModeReport([listed]).orgs[0]).toMatchObject({ convertible: 0, blocked: { one_sync_mode_off: 1 } });
  expect(await convertSyncModeBatch([ORG], { only: [id] })).toEqual([expect.objectContaining({ volumeId: id, outcome: 'blocked', blocker: 'one_sync_mode_off' })]);
  expect((await pg`SELECT sync_mode FROM volumes WHERE id = ${id}`)[0]!.sync_mode).toBe('git');
  // Forced: converted; the rollback to git needs no switch.
  expect(await convertVolumeSyncMode(id, 'drive', { force: true })).toMatchObject({ outcome: 'converted', from: 'git', to: 'drive' });
  expect(await convertVolumeSyncMode(id, 'git')).toMatchObject({ outcome: 'converted', from: 'drive', to: 'git' });
  await remove(name, id);
}, 60_000);

dbTest('switch on: a git volume keeps git until converted; the converter waits for it to be quiet, then it syncs the one way; rollback moves it back', async () => {
  const { convertVolumeSyncMode, listSyncModeCandidates, syncModeReport } = await import('./convertSyncMode');
  await oneMode(true);
  const { id, name } = await legacyGitVolume();
  // Opened by PUT with any mode: stays git, never a 409.
  for (const body of ['{"sync_mode":"drive"}', '{}']) {
    const r = await json('PUT', `/v1/volumes/${name}`, body);
    expect(r.status).toBe(200);
    expect((await r.json() as any).sync_mode).toBe('git');
  }
  // Mounted while git: the git payload, and a head move sends no sync.
  const first = await mount(name);
  expect(first.payload.mount.drive).toBeUndefined();
  expect(first.payload.mount.policy.driveLog).toBeUndefined();
  expect(await headMoves(id, first.sbx)).toBe(0);
  // Not quiet: the dry-run report and the converter both say why, and nothing changes.
  const report = syncModeReport(await listSyncModeCandidates([ORG]));
  expect(report.orgs[0]).toMatchObject({ orgId: ORG, openForks: 1, blocked: { live_mount: 1 } });
  expect(await convertVolumeSyncMode(id)).toMatchObject({ outcome: 'blocked', blocker: 'live_mount' });
  // An unmerged commit holds it too, after the mount stops (parked).
  await pg`UPDATE volume_mounts SET state = 'parked' WHERE volume_id = ${id}`;
  const side = newCommitId(), job = newMergeJobId();
  const [mrow] = await pg`SELECT id FROM volume_mounts WHERE volume_id = ${id}`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, on_head, kind, base_id, author_kind, mount_id, image_sha, index_sha, size_bytes, s3_written)
           SELECT ${side}, ${id}, ${ORG}, false, 'side', head_commit_id, 'sandbox', ${mrow!.id}, ${sha('5')}, ${sha('6')}, 1073741824, true FROM volumes WHERE id = ${id}`;
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state) VALUES (${job}, ${id}, ${side}, 'pending')`;
  expect(await convertVolumeSyncMode(id)).toMatchObject({ outcome: 'blocked', blocker: 'unmerged_commits' });
  expect(syncModeReport(await listSyncModeCandidates([ORG])).orgs[0]).toMatchObject({ unmergedCommits: 1, openForks: 0 });
  await pg`UPDATE volume_merge_jobs SET state = 'done', finished_at = now() WHERE id = ${job}`;
  // Quiet (a parked row is fine: its next boot builds the new payload): converted, and again is a no-op.
  expect(await convertVolumeSyncMode(id, 'drive', { dryRun: true })).toMatchObject({ outcome: 'converted', from: 'git' });
  expect((await pg`SELECT sync_mode FROM volumes WHERE id = ${id}`)[0]!.sync_mode).toBe('git');
  expect(await convertVolumeSyncMode(id)).toMatchObject({ outcome: 'converted', from: 'git', to: 'drive' });
  expect(await convertVolumeSyncMode(id)).toMatchObject({ outcome: 'already' });
  expect((await listSyncModeCandidates([ORG])).map((r) => r.volumeId)).not.toContain(id);
  // History is untouched, and the next mount is the one mode.
  const hist = await json('GET', `/v1/volumes/${name}/commits`);
  expect(hist.status).toBe(200);
  await pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE volume_id = ${id}`;
  const next = await mount(name);
  expectDrivePayload(next.payload);
  expect(await headMoves(id, next.sbx)).toBe(1);
  // Rollback: blocked while mounted, then back to git once quiet.
  expect(await convertVolumeSyncMode(id, 'git')).toMatchObject({ outcome: 'blocked', blocker: 'live_mount' });
  await pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE volume_id = ${id} AND unmounted_at IS NULL`;
  await pg`UPDATE host_commands SET status = 'done', finished_at = now() WHERE sandbox_id = ${next.sbx} AND status = 'pending'`;
  expect(await convertVolumeSyncMode(id, 'git')).toMatchObject({ outcome: 'converted', from: 'drive', to: 'git' });
  await remove(name, id);
}, 120_000);
