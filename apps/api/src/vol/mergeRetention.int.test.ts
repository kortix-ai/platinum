// Retention keeps what an unmerged job still needs. A merge job's base (and,
// for a resubmission, its origin; in drive mode, what the mount was given) is
// usually a head commit, thinned an hour after it was made once keepLast
// newer commits exist: with its mount ended nothing pinned it, and a backlog
// or a retry two days later failed on 'base index not found'. And a parked
// job ended at 30 days by age alone, unpinning committed data never merged.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';

process.env.PT_S3_BUCKET ??= 'merge-retention-test';
process.env.PT_S3_ENDPOINT ??= 'http://127.0.0.1:9';
process.env.PT_S3_ACCESS_KEY ??= 'test';
process.env.PT_S3_SECRET_KEY ??= 'test';

const pg = intPg();
const MIN = 60_000;
const BUCKET = 10 * MIN;
const sha = (c: string) => c.repeat(64).slice(0, 64);
let orgId = '';
let hostId = '';
const vols: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  const { volS3 } = await import('./s3');
  (volS3()!.client as any).delete = async () => {};
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 1}'::jsonb, vol_v = 1, vol_config_fingerprint = ${'d'.repeat(64)}, internal_ip = '127.0.0.1' WHERE id = ${hostId}`;
});

afterAll(async () => {
  await (await import('./gc')).settleCommitFilesCleanup();
  if (!DB_READY) return pg.end();
  if (vols.length) {
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id IN ${pg(vols)}`;
    await pg`UPDATE volumes SET head_commit_id = NULL WHERE id IN ${pg(vols)}`;
    await pg`DELETE FROM volume_commits WHERE volume_id IN ${pg(vols)}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id IN ${pg(vols)}`;
    await pg`DELETE FROM volumes WHERE id IN ${pg(vols)}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

/**
 * A busy volume: 120 head commits, one every 2 minutes (several per
 * 10-minute bucket), and an ended mount whose base and given commit are head
 * commits 3 hours old, neither the newest in its bucket: retention thins both.
 */
async function busyVolume(syncMode: 'git' | 'drive' = 'git') {
  const { newCommitId, newVolumeId, newMountId } = await import('./paths');
  const id = newVolumeId();
  vols.push(id);
  const now = Date.now();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${'d'.repeat(64)}, ${hostId}, 2, 120, ${syncMode})`;
  const head: Array<{ id: string; at: number }> = [];
  for (let k = 119; k >= 0; k--) {
    const c = newCommitId();
    const at = now - k * 2 * MIN;
    head.push({ id: c, at });
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at)
             VALUES (${c}, ${id}, ${orgId}, ${120 - k}, true, 'merge', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true, ${new Date(at)})`;
  }
  await pg`UPDATE volumes SET head_commit_id = ${head[head.length - 1]!.id} WHERE id = ${id}`;
  // About 3 hours old, with a newer commit in the same bucket.
  const thinned = head.filter((c, i) => now - c.at > 170 * MIN && now - c.at < 190 * MIN
    && head[i + 1] && Math.floor(head[i + 1]!.at / BUCKET) === Math.floor(c.at / BUCKET));
  const base = thinned[0]!.id, given = thinned[1]!.id;
  const mount = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, mount_path, generation, base_commit_id, mounted_commit_id, state, dirty_bytes, unmounted_at)
           VALUES (${mount}, ${id}, ${orgId}, ${'sbx_' + mount.slice(3)}, '/data', 1, ${base}, ${given}, 'unmounted', 0, now() - interval '1 hour')`;
  return { id, base, given, mount };
}

/**
 * A side commit made `daysAgo` days ago (default 8: past the 7-day horizon,
 * so only a pin keeps it); successive calls are a minute apart, oldest first.
 */
let sideN = 0;
async function side(volumeId: string, mount: string | null, base: string, stats: Record<string, unknown> = {}, opts: { purged?: boolean; daysAgo?: number } = {}) {
  const { newCommitId } = await import('./paths');
  const c = newCommitId();
  const at = new Date(Date.now() - (opts.daysAgo ?? 8) * 86_400_000 + (sideN++) * MIN);
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, base_id, author_kind, mount_id, image_sha, index_sha, size_bytes, s3_written, stats,
             created_at, expired_at, purged_at)
           VALUES (${c}, ${volumeId}, ${orgId}, NULL, false, 'side', ${base}, 'sandbox', ${mount}, ${sha('3')}, ${sha('4')}, 1073741824, true, ${pg.json(stats as any)},
                   ${at}, ${opts.purged ? new Date() : null}, ${opts.purged ? new Date() : null})`;
  return c;
}

async function job(volumeId: string, sideId: string, state: 'pending' | 'failed' | 'done', opts: { superseded?: boolean; finishedDaysAgo?: number } = {}) {
  const { newMergeJobId } = await import('./paths');
  const j = newMergeJobId();
  const fin = state !== 'pending' ? new Date(Date.now() - (opts.finishedDaysAgo ?? 0) * 86_400_000) : null;
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state, error, finished_at, superseded_at)
           VALUES (${j}, ${volumeId}, ${sideId}, ${state}, ${state === 'failed' ? 'scratch image over budget' : null}, ${fin},
                   ${opts.superseded ? new Date() : null})`;
  return j;
}

async function expired(ids: string[]): Promise<Record<string, boolean>> {
  const rows = await pg<{ id: string; e: boolean }[]>`SELECT id, expired_at IS NOT NULL AS e FROM volume_commits WHERE id IN ${pg(ids)}`;
  return Object.fromEntries(rows.map((r) => [r.id, r.e]));
}

async function retainTwice(volumeId: string) {
  const { retainVolume } = await import('./gc');
  for (let i = 0; i < 2; i++) await retainVolume(volumeId, Date.now(), { keepLast: 50, days: 7 });
}

/** One retention pass over this file's volumes only (the purge and reapers are global; this database is the test's). */
async function retentionPass(only: string[]) {
  const { runRetention, retainVolume } = await import('./gc');
  return runRetention(Date.now(), async (id, now, opts) => (only.includes(id) ? retainVolume(id, now, opts) : 0));
}

dbTest('a queued job pins its base and, in drive mode, the commit its mount was given', async () => {
  const v = await busyVolume('drive');
  const s = await side(v.id, v.mount, v.base);
  const j = await job(v.id, s, 'pending');
  await retainTwice(v.id);
  expect(await expired([v.base, v.given, s])).toEqual({ [v.base]: false, [v.given]: false, [s]: false });
  // Without the job, the same fixture thins both: the case the pins exist for.
  await pg`UPDATE volume_merge_jobs SET state = 'done', finished_at = now() WHERE id = ${j}`;
  await retainTwice(v.id);
  const e = await expired([v.base, v.given]);
  expect(e[v.base]).toBe(true);
  expect(e[v.given]).toBe(true);
});

dbTest('a parked job pins its base; a superseded one pins only its side', async () => {
  const v = await busyVolume();
  const s = await side(v.id, v.mount, v.base);
  const j = await job(v.id, s, 'failed');
  await retainTwice(v.id);
  expect((await expired([v.base]))[v.base]).toBe(false);
  expect((await expired([v.given]))[v.given]).toBe(true);
  await pg`UPDATE volume_merge_jobs SET superseded_at = now() WHERE id = ${j}`;
  await retainTwice(v.id);
  expect(await expired([v.base, s])).toEqual({ [v.base]: true, [s]: false });
});

dbTest('a resubmission chain keeps its origin, its rows and its base past 30 days; abandoning it ends them', async () => {
  const v = await busyVolume();
  const o = await side(v.id, v.mount, v.base);
  const r1 = await side(v.id, v.mount, v.base, { resubmit_of: o });
  const r2 = await side(v.id, v.mount, v.base, { resubmit_of: o });
  const r3 = await side(v.id, v.mount, v.base, { resubmit_of: o });
  const jo = await job(v.id, o, 'failed', { superseded: true, finishedDaysAgo: 35 });
  const j1 = await job(v.id, r1, 'failed', { superseded: true, finishedDaysAgo: 35 });
  const j2 = await job(v.id, r2, 'failed', { superseded: true, finishedDaysAgo: 35 });
  const j3 = await job(v.id, r3, 'failed', { finishedDaysAgo: 35 });
  await retentionPass([v.id]);
  const left = await pg<{ id: string }[]>`SELECT id FROM volume_merge_jobs WHERE id IN (${jo}, ${j1}, ${j2}, ${j3})`;
  expect(left.map((r) => r.id).sort()).toEqual([jo, j1, j2, j3].sort());
  expect(await expired([o, r3, v.base])).toEqual({ [o]: false, [r3]: false, [v.base]: false });
  const { ownCommitsOf } = await import('./commits');
  const { db } = await import('../db/client');
  const [r3row] = await pg`SELECT * FROM volume_commits WHERE id = ${r3}`;
  const own = await ownCommitsOf(db as any, v.id, [{ ...r3row, id: r3, mountId: v.mount, stats: r3row!.stats, createdAt: r3row!.created_at } as any]);
  expect(own.get(r3)?.resubmitOf).toBe(o);

  // Abandoned, the last job starts its 30 days now, and the superseded ones
  // before it have no job left on their mount that can still land.
  const { abandonFailedMergeJob } = await import('./commits');
  const res = await abandonFailedMergeJob(j3, 'over budget on every retry');
  expect(res).toEqual({ volumeId: v.id, sideCommitId: r3 });
  expect(await abandonFailedMergeJob(j3, 'again')).toBe('superseded');
  await retentionPass([v.id]);
  const after = await pg<{ id: string; error: string }[]>`SELECT id, error FROM volume_merge_jobs WHERE id IN (${jo}, ${j1}, ${j2}, ${j3})`;
  expect(after.map((r) => r.id)).toEqual([j3]);
  expect(after[0]!.error).toContain('abandoned: over budget on every retry');
  expect((await expired([r3]))[r3]).toBe(false);
});

dbTest('parked job end of life: superseded alone, nothing left to protect, or past the long horizon', async () => {
  const v = await busyVolume();
  const { PARKED_EOL_DAYS } = await import('./gc');
  const superseded = await job(v.id, await side(v.id, v.mount, v.base), 'failed', { superseded: true, finishedDaysAgo: 31 });
  const sidePurged = await job(v.id, await side(v.id, null, v.base, {}, { purged: true }), 'failed', { finishedDaysAgo: 31 });
  const parked = await job(v.id, await side(v.id, null, v.base), 'failed', { finishedDaysAgo: 31 });
  const lapsed = await job(v.id, await side(v.id, null, v.base), 'failed', { finishedDaysAgo: PARKED_EOL_DAYS + 1 });
  const before = await pg<{ id: string }[]>`SELECT id FROM volume_merge_jobs WHERE id IN (${superseded}, ${sidePurged}, ${parked}, ${lapsed})`;
  expect(before.length).toBe(4);
  await retentionPass([v.id]);
  const left = await pg<{ id: string }[]>`SELECT id FROM volume_merge_jobs WHERE id IN (${superseded}, ${sidePurged}, ${parked}, ${lapsed})`;
  expect(left.map((r) => r.id)).toEqual([parked]);
});

dbTest('a parked job blocks an exclusive mount until it is abandoned; a purged one cannot be retried', async () => {
  const v = await busyVolume();
  const { assertNothingMovesHead } = await import('./mounts');
  const { abandonFailedMergeJob, retryFailedMergeJob } = await import('./commits');
  const j = await job(v.id, await side(v.id, v.mount, v.base), 'failed');
  const err = await assertNothingMovesHead({ id: v.id, name: v.id }).then(() => null, (e) => e);
  expect(err?.code).toBe('volume_busy');
  expect(String(err?.message)).toContain('waiting on support');
  expect(String(err?.message)).not.toContain('/internal/admin');
  expect(await abandonFailedMergeJob(j, 'operator gave up')).toEqual({ volumeId: v.id, sideCommitId: expect.any(String) });
  await assertNothingMovesHead({ id: v.id, name: v.id });

  const gone = await job(v.id, await side(v.id, v.mount, v.base, {}, { purged: true }), 'failed');
  expect(await retryFailedMergeJob(gone)).toBe('purged');
  await abandonFailedMergeJob(gone, 'cleanup');
});

dbTest('stale parked jobs are paged on once a day, each by name', async () => {
  const v = await busyVolume();
  const { alertStaleParkedJobs } = await import('./gc');
  const fresh = await job(v.id, await side(v.id, v.mount, v.base), 'failed', { finishedDaysAgo: 2 });
  const stale = await job(v.id, await side(v.id, v.mount, v.base), 'failed', { finishedDaysAgo: 8 });
  await pg`DELETE FROM region_state WHERE key = 'vol.gc.merge_parked_stale'`;
  const paged = await alertStaleParkedJobs(Date.now());
  expect(paged).toContain(stale);
  expect(paged).not.toContain(fresh);
  expect(await alertStaleParkedJobs(Date.now())).toEqual([]);
});

/** ownCommitsOf for one side commit, as dispatch calls it. */
async function ownOf(volumeId: string, sideId: string) {
  const { ownCommitsOf } = await import('./commits');
  const { db } = await import('../db/client');
  const [r] = await pg`SELECT * FROM volume_commits WHERE id = ${sideId}`;
  const own = await ownCommitsOf(db as any, volumeId, [{ ...r, id: sideId, mountId: r!.mount_id, stats: r!.stats, createdAt: r!.created_at } as any]);
  return own.get(sideId);
}

dbTest('a merged commit inside a parked resubmission\'s window keeps its done job past 30 days', async () => {
  const v = await busyVolume();
  const o = await side(v.id, v.mount, v.base);
  const s1 = await side(v.id, v.mount, v.base, {}, { purged: true });
  const r3 = await side(v.id, v.mount, v.base, { resubmit_of: o });
  await job(v.id, o, 'failed', { superseded: true, finishedDaysAgo: 35 });
  const d1 = await job(v.id, s1, 'done', { finishedDaysAgo: 31 });
  const j3 = await job(v.id, r3, 'failed', { finishedDaysAgo: 31 });
  await pg`UPDATE volume_commits SET purged_at = now() - interval '31 days' WHERE id = ${s1}`;
  await retentionPass([v.id]);
  expect((await pg`SELECT 1 FROM volume_merge_jobs WHERE id = ${d1}`).length).toBe(1);
  expect((await ownOf(v.id, r3))?.ids).toEqual([o]);
  // Settled, the done job goes.
  const { abandonFailedMergeJob } = await import('./commits');
  await abandonFailedMergeJob(j3, 'test');
  await retentionPass([v.id]);
  expect((await pg`SELECT 1 FROM volume_merge_jobs WHERE id = ${d1}`).length).toBe(0);
});

dbTest('a superseded job is kept for its own resubmission only, not for any merge of its mount', async () => {
  const v = await busyVolume();
  const o = await side(v.id, v.mount, v.base);
  const r1 = await side(v.id, v.mount, v.base, { resubmit_of: o });
  const c2 = await side(v.id, v.mount, v.base);
  const jo = await job(v.id, o, 'failed', { superseded: true, finishedDaysAgo: 35 });
  await job(v.id, r1, 'done', { finishedDaysAgo: 34 });
  await job(v.id, c2, 'pending');
  await retentionPass([v.id]);
  expect((await pg`SELECT 1 FROM volume_merge_jobs WHERE id = ${jo}`).length).toBe(0);
});

dbTest('a parked job whose merge inputs are purged does not hold an exclusive mount off', async () => {
  const v = await busyVolume();
  const { assertNothingMovesHead } = await import('./mounts');
  const { retryFailedMergeJob } = await import('./commits');
  const j = await job(v.id, await side(v.id, v.mount, v.base), 'failed', { finishedDaysAgo: 40 });
  await pg`UPDATE volume_commits SET purged_at = now() - interval '39 days', expired_at = now() - interval '41 days' WHERE id = ${v.base}`;
  expect(await retryFailedMergeJob(j)).toBe('purged');
  await assertNothingMovesHead({ id: v.id, name: v.id });
  const { abandonFailedMergeJob } = await import('./commits');
  await abandonFailedMergeJob(j, 'cleanup');
});

dbTest('a parked resubmission pins its origin even once the origin\'s own job row is gone', async () => {
  const v = await busyVolume();
  const o = await side(v.id, v.mount, v.base);
  const r3 = await side(v.id, v.mount, v.base, { resubmit_of: o });
  await job(v.id, r3, 'failed', { finishedDaysAgo: 3 });
  await retainTwice(v.id);
  expect(await expired([o, r3])).toEqual({ [o]: false, [r3]: false });
});

async function mergeCommands(volumeId: string): Promise<any[]> {
  const rows = await pg`SELECT payload FROM host_commands WHERE op = 'volume.gateway.merge' AND payload->>'volumeId' = ${volumeId}`;
  return rows.flatMap((r) => (r.payload as any).jobs ?? []);
}

dbTest('dispatch parks a job whose base was purged and merges the next one', async () => {
  const v = await busyVolume();
  const gone = await side(v.id, v.mount, v.base);
  const next = await side(v.id, v.mount, v.given);
  const jg = await job(v.id, gone, 'pending');
  const jn = await job(v.id, next, 'pending');
  await pg`UPDATE volume_commits SET purged_at = now(), expired_at = now() WHERE id = ${v.base}`;
  const { dispatchMerge } = await import('./commits');
  expect(await dispatchMerge(v.id)).not.toBeNull();
  const [g] = await pg`SELECT state, error FROM volume_merge_jobs WHERE id = ${jg}`;
  expect(g).toEqual({ state: 'failed', error: 'side commit or its base was purged' });
  expect((await mergeCommands(v.id)).map((j) => j.jobId)).toEqual([jn]);
});

dbTest('drive mode: a purged commit the mount was given parks the job rather than merging without it', async () => {
  const v = await busyVolume('drive');
  const s = await side(v.id, v.mount, v.base);
  const j = await job(v.id, s, 'pending');
  await pg`UPDATE volume_commits SET purged_at = now(), expired_at = now() WHERE id = ${v.given}`;
  const { dispatchMerge, retryFailedMergeJob } = await import('./commits');
  expect(await dispatchMerge(v.id)).toBeNull();
  const [row] = await pg`SELECT state, error FROM volume_merge_jobs WHERE id = ${j}`;
  expect(row).toEqual({ state: 'failed', error: 'the commit its mount was given was purged' });
  expect(await mergeCommands(v.id)).toEqual([]);
  expect(await retryFailedMergeJob(j)).toBe('purged');
});

dbTest('drive mode: an ended mount stays while its parked job can land; without it the job is not merged', async () => {
  const v = await busyVolume('drive');
  await pg`UPDATE volume_mounts SET unmounted_at = now() - interval '31 days' WHERE id = ${v.mount}`;
  const j = await job(v.id, await side(v.id, v.mount, v.base), 'failed', { finishedDaysAgo: 31 });
  await retentionPass([v.id]);
  expect((await pg`SELECT 1 FROM volume_mounts WHERE id = ${v.mount}`).length).toBe(1);
  expect((await expired([v.given]))[v.given]).toBe(false);
  const { abandonFailedMergeJob, dispatchMerge, retryFailedMergeJob } = await import('./commits');
  await abandonFailedMergeJob(j, 'test');
  await retentionPass([v.id]);
  expect((await pg`SELECT 1 FROM volume_mounts WHERE id = ${v.mount}`).length).toBe(0);

  // A row lost anyway: the given cannot be read, so the job parks.
  const w = await busyVolume('drive');
  const k = await job(w.id, await side(w.id, w.mount, w.base), 'pending');
  await pg`DELETE FROM volume_mounts WHERE id = ${w.mount}`;
  expect(await dispatchMerge(w.id)).toBeNull();
  const [row] = await pg`SELECT state, error FROM volume_merge_jobs WHERE id = ${k}`;
  expect(row).toEqual({ state: 'failed', error: 'the commit its mount was given is missing' });
  expect(await mergeCommands(w.id)).toEqual([]);
  expect(await retryFailedMergeJob(k)).toBe('purged');
  const { assertNothingMovesHead } = await import('./mounts');
  await assertNothingMovesHead({ id: w.id, name: w.id });
  await abandonFailedMergeJob(k, 'cleanup');
});

dbTest('a parked job whose base row was reaped cannot be retried', async () => {
  const v = await busyVolume();
  const j = await job(v.id, await side(v.id, v.mount, v.base), 'failed', { finishedDaysAgo: 25 });
  await pg`UPDATE volume_mounts SET base_commit_id = NULL WHERE id = ${v.mount}`;
  await pg`DELETE FROM volume_commits WHERE id = ${v.base}`;
  const { abandonFailedMergeJob, retryFailedMergeJob } = await import('./commits');
  expect(await retryFailedMergeJob(j)).toBe('purged');
  await abandonFailedMergeJob(j, 'cleanup');
});

dbTest('drive mode: a mount whose host was declared lost keeps what it was given and its base', async () => {
  // A host silent for five minutes is declared lost and its mounts are marked
  // lost but not ended (markHostMountsLost): the host may come back with the
  // VM still writing, and nothing reports such a mount mounted again until it
  // next closes. Its side commit, made days later, merges against both.
  const v = await busyVolume('drive');
  const lostHost = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE volume_mounts SET state = 'mounted', unmounted_at = NULL, host_id = ${lostHost} WHERE id = ${v.mount}`;
  await pg`UPDATE hosts SET state = 'lost' WHERE id = ${lostHost}`;
  const { markHostMountsLost } = await import('./mounts');
  expect(await markHostMountsLost(lostHost)).toBe(1);
  expect((await pg`SELECT state, unmounted_at FROM volume_mounts WHERE id = ${v.mount}`)[0]).toEqual({ state: 'lost', unmounted_at: null });

  // Retention now, and again past the trash window: the purge would delete
  // whatever the first pass expired.
  const { runRetention, retainVolume } = await import('./gc');
  const only = async (id: string, now: number, opts: { keepLast: number; days: number }) => (id === v.id ? retainVolume(id, now, opts) : 0);
  await runRetention(Date.now(), only);
  await runRetention(Date.now() + 3 * 86_400_000, only);
  const rows = await pg<{ id: string; e: boolean; p: boolean }[]>`
    SELECT id, expired_at IS NOT NULL AS e, purged_at IS NOT NULL AS p FROM volume_commits WHERE id IN (${v.base}, ${v.given})`;
  expect(Object.fromEntries(rows.map((r) => [r.id, [r.e, r.p]]))).toEqual({ [v.base]: [false, false], [v.given]: [false, false] });

  // The host's commit then merges, given and all, instead of parking.
  const s = await side(v.id, v.mount, v.base, {}, { daysAgo: 0 });
  const j = await job(v.id, s, 'pending');
  const { dispatchMerge, abandonFailedMergeJob } = await import('./commits');
  await dispatchMerge(v.id);
  const [row] = await pg`SELECT state, error FROM volume_merge_jobs WHERE id = ${j}`;
  expect(row).toEqual({ state: 'running', error: null });
  expect((await mergeCommands(v.id)).find((x) => x.jobId === j)?.given?.commitId).toBe(v.given);
  await pg`UPDATE volume_merge_jobs SET state = 'failed', finished_at = now() WHERE id = ${j}`;
  await abandonFailedMergeJob(j, 'cleanup');
  await pg`DELETE FROM host_commands WHERE host_id = ${lostHost}`;
  await pg`UPDATE volume_mounts SET host_id = NULL WHERE id = ${v.mount}`;
  await pg`DELETE FROM hosts WHERE id = ${lostHost}`;
});

dbTest('drive mode: a lost mount its host comes back serving is mounted again and synced on', async () => {
  // markHostMountsLost marked it lost; its host came back with the VM still
  // writing and lists it in the heartbeat's volSave. Left lost, drive sync
  // never moved its given on, so every later commit merged against a commit
  // retention had purged by then: each one parked and its host gave it up.
  const v = await busyVolume('drive');
  const back = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 1}'::jsonb, vol_v = 3 WHERE id = ${back}`;
  const tpl = await makeTemplate(pg);
  const sbx = await makeSandbox(pg, { orgId, templateId: tpl, hostId: back });
  // Two more of its mounts, which must stay lost: one its host restarted
  // under (the uncommitted data went with it), one whose sandbox was failed.
  const { newMountId } = await import('./paths');
  const restarted = newMountId(), failedSbx = await makeSandbox(pg, { orgId, templateId: tpl, hostId: back }, { state: 'failed-start' }), other = newMountId();
  await pg`UPDATE volume_mounts SET state = 'mounted', unmounted_at = NULL, host_id = ${back}, sandbox_id = ${sbx} WHERE id = ${v.mount}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state, error)
           VALUES (${restarted}, ${v.id}, ${orgId}, ${sbx}, ${back}, '/other', 1, ${v.base}, ${v.given}, 'lost', 'the host restarted; uncommitted data is gone'),
                  (${other}, ${v.id}, ${orgId}, ${failedSbx}, ${back}, '/data', 1, ${v.base}, ${v.given}, 'mounted', NULL)`;
  const { markHostMountsLost } = await import('./mounts');
  expect(await markHostMountsLost(back)).toBe(2);
  await pg`UPDATE sandboxes SET state = 'failed-start' WHERE id = ${failedSbx}`;

  const { hostVolSave } = await import('./hostApi');
  // A different generation is another device, not this one coming back.
  await hostVolSave(back, [{ mountId: v.mount, generation: 2, dirtyBytes: 0 }], true);
  expect((await pg`SELECT state FROM volume_mounts WHERE id = ${v.mount}`)[0]!.state).toBe('lost');
  await hostVolSave(back, [v.mount, restarted, other].map((mountId) => ({ mountId, generation: 1, dirtyBytes: 4096 })), true);
  const st = Object.fromEntries((await pg<{ id: string; state: string; error: string | null }[]>`
    SELECT id, state, error FROM volume_mounts WHERE id IN (${v.mount}, ${restarted}, ${other})`).map((r) => [r.id, [r.state, r.error]]));
  expect(st[v.mount]).toEqual(['mounted', null]);
  expect(st[restarted]![0]).toBe('lost');
  expect(st[other]![0]).toBe('lost');
  // Drive sync picks it up again (the reapers' reconcile is the backstop):
  // its given moves on to head.
  const { reconcileDriveSync } = await import('./driveSync');
  await reconcileDriveSync();
  const syncs = await pg`SELECT DISTINCT payload->>'mountId' AS m FROM host_commands WHERE host_id = ${back} AND op = 'volume.sync'`;
  expect(syncs.map((r: any) => r.m)).toEqual([v.mount]);

  await pg`DELETE FROM host_commands WHERE host_id = ${back}`;
  await pg`DELETE FROM volume_mounts WHERE id IN (${restarted}, ${other})`;
  await pg`UPDATE volume_mounts SET host_id = NULL, state = 'unmounted', unmounted_at = now() WHERE id = ${v.mount}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (${sbx}, ${failedSbx})`;
  await pg`DELETE FROM sandboxes WHERE id IN (${sbx}, ${failedSbx})`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ${back}`;
});

dbTest('an ended mount its host still commits through keeps its base, given and row', async () => {
  // Ended (its sandbox deleted, say) while its host kept the mount and went
  // on committing: the last dirty figure it reported was 0, so the dirty pin
  // did not hold. Its next commit merges against the same base and given.
  const v = await busyVolume('drive');
  await pg`UPDATE volume_mounts SET unmounted_at = now() - interval '2 days', last_commit_at = now() - interval '1 hour', dirty_bytes = 0 WHERE id = ${v.mount}`;
  await retainTwice(v.id);
  expect(await expired([v.base, v.given])).toEqual({ [v.base]: false, [v.given]: false });

  // Past the row's end of life it stays while those commits keep coming,
  // and goes once they have stopped for as long.
  const { runRetention } = await import('./gc');
  const none = async () => 0;
  await pg`UPDATE volume_mounts SET unmounted_at = now() - interval '40 days', last_commit_at = now() - interval '1 day' WHERE id = ${v.mount}`;
  await runRetention(Date.now(), none);
  expect((await pg`SELECT 1 FROM volume_mounts WHERE id = ${v.mount}`).length).toBe(1);
  await pg`UPDATE volume_mounts SET last_commit_at = now() - interval '31 days' WHERE id = ${v.mount}`;
  await runRetention(Date.now(), none);
  expect((await pg`SELECT 1 FROM volume_mounts WHERE id = ${v.mount}`).length).toBe(0);
});
