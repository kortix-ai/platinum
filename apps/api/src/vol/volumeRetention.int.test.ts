// A volume's own history retention (volumes.retention) against a real schema:
//
//   - the done check of the plan: a never_expire volume keeps a commit more
//     than 7 days old and outside the newest 50 through a retention run that
//     expires the same commit on a default volume in the same run; the same
//     through the admin's one-volume visit and an operator's full run;
//   - from never_expire to a window, the next run (not an operator's full
//     run) reads the volume and expires what falls outside the window;
//   - a visit applies the setting the volume has when the visit reads it, and
//     a PATCH that commits after that read (or holds the row while the visit
//     writes) leaves no expiry, no revive and no mark, so the next pass reads
//     it again, and the visit counts only the expiries it wrote;
//   - a never_expire visit reads no commit list: its first visit reads the ids
//     of what is expired and revives them by batch, each batch under the
//     setting check, never a commit purged meanwhile, and leaves a mark that
//     holds the setting; a later visit then makes no commit query at all;
//   - a setting that goes to a window and back during a never_expire visit
//     leaves no mark that holds it, so the next pass revives what the window
//     expired; a steady visit moves only a mark that holds never_expire, and
//     a first visit's mark waits for a PATCH that holds the volume row;
//   - a named merge commit (on_behalf_of, message, or both) older than an hour
//     and outside keep_last is not thinned; an unnamed one in the same bucket is;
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

async function commit(volumeId: string, seq: number | null, ageMs: number, kind: string, now: number, attr: { message?: string; onBehalfOf?: unknown } = {}): Promise<string> {
  const { newCommitId } = await import('./paths');
  const id = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, message, on_behalf_of, created_at)
           VALUES (${id}, ${volumeId}, ${orgId}, ${seq}, ${seq !== null}, ${kind}, 'api_key', ${sha('1')}, ${sha('e')}, 1, true,
             ${attr.message ?? null}, ${attr.onBehalfOf === undefined ? null : pg.json(attr.onBehalfOf as any)}, ${new Date(now - ageMs)})`;
  return id;
}

/** The same history on a volume: the oldest commit 10 days back, then 55 head commits inside the week, each in its own 10-minute bucket. */
async function history(volumeId: string, now: number): Promise<string> {
  const oldest = await commit(volumeId, 1, 10 * DAY, 'fast', now);
  for (let i = 0; i < 55; i++) await commit(volumeId, i + 2, 2 * DAY - i * 11 * 60_000, 'fast', now);
  await pg`UPDATE volumes SET commit_seq = 56 WHERE id = ${volumeId}`;
  return oldest;
}

/** One pass at `now`, reading only this file's volumes; the ids it visited. `before` runs ahead of each visit. */
async function pass(now: number, o: { all?: boolean; before?: (id: string) => Promise<void> } = {}): Promise<Set<string>> {
  const { runRetention, retainVolume } = await import('./gc');
  const visited = new Set<string>();
  await runRetention(now, async (id, n, d) => {
    if (!made.includes(id)) return 0;
    visited.add(id);
    await o.before?.(id);
    return retainVolume(id, n, d);
  }, { all: o.all });
  return visited;
}

const record = async (id: string) => {
  const { db } = await import('../db/client');
  const { volumes } = await import('../db/schema');
  const { eq } = await import('drizzle-orm');
  return (await db.select().from(volumes).where(eq(volumes.id, id)))[0]!;
};
const patchRetention = async (id: string, retention: unknown) => (await import('./service')).updateVolume(await record(id), { retention });
const markOf = async (id: string) => (await pg`SELECT next_at FROM volume_retention_marks WHERE volume_id = ${id}`)[0] as { next_at: Date } | undefined;
const markRow = async (id: string) => (await pg`SELECT visited_at, next_at, retention FROM volume_retention_marks WHERE volume_id = ${id}`)[0] as
  { visited_at: Date; next_at: Date; retention: unknown } | undefined;
const expiredCount = async (id: string) => (await pg`SELECT count(*)::int AS n FROM volume_commits WHERE volume_id = ${id} AND expired_at IS NOT NULL`)[0]!.n as number;

/**
 * Runs `visit` while another session holds volume_commits in ACCESS EXCLUSIVE
 * mode, which any read or write of the table waits for: true when this
 * process's sweep session (gc.ts sweepDb) waited on it.
 */
async function waitsOnCommits(visit: () => Promise<unknown>): Promise<boolean> {
  const lock = await pg.reserve();
  const sweep = `platinum-cp-sweep-${process.pid}`;
  let waited = false;
  try {
    await lock`BEGIN`;
    await lock`LOCK TABLE volume_commits IN ACCESS EXCLUSIVE MODE`;
    let done = false;
    const run = visit().finally(() => { done = true; });
    // No timer: each turn is a query. Either the visit ends, or the sweep session waits on the table.
    while (!done) {
      const [w] = await pg`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation JOIN pg_stat_activity a ON a.pid = l.pid
                            WHERE NOT l.granted AND c.relname = 'volume_commits' AND a.application_name = ${sweep}`;
      if (w!.n > 0) { waited = true; break; }
    }
    await lock`COMMIT`;
    await run;
  } finally {
    lock.release();
  }
  return waited;
}

const expiredAt = async (id: string) => (await pg`SELECT expired_at FROM volume_commits WHERE id = ${id}`)[0]!.expired_at as Date | null;

dbTest('done check: a never_expire volume keeps a commit older than 7 days and outside the newest 50; a default volume expires it in the same run', async () => {
  const now = Date.now();
  const kept = await volume({ mode: 'never_expire' });
  const plain = await volume(null);
  const oldKept = await history(kept, now);
  const oldPlain = await history(plain, now);
  const visited = await pass(now);
  expect(visited.has(kept) && visited.has(plain)).toBe(true);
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
  const r = await patchRetention(v, { mode: 'window', days: 7, keep_last: 50 });
  expect(r.retentionChanged).toBe(true);
  expect(r.row.retention).toEqual({ mode: 'window', days: 7, keep_last: 50 });
  expect((await pass(now + 120_000)).has(v)).toBe(true);
  expect(await expiredAt(oldest)).not.toBeNull();
  // And back to never_expire: the expired commit, still unpurged, is revived.
  await patchRetention(v, { mode: 'never_expire' });
  await pass(now + 180_000);
  expect(await expiredAt(oldest)).toBeNull();
}, 60_000);

const AGENT = { kind: 'agent', id: 'agt_synthetic_1', label: 'Synthetic agent' };
for (const [label, attr] of [
  ['message alone', { message: 'Turn on debug' }],
  ['on_behalf_of alone', { onBehalfOf: AGENT }],
  ['both', { message: 'Turn on debug', onBehalfOf: AGENT }],
] as const) {
  dbTest(`a merge commit named by ${label}, older than an hour and outside keep_last, is not thinned; an unnamed one in its bucket is`, async () => {
    const now = Date.now();
    const v = await volume(null);
    // One 10-minute bucket 2 h back: an unnamed merge, a named one, and the newest, unnamed.
    const bucket = Math.floor((now - 2 * HOUR) / 600_000) * 600_000;
    const at = (offsetMs: number) => now - (bucket + offsetMs);
    const unnamed = await commit(v, 1, at(60_000), 'merge', now);
    const named = await commit(v, 2, at(120_000), 'merge', now, attr);
    const newest = await commit(v, 3, at(180_000), 'merge', now);
    for (let i = 0; i < 50; i++) await commit(v, 10 + i, 30 * 60_000 - i * 1000, 'fast', now);
    await pass(now);
    expect(await expiredAt(newest)).toBeNull();
    expect(await expiredAt(named)).toBeNull();
    expect(await expiredAt(unnamed)).not.toBeNull();
  }, 60_000);
}

dbTest('the admin one-volume visit (retainVolumeIfDue) and the full run (all: true) keep a never_expire volume\'s old commit', async () => {
  const { retainVolumeIfDue, runRetention } = await import('./gc');
  const now = Date.now();
  const kept = await volume({ mode: 'never_expire' });
  const plain = await volume(null);
  const oldKept = await history(kept, now);
  const oldPlain = await history(plain, now);
  expect(await retainVolumeIfDue(kept, now)).toEqual({ volumes: 1, expired: 0 });
  expect((await retainVolumeIfDue(plain, now)).expired).toBe(1);
  expect(await expiredAt(oldKept)).toBeNull();
  expect(await expiredAt(oldPlain)).not.toBeNull();

  const kept2 = await volume({ mode: 'never_expire' });
  const plain2 = await volume(null);
  const old2 = await history(kept2, now);
  const oldPlain2 = await history(plain2, now);
  const r = await runRetention(now, undefined, { all: true });
  expect(r.failed).toEqual([]);
  expect(await expiredAt(old2)).toBeNull();
  expect(await expiredAt(oldPlain2)).not.toBeNull();
}, 60_000);

dbTest('a visit applies the setting the volume has when it reads it, not the one the pass listed it with', async () => {
  const now = Date.now();
  const v = await volume(null);
  const oldest = await history(v, now);
  // Listed by the pass as a default volume; the PATCH commits before the visit reads.
  await pass(now, { before: async (id) => { if (id === v) await patchRetention(v, { mode: 'never_expire' }); } });
  expect(await expiredAt(oldest)).toBeNull();
  expect(await markOf(v)).toBeDefined();
}, 60_000);

dbTest('a PATCH that commits between the visit\'s read and its writes leaves no expiry and no mark; the next pass applies it', async () => {
  const { __onRetentionRead } = await import('./gc');
  const now = Date.now();
  const v = await volume(null);
  const oldest = await history(v, now);
  __onRetentionRead(async (e) => { if (e.volumeId === v) await patchRetention(v, { mode: 'never_expire' }); });
  let expired = -1;
  try { expired = await (await import('./gc')).retainVolume(v, now); } finally { __onRetentionRead(null); }
  // The visit read the default and would have expired the oldest commit: it wrote no row, and counts none.
  expect(expired).toBe(0);
  expect(await expiredAt(oldest)).toBeNull();
  expect(await markOf(v)).toBeUndefined();
  expect((await pass(now + 60_000)).has(v)).toBe(true);
  expect(await expiredAt(oldest)).toBeNull();
  expect(await markOf(v)).toBeDefined();
}, 60_000);

dbTest('a PATCH that holds the volume row while the visit writes: the write waits, reads the committed setting, and does nothing', async () => {
  const { __onRetentionRead } = await import('./gc');
  const now = Date.now();
  const v = await volume(null);
  const oldest = await history(v, now);
  const patch = await pg.reserve();
  let committed = false;
  let waited = false;
  __onRetentionRead(async (e) => {
    if (e.volumeId !== v) return;
    // A PATCH in flight: the row is changed and locked, not yet committed.
    await patch`BEGIN`;
    await patch`UPDATE volumes SET retention = '{"mode":"never_expire"}'::jsonb WHERE id = ${v}`;
    await patch`DELETE FROM volume_retention_marks WHERE volume_id = ${v}`;
    // Commit once the visit's first write waits on the row lock (no timer: each turn is a query).
    void (async () => {
      for (let i = 0; i < 20_000; i++) {
        const [w] = await pg`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
                              WHERE NOT l.granted AND c.relname = 'volumes'`;
        const [t] = await pg`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND locktype = 'transactionid'`;
        if (w!.n > 0 || t!.n > 0) { waited = true; break; }
      }
      await patch`COMMIT`;
      committed = true;
    })();
  });
  try { await pass(now); } finally { __onRetentionRead(null); patch.release(); }
  expect(committed).toBe(true);
  expect(waited).toBe(true);
  expect(await expiredAt(oldest)).toBeNull();
  expect(await markOf(v)).toBeUndefined();
}, 60_000);

dbTest('a never_expire visit reads only the ids of its expired commits, revives them, and leaves a mark that holds the setting', async () => {
  const { __onRetentionRead } = await import('./gc');
  const now = Date.now();
  const forever = await volume({ mode: 'never_expire' });
  const plain = await volume(null);
  for (const v of [forever, plain]) {
    for (let i = 0; i < 120; i++) await commit(v, i + 1, 20 * DAY - i * HOUR, 'fast', now);
  }
  await pg`UPDATE volume_commits SET expired_at = now() - interval '1 hour' WHERE volume_id = ${forever} AND seq <= 30`;
  const read = new Map<string, number>();
  __onRetentionRead((e) => { if (made.includes(e.volumeId)) read.set(e.volumeId, e.rowsRead); });
  try { await pass(now); } finally { __onRetentionRead(null); }
  expect(read.get(forever)).toBe(30);
  expect(read.get(plain)).toBe(120);
  const [n] = await pg`SELECT count(*) FILTER (WHERE expired_at IS NOT NULL)::int AS expired, count(*)::int AS total FROM volume_commits WHERE volume_id = ${forever}`;
  expect(n).toEqual({ expired: 0, total: 120 });
  const m = await markRow(forever);
  expect(m?.retention).toEqual({ mode: 'never_expire' });
  expect(new Date(m!.next_at).getTime()).toBeGreaterThan(now + DAY - 60_000);
}, 60_000);

dbTest('a never_expire visit whose mark holds the setting makes no commit query: with the commit table locked it does not wait, and it moves the mark a day on', async () => {
  const { retainVolume, settleCommitFilesCleanup, __onRetentionRead } = await import('./gc');
  const now = Date.now();
  const steady = await volume({ mode: 'never_expire' });
  const fresh = await volume({ mode: 'never_expire' });
  for (const v of [steady, fresh]) await history(v, now);
  await retainVolume(steady, now);
  expect((await markRow(steady))?.retention).toEqual({ mode: 'never_expire' });
  await settleCommitFilesCleanup();
  const read = new Map<string, number>();
  __onRetentionRead((e) => { read.set(e.volumeId, e.rowsRead); });
  try {
    expect(await waitsOnCommits(() => retainVolume(steady, now + HOUR))).toBe(false);
    // The same lock stops a visit that does read commits: one with no mark yet.
    expect(await waitsOnCommits(() => retainVolume(fresh, now + HOUR))).toBe(true);
  } finally { __onRetentionRead(null); }
  expect(read.get(steady)).toBe(0);
  const m = await markRow(steady);
  expect(m?.retention).toEqual({ mode: 'never_expire' });
  expect(new Date(m!.next_at).getTime()).toBe(now + HOUR + DAY);
  expect((await markRow(fresh))?.retention).toEqual({ mode: 'never_expire' });
}, 60_000);

dbTest('a never_expire revive goes by batch, each under the setting check: 25 expired commits at 10 per statement take 3, and a PATCH after the first stops the rest', async () => {
  const { retainVolume, __setRetentionUpdateBatch, __onRetentionBatch } = await import('./gc');
  const now = Date.now();
  const make = async () => {
    const v = await volume({ mode: 'never_expire' });
    for (let i = 0; i < 30; i++) await commit(v, i + 1, 20 * DAY - i * HOUR, 'fast', now);
    await pg`UPDATE volume_commits SET expired_at = now() - interval '1 hour' WHERE volume_id = ${v} AND seq <= 25`;
    return v;
  };
  const done = await make();
  const stopped = await make();
  const batches = new Map<string, number[]>([[done, []], [stopped, []]]);
  __setRetentionUpdateBatch(10);
  __onRetentionBatch(async (e) => {
    const rows = batches.get(e.volumeId);
    if (!rows || e.step !== 'revive') return;
    rows.push(e.rows);
    if (e.volumeId === stopped && rows.length === 1) await patchRetention(stopped, { mode: 'window', days: 3650, keep_last: 100 });
  });
  try {
    await retainVolume(done, now);
    await retainVolume(stopped, now);
  } finally {
    __setRetentionUpdateBatch(null);
    __onRetentionBatch(null);
  }
  expect(batches.get(done)).toEqual([10, 10, 5]);
  expect(await expiredCount(done)).toBe(0);
  expect((await markRow(done))?.retention).toEqual({ mode: 'never_expire' });
  // After the PATCH each later batch finds another setting and writes nothing; the visit leaves no mark.
  expect(batches.get(stopped)).toEqual([10, 0, 0]);
  expect(await expiredCount(stopped)).toBe(15);
  expect(await markRow(stopped)).toBeUndefined();
}, 60_000);

dbTest('a never_expire revive leaves a commit purged before the visit, and one purged after its read, as the purge wrote them', async () => {
  const { retainVolume, __onRetentionRead } = await import('./gc');
  const now = Date.now();
  const v = await volume({ mode: 'never_expire' });
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) ids.push(await commit(v, i + 1, 20 * DAY - i * HOUR, 'fast', now));
  await pg`UPDATE volume_commits SET expired_at = now() - interval '50 hours' WHERE volume_id = ${v}`;
  await pg`UPDATE volume_commits SET purged_at = now() WHERE id = ${ids[0]!}`;
  let rowsRead = -1;
  __onRetentionRead(async (e) => {
    if (e.volumeId !== v) return;
    rowsRead = e.rowsRead;
    await pg`UPDATE volume_commits SET purged_at = now() WHERE id = ${ids[1]!}`;
  });
  try { await retainVolume(v, now); } finally { __onRetentionRead(null); }
  expect(rowsRead).toBe(5);
  const rows = await pg`SELECT id, expired_at IS NOT NULL AS expired, purged_at IS NOT NULL AS purged FROM volume_commits WHERE volume_id = ${v}`;
  const of = new Map(rows.map((r: any) => [r.id, { expired: r.expired, purged: r.purged }]));
  expect(of.get(ids[0]!)).toEqual({ expired: true, purged: true });
  expect(of.get(ids[1]!)).toEqual({ expired: true, purged: true });
  for (const id of ids.slice(2)) expect(of.get(id)).toEqual({ expired: false, purged: false });
}, 60_000);

dbTest('a window visit revives under the setting check too: a PATCH after its read leaves the commit expired and no mark; the next visit revives it', async () => {
  const { retainVolume, __onRetentionRead } = await import('./gc');
  const now = Date.now();
  const v = await volume(null);
  const ids: string[] = [];
  // Five head commits of the last half hour: the default keeps each, so an expired one is revived.
  for (let i = 0; i < 5; i++) ids.push(await commit(v, i + 1, 30 * 60_000 - i * 60_000, 'fast', now));
  await pg`UPDATE volumes SET commit_seq = 5 WHERE id = ${v}`;
  await pg`UPDATE volume_commits SET expired_at = now() - interval '1 hour' WHERE id = ${ids[4]!}`;
  __onRetentionRead(async (e) => { if (e.volumeId === v) await patchRetention(v, { mode: 'window', days: 30, keep_last: 100 }); });
  try { await retainVolume(v, now); } finally { __onRetentionRead(null); }
  expect(await expiredAt(ids[4]!)).not.toBeNull();
  expect(await markOf(v)).toBeUndefined();
  await retainVolume(v, now + 60_000);
  expect(await expiredAt(ids[4]!)).toBeNull();
}, 60_000);

dbTest('a setting that goes to a window and back while a never_expire visit revives: its mark holds no setting and is due, and the next pass revives what the window expired', async () => {
  const { __onRetentionRead } = await import('./gc');
  const now = Date.now();
  const v = await volume({ mode: 'never_expire' });
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) ids.push(await commit(v, i + 1, 20 * DAY - i * HOUR, 'fast', now));
  await pg`UPDATE volume_commits SET expired_at = now() - interval '1 hour' WHERE id IN ${pg(ids.slice(0, 2))}`;
  __onRetentionRead(async (e) => {
    if (e.volumeId !== v) return;
    // After the read: a window, a window visit's expiry of a third commit, and never_expire again.
    await patchRetention(v, { mode: 'window', days: 7, keep_last: 3 });
    await pg`UPDATE volume_commits SET expired_at = now() WHERE id = ${ids[2]!}`;
    await patchRetention(v, { mode: 'never_expire' });
  });
  try { await pass(now); } finally { __onRetentionRead(null); }
  expect(await expiredAt(ids[0]!)).toBeNull();
  expect(await expiredAt(ids[1]!)).toBeNull();
  expect(await expiredAt(ids[2]!)).not.toBeNull();
  const m = await markRow(v);
  expect(m?.retention).toBeNull();
  expect(new Date(m!.next_at).getTime()).toBeLessThanOrEqual(now);
  expect((await pass(now + 60_000)).has(v)).toBe(true);
  expect(await expiredAt(ids[2]!)).toBeNull();
  expect((await markRow(v))?.retention).toEqual({ mode: 'never_expire' });
}, 60_000);

dbTest('a setting that goes to a window and back during a steady never_expire visit leaves no mark that holds it; the next pass revives what the window expired', async () => {
  const { retainVolume, __onRetentionRead } = await import('./gc');
  const now = Date.now();
  const v = await volume({ mode: 'never_expire' });
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) ids.push(await commit(v, i + 1, 20 * DAY - i * HOUR, 'fast', now));
  await retainVolume(v, now);
  expect((await markRow(v))?.retention).toEqual({ mode: 'never_expire' });
  let rowsRead = -1;
  __onRetentionRead(async (e) => {
    if (e.volumeId !== v) return;
    rowsRead = e.rowsRead;
    await patchRetention(v, { mode: 'window', days: 7, keep_last: 1 });
    await pg`UPDATE volume_commits SET expired_at = now() WHERE id = ${ids[0]!}`;
    await patchRetention(v, { mode: 'never_expire' });
  });
  try { await retainVolume(v, now + HOUR); } finally { __onRetentionRead(null); }
  expect(rowsRead).toBe(0);
  expect(await markRow(v)).toBeUndefined();
  expect(await expiredAt(ids[0]!)).not.toBeNull();
  expect((await pass(now + 2 * HOUR)).has(v)).toBe(true);
  expect(await expiredAt(ids[0]!)).toBeNull();
  expect((await markRow(v))?.retention).toEqual({ mode: 'never_expire' });
}, 60_000);

dbTest('a steady never_expire visit leaves the mark of a window visit that ran after a PATCH to that window; back to never_expire, the next pass revives what the window expired', async () => {
  const { retainVolume, __onRetentionRead } = await import('./gc');
  const now = Date.now();
  const v = await volume({ mode: 'never_expire' });
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) ids.push(await commit(v, i + 1, 20 * DAY - i * HOUR, 'fast', now));
  await pg`UPDATE volumes SET commit_seq = 4 WHERE id = ${v}`;
  await retainVolume(v, now);
  expect((await markRow(v))?.retention).toEqual({ mode: 'never_expire' });
  const window = { mode: 'window', days: 7, keep_last: 1 };
  let rowsRead = -1;
  let windowMark: Awaited<ReturnType<typeof markRow>>;
  __onRetentionRead(async (e) => {
    if (e.volumeId !== v || rowsRead !== -1) return;
    rowsRead = e.rowsRead;
    // After the steady visit's read: a PATCH to a window, then that window's own visit (another pass).
    await patchRetention(v, window);
    await retainVolume(v, now + HOUR);
    windowMark = await markRow(v);
  });
  try { await retainVolume(v, now + HOUR); } finally { __onRetentionRead(null); }
  expect(rowsRead).toBe(0);
  expect(await expiredAt(ids[0]!)).not.toBeNull();
  expect(windowMark!.retention).toEqual(window);
  // The steady visit moves only a mark that holds never_expire: the window's mark is as its visit wrote it.
  expect(await markRow(v)).toEqual(windowMark!);
  await patchRetention(v, { mode: 'never_expire' });
  expect((await pass(now + 2 * HOUR)).has(v)).toBe(true);
  expect(await expiredCount(v)).toBe(0);
  expect((await markRow(v))?.retention).toEqual({ mode: 'never_expire' });
}, 60_000);

dbTest('the first never_expire mark waits for a PATCH that holds the volume row, and writes none once that PATCH changed the setting', async () => {
  const { retainVolume } = await import('./gc');
  const now = Date.now();
  const v = await volume({ mode: 'never_expire' });
  // No expired commit and no mark: the visit revives nothing and goes to its mark.
  for (let i = 0; i < 3; i++) await commit(v, i + 1, 20 * DAY - i * HOUR, 'fast', now);
  const patch = await pg.reserve();
  const sweep = `platinum-cp-sweep-${process.pid}`;
  let waited = false;
  try {
    // A PATCH in flight: the row is changed and locked, not yet committed.
    await patch`BEGIN`;
    await patch`UPDATE volumes SET retention = '{"mode":"window","days":30,"keep_last":200}'::jsonb WHERE id = ${v}`;
    await patch`DELETE FROM volume_retention_marks WHERE volume_id = ${v}`;
    let done = false;
    const run = retainVolume(v, now).finally(() => { done = true; });
    // No timer: each turn is a query. Either the visit ends, or the sweep session waits on a lock.
    while (!done) {
      const [w] = await pg`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
                            WHERE NOT l.granted AND a.application_name = ${sweep}`;
      if (w!.n > 0) { waited = true; break; }
    }
    await patch`COMMIT`;
    await run;
  } finally {
    patch.release();
  }
  expect(waited).toBe(true);
  expect(await markRow(v)).toBeUndefined();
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
  // A named merge commit the image pins is within retention; an unnamed one in its bucket is not.
  const v = await volume(null);
  const bucket = Math.floor((now - 2 * HOUR) / 600_000) * 600_000;
  const unnamed = await commit(v, 1, now - (bucket + 60_000), 'merge', now);
  const named = await commit(v, 2, now - (bucket + 120_000), 'merge', now, { onBehalfOf: { kind: 'agent', id: 'agt_synthetic_2', label: 'Synthetic agent' } });
  await commit(v, 3, now - (bucket + 180_000), 'merge', now);
  for (let i = 0; i < 50; i++) await commit(v, 10 + i, 30 * 60_000 - i * 1000, 'fast', now);
  for (const [c, p] of [[unnamed, '/a'], [named, '/b']] as const) {
    await pg`INSERT INTO volume_subimages (volume_id, commit_id, sub_path, image_sha, index_sha, size_bytes, last_used_at)
             VALUES (${v}, ${c}, ${p}, ${sha('2')}, ${sha('3')}, 1024, now())`;
  }
  const byId = new Map((await mountImagePins(v, now))!.commits.map((c) => [c.commit_id, c.beyond_retention]));
  expect(byId.get(named)).toBe(false);
  expect(byId.get(unnamed)).toBe(true);
}, 60_000);

dbTest('budget: a never_expire volume past size x factor and under its own budget writes; past its own budget it is refused without "wait for retention", and names the PATCH only when the budget without max_stored_bytes takes the write', async () => {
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
  // Its max_stored_bytes holds the budget down: without it, 400 GiB.
  expect(r1).toMatchObject({ status: 403, code: 'quota_exceeded', extra: { limit: 'stored_bytes', scope: 'volume', max: 8 * GIB, retention: 'never_expire', max_without_max_stored_bytes: 400 * GIB } });
  expect(r1!.message).not.toContain('wait for retention');
  expect(r1!.message).toContain(`Raise retention.max_stored_bytes (at most ${400 * GIB}) or remove it with PATCH (without it the budget is ${400 * GIB})`);

  // No max_stored_bytes: limits.vol_never_expire_stored_bytes (400 GiB), not size x factor.
  const deflt = await volume({ mode: 'never_expire' }, { uniqueBytes: 5 * GIB });
  expect(await refusal(assertStoredBudget(await rec(deflt), GIB))).toBeNull();
  // Past that budget no PATCH of max_stored_bytes raises it: the refusal names the two other ways out.
  const operator = 'Set a window retention (the next retention run expires the commits outside it), or ask the operator (limits.vol_never_expire_stored_bytes)';
  const full = await volume({ mode: 'never_expire' }, { uniqueBytes: 400 * GIB });
  const r3 = await refusal(assertStoredBudget(await rec(full), GIB));
  expect(r3).toMatchObject({ status: 403, code: 'quota_exceeded', extra: { limit: 'stored_bytes', scope: 'volume', max: 400 * GIB, retention: 'never_expire' } });
  expect(r3!.extra.max_without_max_stored_bytes).toBeUndefined();
  expect(r3!.message).not.toContain('max_stored_bytes with PATCH');
  expect(r3!.message).toContain(operator);
  // max_stored_bytes at the setting: removing it gives the same budget, so the same two ways out.
  const atCeiling = await volume({ mode: 'never_expire', max_stored_bytes: 400 * GIB }, { uniqueBytes: 400 * GIB });
  const r4 = await refusal(assertStoredBudget(await rec(atCeiling), GIB));
  expect(r4!.message).toContain(operator);
  expect(r4!.extra.max_without_max_stored_bytes).toBeUndefined();

  // A mount commit (never refused) took what it stores past the budget without max_stored_bytes:
  // removing the value would not let the write pass, so the refusal does not name the PATCH.
  const over = await volume({ mode: 'never_expire', max_stored_bytes: 8 * GIB }, { uniqueBytes: 401 * GIB });
  const r5 = await refusal(assertStoredBudget(await rec(over), GIB));
  expect(r5).toMatchObject({ status: 403, code: 'quota_exceeded', extra: { limit: 'stored_bytes', scope: 'volume', max: 8 * GIB, retention: 'never_expire' } });
  expect(r5!.extra.max_without_max_stored_bytes).toBeUndefined();
  expect(r5!.message).not.toContain('max_stored_bytes with PATCH');
  expect(r5!.message).toContain(operator);
  // At the edge: the PATCH is named exactly when what it stores plus the write fits the budget without the value.
  const edge = await volume({ mode: 'never_expire', max_stored_bytes: 8 * GIB }, { uniqueBytes: 399 * GIB });
  const fits = await refusal(assertStoredBudget(await rec(edge), GIB));
  expect(fits!.extra.max_without_max_stored_bytes).toBe(400 * GIB);
  expect(fits!.message).toContain('or remove it with PATCH');
  const past = await refusal(assertStoredBudget(await rec(edge), GIB + 1));
  expect(past!.extra.max_without_max_stored_bytes).toBeUndefined();
  expect(past!.message).toContain(operator);

  // The org's budget still applies: 6 GiB for the org refuses what the volume's own allows.
  const { patchOrgOverride } = await import('../config');
  await patchOrgOverride(orgId, { set: { volMaxStoredGiB: 6 } }, 'volumeRetention.int');
  const r2 = await refusal(assertStoredBudget(await rec(kept), 2 * GIB));
  expect(r2).toMatchObject({ status: 403, code: 'quota_exceeded', extra: { limit: 'stored_bytes', scope: 'org' } });
  await patchOrgOverride(orgId, { unset: ['volMaxStoredGiB'] }, 'volumeRetention.int');
}, 60_000);
