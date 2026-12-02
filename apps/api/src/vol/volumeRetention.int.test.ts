// A volume's own history retention (volumes.retention) against a real schema:
//
//   - the done check of the plan: a never_expire volume keeps a commit more
//     than 7 days old and outside the newest 50 through a retention run that
//     expires the same commit on a default volume in the same run;
//   - from never_expire to a window, the next run (not an operator's full
//     run) reads the volume and expires what falls outside the window;
//   - a named merge commit (on_behalf_of or message) older than an hour and
//     outside keep_last is not thinned; an unnamed one in the same bucket is;
//   - the mount-image estimate (beyond_retention) follows the setting;
//   - a never_expire volume has its own stored-bytes budget, its refusal does
//     not say to wait for retention, and the org's budget still applies.
//
// Every run passes `now`; nothing sleeps.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

const pg = intPg();
const GIB = 1024 ** 3;
const DAY = 86_400_000;
const HOUR = 3_600_000;
const sha = (c: string) => c.repeat(64).slice(0, 64);
let orgId = '';
const made: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  const { loadConfig } = await import('../config');
  await loadConfig();
  orgId = await makeOrg(pg);
});

afterAll(async () => {
  await (await import('./gc')).settleCommitFilesCleanup();
  if (!DB_READY) return pg.end();
  const { patchOrgOverride } = await import('../config');
  await patchOrgOverride(orgId, { unset: ['volMaxStoredGiB'] }, 'volumeRetention.int').catch(() => {});
  if (made.length) {
    await pg`DELETE FROM volume_subimages WHERE volume_id IN ${pg(made)}`;
    await pg`DELETE FROM volume_retention_marks WHERE volume_id IN ${pg(made)}`;
    await pg`DELETE FROM volume_commits WHERE volume_id IN ${pg(made)}`;
    await pg`DELETE FROM volumes WHERE id IN ${pg(made)}`;
  }
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function volume(retention: unknown = null, o: { uniqueBytes?: number } = {}): Promise<string> {
  const { newVolumeId } = await import('./paths');
  const id = newVolumeId();
  made.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format,
             unique_bytes, swept_at, retention, created_at)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, ${GIB}, ${'d'.repeat(64)}, 2,
             ${o.uniqueBytes ?? 0}, now(), ${retention === null ? null : pg.json(retention as any)}, now() - interval '60 days')`;
  return id;
}

async function commit(volumeId: string, seq: number | null, ageMs: number, kind: string, now: number, attr: { message?: string } = {}): Promise<string> {
  const { newCommitId } = await import('./paths');
  const id = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, message, created_at)
           VALUES (${id}, ${volumeId}, ${orgId}, ${seq}, ${seq !== null}, ${kind}, 'api_key', ${sha('1')}, ${sha('e')}, 1, true,
             ${attr.message ?? null}, ${new Date(now - ageMs)})`;
  return id;
}

/** The same history on a volume: the oldest commit 10 days back, then 55 head commits inside the week, each in its own 10-minute bucket. */
async function history(volumeId: string, now: number): Promise<string> {
  const oldest = await commit(volumeId, 1, 10 * DAY, 'fast', now);
  for (let i = 0; i < 55; i++) await commit(volumeId, i + 2, 2 * DAY - i * 11 * 60_000, 'fast', now);
  await pg`UPDATE volumes SET commit_seq = 56 WHERE id = ${volumeId}`;
  return oldest;
}

/** One pass at `now`, reading only this file's volumes; what it was given for each. */
async function pass(now: number, all = false): Promise<Map<string, unknown>> {
  const { runRetention, retainVolume } = await import('./gc');
  const given = new Map<string, unknown>();
  await runRetention(now, async (id, n, o) => {
    if (!made.includes(id)) return 0;
    given.set(id, o);
    return retainVolume(id, n, o);
  }, { all });
  return given;
}

const expiredAt = async (id: string) => (await pg`SELECT expired_at FROM volume_commits WHERE id = ${id}`)[0]!.expired_at as Date | null;

dbTest('done check: a never_expire volume keeps a commit older than 7 days and outside the newest 50; a default volume expires it in the same run', async () => {
  const now = Date.now();
  const kept = await volume({ mode: 'never_expire' });
  const plain = await volume(null);
  const oldKept = await history(kept, now);
  const oldPlain = await history(plain, now);
  const given = await pass(now);
  expect(given.get(kept)).toEqual({ keepLast: 50, days: 7, neverExpire: true });
  expect(given.get(plain)).toEqual({ keepLast: 50, days: 7 });
  expect(await expiredAt(oldPlain)).not.toBeNull();
  expect(await expiredAt(oldKept)).toBeNull();
  const [n] = await pg`SELECT count(*)::int AS n FROM volume_commits WHERE volume_id = ${kept} AND expired_at IS NOT NULL`;
  expect(n!.n).toBe(0);
  // Its next visit is the day backstop: no age it judges is coming.
  const [m] = await pg`SELECT next_at FROM volume_retention_marks WHERE volume_id = ${kept}`;
  expect(new Date(m!.next_at).getTime()).toBeGreaterThan(now + DAY - 60_000);
}, 60_000);

dbTest('from never_expire to a window: the next run reads the volume and expires history outside the window', async () => {
  const now = Date.now();
  const v = await volume({ mode: 'never_expire' });
  const oldest = await history(v, now);
  await pass(now);
  expect(await expiredAt(oldest)).toBeNull();
  // Not due for a day: a run a minute on skips it.
  expect((await pass(now + 60_000)).has(v)).toBe(false);
  const { updateVolume } = await import('./service');
  const [row] = await pg`SELECT * FROM volumes WHERE id = ${v}`;
  const { db } = await import('../db/client');
  const { volumes } = await import('../db/schema');
  const { eq } = await import('drizzle-orm');
  const [rec] = await db.select().from(volumes).where(eq(volumes.id, row!.id));
  const r = await updateVolume(rec!, { retention: { mode: 'window', days: 7, keep_last: 50 } });
  expect(r.retentionChanged).toBe(true);
  expect(r.row.retention).toEqual({ mode: 'window', days: 7, keep_last: 50 });
  const given = await pass(now + 120_000);
  expect(given.get(v)).toEqual({ keepLast: 50, days: 7 });
  expect(await expiredAt(oldest)).not.toBeNull();
  // And back to never_expire: the expired commit, still unpurged, is revived.
  const [rec2] = await db.select().from(volumes).where(eq(volumes.id, v));
  await updateVolume(rec2!, { retention: { mode: 'never_expire' } });
  await pass(now + 180_000);
  expect(await expiredAt(oldest)).toBeNull();
}, 60_000);

dbTest('a named merge commit older than an hour and outside keep_last is not thinned; an unnamed one in its bucket is', async () => {
  const now = Date.now();
  const v = await volume(null);
  // One 10-minute bucket 2 h back: an unnamed merge, a named one, and the newest, unnamed.
  const bucket = Math.floor((now - 2 * HOUR) / 600_000) * 600_000;
  const at = (offsetMs: number) => now - (bucket + offsetMs);
  const unnamed = await commit(v, 1, at(60_000), 'merge', now);
  const named = await commit(v, 2, at(120_000), 'merge', now, { message: 'Turn on debug' });
  const newest = await commit(v, 3, at(180_000), 'merge', now);
  for (let i = 0; i < 50; i++) await commit(v, 10 + i, 30 * 60_000 - i * 1000, 'fast', now);
  await pass(now);
  expect(await expiredAt(newest)).toBeNull();
  expect(await expiredAt(named)).toBeNull();
  expect(await expiredAt(unnamed)).not.toBeNull();
}, 60_000);

dbTest('the mount-image estimate follows the setting: nothing is beyond a never_expire volume\'s retention', async () => {
  const { mountImagePins } = await import('./gc');
  const now = Date.now();
  const check = async (retention: unknown) => {
    const v = await volume(retention);
    const oldest = await history(v, now);
    await pg`INSERT INTO volume_subimages (volume_id, commit_id, sub_path, image_sha, index_sha, size_bytes, last_used_at)
             VALUES (${v}, ${oldest}, '/app', ${sha('2')}, ${sha('3')}, 1024, now())`;
    const pins = await mountImagePins(v, now);
    return pins!.commits[0]!.beyond_retention;
  };
  expect(await check(null)).toBe(true);
  expect(await check({ mode: 'never_expire' })).toBe(false);
  expect(await check({ mode: 'window', days: 30, keep_last: 50 })).toBe(false);
}, 60_000);

dbTest('budget: a never_expire volume past size x factor and under its own budget writes; past its own budget it is refused without "wait for retention"', async () => {
  const { assertStoredBudget } = await import('./service');
  const { db } = await import('../db/client');
  const { volumes } = await import('../db/schema');
  const { eq } = await import('drizzle-orm');
  const rec = async (id: string) => (await db.select().from(volumes).where(eq(volumes.id, id)))[0]!;
  const refusal = (p: Promise<unknown>) => p.then(() => null, (e: any) => ({ status: e.status, code: e.code, message: e.message as string, extra: e.extra }));

  // 1 GiB volume: size x factor 4 = 4 GiB. It stores 5 GiB.
  const plain = await volume(null, { uniqueBytes: 5 * GIB });
  const kept = await volume({ mode: 'never_expire', max_stored_bytes: 8 * GIB }, { uniqueBytes: 5 * GIB });
  const r0 = await refusal(assertStoredBudget(await rec(plain), GIB));
  expect(r0).toMatchObject({ status: 403, code: 'quota_exceeded', extra: { limit: 'stored_bytes', scope: 'volume', max: 4 * GIB } });
  expect(r0!.message).toContain('wait for retention');

  expect(await refusal(assertStoredBudget(await rec(kept), GIB))).toBeNull();
  const r1 = await refusal(assertStoredBudget(await rec(kept), 4 * GIB));
  expect(r1).toMatchObject({ status: 403, code: 'quota_exceeded', extra: { limit: 'stored_bytes', scope: 'volume', max: 8 * GIB, retention: 'never_expire' } });
  expect(r1!.message).not.toContain('wait for retention');
  expect(r1!.message).toContain('max_stored_bytes');

  // No max_stored_bytes: limits.vol_never_expire_stored_bytes (400 GiB), not size x factor.
  const deflt = await volume({ mode: 'never_expire' }, { uniqueBytes: 5 * GIB });
  expect(await refusal(assertStoredBudget(await rec(deflt), GIB))).toBeNull();

  // The org's budget still applies: 6 GiB for the org refuses what the volume's own allows.
  const { patchOrgOverride } = await import('../config');
  await patchOrgOverride(orgId, { set: { volMaxStoredGiB: 6 } }, 'volumeRetention.int');
  const r2 = await refusal(assertStoredBudget(await rec(kept), 2 * GIB));
  expect(r2).toMatchObject({ status: 403, code: 'quota_exceeded', extra: { limit: 'stored_bytes', scope: 'org' } });
  await patchOrgOverride(orgId, { unset: ['volMaxStoredGiB'] }, 'volumeRetention.int');
}, 60_000);
