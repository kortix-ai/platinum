// The purge of expired commits (vol/gc.ts purgeExpired) and a revive that
// lands while it runs (a never_expire visit, a new pin: expired_at NULL where
// purged_at is NULL). The purge claims a commit (purged_at, only while it is
// still expired) before it deletes the commit's files, so:
//   - a revive between the purge's read and its claim keeps the commit: not
//     purged, still revived, every file in place;
//   - a revive after the claim writes nothing (the commit is purged): never a
//     revived commit whose files are gone;
//   - an expired commit nothing revives is purged and its files are deleted;
//   - a commit whose files cannot be deleted stays unpurged for the next pass.
//
// Real Postgres, the retention pass with no volume visits, an in-process S3.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

/** Runs once, at the stand-in S3's next DELETE: what lands while the purge deletes. */
let onDelete: ((key: string) => Promise<void>) | null = null;
/** Keys whose DELETE answers 500. */
const refuse = new Set<string>();
/** A store that answers 404 to a DELETE of a key it does not hold (AWS and MinIO answer 204). */
let missing404 = false;
const store = new Map<string, Uint8Array>();
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const key = new URL(req.url).pathname.split('/').slice(2).map(decodeURIComponent).join('/');
    if (req.method === 'DELETE') {
      if (refuse.has(key)) return new Response('<Error><Code>InternalError</Code></Error>', { status: 500 });
      if (missing404 && !store.has(key)) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
      if (onDelete) { const f = onDelete; onDelete = null; await f(key); }
      store.delete(key);
      return new Response(null, { status: 204 });
    }
    if (req.method === 'PUT') { store.set(key, new Uint8Array(await req.arrayBuffer())); return new Response(null); }
    if (req.method === 'GET' && key) { const o = store.get(key); return o ? new Response(o) : new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 }); }
    return new Response(null, { status: 400 });
  },
});
process.env.PT_S3_BUCKET = `purge-${crypto.randomUUID()}`;
process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${server.port}`;
process.env.PT_S3_REGION = 'test';
process.env.PT_S3_PREFIX = 'it';
process.env.PT_S3_ACCESS_KEY = 'test';
process.env.PT_S3_SECRET_KEY = 'test';

const pg = intPg();
const DAY = 86_400_000;
const GIB = 1024 ** 3;
const FILES = ['commit.json', 'index.bin', 'image.json', 'boottrace.bin'];
const sha = (c: string) => c.repeat(64).slice(0, 64);
let orgId = '';
const made: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  await (await import('../config')).loadConfig();
  orgId = await makeOrg(pg);
});

afterAll(async () => {
  server.stop(true);
  if (!DB_READY) return pg.end();
  if (made.length) {
    await pg`DELETE FROM volume_commits WHERE volume_id IN ${pg(made)}`;
    await pg`DELETE FROM volumes WHERE id IN ${pg(made)}`;
  }
  await cleanupOrg(pg, orgId);
  await pg.end();
});

/** A never_expire volume with `n` commits expired 3 days ago (past the 48 h trash window), each with its files in S3. */
async function expiredCommits(n: number): Promise<{ volumeId: string; commits: string[]; keys: (c: string) => string[] }> {
  const { newVolumeId, newCommitId } = await import('./paths');
  const { commitDir, volS3 } = await import('./s3');
  const volumeId = newVolumeId();
  made.push(volumeId);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, retention)
           VALUES (${volumeId}, ${orgId}, ${volumeId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, ${GIB}, ${'d'.repeat(64)}, 2, '{"mode":"never_expire"}'::jsonb)`;
  const cfg = volS3()!.cfg;
  const keys = (c: string) => FILES.map((f) => `${commitDir(cfg, orgId, volumeId, c)}${f}`);
  const commits: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = newCommitId();
    commits.push(id);
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, expired_at)
             VALUES (${id}, ${volumeId}, ${orgId}, ${i + 1}, false, 'merge', 'sandbox', ${sha('1')}, ${sha('2')}, 1, true, ${new Date(Date.now() - 3 * DAY)})`;
    for (const k of keys(id)) store.set(k, new TextEncoder().encode(k));
  }
  return { volumeId, commits, keys };
}

const state = async (id: string) => (await pg`SELECT expired_at IS NOT NULL AS expired, purged_at IS NOT NULL AS purged FROM volume_commits WHERE id = ${id}`)[0];
/** The revive's own statement (gc.ts retainVolume write('revive')): one row when it revived the commit. */
const revive = async (id: string) => (await pg`UPDATE volume_commits SET expired_at = NULL WHERE id = ${id} AND purged_at IS NULL RETURNING id`).length;

dbTest('a revive between the purge read and its claim keeps the commit: not purged, revived, every file in place; the other is purged', async () => {
  const { runRetention, __onPurgeRead } = await import('./gc');
  const { commits: [kept, gone], keys } = await expiredCommits(2);
  let revived = -1;
  __onPurgeRead(async (ids) => { if (ids.includes(kept!) && revived < 0) revived = await revive(kept!); });
  try {
    // No volume is visited: only the purge runs.
    await runRetention(Date.now(), (async () => 0) as any);
  } finally { __onPurgeRead(null); }
  expect(revived).toBe(1);
  expect(await state(kept!)).toEqual({ expired: false, purged: false });
  for (const k of keys(kept!)) expect(store.has(k)).toBe(true);
  expect(await state(gone!)).toEqual({ expired: true, purged: true });
  for (const k of keys(gone!)) expect(store.has(k)).toBe(false);
}, 60_000);

dbTest('a revive while the purge deletes a commit\'s files finds it purged and writes nothing: never a revived commit without its files', async () => {
  const { runRetention } = await import('./gc');
  const { commits: [c], keys } = await expiredCommits(1);
  let revived = -1;
  // Armed again on another commit's delete (the purge reads every expired commit of the database).
  const during = async (key: string) => { if (keys(c!).includes(key)) revived = await revive(c!); else onDelete = during; };
  onDelete = during;
  await runRetention(Date.now(), (async () => 0) as any);
  onDelete = null;
  // The revive ran during the delete (before the old purge's write): it must not have kept a commit whose files then went.
  expect(revived).toBe(0);
  expect(await state(c!)).toEqual({ expired: true, purged: true });
  for (const k of keys(c!)) expect(store.has(k)).toBe(false);
}, 60_000);

dbTest('a commit whose files the purge cannot delete stays unpurged and expired, for the next pass', async () => {
  const { runRetention } = await import('./gc');
  const { commits: [c], keys } = await expiredCommits(1);
  const bad = keys(c!)[1]!;
  refuse.add(bad);
  try { await runRetention(Date.now(), (async () => 0) as any); } finally { refuse.delete(bad); }
  expect(await state(c!)).toEqual({ expired: true, purged: false });
  expect(store.has(bad)).toBe(true);
  // The next pass, with the store answering, purges it.
  await runRetention(Date.now(), (async () => 0) as any);
  expect(await state(c!)).toEqual({ expired: true, purged: true });
  for (const k of keys(c!)) expect(store.has(k)).toBe(false);
}, 60_000);

const noVisit = (async () => 0) as any;
const files = (keys: string[]) => keys.filter((k) => store.has(k)).length;

dbTest('a purged commit whose files outlived its purge (a crash after the claim) loses them to the reaper, before its row', async () => {
  const { runRetention } = await import('./gc');
  const { commits: [c], keys } = await expiredCommits(1);
  // What a crash between the claim and the deletes leaves: purged, every file there, past the rows' end of life.
  await pg`UPDATE volume_commits SET purged_at = now() - interval '31 days' WHERE id = ${c!}`;
  await runRetention(Date.now(), noVisit);
  expect(await state(c!)).toBeUndefined();
  expect(files(keys(c!))).toBe(0);
}, 60_000);

dbTest('a purge that stops after its claim, or whose take-back fails, leaves no file of the commit once the reaper ran', async () => {
  const { runRetention, __purgeFaults } = await import('./gc');
  const { commits: [crashed, unmarked], keys } = await expiredCommits(2);
  const bad = keys(unmarked!)[1]!;
  refuse.add(bad);
  __purgeFaults({
    afterClaim: (id) => { if (id === crashed) throw new Error('crash after the claim (test)'); },
    takeBack: (id) => { if (id === unmarked) throw new Error('take-back lost (test)'); },
  });
  try { await runRetention(Date.now(), noVisit); } finally { __purgeFaults(null); refuse.delete(bad); }
  // Both are purged rows that still hold files, and no purge reads a purged row again.
  expect(await state(crashed!)).toEqual({ expired: true, purged: true });
  expect(files(keys(crashed!))).toBe(4);
  expect(await state(unmarked!)).toEqual({ expired: true, purged: true });
  expect(store.has(bad)).toBe(true);
  await runRetention(Date.now(), noVisit);
  expect(files(keys(crashed!))).toBe(4);
  // Past the rows' end of life the reaper deletes their files, then the rows.
  await pg`UPDATE volume_commits SET purged_at = now() - interval '31 days' WHERE id IN ${pg([crashed!, unmarked!])}`;
  await runRetention(Date.now(), noVisit);
  for (const c of [crashed!, unmarked!]) {
    expect(await state(c)).toBeUndefined();
    expect(files(keys(c))).toBe(0);
  }
}, 60_000);

dbTest('a purged commit whose files the reaper cannot delete keeps its row for the next pass', async () => {
  const { runRetention } = await import('./gc');
  const { commits: [c], keys } = await expiredCommits(1);
  await pg`UPDATE volume_commits SET purged_at = now() - interval '31 days' WHERE id = ${c!}`;
  const bad = keys(c!)[2]!;
  refuse.add(bad);
  try { await runRetention(Date.now(), noVisit); } finally { refuse.delete(bad); }
  expect(await state(c!)).toEqual({ expired: true, purged: true });
  expect(store.has(bad)).toBe(true);
  await runRetention(Date.now(), noVisit);
  expect(await state(c!)).toBeUndefined();
  expect(files(keys(c!))).toBe(0);
}, 60_000);

/** `n` commits purged 31 days ago, oldest first, `tie` of them at one instant. */
async function reapable(n: number, tie = 0) {
  const v = await expiredCommits(n);
  for (const [i, c] of v.commits.entries()) {
    await pg`UPDATE volume_commits SET purged_at = date_trunc('day', now()) - interval '40 days' + ${Math.max(0, i - tie)} * interval '1 minute' WHERE id = ${c}`;
  }
  return v;
}
const rowsLeft = async (volumeId: string) => (await pg`SELECT id FROM volume_commits WHERE volume_id = ${volumeId}`).map((r) => r.id as string).sort();

dbTest('one pass reaps every page of purged commits, across rows purged at one instant', async () => {
  const { runRetention, __setReapLimits } = await import('./gc');
  const { volumeId, commits, keys } = await reapable(11, 5);
  __setReapLimits({ page: 3 });
  try { await runRetention(Date.now(), noVisit); } finally { __setReapLimits(null); }
  expect(await rowsLeft(volumeId)).toEqual([]);
  expect(commits.reduce((sum, c) => sum + files(keys(c)), 0)).toBe(0);
}, 60_000);

dbTest('a whole page of rows that must stay does not hold up the rows behind it', async () => {
  const { runRetention, __setReapLimits } = await import('./gc');
  const { volumeId, commits, keys } = await reapable(8);
  const [tagged, merging, redacted] = commits as [string, string, string];
  await pg`INSERT INTO volume_tags (volume_id, name, commit_id) VALUES (${volumeId}, 'keep', ${tagged})`;
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state) VALUES (${`vmj_${crypto.randomUUID()}`}, ${volumeId}, ${merging}, 'pending')`;
  await pg`UPDATE volume_commits SET redacted_at = now() WHERE id = ${redacted}`;
  __setReapLimits({ page: 2 });
  try {
    await runRetention(Date.now(), noVisit);
    expect(await rowsLeft(volumeId)).toEqual([tagged, merging, redacted].sort());
    for (const c of [tagged, merging, redacted]) expect(files(keys(c))).toBe(FILES.length);
  } finally {
    __setReapLimits(null);
    await pg`DELETE FROM volume_tags WHERE volume_id = ${volumeId}`;
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${volumeId}`;
    // Free to go now, they would take places in the next test's pages.
    await pg`DELETE FROM volume_commits WHERE volume_id = ${volumeId}`;
  }
}, 60_000);

dbTest('a file that cannot be deleted keeps its row only; a bucket that refuses page after page ends the pass', async () => {
  const { runRetention, __setReapLimits } = await import('./gc');
  const { volumeId, commits, keys } = await reapable(9);
  __setReapLimits({ page: 3, refused: 1 });
  try {
    refuse.add(keys(commits[0]!)[1]!);
    for (const c of commits.slice(3, 6)) refuse.add(keys(c)[0]!);
    await runRetention(Date.now(), noVisit);
    expect(await rowsLeft(volumeId)).toEqual([commits[0]!, ...commits.slice(3)].sort());
    refuse.clear();
    // On behind the refused page first, then again from the oldest.
    await runRetention(Date.now(), noVisit);
    expect(await rowsLeft(volumeId)).toEqual([commits[0]!, ...commits.slice(3, 6)].sort());
    await runRetention(Date.now(), noVisit);
    expect(await rowsLeft(volumeId)).toEqual([]);
  } finally { refuse.clear(); __setReapLimits(null); }
}, 60_000);

dbTest('oldest rows that always refuse their deletes, whole pages of them, do not hold up the rows behind them', async () => {
  const { runRetention, __setReapLimits } = await import('./gc');
  const { volumeId, commits, keys } = await reapable(14);
  for (const c of commits.slice(0, 8)) refuse.add(keys(c)[0]!);
  const pass = async () => { await runRetention(Date.now(), noVisit); return rowsLeft(volumeId); };
  try {
    // Fewer refused pages than end a pass: it goes past them.
    __setReapLimits({ page: 2, refused: 5, max: 2 });
    expect(await pass()).toEqual([...commits.slice(0, 8), ...commits.slice(10)].sort());
    // More of them: each pass goes on where the last one ended.
    __setReapLimits({ page: 2, refused: 3 });
    expect(await pass()).toEqual([...commits.slice(0, 8), ...commits.slice(10)].sort());
    expect(await pass()).toEqual(commits.slice(0, 8).sort());
    // And they go once the bucket takes their deletes.
    refuse.clear();
    expect(await pass()).toEqual([]);
  } finally { refuse.clear(); __setReapLimits(null); }
}, 60_000);

dbTest('a pass stops at its row cap and at its time budget; the next one goes on', async () => {
  const { runRetention, __setReapLimits } = await import('./gc');
  const { volumeId, commits } = await reapable(6);
  try {
    __setReapLimits({ page: 2, max: 4 });
    await runRetention(Date.now(), noVisit);
    expect(await rowsLeft(volumeId)).toEqual(commits.slice(4).sort());
    __setReapLimits({ budgetMs: 0 });
    await runRetention(Date.now(), noVisit);
    expect(await rowsLeft(volumeId)).toEqual(commits.slice(4).sort());
  } finally { __setReapLimits(null); }
  await runRetention(Date.now(), noVisit);
  expect(await rowsLeft(volumeId)).toEqual([]);
}, 60_000);

dbTest('a purge whose delete fails takes back the expired_at its claim wrote: a deleted volume\'s unexpired commit stays unexpired', async () => {
  const { runRetention } = await import('./gc');
  const { newVolumeId, newCommitId } = await import('./paths');
  const { commitDir, volS3 } = await import('./s3');
  const volumeId = newVolumeId();
  made.push(volumeId);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, deleted_at)
           VALUES (${volumeId}, ${orgId}, ${volumeId.toLowerCase()}, 'vol', 'vold', 'volume', 'deleted', 1, ${GIB}, ${'d'.repeat(64)}, 2, ${new Date(Date.now() - 3 * DAY)})`;
  const c = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${c}, ${volumeId}, ${orgId}, 1, false, 'merge', 'sandbox', ${sha('1')}, ${sha('2')}, 1, true)`;
  const keys = FILES.map((f) => `${commitDir(volS3()!.cfg, orgId, volumeId, c)}${f}`);
  for (const k of keys) store.set(k, new TextEncoder().encode(k));
  refuse.add(keys[0]!);
  try { await runRetention(Date.now(), noVisit); } finally { refuse.delete(keys[0]!); }
  expect(await state(c)).toEqual({ expired: false, purged: false });
  // The next pass purges it, as the deleted volume's commit it is.
  await runRetention(Date.now(), noVisit);
  expect(await state(c)).toEqual({ expired: true, purged: true });
  expect(files(keys)).toBe(0);
}, 60_000);

dbTest('a tag put on a commit that a purge claimed since the tag read it does not revive it', async () => {
  const { putTag } = await import('./service');
  const { db } = await import('../db/client');
  const { volumes, volumeCommits } = await import('../db/schema');
  const { eq } = await import('drizzle-orm');
  const { volumeId, commits: [c] } = await expiredCommits(1);
  const [vol] = await db.select().from(volumes).where(eq(volumes.id, volumeId));
  const [commit] = await db.select().from(volumeCommits).where(eq(volumeCommits.id, c!));
  expect(commit!.expiredAt).not.toBeNull();
  // The purge's claim lands between the tag's read and its revive.
  await pg`UPDATE volume_commits SET purged_at = now() WHERE id = ${c!}`;
  try {
    await putTag(vol as any, 'keep', commit as any);
    expect(await state(c!)).toEqual({ expired: true, purged: true });
  } finally {
    await pg`DELETE FROM volume_tags WHERE volume_id = ${volumeId}`;
  }
}, 60_000);

dbTest('a store that answers 404 for a missing key: the purge and the reaper count it as deleted', async () => {
  const { runRetention } = await import('./gc');
  const { commits: [expired, purged], keys } = await expiredCommits(2);
  // Neither commit has a boot trace; the purged one lost all but commit.json to an earlier purge.
  store.delete(keys(expired!)[3]!);
  for (const k of keys(purged!).slice(1)) store.delete(k);
  await pg`UPDATE volume_commits SET purged_at = now() - interval '31 days' WHERE id = ${purged!}`;
  missing404 = true;
  try { await runRetention(Date.now(), noVisit); } finally { missing404 = false; }
  expect(await state(expired!)).toEqual({ expired: true, purged: true });
  expect(files(keys(expired!))).toBe(0);
  expect(await state(purged!)).toBeUndefined();
  expect(files(keys(purged!))).toBe(0);
}, 60_000);
