// The drive change log against a real schema: an append retried is the same
// rows, a racing writer's entry is recorded contested and never served, and a
// reader gets the other writers' entries with a cursor past what it skipped.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let hostId = '';
let volumeId = '';
const FP = 'f'.repeat(64);
const sha = (c: string) => c.repeat(64).slice(0, 64);

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 5, vol_config_fingerprint = ${FP} WHERE id = ${hostId}`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  const { setConfig } = await import('../config');
  await setConfig('vol.drive_log_volumes', '', 'test');
  if (volumeId) {
    await pg`DELETE FROM volume_drive_log WHERE volume_id = ${volumeId}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${volumeId}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${volumeId}`;
    await pg`DELETE FROM volume_billing_intervals WHERE resource_id = ${volumeId}`;
    await pg`DELETE FROM volumes WHERE id = ${volumeId}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function commit(salt: string): Promise<{ commitId: string; imageSha: string; indexSha: string; sizeBytes: number }> {
  const id = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, kind, author_kind, image_sha, index_sha, size_bytes)
           VALUES (${id}, ${volumeId}, ${orgId}, 'side', 'sandbox', ${sha(salt)}, ${sha(salt + '1')}, 1073741824)`;
  return { commitId: id, imageSha: sha(salt), indexSha: sha(salt + '1'), sizeBytes: 1073741824 };
}

async function mount(): Promise<string> {
  const id = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, state)
           VALUES (${id}, ${volumeId}, ${orgId}, ${'sbx_' + id.slice(3)}, ${hostId}, '/data', 1, 'mounted')`;
  return id;
}

dbTest('append is idempotent, a race is contested, and a reader gets only the others\' served entries', async () => {
  const { hostAppendDriveLog, hostReadDriveLog } = await import('./driveLog');
  const { setConfig } = await import('../config');
  volumeId = newVolumeId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, sync_mode)
           VALUES (${volumeId}, ${orgId}, ${volumeId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 'drive')`;
  const a = await mount();
  const b = await mount();
  const c = await mount();

  const ca = await commit('a');
  const body = { commit: ca, entries: [{ path: 'x/f.txt', op: 'put', vid: 'v1', baseVid: '', size: 3 }, { path: 'g', op: 'del', vid: '', baseVid: 'old', size: 0 }] };
  expect((await hostAppendDriveLog(hostId, a, body)).body).toEqual({ enabled: false });

  await setConfig('vol.drive_log_volumes', volumeId, 'test');
  expect((await hostAppendDriveLog(hostId, a, { ...body, entries: [{ path: '/abs', op: 'put', vid: 'v', baseVid: '', size: 0 }] })).status).toBe(400);
  const r1 = await hostAppendDriveLog(hostId, a, body);
  expect(r1.body).toEqual({ enabled: true, seqs: [1, 2], last: 2 });
  // A retry: same seqs, no new rows.
  expect((await hostAppendDriveLog(hostId, a, body)).body).toEqual({ enabled: true, seqs: [1, 2], last: 2 });

  // B created the same file from a base without it: contested.
  const cb = await commit('b');
  const r2 = await hostAppendDriveLog(hostId, b, { commit: cb, entries: [{ path: 'x/f.txt', op: 'put', vid: 'v2', baseVid: '', size: 4 }] });
  expect(r2.body).toEqual({ enabled: true, seqs: [3], last: 3 });
  const rows = await pg`SELECT seq::int, contested FROM volume_drive_log WHERE volume_id = ${volumeId} ORDER BY seq`;
  expect(rows.map((r: any) => [r.seq, r.contested])).toEqual([[1, false], [2, false], [3, true]]);

  // C sees A's two entries, not B's contested one; the cursor still moves to 3.
  const read = await hostReadDriveLog(hostId, c, { after: '0' });
  expect((read.body.entries as any[]).map((e) => [e.seq, e.path, e.op, e.mountId])).toEqual([[1, 'x/f.txt', 'put', a], [2, 'g', 'del', a]]);
  expect((read.body.entries as any[])[0].commit).toEqual(ca);
  expect(read.body.last).toBe(3);
  // A never gets its own entries back.
  expect((await hostReadDriveLog(hostId, a, { after: '0' })).body.entries).toEqual([]);
  // A short page moves the cursor only as far as it read.
  const page = await hostReadDriveLog(hostId, c, { after: '0', limit: '1' });
  expect([page.body.last, page.body.more]).toEqual([1, true]);
  // Another host's mount is not this host's to read.
  expect((await hostReadDriveLog(`${hostId}_x`, c, { after: '0' })).status).toBe(403);
});
