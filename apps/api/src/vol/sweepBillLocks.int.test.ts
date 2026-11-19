// The block sweep's billing write (service.ts recordSweep) takes a page of up
// to 500 volumes at once. It must not hold those volume rows while it works:
// every head mover (a mount commit, a merge dispatch or completion) locks its
// volume row, so a page held for the whole statement stalls the commits of
// every volume on it, and one busy volume late in the page holds all the rows
// before it for as long as that volume is busy. These guard that lock scope:
// on the old write the first test's commit waits out the busy volume (and
// under a short statement_timeout is cancelled, 57014).
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let hostId = '';
const vols: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'd'.repeat(64);

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1' WHERE id = ${hostId}`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_billing_intervals WHERE resource_id IN ${pg(vols)}`;
  for (const v of vols) {
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
    await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function volume(): Promise<{ id: string; head: string }> {
  const id = newVolumeId();
  const head = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, swept_bytes, swept_at)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1,
                   0, now() - interval '1 day')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at, stats)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true,
                   now() - interval '1 hour', '{"uploaded_bytes": 1048576}'::jsonb)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return { id, head };
}

const settle = async <T>(p: Promise<T>) => p.then((v) => ({ ok: true as const, v }), (e: any) => ({ ok: false as const, code: e?.code ?? String(e) }));

/** Until some backend of this database waits on a lock while running a statement matching `re`. */
async function lockWaitOn(re: RegExp, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const rows = await pg`SELECT query FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (rows.some((r: any) => re.test(String(r.query)))) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`no backend waited on a lock for ${re}`);
}

const within = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);

dbTest('a commit on one volume of a sweep page lands while another volume of the page is busy', async () => {
  const { recordSweep } = await import('./service');
  const { submitCommit } = await import('./commits');
  const [a, b] = [await volume(), await volume()].sort((x, y) => (x.id < y.id ? -1 : 1));
  const sweptAt = new Date();
  let sweep!: Promise<unknown>;
  let commit!: Promise<{ ok: boolean }>;
  let landedWhileBusy = false;
  // b's head mover (a commit, a merge hand-off) holds its row for a while.
  await pg.begin(async (t) => {
    await t`SELECT 1 FROM volumes WHERE id = ${b.id} FOR NO KEY UPDATE`;
    sweep = settle(recordSweep([{ id: a.id, bytes: 4 << 20 }, { id: b.id, bytes: 4 << 20 }], sweptAt));
    // The sweep reaches b's row and waits on it.
    await lockWaitOn(/volume_billing_intervals|UPDATE volumes|FOR NO KEY UPDATE/i);
    commit = settle(submitCommit({
      volumeId: a.id, commitId: newCommitId(), baseCommitId: a.head, imageSha: sha('3'), indexSha: sha('4'),
      sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'api_key', headKind: 'api',
    }));
    landedWhileBusy = await within(commit, 3000);
  });
  expect(landedWhileBusy).toBe(true);
  expect(await commit).toMatchObject({ ok: true });
  expect(await sweep).toMatchObject({ ok: true });
  const rows = await pg`SELECT id, swept_bytes, swept_at FROM volumes WHERE id IN (${a.id}, ${b.id})`;
  for (const r of rows) {
    expect(Number(r.swept_bytes)).toBe(4 << 20);
    expect(new Date(r.swept_at).getTime()).toBe(sweptAt.getTime());
  }
}, 20000);

// The old write serialised runs on FOR UPDATE; this one relies on the swept_at
// base check instead.
dbTest('two runs recording the same sweep at once bill its growth once', async () => {
  const { recordSweep } = await import('./service');
  const { K, setConfig } = await import('../config');
  const keys = [K.BILL_VOLUMES, K.BILLING_WRITE_MODE];
  const saved = await pg`SELECT key, value, updated_by, updated_at FROM app_config WHERE key IN ${pg(keys)}`;
  await setConfig(K.BILLING_WRITE_MODE, 'events', 'it:sweepBillLocks');
  await setConfig(K.BILL_VOLUMES, true, 'it:sweepBillLocks');
  try {
  const v = await volume();
  const sweptAt = new Date();
  const runs = await Promise.all([1, 2, 3].map(() => settle(recordSweep([{ id: v.id, bytes: 1 << 20 }], sweptAt))));
  for (const r of runs) expect(r).toMatchObject({ ok: true });
  const [n] = await pg`SELECT count(*)::int AS n FROM volume_billing_intervals
                        WHERE resource_id = ${v.id} AND billable_bytes > 0
                          AND started_at < ${sweptAt.toISOString()}::timestamptz - interval '1 minute'`;
  const [vol] = await pg`SELECT swept_bytes FROM volumes WHERE id = ${v.id}`;
  expect(Number(vol!.swept_bytes)).toBe(1 << 20);
  // The hour of growth (the catch-up from its commit) is billed back once, not once per run.
  expect(Number(n!.n)).toBe(1);
  } finally {
    await pg`DELETE FROM app_config WHERE key IN ${pg(keys)}`;
    for (const r of saved) await pg`INSERT INTO app_config ${pg(r as any)}`;
  }
}, 20000);
