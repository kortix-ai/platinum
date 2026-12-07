// A derivation of a folder at a new head names the folder's newest image at
// an earlier head, so the gateway can reuse it when nothing under the folder
// changed. The row named is marked used in the same transaction: it roots
// the blocks the reused image names until the new row is recorded.
import { afterAll, beforeAll, expect } from 'bun:test';

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { newCommitId, newVolumeId } = await import('./paths');

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'd'.repeat(64);
let orgId = '';
let hostId = '';
let volId = '';
let seq = 0;

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 1}'::jsonb, vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1', proxy_reachable = true WHERE id = ${hostId}`;
  volId = newVolumeId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 2, 0)`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM volume_subimages WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volume_commits WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volumes WHERE id = ${volId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

/** A new head commit. */
async function head(): Promise<string> {
  const id = newCommitId();
  seq++;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${id}, ${volId}, ${orgId}, ${seq}, true, 'init', 'system', ${sha(String(seq % 10))}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${id}, commit_seq = ${seq} WHERE id = ${volId}`;
  return id;
}

async function subimage(commitId: string, subPath: string, opts: { usedAgo?: string; contentBytes?: number } = {}) {
  await pg`INSERT INTO volume_subimages (volume_id, commit_id, sub_path, image_sha, index_sha, size_bytes, content_bytes, last_used_at)
           VALUES (${volId}, ${commitId}, ${subPath}, ${sha('a')}, ${sha('b')}, 1073741824, ${opts.contentBytes ?? 4096},
                   now() - ${opts.usedAgo ?? '1 minute'}::interval)`;
}

/** Enqueues the derivation of subPath at commitId and returns its payload. */
async function derive(commitId: string, subPath: string): Promise<any> {
  const { ensureSubimage } = await import('./mounts');
  const { resolveVolume } = await import('./service');
  const { commitById } = await import('./commits');
  const vol = (await resolveVolume(orgId, volId))!;
  await ensureSubimage({ ...vol }, (await commitById(commitId))!, subPath, 0);
  const [row] = await pg`SELECT payload FROM host_commands WHERE op = 'volume.gateway.subimage'
                           AND payload->>'volumeId' = ${volId} AND payload->'commit'->>'commitId' = ${commitId}
                           AND payload->>'subPath' = ${subPath}`;
  return row!.payload;
}

async function usedAgoS(commitId: string, subPath: string): Promise<number> {
  const [r] = await pg`SELECT extract(epoch FROM now() - last_used_at)::float AS s FROM volume_subimages
                        WHERE volume_id = ${volId} AND commit_id = ${commitId} AND sub_path = ${subPath}`;
  return Number(r!.s);
}

dbTest('the newest earlier image is named and marked used', async () => {
  const older = await head();
  await subimage(older, 'f1', { usedAgo: '2 hours' });
  const p = await head();
  await subimage(p, 'f1', { usedAgo: '20 hours', contentBytes: 777 });
  await head(); // a head with no image of f1
  const h = await head();
  const payload = await derive(h, 'f1');
  expect(payload.from).toEqual({
    commit: { commitId: p, imageSha: expect.any(String), indexSha: sha('e'), sizeBytes: 1073741824 },
    sub: { imageSha: sha('a'), indexSha: sha('b'), sizeBytes: 1073741824, contentBytes: 777 },
  });
  expect(await usedAgoS(p, 'f1')).toBeLessThan(60);
  expect(await usedAgoS(older, 'f1')).toBeGreaterThan(3600);
  // Retention's idle drop no longer takes it.
  const { dropIdleSubimages } = await import('./gc');
  await dropIdleSubimages(Date.now() - 12 * 3600_000);
  expect(await usedAgoS(p, 'f1')).toBeLessThan(60);
});

dbTest('no earlier image that may be reused, no from', async () => {
  const idle = await head();
  await subimage(idle, 'f2', { usedAgo: '25 hours' });
  const expired = await head();
  await subimage(expired, 'f2');
  await pg`UPDATE volume_commits SET expired_at = now() WHERE id = ${expired}`;
  const purged = await head();
  await subimage(purged, 'f2');
  await pg`UPDATE volume_commits SET purged_at = now(), expired_at = now() WHERE id = ${purged}`;
  const unknownSize = await head();
  await subimage(unknownSize, 'f2', { contentBytes: 0 });
  const offHead = await head();
  await subimage(offHead, 'f2');
  await pg`UPDATE volume_commits SET on_head = false WHERE id = ${offHead}`;
  const other = await head();
  await subimage(other, 'f2-other');
  const h = await head();
  await subimage(h, 'f2-later'); // the head's own rows of other folders
  expect((await derive(h, 'f2')).from).toBeUndefined();
  expect(await usedAgoS(idle, 'f2')).toBeGreaterThan(24 * 3600);

  // An image of the folder at a later head is not earlier.
  const later = await head();
  await subimage(later, 'f3');
  const first = await pg`SELECT id FROM volume_commits WHERE volume_id = ${volId} ORDER BY seq LIMIT 1`;
  expect((await derive(first[0]!.id, 'f3')).from).toBeUndefined();

  // A commit whose index has not landed.
  const p = await head();
  await subimage(p, 'f4');
  const pending = await head();
  await pg`UPDATE volume_commits SET index_sha = NULL WHERE id = ${pending}`;
  expect((await derive(pending, 'f4')).from).toBeUndefined();
});
