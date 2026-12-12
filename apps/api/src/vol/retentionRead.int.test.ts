// A volume's retention read takes every unpurged commit of the volume. On prod
// 2026-11-03 the largest held 145,497, and inside the hourly pass the read
// took 25-35 s: the read hedge (db/readOnlyRetry.ts) re-sent it at 5 s, so it
// ran twice, and on five passes in a row it hit the 30 s statement timeout and
// the volume was skipped. The warn line said only "first error: canceling
// statement due to statement timeout", naming neither the volume nor the
// statement.
//
// Now the read runs in its own transaction under RETENTION_READ_TIMEOUT_MS
// (never hedged: the hedge only re-sends top-level reads), and the warn line
// names each skipped volume, the step it failed at and how long in.
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { _setHedgeForTests, hedgeStats } from '../db/readOnlyRetry';

process.env.PT_S3_BUCKET ??= 'retention-read-test';
process.env.PT_S3_ENDPOINT ??= 'http://127.0.0.1:9';
process.env.PT_S3_ACCESS_KEY ??= 'test';
process.env.PT_S3_SECRET_KEY ??= 'test';

const pg = intPg(2);
const sha = (c: string) => c.repeat(64).slice(0, 64);
let orgId = '';
let volId = '';

test('the read sets its own statement timeout, above the server default, in its own transaction', async () => {
  const { RETENTION_READ_TIMEOUT_MS } = await import('./gc');
  expect(RETENTION_READ_TIMEOUT_MS).toBeGreaterThan(30_000);   // prod role default (db/client.ts)
  const src = readFileSync(join(import.meta.dir, 'gc.ts'), 'utf8');
  const body = src.slice(src.indexOf('export async function retainVolume'), src.indexOf('export function retentionFailureLine'));
  // The SET LOCAL goes first in the visit's transaction, the setting's read pipelined behind it,
  // and the commit read (a never_expire volume's: the ids of its expired commits) runs in the same
  // transaction, under that timeout.
  expect(body).toMatch(/const read = await sdb\.transaction\(async \(tx\) => \{\s+const set = tx\.execute\(sql`SET LOCAL statement_timeout = \$\{sql\.raw\(String\(RETENTION_READ_TIMEOUT_MS\)\)\}`\)/);
  expect(body).toMatch(/const \[v\] = \(await Promise\.all\(\[set, setting\]\)\)\[1\];/);
  expect(body).toMatch(/const expired = await tx\.select\(\{ id: volumeCommits\.id \}\)\.from\(volumeCommits\)/);
  expect(body).toMatch(/const rows = await tx\.select\([\s\S]*?\.from\(volumeCommits\)\.where\(and\(eq\(volumeCommits\.volumeId, volumeId\), isNull\(volumeCommits\.purgedAt\)\)\);\s+return \{ applied, opts, rows, revive: null \};/);
});

test('a skipped volume is named with its step and time', async () => {
  const { retentionFailureLine } = await import('./gc');
  const e = Object.assign(new Error('canceling statement due to statement timeout'), { retentionStep: 'read', retentionMs: 31012 });
  expect(retentionFailureLine('vol_X', e)).toBe('vol_X at read after 31012 ms: canceling statement due to statement timeout');
  expect(retentionFailureLine('vol_Y', new Error('boom'))).toBe('vol_Y: boom');
});

beforeAll(async () => {
  if (!DB_READY) return;
  const { newCommitId, newVolumeId } = await import('./paths');
  orgId = await makeOrg(pg);
  volId = newVolumeId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${'d'.repeat(64)}, 1, 1)`;
  const headId = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${headId}, ${volId}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${headId} WHERE id = ${volId}`;
});

afterAll(async () => {
  _setHedgeForTests(null);
  if (!DB_READY) return pg.end();
  await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${volId}`;
  await pg`DELETE FROM volume_commits WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volumes WHERE id = ${volId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('a slow retention read is waited for once, never re-sent by the hedge', async () => {
  const { retainVolume } = await import('./gc');
  // A read that answers late: the table is locked for 600 ms, far past the
  // 50 ms hedge. A top-level read would be re-sent; this one must not be.
  _setHedgeForTests({ ms: 50, maxInFlight: 4, perMinute: 30, checkMs: 2000 });
  const lock = pg.reserve();
  const held = await lock;
  try {
    await held`BEGIN`;
    await held`LOCK TABLE volume_commits IN ACCESS EXCLUSIVE MODE`;
    const t0 = Date.now();
    const run = retainVolume(volId, Date.now(), { keepLast: 50, days: 7 });
    await new Promise((r) => setTimeout(r, 600));
    // Counted while the lock still holds the read: it is then the only
    // statement in flight. After the COMMIT, retainVolume's pins read is a
    // top-level read, and over CI's remote database one round trip can outlast
    // this test's 50 ms hedge: that re-send is the hedge working, not this one.
    const firedWhileHeld = hedgeStats.fired;
    await held`COMMIT`;
    expect(await run).toBe(0);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(600);
    expect(firedWhileHeld).toBe(0);
  } finally {
    await held`ROLLBACK`.catch(() => {});
    held.release();
    _setHedgeForTests(null);
  }
});

dbTest('the pass names a skipped volume and its step in the warn line', async () => {
  const { runRetention, retainVolume } = await import('./gc');
  const warn = spyOn(console, 'warn');
  try {
    // Only this file's volume: the shared test database holds other files' volumes too.
    const retain: typeof retainVolume = async (id) => {
      if (id !== volId) return 0;
      throw Object.assign(new Error('canceling statement due to statement timeout'), { retentionStep: 'read', retentionMs: 31012 });
    };
    const r = await runRetention(Date.now(), retain, { all: true });
    expect(r.failed).toEqual([volId]);
    const line = warn.mock.calls.map((c) => String(c[0])).find((l) => l.startsWith('[vol] retention:'));
    expect(line).toContain(`skipped this pass: ${volId} at read after 31012 ms: canceling statement due to statement timeout`);
  } finally {
    warn.mockRestore();
  }
});

// Prod 2026-11-06, without the minutes after each swap: the pass's windows held
// 16% of the day, 39% of its hedges and 47% of its GET /v1/sandboxes/:id over 5 s,
// and one read ran 25 s on a request connection. postgres.js pipelines a request's
// statement behind a busy connection.
dbTest('a volume\'s retention runs on the sweep client, not the request pool', async () => {
  const { egressMeter } = await import('../db/egressMeter');
  const { retainVolume, resetSweepClientForTests } = await import('./gc');
  resetSweepClientForTests();
  egressMeter.roll(1_000); // start a clean window
  await retainVolume(volId, Date.now(), { keepLast: 50, days: 7 });
  const window = egressMeter.roll(1_000);
  const mine = window.top.filter((s) => s.text.includes('"volume_commits"') || s.text.includes('"volume_tags"') || s.text.includes('"volume_mounts"'));
  expect(mine.length).toBeGreaterThan(1);
  for (const s of mine) expect(s.pool, s.text).toBe('sweep');
});

test('the rest of the pass is on the sweep client too', () => {
  const src = readFileSync(join(import.meta.dir, 'gc.ts'), 'utf8');
  for (const [from, to] of [
    ['export async function runRetention', 'export async function alertStaleParkedJobs'],
    ['async function reapEndedRows', 'export async function dropIdleSubimages'],
    ['export async function dropIdleSubimages', 'async function purgeExpired'],
    ['async function purgeExpired', '// ── the block sweep'],
  ] as const) {
    const body = src.slice(src.indexOf(from), src.indexOf(to));
    expect(body.length).toBeGreaterThan(100);
    expect(body, from).not.toMatch(/\bawait db\./);
  }
});
