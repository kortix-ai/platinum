// The retention pass reads only volumes something can have changed on. A
// skipped volume must never cost data: a commit waiting out the trash window
// has to be read every pass, or a new pin cannot revive it before the purge.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

process.env.PT_S3_BUCKET ??= 'retention-incremental-test';
process.env.PT_S3_ENDPOINT ??= 'http://127.0.0.1:9';
process.env.PT_S3_ACCESS_KEY ??= 'test';
process.env.PT_S3_SECRET_KEY ??= 'test';

const pg = intPg();
const DAY = 86_400_000;
const HOUR = 3_600_000;
const sha = (c: string) => c.repeat(64).slice(0, 64);
let orgId = '';
const made: string[] = [];

async function volume(): Promise<string> {
  const { newVolumeId } = await import('./paths');
  const id = newVolumeId();
  made.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, created_at)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${'d'.repeat(64)}, 1, now() - interval '30 days')`;
  return id;
}

async function commit(volumeId: string, seq: number, ageMs: number, kind = 'init'): Promise<string> {
  const { newCommitId } = await import('./paths');
  const id = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at)
           VALUES (${id}, ${volumeId}, ${orgId}, ${seq}, true, ${kind}, 'system', ${sha('1')}, ${sha('e')}, 1, true, ${new Date(Date.now() - ageMs)})`;
  return id;
}

/** One pass at `now`: which of this file's volumes it read. */
async function pass(now: number): Promise<string[]> {
  const { runRetention, retainVolume } = await import('./gc');
  const read: string[] = [];
  await runRetention(now, async (id, n, o) => {
    if (!made.includes(id)) return 0;
    read.push(id);
    return retainVolume(id, n, o);
  });
  return read;
}

beforeAll(async () => { if (DB_READY) orgId = await makeOrg(pg); });

afterAll(async () => {
  await (await import('./gc')).settleCommitFilesCleanup();
  if (!DB_READY) return pg.end();
  if (made.length) {
    await pg`DELETE FROM volume_retention_marks WHERE volume_id IN ${pg(made)}`;
    await pg`DELETE FROM volume_commits WHERE volume_id IN ${pg(made)}`;
    await pg`DELETE FROM volumes WHERE id IN ${pg(made)}`;
  }
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('an idle volume is skipped until a commit lands, a commit ages, or a day passes', async () => {
  const v = await volume();
  await commit(v, 1, 3 * DAY, 'init');
  const t = Date.now();
  expect(await pass(t)).toContain(v);
  await pg`UPDATE volume_retention_marks SET visited_at = now() - interval '1 hour' WHERE volume_id = ${v}`;
  expect(await pass(t + 60_000)).not.toContain(v);

  // Nothing turns due inside the day: only the backstop brings it back.
  expect(await pass(t + DAY + 60_000)).toContain(v);

  await pg`UPDATE volume_retention_marks SET visited_at = now() - interval '1 hour', next_at = now() + interval '1 day' WHERE volume_id = ${v}`;
  expect(await pass(t + 60_000)).not.toContain(v);
  await commit(v, 2, 0, 'side');
  expect(await pass(t + 120_000)).toContain(v);
}, 60_000);

dbTest('a volume is read again the moment a commit crosses an age retention judges', async () => {
  const { nextRetentionVisit, RETENTION_REVISIT_MS } = await import('./gc');
  const now = 1_800_000_000_000;
  expect(nextRetentionVisit([now - 10 * 60_000], false, now, 7)).toBe(now - 10 * 60_000 + HOUR + 1);
  expect(nextRetentionVisit([now - 6.5 * DAY], false, now, 7)).toBe(now - 6.5 * DAY + 7 * DAY + 1);
  expect(nextRetentionVisit([now - 30 * DAY], false, now, 7)).toBe(now + RETENTION_REVISIT_MS);
  expect(nextRetentionVisit([now - 30 * DAY], true, now, 7)).toBe(now);
});

dbTest('an expired commit is read every pass, so a tag placed in the trash window revives it', async () => {
  const { newCommitId } = await import('./paths');
  const v = await volume();
  const head = await commit(v, 1, 20 * DAY);
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${v}`;
  const old = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at)
           VALUES (${old}, ${v}, ${orgId}, NULL, false, 'side', 'system', ${sha('2')}, ${sha('f')}, 1, true, now() - interval '10 days')`;
  const t = Date.now();
  expect(await pass(t)).toContain(v);
  const [expired] = await pg`SELECT expired_at FROM volume_commits WHERE id = ${old}`;
  expect(expired!.expired_at).not.toBeNull();

  await pg`UPDATE volume_retention_marks SET visited_at = now() - interval '1 hour' WHERE volume_id = ${v}`;
  await pg`INSERT INTO volume_tags (volume_id, name, commit_id) VALUES (${v}, 'keep', ${old})`;
  expect(await pass(t + 60_000)).toContain(v);
  const [revived] = await pg`SELECT expired_at FROM volume_commits WHERE id = ${old}`;
  expect(revived!.expired_at).toBeNull();
  await pg`DELETE FROM volume_tags WHERE volume_id = ${v}`;
}, 60_000);
