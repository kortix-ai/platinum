// Volume record writes that must hold under concurrency or refuse whole: the
// tag cap under a burst of new tags, a PATCH that fails half-way, and history
// cursors that name nothing.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { newCommitId, newVolumeId } from './paths';
import { history, putTag, updateVolume } from './service';
import type { CommitRecord, VolumeRecord } from './commits';

const pg = intPg();
let orgId = '';
const vols: string[] = [];
const FP = 'a'.repeat(64);

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_tags WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function volume(name: string, syncMode = 'git'): Promise<{ vol: VolumeRecord; head: CommitRecord }> {
  const id = newVolumeId();
  const head = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq, sync_mode)
           VALUES (${id}, ${orgId}, ${name}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 1, ${syncMode})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${'b'.repeat(64)}, ${'c'.repeat(64)}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  const [vol] = await pg`SELECT * FROM volumes WHERE id = ${id}`;
  const [c] = await pg`SELECT * FROM volume_commits WHERE id = ${head}`;
  // The service reads drizzle (camelCase) rows; only the fields it touches.
  return {
    vol: { id, orgId, name, temporary: false, syncMode, headCommitId: head, deletedAt: null } as unknown as VolumeRecord,
    head: { id: c!.id, volumeId: id, expiredAt: null } as unknown as CommitRecord,
  };
}

const tagCount = async (v: string) => Number((await pg`SELECT count(*)::int AS n FROM volume_tags WHERE volume_id = ${v}`)[0]!.n);

dbTest('a burst of new tags stops exactly at the cap', async () => {
  const { vol, head } = await volume(`tags-${Date.now()}`);
  for (let i = 0; i < 90; i++) await pg`INSERT INTO volume_tags (volume_id, name, commit_id) VALUES (${vol.id}, ${`pre-${i}`}, ${head.id})`;
  const res = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => putTag(vol, `burst-${i}`, head)));
  expect(await tagCount(vol.id)).toBe(100);
  expect(res.filter((r) => r.status === 'fulfilled').length).toBe(10);
  expect(res.filter((r) => r.status === 'rejected').every((r) => (r as PromiseRejectedResult).reason?.code === 'quota_exceeded')).toBe(true);
  // Moving an existing tag at the cap is still free.
  await putTag(vol, 'pre-0', head);
  expect(await tagCount(vol.id)).toBe(100);
});

dbTest('a PATCH whose rename is refused changes nothing', async () => {
  const taken = `taken-${Date.now()}`;
  await volume(taken);
  const { vol } = await volume(`patch-${Date.now()}`, 'git');
  const row = async () => (await pg`SELECT name, durability, sync_mode FROM volumes WHERE id = ${vol.id}`)[0]!;
  // The org's one-sync-mode switch is off (the default): sync_mode is settable.
  await expect(updateVolume(vol, { name: taken, syncMode: 'drive', durability: 'fsync' })).rejects.toMatchObject({ status: 409, code: 'volume_exists' });
  expect(await row()).toMatchObject({ name: vol.name, durability: 'async', sync_mode: 'git' });
  await expect(updateVolume(vol, { name: 'bad name!', syncMode: 'drive', durability: 'fsync' })).rejects.toMatchObject({ status: 400 });
  expect(await row()).toMatchObject({ name: vol.name, durability: 'async', sync_mode: 'git' });
  await expect(updateVolume(vol, { syncMode: 'bogus' })).rejects.toMatchObject({ status: 400 });
  const ok = await updateVolume(vol, { name: `${vol.name}-2`, syncMode: 'drive', durability: 'fsync' });
  expect(ok).toMatchObject({ renamed: true, syncModeChanged: true, durabilityChanged: true });
  expect(await row()).toMatchObject({ name: `${vol.name}-2`, durability: 'fsync', sync_mode: 'drive' });
});

dbTest('a history cursor must be a commit of this volume', async () => {
  const a = await volume(`hist-a-${Date.now()}`);
  const b = await volume(`hist-b-${Date.now()}`);
  await expect(history(a.vol, { limit: 10, before: 'garbage', includeSide: false })).rejects.toMatchObject({ status: 400 });
  await expect(history(a.vol, { limit: 10, before: b.head.id, includeSide: false })).rejects.toMatchObject({ status: 400 });
  const page = await history(a.vol, { limit: 10, before: a.head.id, includeSide: false });
  expect(page.commits).toEqual([]);
});
