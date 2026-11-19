// A save's host calls (vol/chunks.ts claim and report, vol/commits.ts head
// update) send their transaction's COMMIT with its last batch. Against a real
// schema: a write failing at any position of the head update keeps nothing of
// the commit, two writers racing one base lose no commit, a retried commit is
// recorded once.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newIntentId, newMountId, newVolumeId } from './paths';

process.env.PT_S3_BUCKET ??= 'roundtrips-test';
process.env.PT_S3_ENDPOINT ??= 'http://127.0.0.1:9';
process.env.PT_S3_ACCESS_KEY ??= 'test';
process.env.PT_S3_SECRET_KEY ??= 'test';

const pg = intPg();
let orgId = '';
let hostId = '';
let gatewayId = '';
const vols: string[] = [];
const FP = 'd'.repeat(64);
const sha = (s: string) => createHash('sha256').update(`${s}/${randomBytes(4).toString('hex')}`).digest('hex');

beforeAll(async () => {
  if (!DB_READY) return;
  const { __setVolCopyImpl } = await import('./s3');
  __setVolCopyImpl(async () => {});
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  gatewayId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 9, vol_config_fingerprint = ${FP} WHERE id IN (${hostId}, ${gatewayId})`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  const { __setVolCopyImpl } = await import('./s3');
  __setVolCopyImpl(null);
  await pg`DELETE FROM volume_chunks WHERE org_id = ${orgId}`;
  for (const v of vols) {
    await pg`DELETE FROM volume_pending_blocks WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commit_meta WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commit_intents WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_billing_intervals WHERE resource_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id IN (${hostId}, ${gatewayId})`;
  await pg`DELETE FROM hosts WHERE id IN (${hostId}, ${gatewayId})`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function volume(mounts = 1): Promise<{ id: string; head: string; mounts: string[] }> {
  const id = newVolumeId();
  const head = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, durable_seq)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${gatewayId}, 2, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${sha('i')}, ${sha('x')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  const ms: string[] = [];
  for (let i = 0; i < mounts; i++) {
    const m = newMountId();
    ms.push(m);
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
             VALUES (${m}, ${id}, ${orgId}, ${'sbx_' + m.slice(3)}, ${hostId}, ${'/data' + i}, 1, ${head}, ${head}, 'mounted')`;
  }
  return { id, head, mounts: ms };
}

const common = (volumeId: string) => ({ volumeId, imageSha: sha('im'), indexSha: sha('ix'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox' as const });

dbTest('a write failing at any position of a head update keeps nothing of the commit, and the retry lands whole', async () => {
  const { submitCommit } = await import('./commits');
  const v = await volume();
  const mount = v.mounts[0]!;
  const intent = newIntentId();
  const c = newCommitId();
  const meta = [{ kind: 'index' as const, sha: sha('mx'), body: Buffer.from('x') }];
  await pg`CREATE OR REPLACE FUNCTION rt_inject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$`;
  // One write per table the head update touches, in the order it sends them.
  const targets: Array<[string, string, string]> = [
    ['volume_commits', 'INSERT', `NEW.id = '${c}'`],
    ['volumes', 'UPDATE', `NEW.id = '${v.id}'`],
    ['volume_commit_meta', 'INSERT', `NEW.commit_id = '${c}'`],
    ['volume_pending_blocks', 'INSERT', `NEW.commit_id = '${c}'`],
    ['volume_commit_intents', 'UPDATE', `NEW.id = '${intent}'`],
    ['volume_mounts', 'UPDATE', `NEW.id = '${mount}'`],
  ];
  const submit = () => submitCommit({
    ...common(v.id), commitId: c, baseCommitId: v.head, mountId: mount, hostId, intentId: intent,
    meta: meta as any, pendingBlocks: [sha('blk')], l2Node: 'l2-1',
  });
  for (const [table, op, when] of targets) {
    await pg`DELETE FROM volume_commit_intents WHERE id = ${intent}`;
    await pg`INSERT INTO volume_commit_intents (id, volume_id, org_id, host_id, mount_id, commit_id, base_commit_id, state, lease_expires_at)
             VALUES (${intent}, ${v.id}, ${orgId}, ${hostId}, ${mount}, ${c}, ${v.head}, 'active', now() + interval '1 hour')`;
    await pg.unsafe(`CREATE TRIGGER rt_inject BEFORE ${op} ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION rt_inject()`);
    try {
      const err: any = await submit().then(() => null, (e) => e);
      expect(`${table}: ${err?.message ?? err?.cause?.message}`).toContain('injected');
    } finally {
      await pg.unsafe(`DROP TRIGGER rt_inject ON ${table}`);
    }
    const [vol] = await pg`SELECT head_commit_id, commit_seq::int AS seq FROM volumes WHERE id = ${v.id}`;
    expect(`${table}: ${vol!.head_commit_id}/${vol!.seq}`).toBe(`${table}: ${v.head}/1`);
    expect((await pg`SELECT count(*)::int AS n FROM volume_commits WHERE id = ${c}`)[0]!.n).toBe(0);
    expect((await pg`SELECT count(*)::int AS n FROM volume_commit_meta WHERE commit_id = ${c}`)[0]!.n).toBe(0);
    expect((await pg`SELECT count(*)::int AS n FROM volume_pending_blocks WHERE commit_id = ${c}`)[0]!.n).toBe(0);
    expect((await pg`SELECT state FROM volume_commit_intents WHERE id = ${intent}`)[0]!.state).toBe('active');
    const [m] = await pg`SELECT base_commit_id, last_commit_id FROM volume_mounts WHERE id = ${mount}`;
    expect(`${table}: ${m!.base_commit_id}/${m!.last_commit_id}`).toBe(`${table}: ${v.head}/null`);
  }
  // The connection and the pool are fine after every failure, and the retry lands whole.
  const r = await submit();
  expect(r.outcome).toBe('fast');
  const [vol] = await pg`SELECT head_commit_id, commit_seq::int AS seq FROM volumes WHERE id = ${v.id}`;
  expect(vol).toMatchObject({ head_commit_id: c, seq: 2 });
  expect((await pg`SELECT count(*)::int AS n FROM volume_commit_meta WHERE commit_id = ${c}`)[0]!.n).toBe(1);
  expect((await pg`SELECT count(*)::int AS n FROM volume_pending_blocks WHERE commit_id = ${c}`)[0]!.n).toBe(1);
  expect((await pg`SELECT state FROM volume_commit_intents WHERE id = ${intent}`)[0]!.state).toBe('done');
  expect((await pg`SELECT base_commit_id, last_commit_id FROM volume_mounts WHERE id = ${mount}`)[0]).toMatchObject({ base_commit_id: c, last_commit_id: c });
});

dbTest('a refusal inside the head update (a base that is not the volume\'s) records nothing', async () => {
  const { submitCommit } = await import('./commits');
  const v = await volume();
  const other = await volume();
  const c = newCommitId();
  await expect(submitCommit({ ...common(v.id), commitId: c, baseCommitId: other.head, mountId: v.mounts[0]!, hostId })).rejects.toMatchObject({ code: 'conflict' });
  expect((await pg`SELECT count(*)::int AS n FROM volume_commits WHERE id = ${c}`)[0]!.n).toBe(0);
  // The pool still answers and the volume is unlocked: the next commit lands.
  expect((await submitCommit({ ...common(v.id), commitId: newCommitId(), baseCommitId: v.head, mountId: v.mounts[0]!, hostId })).outcome).toBe('fast');
});

dbTest('writers racing one base: exactly one lands on the head, the others are queued, none is lost', async () => {
  const { submitCommit } = await import('./commits');
  for (let round = 0; round < 5; round++) {
    const v = await volume(3);
    const ids = v.mounts.map(() => newCommitId());
    const rs = await Promise.all(v.mounts.map((m, i) => submitCommit({ ...common(v.id), commitId: ids[i]!, baseCommitId: v.head, mountId: m, hostId })));
    const fast = rs.filter((r) => r.outcome === 'fast');
    expect(fast).toHaveLength(1);
    expect(rs.filter((r) => r.outcome === 'queued')).toHaveLength(2);
    const winner = ids[rs.findIndex((r) => r.outcome === 'fast')]!;
    expect((await pg`SELECT head_commit_id, commit_seq::int AS seq FROM volumes WHERE id = ${v.id}`)[0]).toMatchObject({ head_commit_id: winner, seq: 2 });
    const rows = await pg`SELECT id, on_head FROM volume_commits WHERE id = ANY(${ids}) ORDER BY id`;
    expect(rows).toHaveLength(3); // every commit is recorded
    expect(rows.filter((r) => r.on_head).map((r) => r.id)).toEqual([winner]);
    expect((await pg`SELECT count(*)::int AS n FROM volume_merge_jobs WHERE volume_id = ${v.id} AND side_commit_id = ANY(${ids})`)[0]!.n).toBe(2);
  }
});

dbTest('the same commit sent again, even at once, is recorded once and answered the same', async () => {
  const { submitCommit } = await import('./commits');
  const v = await volume();
  const c = newCommitId();
  const send = () => submitCommit({ ...common(v.id), commitId: c, baseCommitId: v.head, mountId: v.mounts[0]!, hostId });
  const rs = await Promise.all([send(), send(), send()]);
  expect(rs.map((r) => r.outcome)).toEqual(['fast', 'fast', 'fast']);
  expect(new Set(rs.map((r) => r.seq)).size).toBe(1);
  expect((await pg`SELECT count(*)::int AS n FROM volume_commits WHERE id = ${c}`)[0]!.n).toBe(1);
  expect((await pg`SELECT commit_seq::int AS seq FROM volumes WHERE id = ${v.id}`)[0]!.seq).toBe(2);
  expect((await send()).outcome).toBe('fast');
});

dbTest('a claim and a report that run out of time answer nothing and keep nothing', async () => {
  const { claimChunks, chunksStored, chunkReportsDrained, resetClaimed } = await import('./chunks');
  resetClaimed();
  const pack = sha('pk');
  const c = [sha('t1'), sha('t2')];
  const ref = (s: string) => ({ sha: s, pack, off: 0, stored: 300, frameRaw: 1000, at: 0, raw: 1000 });
  await chunksStored(orgId, 'vc_rt_seed', [ref(c[0]!)]);
  await chunkReportsDrained();
  const holder = await pg.reserve();
  try {
    await holder.unsafe('BEGIN');
    await holder.unsafe('LOCK TABLE volume_chunks IN ACCESS EXCLUSIVE MODE');
    // The delete of a gone pack and the lookup, blocked behind the lock: out of time.
    expect(await claimChunks(orgId, 'vc_rt_claim', [{ sha: c[0]!, raw: 1000 }], [pack], { callMs: 150 })).toEqual([]);
    // The report is answered without the table, and goes in once the lock is gone.
    expect(await chunksStored(orgId, 'vc_rt_report', [ref(c[1]!)])).toBe(1);
    await holder.unsafe('ROLLBACK');
  } finally { holder.release(); }
  expect(await chunkReportsDrained()).toBe(true);
  // The gone pack's row is still there, and the report is recorded.
  expect((await pg`SELECT count(*)::int AS n FROM volume_chunks WHERE org_id = ${orgId} AND sha = ${c[0]!}`)[0]!.n).toBe(1);
  expect((await pg`SELECT count(*)::int AS n FROM volume_chunks WHERE org_id = ${orgId} AND sha = ${c[1]!}`)[0]!.n).toBe(1);
});

// ── the catalog calls carry their authority check in their own statements ──

const refOf = (s: string, pack: string) => ({ sha: s, pack, off: 0, stored: 300, frameRaw: 1000, at: 0, raw: 1000 });
const chunkRows = async (sha_: string) => (await pg`SELECT sha, pack_sha FROM volume_chunks WHERE org_id = ${orgId} AND sha = ${sha_}`).length;

dbTest('a host that does not serve the volume is refused, and its call changes nothing, once the volume is known to the control plane', async () => {
  const { hostClaimChunks, hostChunksStored } = await import('./hostApi');
  const { chunksStored, chunkReportsDrained, resetClaimed } = await import('./chunks');
  resetClaimed();
  const v = await volume();
  const stranger = await makeHost(pg, { state: 'ready' });
  try {
    const keep = sha('k'), pack = sha('pk');
    const upload = newCommitId();
    // A first call from a serving host is the long way and teaches the control plane the volume's org.
    expect((await hostClaimChunks(hostId, { volumeId: v.id, upload, chunks: [{ sha: keep, raw: 1000 }], gone: [] })).status).toBe(200);
    expect((await hostChunksStored(hostId, { volumeId: v.id, upload, refs: [refOf(keep, pack)] })).status).toBe(200);
    await chunkReportsDrained();
    expect(await chunkRows(keep)).toBe(1);
    // From here the checks ride in the statements. A stranger asks to drop the pack's rows and to look up and record chunks.
    const fresh = sha('f');
    const claim = await hostClaimChunks(stranger, { volumeId: v.id, upload: newCommitId(), chunks: [{ sha: keep, raw: 1000 }], gone: [pack] });
    expect(claim.status).toBe(403);
    expect(claim.body).not.toHaveProperty('chunks');
    expect(await chunkRows(keep)).toBe(1); // the gone pack's row was not dropped
    const stored = await hostChunksStored(stranger, { volumeId: v.id, upload: newCommitId(), refs: [refOf(fresh, sha('pk2'))] });
    expect(stored.status).toBe(403);
    expect(await chunkRows(fresh)).toBe(0);
    // The serving host is still served, and is told what the stranger was not.
    const ok = await hostClaimChunks(hostId, { volumeId: v.id, upload: newCommitId(), chunks: [{ sha: keep, raw: 1000 }], gone: [] });
    expect(ok.status).toBe(200);
    expect((ok.body.chunks as any[])[0].state).toBe('stored');
    // Its mount has just ended: a save it acked may still be landing, so it is served for the grace.
    await pg`UPDATE volume_mounts SET unmounted_at = now() WHERE volume_id = ${v.id}`;
    expect((await hostClaimChunks(hostId, { volumeId: v.id, upload: newCommitId(), chunks: [{ sha: keep, raw: 1000 }], gone: [] })).status).toBe(200);
    // Past the grace it is a stranger.
    await pg`UPDATE volume_mounts SET unmounted_at = now() - interval '31 minutes' WHERE volume_id = ${v.id}`;
    expect((await hostClaimChunks(hostId, { volumeId: v.id, upload: newCommitId(), chunks: [{ sha: keep, raw: 1000 }], gone: [] })).status).toBe(403);
    expect((await hostChunksStored(hostId, { volumeId: v.id, upload: newCommitId(), refs: [refOf(fresh, sha('pk3'))] })).status).toBe(403);
    expect(await chunkRows(fresh)).toBe(0);
    // A live node replica of the volume serves its host.
    const rep = `vnr_${randomBytes(8).toString('hex')}`;
    await pg`INSERT INTO volume_node_replicas (id, volume_id, org_id, host_id, epoch, state) VALUES (${rep}, ${v.id}, ${orgId}, ${stranger}, 1, 'open')`;
    expect((await hostChunksStored(stranger, { volumeId: v.id, upload: newCommitId(), refs: [refOf(fresh, sha('pk4'))] })).status).toBe(200);
    await chunkReportsDrained();
    expect(await chunkRows(fresh)).toBe(1);
    await pg`UPDATE volume_node_replicas SET closed_at = now() WHERE id = ${rep}`;
    expect((await hostClaimChunks(stranger, { volumeId: v.id, upload: newCommitId(), chunks: [{ sha: keep, raw: 1000 }], gone: [] })).status).toBe(403);
    // The gateway is served without a mount.
    expect((await hostClaimChunks(gatewayId, { volumeId: v.id, upload: newCommitId(), chunks: [{ sha: keep, raw: 1000 }], gone: [] })).status).toBe(200);
    // A volume that went back to whole blocks, or is gone: the answers of the long way. (A volume's org cannot change: a trigger holds it.)
    await pg`UPDATE volumes SET vol_format = 1 WHERE id = ${v.id}`;
    expect((await hostClaimChunks(gatewayId, { volumeId: v.id, upload: newCommitId(), chunks: [{ sha: keep, raw: 1000 }], gone: [] })).status).toBe(409);
    await pg`UPDATE volumes SET vol_format = 2 WHERE id = ${v.id}`;
    // A volume that does not exist.
    expect((await hostClaimChunks(hostId, { volumeId: 'vol_nope', upload: newCommitId(), chunks: [{ sha: keep, raw: 1000 }], gone: [] })).status).toBe(404);
    await chunksStored(orgId, 'vc_unserved_direct', [refOf(keep, pack)]);
  } finally {
    await pg`DELETE FROM volume_node_replicas WHERE volume_id = ${v.id}`;
    await pg`DELETE FROM hosts WHERE id = ${stranger}`;
  }
});

dbTest('a call with nothing to look up still asks whether the host may', async () => {
  const { hostClaimChunks, hostChunksStored } = await import('./hostApi');
  const { chunkFilter } = await import('./chunks');
  const v = await volume();
  const stranger = await makeHost(pg, { state: 'ready' });
  try {
    expect((await hostClaimChunks(hostId, { volumeId: v.id, upload: newCommitId(), chunks: [{ sha: sha('w'), raw: 1000 }], gone: [] })).status).toBe(200);
    await chunkFilter.settled(); // the filter is read: a chunk it does not hold is not looked up
    const fresh = [{ sha: sha('n1'), raw: 1000 }];
    expect((await hostClaimChunks(stranger, { volumeId: v.id, upload: newCommitId(), chunks: fresh, gone: [] })).status).toBe(403);
    expect((await hostClaimChunks(hostId, { volumeId: v.id, upload: newCommitId(), chunks: fresh, gone: [] })).status).toBe(200);
    expect((await hostClaimChunks(stranger, { volumeId: v.id, upload: newCommitId(), chunks: [], gone: [] })).status).toBe(403);
    expect((await hostChunksStored(stranger, { volumeId: v.id, upload: newCommitId(), refs: [] })).status).toBe(403);
  } finally {
    await pg`DELETE FROM hosts WHERE id = ${stranger}`;
  }
});
