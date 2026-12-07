// The 2026-10-25 data loss, at the control plane: a mount that opened at B
// and never pulled, while the files API moved head to H. Its commit must be
// merged against B (what it was given), so the merge applies only its own
// change and every file H gained stays. A commit naming a head commit the
// mount was never given must not become head as it is (a fast commit of a
// tree without H's files deletes them all) nor be diffed against that commit
// (the merge then deletes every file of H the mount lacks).
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let hostId = '';
const vols: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'b'.repeat(64);

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 1}'::jsonb, vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1' WHERE id = ${hostId}`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commit_intents WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

let shaN = 0;
type C = { id: string; onHead?: boolean; seq?: number | null; baseId?: string | null; mountId?: string | null; kind?: string };
async function commit(volumeId: string, c: C) {
  shaN++;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, base_id, author_kind, mount_id, sub_path,
             image_sha, index_sha, size_bytes, s3_written)
           VALUES (${c.id}, ${volumeId}, ${orgId}, ${c.seq ?? null}, ${c.onHead ?? false}, ${c.kind ?? (c.onHead ? 'init' : 'side')},
             ${c.baseId ?? null}, 'system', ${c.mountId ?? null}, '', ${sha(String(shaN % 10))}, ${sha('e')}, 1073741824, true)`;
}

/** A volume whose head is B (seq 1), with one live mount opened at B. */
async function volume(syncMode: 'git' | 'drive' = 'drive') {
  const id = newVolumeId();
  const b = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 2, 1, ${syncMode})`;
  await commit(id, { id: b, onHead: true, seq: 1 });
  await pg`UPDATE volumes SET head_commit_id = ${b} WHERE id = ${id}`;
  const mount = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mount}, ${id}, ${orgId}, ${'sbx_' + mount.slice(3)}, ${hostId}, '/home/dev', 1, ${b}, ${b}, 'mounted')`;
  return { id, b, mount };
}

let apiN = 0;
/** The files API's commit: no mount, onto the head as it is (files.ts mutate). */
async function apiCommit(volumeId: string, base: string): Promise<string> {
  const { submitCommit } = await import('./commits');
  const id = newCommitId();
  const img = sha('abcdef'[apiN++ % 6]!);
  const r = await submitCommit({ volumeId, commitId: id, baseCommitId: base, imageSha: img, indexSha: img,
    sizeBytes: 1073741824, logicalBytes: 0, fileCount: 21513, authorKind: 'api_key', headKind: 'api' });
  expect(r.outcome).toBe('fast');
  return id;
}

async function mountCommit(volumeId: string, mountId: string, base: string, id = newCommitId()) {
  const { submitCommit } = await import('./commits');
  const r = await submitCommit({ volumeId, commitId: id, baseCommitId: base, mountId, hostId, sandboxId: 'sbx_' + mountId.slice(3),
    imageSha: sha('m'), indexSha: sha('n'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 9376, authorKind: 'sandbox' });
  return { id, r };
}

async function mergePayloadJob(volumeId: string, sideId: string): Promise<any> {
  const { dispatchMerge } = await import('./commits');
  await dispatchMerge(volumeId);
  for (let i = 0; i < 100; i++) {
    const rows = await pg`SELECT payload FROM host_commands WHERE op = 'volume.gateway.merge' AND payload->>'volumeId' = ${volumeId}`;
    for (const row of rows) {
      const job = ((row.payload as any).jobs ?? []).find((j: any) => j.side.commitId === sideId);
      if (job) return { ...job, head: (row.payload as any).head };
    }
    await Bun.sleep(20);
  }
  return null;
}

dbTest('a mount that never pulled is merged against the commit it opened at, onto the head the API moved', async () => {
  const v = await volume();
  const h = await apiCommit(v.id, v.b);
  const { id, r } = await mountCommit(v.id, v.mount, v.b);
  expect(r.outcome).toBe('queued');
  const job = await mergePayloadJob(v.id, id);
  expect(job.base.commitId).toBe(v.b);
  expect(job.head.commitId).toBe(h);
});

dbTest('a mount naming a head commit it was never given is merged against what it was given, never fast-forwarded', async () => {
  const v = await volume();
  const h = await apiCommit(v.id, v.b);
  // The mount names H as its base. Taken at its word this was a fast commit:
  // head would become the mount's tree, which lacks every file H added.
  const { id, r } = await mountCommit(v.id, v.mount, h);
  expect(r.outcome).toBe('queued');
  const [head] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${v.id}`;
  expect(head!.head_commit_id).toBe(h);
  const [side] = await pg`SELECT base_id, stats FROM volume_commits WHERE id = ${id}`;
  expect(side!.base_id).toBe(v.b);
  expect((side!.stats as any).declared_base_id).toBe(h);
  const job = await mergePayloadJob(v.id, id);
  expect(job.base.commitId).toBe(v.b);
});

dbTest('a base the mount was given is taken as named: a pull, its own commits, an older head commit', async () => {
  // Pulled to H: H is what it was given.
  const a = await volume();
  const h = await apiCommit(a.id, a.b);
  await pg`UPDATE volume_mounts SET mounted_commit_id = ${h}, base_commit_id = ${h} WHERE id = ${a.mount}`;
  expect((await mountCommit(a.id, a.mount, h)).r.outcome).toBe('fast');

  // Its own side commits chain down to a head commit newer than the one it
  // opened at (an earlier pull): that head commit was given.
  const b = await volume();
  const h1 = await apiCommit(b.id, b.b);
  const s1 = newCommitId(), s2 = newCommitId();
  await commit(b.id, { id: s1, baseId: h1, mountId: b.mount });
  await commit(b.id, { id: s2, baseId: s1, mountId: b.mount });
  await pg`UPDATE volume_mounts SET base_commit_id = ${s2}, last_commit_id = ${s2} WHERE id = ${b.mount}`;
  const own = await mountCommit(b.id, b.mount, s2);
  expect(own.r.outcome).toBe('queued');
  const [ownRow] = await pg`SELECT base_id, stats FROM volume_commits WHERE id = ${own.id}`;
  expect([ownRow!.base_id, (ownRow!.stats as any).declared_base_id]).toEqual([s2, undefined]);
  const viaChain = await mountCommit(b.id, b.mount, h1);
  const [chainRow] = await pg`SELECT base_id FROM volume_commits WHERE id = ${viaChain.id}`;
  expect(chainRow!.base_id).toBe(h1);

  // An older head commit than the one it was given is kept: it can only
  // make the merge keep files, never delete them.
  const c = await volume();
  const c1 = await apiCommit(c.id, c.b);
  await pg`UPDATE volume_mounts SET mounted_commit_id = ${c1}, base_commit_id = ${c1} WHERE id = ${c.mount}`;
  await apiCommit(c.id, c1);
  const older = await mountCommit(c.id, c.mount, c.b);
  const [olderRow] = await pg`SELECT base_id FROM volume_commits WHERE id = ${older.id}`;
  expect(olderRow!.base_id).toBe(c.b);
});

dbTest('a commit without a mount row (gateway, node replica) is taken as named', async () => {
  const { submitCommit } = await import('./commits');
  const v = await volume();
  const h = await apiCommit(v.id, v.b);
  const id = newCommitId();
  const r = await submitCommit({ volumeId: v.id, commitId: id, baseCommitId: h, mountId: 'vr_' + newMountId().slice(3),
    imageSha: sha('4'), indexSha: sha('4'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'system' });
  expect(r.outcome).toBe('fast');
});

dbTest('an admin sees the job holding a volume\'s writes and can run the FIFO now', async () => {
  const { mergeQueueReport, kickMergeQueue } = await import('./commits');
  const { newMergeJobId } = await import('./paths');
  const v = await volume();
  const side = newCommitId();
  await commit(v.id, { id: side, baseId: v.b, mountId: v.mount });
  const job = newMergeJobId();
  // The head job, backing off after failures nobody was charged for.
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, sub_path, failures, not_before, error)
           VALUES (${job}, ${v.id}, ${side}, '', 7, now() + interval '5 minutes', 'merge: i/o timeout')`;
  const r = await mergeQueueReport(v.id);
  expect(r!.queue.head_job_id).toBe(job);
  expect(r!.queue.pending).toBe(1);
  expect(r!.queue.head_backoff_ms).toBeGreaterThan(60_000);
  expect(r!.jobs[0]).toMatchObject({ id: job, failures: 7, mount_id: v.mount, base_commit_id: v.b, error: 'merge: i/o timeout' });
  expect(r!.mounts.map((m: any) => m.id)).toContain(v.mount);

  const k = await kickMergeQueue(v.id);
  expect(k.lifted).toBe(1);
  expect(k.commandId).toBeTruthy();
  const [after] = await pg`SELECT state, failures, command_id FROM volume_merge_jobs WHERE id = ${job}`;
  expect([after!.state, after!.failures, after!.command_id]).toEqual(['running', 7, k.commandId]);
  expect(await mergeQueueReport('vol_nope')).toBeNull();
});

dbTest('a mount on an image smaller than the head (its volume grew) is merged onto it, never fast-forwarded over it', async () => {
  const v = await volume();
  // The head is on a bigger image than the mount's device (service.ts growOnDemand).
  await pg`UPDATE volume_commits SET size_bytes = ${2 * 1073741824} WHERE id = ${v.b}`;
  const { id, r } = await mountCommit(v.id, v.mount, v.b);
  expect(r.outcome).toBe('queued');
  const [vol] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${v.id}`;
  expect(vol!.head_commit_id).toBe(v.b);
  const [side] = await pg`SELECT on_head, base_id FROM volume_commits WHERE id = ${id}`;
  expect([side!.on_head, side!.base_id]).toEqual([false, v.b]);
  // The same size as the head fast-forwards as before.
  const w = await volume();
  expect((await mountCommit(w.id, w.mount, w.b)).r.outcome).toBe('fast');
});
