// The sandbox response carries root_disk, and a root disk that is not saving
// says so (2026-10-27: a box's disk stopped saving for four hours with the
// error stored on its mount row and shown nowhere).
//
// Real Postgres, the real sandboxes route. GET /:id and the list both answer
// root_disk from the live '/' mount row; a sandbox with no root volume answers
// null; a parked row's stale error is history, not a warning.

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { useFakeObjectStorage } from '../test/objectStorage';
import { sandboxesRoute } from '../api/sandboxes';
import { sandboxVolumesRoute } from '../api/volumes';
import { volumeHealth } from './health';
import { awaitMerge } from './files';
import { newCommitId, newMergeJobId, newMountId, newVolumeId } from './paths';
import { resolveVolume } from './service';

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'e'.repeat(64);
const TREE = 'tree_too_large: degraded: the folder tree is too large to save; changes since the last commit are not saved (delete files to recover): 2100000 entries';
let ORG = '', HOST = '', TPL = '', ROOT = '', PLAIN = '', PARKED = '';
const vols: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, orgRole: 'owner', apiKeyId: 'key_rootdisk', userId: null, scopes: ['sandboxes:read', 'volumes:read'] }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.route('/v1/sandboxes', sandboxVolumesRoute);

async function rootMount(sandboxId: string, state: string, error: string | null): Promise<{ volumeId: string; mountId: string }> {
  const volumeId = newVolumeId();
  const head = newCommitId();
  const mountId = newMountId();
  vols.push(volumeId);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, mount_path)
           VALUES (${volumeId}, ${ORG}, ${volumeId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${HOST}, 1, 1, '/')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${volumeId}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${volumeId}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, state, error, dirty_bytes,
             last_commit_id, last_commit_at, base_commit_id, mounted_commit_id)
           VALUES (${mountId}, ${volumeId}, ${ORG}, ${sandboxId}, ${HOST}, '/', ${state}, ${error}, 14600000000,
             ${head}, '2026-10-27T00:43:00Z', ${head}, ${head})`;
  return { volumeId, mountId };
}

let rootIds = { volumeId: '', mountId: '' };

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  TPL = await makeTemplate(pg);
  ROOT = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
  PLAIN = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
  PARKED = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  rootIds = await rootMount(ROOT, 'mounted', TREE);
  await rootMount(PARKED, 'parked', TREE);
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  try {
    for (const v of vols) {
      await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
      await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
      await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${v}`;
      await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
      await pg`DELETE FROM volumes WHERE id = ${v}`;
    }
    await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
    await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
    await pg`DELETE FROM hosts WHERE id = ${HOST}`;
    await pg`DELETE FROM templates WHERE id = ${TPL}`;
    await cleanupOrg(pg, ORG);
  } finally {
    await pg.end();
  }
});

const get = async (path: string) => {
  const res = await app.request(path);
  return { status: res.status, body: (await res.json()) as any };
};

dbTest('GET /:id of a box whose root disk stopped saving carries the warning', async () => {
  const r = await get(`/v1/sandboxes/${ROOT}`);
  expect(r.status).toBe(200);
  expect(r.body.root_disk).toEqual({
    volume_id: rootIds.volumeId,
    mount_id: rootIds.mountId,
    state: 'mounted',
    saved_at: '2026-10-27T00:43:00.000Z',
    unsaved_bytes: 14600000000,
    warning: {
      code: 'tree_too_large',
      message: "This box's disk is not being saved: the folder tree is too large to save; changes since 2026-10-27 00:43 UTC (14.6 GB) are not saved — delete files (node_modules, caches, docker data) or move them to a scratch path to recover.",
      detail: TREE,
    },
    // Its size: the default free tier (10 GB per sandbox) gives a root disk
    // up to 5x that, and a root disk autogrows by default.
    size_gb: 2,
    max_gb: 50,
    autogrow_max_gb: 50,
    used_pct: null,
    free_bytes: null,
  });
});

dbTest('GET /:id of a box without a root volume answers root_disk: null', async () => {
  const r = await get(`/v1/sandboxes/${PLAIN}`);
  expect(r.status).toBe(200);
  expect(r.body).toHaveProperty('root_disk', null);
});

dbTest('a parked root disk keeps its row but its stale error is not a warning', async () => {
  const r = await get(`/v1/sandboxes/${PARKED}`);
  expect(r.body.root_disk.state).toBe('parked');
  expect(r.body.root_disk.warning).toBeNull();
});

dbTest('the list carries root_disk for every row of the page', async () => {
  const r = await get('/v1/sandboxes?limit=50');
  expect(r.status).toBe(200);
  const by = new Map((r.body as any[]).map((s) => [s.id, s]));
  expect(by.get(ROOT).root_disk.warning.code).toBe('tree_too_large');
  expect(by.get(PLAIN).root_disk).toBeNull();
  expect(by.get(PARKED).root_disk.warning).toBeNull();
  const paged = await get('/v1/sandboxes?paginated=true');
  expect(paged.body.rows.find((s: any) => s.id === ROOT).root_disk.mount_id).toBe(rootIds.mountId);
});

// ptxp-v2 P1: the box's exclusive work volume is reported as work_disk, in
// GET and in the list, beside root_disk.
dbTest('work_disk: a box\'s exclusive /work mount, in GET and in the list; null without one', async () => {
  const volumeId = newVolumeId();
  const head = newCommitId();
  const mountId = newMountId();
  vols.push(volumeId);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq)
           VALUES (${volumeId}, ${ORG}, ${volumeId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${HOST}, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${volumeId}, ${ORG}, 1, true, 'init', 'system', ${sha('3')}, ${sha('4')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${volumeId}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, state, dirty_bytes,
             last_commit_id, last_commit_at, base_commit_id, mounted_commit_id, exclusive)
           VALUES (${mountId}, ${volumeId}, ${ORG}, ${ROOT}, ${HOST}, '/work', 'unflushed', 20480,
             ${head}, '2026-10-27T00:43:00Z', ${head}, ${head}, true)`;
  const r = await get(`/v1/sandboxes/${ROOT}`);
  expect(r.status).toBe(200);
  expect(r.body.work_disk).toEqual({
    volume_id: volumeId, mount_id: mountId, path: '/work', state: 'unflushed',
    saved_at: '2026-10-27T00:43:00.000Z', unsaved_bytes: 20480,
    warning: {
      code: 'unflushed',
      message: "This box's work volume has not finished saving: changes since 2026-10-27 00:43 UTC (20.5 KB) have not reached storage yet and are kept on its host until they do.",
      detail: null,
    },
  });
  expect(r.body.root_disk?.mount_id).toBe(rootIds.mountId);
  const plain = await get(`/v1/sandboxes/${PLAIN}`);
  expect(plain.body).toHaveProperty('work_disk', null);
  const list = await get('/v1/sandboxes?limit=50');
  const rows = (list.body.data ?? list.body.sandboxes ?? list.body) as any[];
  const mine = rows.find((x: any) => x.id === ROOT);
  expect(mine?.work_disk?.mount_id).toBe(mountId);
});

dbTest("the store's address stays in the row: no answer carries it", async () => {
  const key = `bucket/volumes/vol_1/packs/${sha('a')}`;
  const raw = `final commit failed; retrying: commit_failed: chunked blocks: put pack ${sha('a')}: Put "https://store.example/${key}": dial tcp 192.0.2.7:443: connect: connection refused`;
  const box = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  const { volumeId, mountId } = await rootMount(box, 'unflushed', raw);
  const job = newMergeJobId();
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state, error, finished_at) VALUES (${job}, ${volumeId}, ${newCommitId()}, 'failed', ${raw}, now())`;
  const shown = "the last save has not reached the volume yet; it is tried again by itself, and the writes are kept on the sandbox's host";

  const one = await get(`/v1/sandboxes/${box}`);
  expect(one.body.root_disk.warning).toEqual({
    code: 'commit_failed', detail: shown,
    message: "This box's disk is not being saved: the last save has not reached the volume yet; changes since 2026-10-27 00:43 UTC (14.6 GB) are not saved — saving retries by itself; stopping or restarting the box is safe: it starts again only once its disk has saved.",
  });
  const health = await volumeHealth((await resolveVolume(ORG, volumeId))!, { probe: false });
  expect(health.mounts.items[0]).toMatchObject({ mount_id: mountId, state: 'unflushed', error: shown });
  const volumesOff = useFakeObjectStorage();
  const mounts = await get(`/v1/sandboxes/${box}/volumes`).finally(volumesOff);
  expect(mounts.body.mounts[0]).toMatchObject({ id: mountId, state: 'unflushed', error: shown });
  const merge = await awaitMerge(volumeId, job, newCommitId(), 1_000).catch((e) => e);
  expect(merge.message).toBe('merging the commit failed: the merge did not complete on its host');
  const answers = JSON.stringify([one, mounts, await get('/v1/sandboxes?limit=50'), health]);
  expect(answers).toContain('not on the head: the merge did not complete on its host');
  for (const internal of ['store.example', '192.0.2.7', sha('a')]) expect(answers).not.toContain(internal);
  expect((await pg`SELECT error FROM volume_mounts WHERE id = ${mountId}`)[0]!.error).toBe(raw);
});
