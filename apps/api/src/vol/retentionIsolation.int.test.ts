// Volume retention is per volume: a volume whose pass throws costs only
// itself. On prod 2026-10-26..28 one 41k-commit volume hit the statement
// timeout on every attempt, which aborted the whole pass before its purge,
// so nothing anywhere was purged for 2.3 days. The other volumes still expire
// and purge; the failed volume's expired commits wait, because its revive step
// never ran and the purge does not look at pins.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

process.env.PT_S3_BUCKET ??= 'retention-isolation-test';
process.env.PT_S3_ENDPOINT ??= 'http://127.0.0.1:9';
process.env.PT_S3_ACCESS_KEY ??= 'test';
process.env.PT_S3_SECRET_KEY ??= 'test';

const pg = intPg();
const DAY = 86_400_000;
const sha = (c: string) => c.repeat(64).slice(0, 64);
let orgId = '';
let badVol = '';
let goodVol = '';
const oldCommit: Record<string, string> = {};
const deleted: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  const { newCommitId, newVolumeId } = await import('./paths');
  const { volS3 } = await import('./s3');
  (volS3()!.client as any).delete = async (key: string) => { deleted.push(key); };
  orgId = await makeOrg(pg);
  for (const which of ['bad', 'good'] as const) {
    const volId = newVolumeId();
    if (which === 'bad') badVol = volId; else goodVol = volId;
    await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq)
             VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${'d'.repeat(64)}, 1, 1)`;
    const headId = newCommitId();
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
             VALUES (${headId}, ${volId}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
    await pg`UPDATE volumes SET head_commit_id = ${headId} WHERE id = ${volId}`;
    // A side commit ten days old, expired three days ago: past the 48 h trash
    // window, and nothing in retention keeps it.
    const oldId = newCommitId();
    oldCommit[which] = oldId;
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at, expired_at)
             VALUES (${oldId}, ${volId}, ${orgId}, NULL, false, 'side', 'system', ${sha('2')}, ${sha('f')}, 1073741824, true,
                     now() - interval '10 days', now() - interval '3 days')`;
  }
});

afterAll(async () => {
  await (await import('./gc')).settleCommitFilesCleanup();
  if (!DB_READY) return pg.end();
  await pg`UPDATE volumes SET head_commit_id = NULL WHERE id IN (${badVol}, ${goodVol})`;
  await pg`DELETE FROM volume_commits WHERE volume_id IN (${badVol}, ${goodVol})`;
  await pg`DELETE FROM volumes WHERE id IN (${badVol}, ${goodVol})`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('one volume that throws is skipped: the others expire and purge, its own expired commits wait', async () => {
  const { runRetention, retainVolume } = await import('./gc');
  const visited: string[] = [];
  // Only this file's volumes: the shared test database holds other files' volumes too.
  const retain: typeof retainVolume = async (id, now, opts) => {
    if (id === badVol) { visited.push(id); throw new Error('canceling statement due to statement timeout'); }
    if (id === goodVol) { visited.push(id); return retainVolume(id, now, opts); }
    return 0;
  };

  const r = await runRetention(Date.now(), retain);

  expect(visited.sort()).toEqual([badVol, goodVol].sort());
  expect(r.failed).toEqual([badVol]);
  const rows = await pg<{ id: string; purged: boolean }[]>`
    SELECT id, purged_at IS NOT NULL AS purged FROM volume_commits WHERE id IN (${oldCommit.bad!}, ${oldCommit.good!})`;
  const purged = Object.fromEntries(rows.map((x) => [x.id, x.purged]));
  expect(purged[oldCommit.good!]).toBe(true);
  expect(purged[oldCommit.bad!]).toBe(false);
  expect(deleted.some((k) => k.includes(oldCommit.good!))).toBe(true);
  expect(deleted.some((k) => k.includes(oldCommit.bad!) || k.includes(badVol))).toBe(false);
});

// A deleted volume's commits are purged by the second leg of the purge query,
// which probes each deleted volume (LATERAL). As a plain join it walked every
// unpurged commit in the fleet and passed the 30 s statement_timeout on prod.
dbTest('a volume deleted past the trash window has its commits purged', async () => {
  const { newCommitId, newVolumeId } = await import('./paths');
  const { runRetention } = await import('./gc');
  const goneVol = newVolumeId();
  const goneCommit = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq, deleted_at)
           VALUES (${goneVol}, ${orgId}, ${goneVol.toLowerCase()}, 'vol', 'vold', 'volume', 'deleted', 1, 1073741824, ${'d'.repeat(64)}, 1, 1, now() - interval '3 days')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${goneCommit}, ${goneVol}, ${orgId}, 1, true, 'init', 'system', ${sha('3')}, ${sha('e')}, 1073741824, true)`;
  try {
    // Only this file's live volumes reach the per-volume pass; the deleted one
    // is not in it at all, so only the purge's second leg can find its commit.
    const r = await runRetention(Date.now(), async () => 0);
    expect(r.failed).toEqual([]);
    const [row] = await pg<{ purged: boolean }[]>`SELECT purged_at IS NOT NULL AS purged FROM volume_commits WHERE id = ${goneCommit}`;
    expect(row!.purged).toBe(true);
    expect(deleted.some((k) => k.includes(goneCommit))).toBe(true);
  } finally {
    await pg`DELETE FROM volume_commits WHERE volume_id = ${goneVol}`;
    await pg`DELETE FROM volumes WHERE id = ${goneVol}`;
  }
});
