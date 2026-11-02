// vol_live_save_stalled against real Postgres: a live root or work disk that
// is not saving pages, and an idle one does not.
//
// 2026-10-27: a PTXP box's root disk failed every save for four hours
// (tree_too_large, the row 'mounted' with the error on it) and 14.6 GB of work
// was lost at stop. Nothing paged. The check is flag-independent, so these
// fixtures carry no unsaved_since: a box whose org has the RPO off is exactly
// the box it is for.
//
// The other half matters as much: every idle box carries 4096 dirty bytes
// (the superblock a thaw rewrites, which no commit saves on its own) and a
// last commit hours old. That box must never page.

import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { evaluate, gather, readConfig } from '../scripts/alert-cron';
import { newCommitId, newMountId, newVolumeId } from './vol/paths';

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'f'.repeat(64);
const TREE = 'tree_too_large: degraded: the folder tree is too large to save; changes since the last commit are not saved (delete files to recover): 2100000 entries';
const MiB = 1024 * 1024;
let ORG = '', HOST = '', TPL = '';
const vols: string[] = [];

type Fixture = {
  sandboxState?: string; mountPath?: string; state?: string; error?: string | null; dirty: number;
  /** Minutes since the last commit landed; null = never committed (created that long ago). */
  commitAgoMin: number | null; createdAgoMin?: number; exclusive?: boolean; readOnly?: boolean; subPath?: string;
};

async function mount(f: Fixture): Promise<string> {
  const sandboxId = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: f.sandboxState ?? 'running' });
  const volumeId = newVolumeId();
  const head = newCommitId();
  const mountId = newMountId();
  vols.push(volumeId);
  const path = f.mountPath ?? '/';
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, mount_path)
           VALUES (${volumeId}, ${ORG}, ${volumeId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${HOST}, 1, 1, ${path})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${volumeId}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${volumeId}`;
  const lastCommitAt = f.commitAgoMin == null ? null : new Date(Date.now() - f.commitAgoMin * 60_000);
  const createdAt = new Date(Date.now() - (f.createdAgoMin ?? 24 * 60) * 60_000);
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, exclusive, state, error,
             dirty_bytes, last_commit_id, last_commit_at, base_commit_id, mounted_commit_id, created_at, updated_at)
           VALUES (${mountId}, ${volumeId}, ${ORG}, ${sandboxId}, ${HOST}, ${path}, ${f.subPath ?? ''}, ${f.readOnly ?? false}, ${f.exclusive ?? false},
             ${f.state ?? 'mounted'}, ${f.error ?? null}, ${f.dirty}, ${head}, ${lastCommitAt}, ${head}, ${head}, ${createdAt}, now())`;
  return mountId;
}

const stalled = async () => {
  const g = await gather(pg, readConfig({}));
  expect(g.failed).not.toContain('volLiveSaveStalled');
  return g.metrics.volLiveSaveStalled;
};

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  TPL = await makeTemplate(pg);
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  try {
    for (const v of vols) {
      await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
      await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${v}`;
      await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
      await pg`DELETE FROM volumes WHERE id = ${v}`;
    }
    await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
    await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
    await pg`DELETE FROM hosts WHERE id = ${HOST}`;
    await pg`DELETE FROM templates WHERE id = ${TPL}`;
    await cleanupOrg(pg, ORG);
  } finally {
    await pg.end();
  }
});

dbTest('an idle box, and every other disk that is saving or not live, does not page', async () => {
  const before = await stalled();
  // The idle box: 4096 bytes of thaw noise, last commit three hours ago (a
  // no-op save writes nothing). With the journal superblock too: 8 KiB.
  await mount({ dirty: 4096, commitAgoMin: 180 });
  await mount({ dirty: 8192, commitAgoMin: 180 });
  // Even with an error on the row: noise is not work at risk.
  await mount({ dirty: 4096, commitAgoMin: 180, error: 'S3 PUT failed: 503 slow down' });
  // A real save failure, but younger than the error window.
  await mount({ dirty: 14_600_000_000, commitAgoMin: 5, error: TREE });
  // Over a MiB unsaved, but the last commit is within the stall window: busy, saving.
  await mount({ dirty: 5 * MiB, commitAgoMin: 9 });
  // Under a MiB and no error: a small change the next save takes.
  await mount({ dirty: 900 * 1024, commitAgoMin: 60 });
  // A just-started disk that has not committed yet.
  await mount({ dirty: 5 * MiB, commitAgoMin: null, createdAgoMin: 3 });
  // Not live: a parked (stopped) disk's stale error and bytes are history.
  await mount({ dirty: 14_600_000_000, commitAgoMin: 300, error: TREE, state: 'parked', sandboxState: 'stopped' });
  // Not a single writer: a shared data volume mount, a read-only one, a sub-path one.
  await mount({ dirty: 50 * MiB, commitAgoMin: 60, mountPath: '/data' });
  await mount({ dirty: 50 * MiB, commitAgoMin: 60, mountPath: '/work', exclusive: true, readOnly: true });
  await mount({ dirty: 50 * MiB, commitAgoMin: 60, mountPath: '/work', exclusive: true, subPath: 'a' });
  expect(await stalled()).toBe(before);
  if (before === 0) expect(evaluate((await gather(pg, readConfig({}))).metrics, readConfig({})).map((a) => a.key)).not.toContain('vol_live_save_stalled');
});

dbTest('a live disk that is not saving pages, critical, whether it errors or just stops', async () => {
  const before = await stalled();
  // 2026-10-27 itself: tree_too_large on a mounted root, last save 4 h ago.
  await mount({ dirty: 14_600_000_000, commitAgoMin: 240, error: TREE });
  // Just past the error window, with a modest amount at stake.
  await mount({ dirty: 64 * 1024, commitAgoMin: 16, error: 'commit_failed: S3 PUT 403 AccessDenied' });
  // No error at all: a commit loop that stopped, over a MiB unsaved for 11 min.
  await mount({ dirty: 2 * MiB, commitAgoMin: 11 });
  // Never committed since it started half an hour ago.
  await mount({ dirty: 3 * MiB, commitAgoMin: null, createdAgoMin: 30 });
  // The exclusive work volume of the v2 layout.
  await mount({ dirty: 8 * MiB, commitAgoMin: 30, mountPath: '/work', exclusive: true });
  // Stopped box, its writes still unflushed on the host (a reboot deletes them).
  await mount({ dirty: 9 * MiB, commitAgoMin: 45, error: TREE, state: 'unflushed', sandboxState: 'stopped' });
  expect(await stalled()).toBe(before + 6);
  const m = (await gather(pg, readConfig({}))).metrics;
  const a = evaluate(m, readConfig({})).find((x) => x.key === 'vol_live_save_stalled');
  expect(a?.severity).toBe('critical');
  expect(a?.count).toBe(before + 6);
  expect(a?.message).toContain('do NOT stop');
});

dbTest('a deleted box does not page', async () => {
  const before = await stalled();
  const id = await mount({ dirty: 14_600_000_000, commitAgoMin: 240, error: TREE });
  expect(await stalled()).toBe(before + 1);
  await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = (SELECT sandbox_id FROM volume_mounts WHERE id = ${id})`;
  expect(await stalled()).toBe(before);
});

dbTest('the thresholds are the operator\'s to move', async () => {
  const five = readConfig({ PT_ALERT_VOL_SAVE_STALLED_MIN: '5' });
  const [before, before5] = [await stalled(), (await gather(pg, five)).metrics.volLiveSaveStalled];
  await mount({ dirty: 2 * MiB, commitAgoMin: 7 });
  expect(await stalled()).toBe(before);
  expect((await gather(pg, five)).metrics.volLiveSaveStalled).toBe(before5 + 1);
});
