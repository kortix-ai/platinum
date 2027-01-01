// Drive mode, sub_path mounts: a merge whose jobs all wrote other subtrees
// leaves a child's subtree byte-identical, so that child is sent no sync (each
// one commits, waits for a merge and derives a sub_path image) and counts as
// having applied the new head. Anything that may have reached its subtree (an
// overlapping job, a whole-volume job, a fast commit) still syncs it. Driven
// against a real schema, with the gateway's hand-off called directly.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newMergeJobId, newMountId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let hostId = '';
let tpl = '';
const vols: string[] = [];
const sandboxesMade: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'b'.repeat(64);

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 3, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1' WHERE id = ${hostId}`;
  tpl = await makeTemplate(pg);
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  for (const s of sandboxesMade) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM sandboxes WHERE id = ${s}`;
  }
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function commit(volumeId: string, c: { id: string; onHead?: boolean; seq?: number; baseId?: string; mountId?: string; subPath?: string }) {
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, base_id, author_kind, mount_id, sub_path,
             image_sha, index_sha, size_bytes, s3_written)
           VALUES (${c.id}, ${volumeId}, ${orgId}, ${c.seq ?? null}, ${c.onHead ?? false}, ${c.onHead ? 'init' : 'side'},
             ${c.baseId ?? null}, 'system', ${c.mountId ?? null}, ${c.subPath ?? ''}, ${sha(c.id.slice(-1))}, ${sha('e')}, 1073741824, true)`;
}

/** A drive volume at one init commit, a whole-volume parent and a mount per child subtree, each in its own running sandbox. */
async function fleet(children: string[]): Promise<{ vol: string; head: string; parent: string; kids: Record<string, string> }> {
  const vol = newVolumeId();
  const head = newCommitId();
  vols.push(vol);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${vol}, ${orgId}, ${vol.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1, 'drive')`;
  await commit(vol, { id: head, onHead: true, seq: 1 });
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${vol}`;
  const mount = async (subPath: string) => {
    const sbx = await makeSandbox(pg, { orgId, templateId: tpl, hostId });
    sandboxesMade.push(sbx);
    const id = newMountId();
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, generation, base_commit_id, mounted_commit_id, state)
             VALUES (${id}, ${vol}, ${orgId}, ${sbx}, ${hostId}, '/data', ${subPath}, 1, ${head}, ${head}, 'mounted')`;
    return id;
  };
  const parent = await mount('');
  const kids: Record<string, string> = {};
  for (const c of children) kids[c] = await mount(c);
  return { vol, head, parent, kids };
}

/** A distinct file index: every real merge changes head's. */
const anyIndex = () => [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');

/** One running merge batch of side commits (subPath per job), handed off by the gateway onto the current head. */
async function merge(vol: string, jobs: Array<{ subPath: string; mountId: string }>, indexSha = anyIndex()): Promise<{ head: string; sides: string[] }> {
  const { completeMerge } = await import('./commits');
  const [{ head }] = await pg`SELECT head_commit_id AS head FROM volumes WHERE id = ${vol}`;
  const cmd = await makeHostCommand(pg, { hostId }, { op: 'volume.gateway.merge', status: 'in_progress' });
  const ids: string[] = [];
  const sides: string[] = [];
  for (const j of jobs) {
    const side = newCommitId();
    await commit(vol, { id: side, baseId: head, mountId: j.mountId, subPath: j.subPath });
    const id = newMergeJobId();
    await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, sub_path, state, command_id)
             VALUES (${id}, ${vol}, ${side}, ${j.subPath}, 'running', ${cmd})`;
    ids.push(id);
    sides.push(side);
  }
  const next = newCommitId();
  await completeMerge(hostId, { commandId: cmd, headCommitId: head, commitId: next, imageSha: sha('c'), indexSha,
    sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, jobs: ids.map((jobId) => ({ jobId })) });
  await pg`UPDATE host_commands SET status = 'done' WHERE id = ${cmd}`;
  return { head: next, sides };
}

/** The mounts of `vol` with a volume.sync waiting, after the scheduler has run. */
async function syncsFor(vol: string): Promise<Set<string>> {
  const { scheduleDriveSync } = await import('./driveSync');
  await scheduleDriveSync(vol);
  const rows = await pg`SELECT DISTINCT c.payload->>'mountId' AS m FROM host_commands c JOIN volume_mounts vm ON vm.id = c.payload->>'mountId'
                         WHERE vm.volume_id = ${vol} AND c.op = 'volume.sync' AND c.status = 'pending'`;
  return new Set(rows.map((r: any) => r.m as string));
}
/**
 * The host's sync `c` finished at `head`, taken as api/hosts.ts takes it: the
 * mount's head is recorded before the command reads done, then the follow-ups.
 */
async function finishSync(c: { id: string; sandbox_id: string; payload: any }, head: string): Promise<void> {
  const { recordSyncedHead, onVolCommandComplete } = await import('./hostApi');
  const cmd = { id: c.id, op: 'volume.sync', hostId, sandboxId: c.sandbox_id, payload: c.payload };
  const done = { status: 'done' as const, result: { mountedCommitId: head } };
  await recordSyncedHead(cmd, done);
  await pg`UPDATE host_commands SET status = 'done' WHERE id = ${c.id}`;
  await onVolCommandComplete(cmd, done, null);
}
/** The host ran every waiting sync of `vol`: each mount now shows head. */
async function runSyncs(vol: string): Promise<void> {
  const [{ head }] = await pg`SELECT head_commit_id AS head FROM volumes WHERE id = ${vol}`;
  const cmds = await pg`SELECT c.id, c.sandbox_id, c.payload FROM host_commands c JOIN volume_mounts vm ON vm.id = c.payload->>'mountId'
                         WHERE vm.volume_id = ${vol} AND c.op = 'volume.sync' AND c.status = 'pending'`;
  for (const c of cmds as any[]) await finishSync(c, head);
}

dbTest('an existing drive used as a sandbox root never receives a head sync', async () => {
  const f = await fleet([]);
  const next = newCommitId();
  await commit(f.vol, { id: next, onHead: true, seq: 2, baseId: f.head });
  await pg`UPDATE volume_mounts SET mount_path = '/' WHERE id = ${f.parent}`;
  await pg`UPDATE volumes SET head_commit_id = ${next}, commit_seq = 2 WHERE id = ${f.vol}`;
  expect(await syncsFor(f.vol)).toEqual(new Set());
});

dbTest('a batch of disjoint child subtrees syncs the parent, never the children: the writers hold their own change', async () => {
  const f = await fleet(['children/a', 'children/b', 'children/c', 'children/ab']);
  const m = await merge(f.vol, [{ subPath: 'children/a', mountId: f.kids['children/a']! }, { subPath: 'children/b', mountId: f.kids['children/b']! }]);
  expect(await syncsFor(f.vol)).toEqual(new Set([f.parent]));
  // The children are recorded current at the new head; mounted_commit_id
  // (what the device serves, what merges diff against) is left alone.
  const rows = await pg`SELECT id, mounted_commit_id, sub_current_commit_id FROM volume_mounts WHERE volume_id = ${f.vol}`;
  const by = new Map(rows.map((r: any) => [r.id, r]));
  for (const k of ['children/a', 'children/b', 'children/c', 'children/ab']) {
    expect(by.get(f.kids[k]!)!.mounted_commit_id).toBe(f.head);
    expect(by.get(f.kids[k]!)!.sub_current_commit_id).toBe(m.head);
  }
  expect(by.get(f.parent)!.sub_current_commit_id).toBeNull();

  // The next disjoint merge chains on: still no sync for c.
  await runSyncs(f.vol);
  await merge(f.vol, [{ subPath: 'children/a', mountId: f.kids['children/a']! }]);
  const second = await syncsFor(f.vol);
  expect(second.has(f.kids['children/c']!)).toBe(false);
  expect(second.has(f.kids['children/b']!)).toBe(false); // b synced to the last head, and a's change is not in its subtree
  expect(second.has(f.kids['children/a']!)).toBe(false); // its own change again
  expect(second.has(f.parent)).toBe(true);
});

dbTest('an overlapping job (the subtree, an ancestor or a descendant) or a whole-volume job still syncs', async () => {
  const f = await fleet(['children', 'children/a', 'children/a/deep', 'other']);
  await merge(f.vol, [{ subPath: 'children/a', mountId: f.kids['children/a']! }]);
  const s = await syncsFor(f.vol);
  for (const k of ['children', 'children/a/deep']) expect(s.has(f.kids[k]!)).toBe(true);
  expect(s.has(f.kids['children/a']!)).toBe(false); // the writer: its own change
  expect(s.has(f.kids['other']!)).toBe(false);

  // A whole-volume job in the batch: everything may have changed.
  const g = await fleet(['children/a', 'children/b']);
  await merge(g.vol, [{ subPath: 'children/a', mountId: g.kids['children/a']! }, { subPath: '', mountId: g.parent }]);
  expect(await syncsFor(g.vol)).toEqual(new Set([g.parent, g.kids['children/a']!, g.kids['children/b']!]));
  const [b] = await pg`SELECT sub_current_commit_id FROM volume_mounts WHERE id = ${g.kids['children/b']!}`;
  expect(b!.sub_current_commit_id).toBeNull();
});

dbTest('a fast commit after a skip syncs every mount, and a sync report clears the mark', async () => {
  const { submitCommit } = await import('./commits');
  const { reportMount } = await import('./mounts');
  const f = await fleet(['children/a', 'children/b']);
  const m = await merge(f.vol, [{ subPath: 'children/a', mountId: f.kids['children/a']! }]);
  await runSyncs(f.vol);
  const b = f.kids['children/b']!;
  // A repeat report of the same mounted commit keeps the mark.
  expect(await reportMount(hostId, b, { state: 'mounted', mountedCommitId: f.head })).toBe(true);
  let [row] = await pg`SELECT sub_current_commit_id FROM volume_mounts WHERE id = ${b}`;
  expect(row!.sub_current_commit_id).toBe(m.head);

  // A whole-volume fast commit (the parent at head): b may be behind again.
  // The parent pulled to that head first, as a mount must have to commit on
  // it (a base the mount was never given is merged against what it was:
  // commits.ts givenBase); the background sync would report the same, but
  // whether it ran by now is a race.
  await pg`UPDATE volume_mounts SET mounted_commit_id = ${m.head}, base_commit_id = ${m.head} WHERE id = ${f.parent}`;
  const fast = newCommitId();
  const r = await submitCommit({ volumeId: f.vol, commitId: fast, baseCommitId: m.head, mountId: f.parent, hostId, imageSha: sha('7'), indexSha: sha('f'),
    sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox' });
  expect(r.outcome).toBe('fast');
  expect((await syncsFor(f.vol)).has(b)).toBe(true);
  // And a disjoint merge onto that head does not mark b (it is not at the old head).
  await merge(f.vol, [{ subPath: 'children/a', mountId: f.kids['children/a']! }]);
  [row] = await pg`SELECT sub_current_commit_id FROM volume_mounts WHERE id = ${b}`;
  expect(row!.sub_current_commit_id).toBe(m.head);
  // The host runs the sync: a new mounted commit clears the mark.
  await runSyncs(f.vol);
  [row] = await pg`SELECT mounted_commit_id, sub_current_commit_id FROM volume_mounts WHERE id = ${b}`;
  expect(row!.sub_current_commit_id).toBeNull();
  expect(row!.mounted_commit_id).not.toBe(f.head);
});

dbTest('a handoff wait ends for a mount left current, and still waits for one that has to sync', async () => {
  const { waitApplied } = await import('./handoff');
  const f = await fleet(['children/a', 'children/b']);
  const m = await merge(f.vol, [{ subPath: 'children/a', mountId: f.kids['children/a']! }]);
  const written = m.sides[0]!;
  const b = await waitApplied(f.vol, written, f.kids['children/b']!, 0);
  expect(b.applied).toBe(true);
  expect(b.head_commit_id).toBe(m.head);
  // Every attached mount: the parent and a have not synced yet.
  expect((await waitApplied(f.vol, written, null, 0)).applied).toBe(false);
  // The fixture host reads its queue once; finish planning before it consumes it.
  await syncsFor(f.vol);
  // A wait in progress ends when the mounts report.
  const pending = waitApplied(f.vol, written, null, 5_000);
  await runSyncs(f.vol);
  expect((await pending).applied).toBe(true);
});

/** Another whole-volume mount of `vol` at `head`, in its own running sandbox. */
async function wholeMount(vol: string, head: string): Promise<string> {
  const sbx = await makeSandbox(pg, { orgId, templateId: tpl, hostId });
  sandboxesMade.push(sbx);
  const id = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${id}, ${vol}, ${orgId}, ${sbx}, ${hostId}, '/data', '', 1, ${head}, ${head}, 'mounted')`;
  return id;
}

/** Until `fn` holds (the schedulers run after the head mover returns). */
async function until(fn: () => Promise<boolean>, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error('timed out');
    await Bun.sleep(25);
  }
}

const currentAt = async (vol: string, ids: string[], at: string) => {
  const rows = await pg`SELECT id FROM volume_mounts WHERE volume_id = ${vol} AND sub_current_commit_id = ${at}`;
  const got = new Set(rows.map((r: any) => r.id as string));
  return ids.every((id) => got.has(id));
};

dbTest('a fast commit that leaves every file as head had it marks the other mounts current and syncs none', async () => {
  const { submitCommit } = await import('./commits');
  const f = await fleet(['children/a']);
  const others = [await wholeMount(f.vol, f.head), await wholeMount(f.vol, f.head), f.kids['children/a']!];
  // The parent at head commits an image whose index is head's (its mount and
  // unmount moved ext4's own blocks, no file).
  // The image must differ from head's or submitCommit rightly answers 'noop'.
  // commit() names head's image sha(<last character of its id>), an uppercase
  // letter or a digit, so a digit here matched one head in 32 (Dev deploy
  // 41591538977: Expected "fast", Received "noop"). A lowercase letter cannot.
  const same = newCommitId();
  const r = await submitCommit({ volumeId: f.vol, commitId: same, baseCommitId: f.head, mountId: f.parent, hostId, imageSha: sha('b'), indexSha: sha('e'),
    sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox' });
  expect(r.outcome).toBe('fast');
  await until(() => currentAt(f.vol, others, same));
  expect(await syncsFor(f.vol)).toEqual(new Set());
  // The same with a rebuilt index the host reports unchanged (an empty delta).
  const again = newCommitId();
  expect((await submitCommit({ volumeId: f.vol, commitId: again, baseCommitId: same, mountId: f.parent, hostId, imageSha: sha('9'), indexSha: sha('4'),
    sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox', unchanged: true })).outcome).toBe('fast');
  await until(() => currentAt(f.vol, others, again));
  expect(await syncsFor(f.vol)).toEqual(new Set());
  // A fast commit that changes a file syncs every other mount.
  const real = newCommitId();
  expect((await submitCommit({ volumeId: f.vol, commitId: real, baseCommitId: again, mountId: f.parent, hostId, imageSha: sha('a'), indexSha: sha('5'),
    sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox' })).outcome).toBe('fast');
  expect(await syncsFor(f.vol)).toEqual(new Set(others));
});

dbTest('a merge whose index is head\'s syncs nobody; one that changes a file syncs all', async () => {
  const f = await fleet([]);
  const a = await wholeMount(f.vol, f.head);
  const b = await wholeMount(f.vol, f.head);
  const m = await merge(f.vol, [{ subPath: '', mountId: a }], sha('e'));
  await until(() => currentAt(f.vol, [f.parent, b], m.head));
  expect((await syncsFor(f.vol)).has(b)).toBe(false);
  expect((await syncsFor(f.vol)).has(f.parent)).toBe(false);
  await merge(f.vol, [{ subPath: '', mountId: a }]);
  const s = await syncsFor(f.vol);
  expect(s.has(b) && s.has(f.parent)).toBe(true);
});

dbTest('a mount whose own commit waits for its merge is sent its sync once that merge is done', async () => {
  const { completeMerge } = await import('./commits');
  const f = await fleet([]);
  const a = await wholeMount(f.vol, f.head);
  const b = await wholeMount(f.vol, f.head);
  // a committed: its side commit's job is in flight, under a command the
  // test holds. A pending job would be claimed by the dispatch every
  // completeMerge fires (void dispatchMerge) at a moment the test does not
  // control, and the job would no longer be the test's to run below.
  const side = newCommitId();
  await commit(f.vol, { id: side, baseId: f.head, mountId: a });
  const job = newMergeJobId();
  const cmd = await makeHostCommand(pg, { hostId }, { op: 'volume.gateway.merge', status: 'in_progress' });
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, sub_path, state, command_id) VALUES (${job}, ${f.vol}, ${side}, '', 'running', ${cmd})`;
  await pg`UPDATE volume_mounts SET last_commit_id = ${side}, base_commit_id = ${side} WHERE id = ${a}`;
  // b's change lands first: everyone else is behind, but a's sync would only
  // commit and wait for its own merge, so it is not sent yet.
  const m = await merge(f.vol, [{ subPath: '', mountId: b }]);
  let s = await syncsFor(f.vol);
  expect(s.has(f.parent)).toBe(true);
  expect(s.has(a)).toBe(false);
  // a's job runs and changes nothing at head (its commit held only copies):
  // head stays, and a is sent the sync it was held back from.
  const [h] = await pg`SELECT image_sha, index_sha FROM volume_commits WHERE id = ${m.head}`;
  await completeMerge(hostId, { commandId: cmd, headCommitId: m.head, commitId: newCommitId(), imageSha: h!.image_sha, indexSha: h!.index_sha,
    sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, jobs: [{ jobId: job }], unchanged: true });
  await until(async () => (await pg`SELECT 1 FROM host_commands WHERE op = 'volume.sync' AND status = 'pending' AND payload->>'mountId' = ${a}`).length > 0);
  s = await syncsFor(f.vol);
  expect(s.has(a)).toBe(true);
});

dbTest('a mount that keeps committing is still synced each time one of its merges lands', async () => {
  const f = await fleet([]);
  const a = await wholeMount(f.vol, f.head);
  // a's next commit is always already queued when the last one merges.
  const next = newCommitId();
  await commit(f.vol, { id: next, baseId: f.head, mountId: a });
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, sub_path, state) VALUES (${newMergeJobId()}, ${f.vol}, ${next}, '', 'pending')`;
  // Another mount's change: a is held back, its own merge is not in yet.
  await merge(f.vol, [{ subPath: '', mountId: f.parent }]);
  expect((await syncsFor(f.vol)).has(a)).toBe(false);
  // One of a's merges lands (with a change of the parent's in the batch):
  // a is sent its sync though its next commit is still queued.
  await merge(f.vol, [{ subPath: '', mountId: f.parent }, { subPath: '', mountId: a }]);
  await until(async () => (await pg`SELECT 1 FROM host_commands WHERE op = 'volume.sync' AND status = 'pending' AND payload->>'mountId' = ${a}`).length > 0);
});

/** The pending volume.sync rows of `vol`, without running a scheduler first. */
const pendingSyncs = async (vol: string) => (await pg`SELECT c.payload->>'mountId' AS m FROM host_commands c JOIN volume_mounts vm ON vm.id = c.payload->>'mountId'
  WHERE vm.volume_id = ${vol} AND c.op = 'volume.sync' AND c.status = 'pending'`).map((r: any) => r.m as string);
const commitsOf = async (vol: string) => Number((await pg`SELECT count(*)::int AS n FROM volume_commits WHERE volume_id = ${vol}`)[0]!.n);
/**
 * The host picks up `mountId`'s sync, once the schedulers a head move started
 * have run (two running at once can each queue one: the host coalesces them).
 */
async function takeSync(mountId: string) {
  await Bun.sleep(150);
  const rows = await pg`UPDATE host_commands SET status = 'in_progress', picked_at = now()
                         WHERE op = 'volume.sync' AND status = 'pending' AND payload->>'mountId' = ${mountId}
                         RETURNING id, sandbox_id, payload`;
  expect(rows.length).toBeGreaterThan(0);
  // A coalesced one finishes at once on the host, applying nothing.
  for (const r of rows.slice(1)) await pg`UPDATE host_commands SET status = 'done' WHERE id = ${r.id}`;
  return rows[0]!;
}
/** What a host's commit records on the mount row (commits.ts submitCommit). */
const committed = (mountId: string, side: string) => pg`UPDATE volume_mounts SET last_commit_id = ${side}, base_commit_id = ${side} WHERE id = ${mountId}`;

dbTest('a lone drive mount that writes is current at its own merge and settles with no sync or commit', async () => {
  const { scheduleSideCommitsSync, reconcileDriveSync } = await import('./driveSync');
  const f = await fleet([]);
  const m = await merge(f.vol, [{ subPath: '', mountId: f.parent }]);
  await committed(f.parent, m.sides[0]!);
  // Its own change is the only difference between head and what it holds.
  await until(() => currentAt(f.vol, [f.parent], m.head));
  await scheduleSideCommitsSync(f.vol, m.sides);
  await reconcileDriveSync();
  expect(await syncsFor(f.vol)).toEqual(new Set());
  const n = await commitsOf(f.vol);
  // Its next write merges onto the head it is current at: current again.
  const m2 = await merge(f.vol, [{ subPath: '', mountId: f.parent }]);
  await committed(f.parent, m2.sides[0]!);
  await until(() => currentAt(f.vol, [f.parent], m2.head));
  await scheduleSideCommitsSync(f.vol, m2.sides);
  await reconcileDriveSync();
  expect(await pendingSyncs(f.vol)).toEqual([]);
  // Two commits, its side and the merge: nothing the control plane sent added one.
  expect(await commitsOf(f.vol)).toBe(n + 2);
});

dbTest('a merge that made a conflict copy beside a mount\'s own write still syncs it', async () => {
  const { completeMerge } = await import('./commits');
  const f = await fleet([]);
  const cmd = await makeHostCommand(pg, { hostId }, { op: 'volume.gateway.merge', status: 'in_progress' });
  const side = newCommitId();
  await commit(f.vol, { id: side, baseId: f.head, mountId: f.parent });
  const job = newMergeJobId();
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, sub_path, state, command_id) VALUES (${job}, ${f.vol}, ${side}, '', 'running', ${cmd})`;
  await completeMerge(hostId, { commandId: cmd, headCommitId: f.head, commitId: newCommitId(), imageSha: sha('c'), indexSha: anyIndex(),
    sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, jobs: [{ jobId: job, overwritten: [{ path: 'a.txt', reason: 'conflict_copy' }] }] });
  expect(await syncsFor(f.vol)).toEqual(new Set([f.parent]));
});

dbTest('two drive mounts each get the other\'s change and a quiet volume reaches a fixed point', async () => {
  const { scheduleSideCommitsSync, reconcileDriveSync } = await import('./driveSync');
  const f = await fleet([]);
  const a = f.parent;
  const b = await wholeMount(f.vol, f.head);
  // a writes: b must receive it, a is not synced for its own change.
  const m = await merge(f.vol, [{ subPath: '', mountId: a }]);
  await committed(a, m.sides[0]!);
  await scheduleSideCommitsSync(f.vol, m.sides);
  expect(await syncsFor(f.vol)).toEqual(new Set([b]));
  // b's host runs the sync: it commits what b holds (no file changed), and
  // that commit merges while the sync still waits to read head.
  const cmd = await takeSync(b);
  const [h] = await pg`SELECT index_sha FROM volume_commits WHERE id = ${m.head}`;
  const own = await merge(f.vol, [{ subPath: '', mountId: b }], h!.index_sha);
  await committed(b, own.sides[0]!);
  await scheduleSideCommitsSync(f.vol, own.sides);
  // A merge that changed no file marks a current after it lands
  // (scheduleDriveSyncSameTree): planning before that sends a its sync.
  await until(() => currentAt(f.vol, [a], own.head));
  // b's running sync reads head after that merge: it is sent no second one,
  // and a, already current, none for a merge that changed no file.
  expect(await syncsFor(f.vol)).toEqual(new Set());
  // Completed while the merge's own fan-out may still be running: it must
  // not see the sync done and b still behind.
  await finishSync(cmd as any, own.head);
  await reconcileDriveSync();
  expect(await pendingSyncs(f.vol)).toEqual([]);
  // b writes a real change: a receives it, b does not.
  const mb = await merge(f.vol, [{ subPath: '', mountId: b }]);
  await committed(b, mb.sides[0]!);
  await scheduleSideCommitsSync(f.vol, mb.sides);
  expect(await syncsFor(f.vol)).toEqual(new Set([a]));
});

dbTest('a sync that reports a head older than the current one is followed by another', async () => {
  const f = await fleet([]);
  const b = await wholeMount(f.vol, f.head);
  const m = await merge(f.vol, [{ subPath: '', mountId: f.parent }]);
  expect(await syncsFor(f.vol)).toEqual(new Set([b]));
  const cmd = await takeSync(b);
  // The parent's next change lands after b's sync read head.
  await merge(f.vol, [{ subPath: '', mountId: f.parent }]);
  expect(await pendingSyncs(f.vol)).toEqual([]);
  await finishSync(cmd as any, m.head);
  await until(async () => (await pendingSyncs(f.vol)).includes(b));
});
