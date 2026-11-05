// subimageInRange: the newest derived image of a folder at a head commit in a
// seq range, whatever plan answers it (volume_commits_live_head_seq_idx, #2582):
// the newest image in range, one older than many commits, beforeSeq, side
// commits and expired commits passed over, a folder never derived.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newVolumeId } from './paths';
import { subimageInRange } from './mounts';

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
let orgId = '';
let hostId = '';

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
});
afterAll(async () => {
  if (!DB_READY) return;
  await pg`DELETE FROM volume_subimages WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${orgId})`;
  await pg`DELETE FROM volume_commits WHERE org_id = ${orgId}`;
  await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
  await cleanupOrg(pg, orgId);
});

/** A drive volume with commits seq 1..n. `offHead` seqs are side commits; `expired` seqs expired; images at `images` seqs for 'F'. */
async function volume(n: number, opts: { images: number[]; offHead?: number[]; expired?: number[] }) {
  const volId = newVolumeId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${'f'.repeat(64)}, ${hostId}, 1, ${n}, 'drive')`;
  const ids = new Map<number, string>();
  for (let seq = 1; seq <= n; seq++) {
    const id = newCommitId();
    ids.set(seq, id);
    const onHead = !(opts.offHead ?? []).includes(seq);
    const expired = (opts.expired ?? []).includes(seq);
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, expired_at)
             VALUES (${id}, ${volId}, ${orgId}, ${seq}, ${onHead}, ${seq === 1 ? 'init' : 'merge'}, 'system', ${sha('1')}, ${sha('e')}, 1024, true,
                     ${expired ? new Date() : null})`;
  }
  for (const seq of opts.images) {
    await pg`INSERT INTO volume_subimages (volume_id, commit_id, sub_path, image_sha, index_sha, size_bytes)
             VALUES (${volId}, ${ids.get(seq)!}, 'F', ${sha('a')}, ${sha('c')}, 1024)`;
  }
  return { volId, ids };
}

// Wider than any bounded window a reader might add, so images on both sides of it are covered.
const W = 64;

dbTest('the newest image in range wins', async () => {
  const v = await volume(W + 10, { images: [3, W + 2, W + 7] });
  const got = await subimageInRange(v.volId, 'F', 0, null);
  expect(got?.seq).toBe(W + 7);
  expect(got?.ref.commitId).toBe(v.ids.get(W + 7)!);
});

dbTest('an image older than many newer commits is still found', async () => {
  const v = await volume(W + 20, { images: [3] });
  expect((await subimageInRange(v.volId, 'F', 0, null))?.seq).toBe(3);
  // ...and minSeq still bounds that search.
  expect(await subimageInRange(v.volId, 'F', 4, null)).toBeNull();
});

dbTest('beforeSeq bounds the range: the newest image below it, not the head\'s', async () => {
  const v = await volume(W + 10, { images: [5, W + 1, W + 9] });
  expect((await subimageInRange(v.volId, 'F', 0, W + 9))?.seq).toBe(W + 1);
  expect((await subimageInRange(v.volId, 'F', 0, W + 1))?.seq).toBe(5);
});

dbTest('an image behind many side commits is found (side commits never qualify)', async () => {
  const side = Array.from({ length: W + 5 }, (_, i) => 20 + i);
  // An image on a side commit (seq 25, and the newest) is not the head's: skipped.
  const v = await volume(20 + W + 5, { images: [10, 25, 20 + W + 4], offHead: side });
  expect((await subimageInRange(v.volId, 'F', 0, null))?.seq).toBe(10);
  // A side commit's image is passed over for the on-head one below it.
  const near = await volume(30, { images: [12, 28], offHead: [26, 27, 28, 29, 30] });
  expect((await subimageInRange(near.volId, 'F', 0, null))?.seq).toBe(12);
});

dbTest('an image on an expired commit is skipped for an older live one', async () => {
  const v = await volume(12, { images: [4, 11], expired: [11] });
  expect((await subimageInRange(v.volId, 'F', 0, null))?.seq).toBe(4);
});

dbTest('a folder never derived: null', async () => {
  const v = await volume(W + 3, { images: [] });
  expect(await subimageInRange(v.volId, 'F', 0, null)).toBeNull();
});
