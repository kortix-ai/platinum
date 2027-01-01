// The fast commit path against a real schema, where a wrong answer loses
// data: inline metadata lands in the commit's own transaction and only if
// every body hashes to its name; only a host that mounts the volume reads it
// back; a fast-acked commit holds durable_seq (and a merge) back until its
// blocks are reported in S3; a fast ack lost with both copies rewinds the head
// to the last durable commit and marks the writer's mounts lost; and the block
// sweep refuses to run over metadata stuck outside S3.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';

// A bucket nobody answers at: the paths under test must not need S3 (copies
// go through the test seam, commit.json writes fail and are retried later).
process.env.PT_S3_BUCKET ??= 'fastcommit-test';
process.env.PT_S3_ENDPOINT ??= 'http://127.0.0.1:9';
process.env.PT_S3_ACCESS_KEY ??= 'test';
process.env.PT_S3_SECRET_KEY ??= 'test';

const pg = intPg();
let orgId = '';
let hostId = '';
let otherHost = '';
const vols: string[] = [];
const FP = 'f'.repeat(64);
const hash = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
const fakeSha = (c: string) => c.repeat(64).slice(0, 64);

function mapSegment(blocks: string[]): Uint8Array {
  const buf = Buffer.alloc(12 + blocks.length * 32);
  buf.write('PTVM', 0); buf.writeUInt16LE(1, 4); buf.writeUInt32LE(blocks.length, 8);
  blocks.forEach((b, i) => Buffer.from(b, 'hex').copy(buf, 12 + i * 32));
  return new Uint8Array(buf);
}
function indexRoot(entries: number): Uint8Array {
  const buf = Buffer.alloc(24);
  buf.write('PTVI', 0); buf.writeUInt16LE(1, 4); buf.writeBigUInt64LE(BigInt(entries), 8);
  return new Uint8Array(buf);
}
/** A commit's metadata: one map segment naming `blocks`, its image.json and index.bin. */
function metaFor(blocks: string[], salt: number) {
  const map = mapSegment(blocks);
  const image = new TextEncoder().encode(JSON.stringify({ v: 1, blockSize: 1048576, sizeBytes: 1073741824, segmentBlocks: 4096, segments: [hash(map)], nonZeroBlocks: blocks.length }));
  const index = indexRoot(salt);
  return {
    imageSha: hash(image), indexSha: hash(index), mapSha: hash(map), map,
    meta: [{ kind: 'image', sha: hash(image), body: b64(image) }, { kind: 'index', sha: hash(index), body: b64(index) },
      { kind: 'maps', sha: hash(map), body: b64(map) }],
  };
}

beforeAll(async () => {
  if (!DB_READY) return;
  const { __setVolCopyImpl } = await import('./s3');
  __setVolCopyImpl(async () => {});
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  otherHost = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 2, vol_config_fingerprint = ${FP} WHERE id IN (${hostId}, ${otherHost})`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  const { __setVolCopyImpl } = await import('./s3');
  __setVolCopyImpl(null);
  for (const v of vols) {
    await pg`DELETE FROM volume_pending_blocks WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_pending_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commit_meta WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commit_intents WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_billing_intervals WHERE resource_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id IN (${hostId}, ${otherHost})`;
  await pg`DELETE FROM hosts WHERE id IN (${hostId}, ${otherHost})`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

/** A volume whose head is one init commit, with a read/write mount on `hostId`. */
async function volume(format = 1, o: { org?: string; mountPath?: string | null } = {}): Promise<{ id: string; head: string; mount: string }> {
  const org = o.org ?? orgId;
  const id = newVolumeId();
  const head = newCommitId();
  const mount = newMountId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, durable_seq, mount_path)
           VALUES (${id}, ${org}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${otherHost}, ${format}, 1, 1,
                   ${o.mountPath === '/' ? '/' : null})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${org}, 1, true, 'init', 'system', ${fakeSha('1')}, ${fakeSha('2')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  if (o.mountPath !== null) {
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
             VALUES (${mount}, ${id}, ${org}, ${'sbx_' + mount.slice(3)}, ${hostId}, ${o.mountPath ?? '/data'}, 1, ${head}, ${head}, 'mounted')`;
  }
  return { id, head, mount };
}

const vrow = async (id: string) => (await pg`SELECT head_commit_id, commit_seq::int AS seq, durable_seq::int AS durable FROM volumes WHERE id = ${id}`)[0]!;

dbTest('inline metadata lands in the commit transaction, and only when every body hashes to its name', async () => {
  const { hostSubmitCommit } = await import('./hostApi');
  const v = await volume();
  const m = metaFor([fakeSha('a')], 1);
  const body = { volumeId: v.id, mountId: v.mount, baseCommitId: v.head, imageSha: m.imageSha, indexSha: m.indexSha, sizeBytes: 1073741824 };

  // One body renamed: refused whole, nothing recorded.
  const bad = newCommitId();
  const tampered = m.meta.map((e) => (e.kind === 'maps' ? { ...e, sha: fakeSha('b') } : e));
  const r1 = await hostSubmitCommit(hostId, { ...body, commitId: bad, meta: tampered });
  expect(r1.status).toBe(400);
  expect((await pg`SELECT count(*)::int AS n FROM volume_commits WHERE id = ${bad}`)[0]!.n).toBe(0);
  expect((await pg`SELECT count(*)::int AS n FROM volume_commit_meta WHERE commit_id = ${bad}`)[0]!.n).toBe(0);

  const good = newCommitId();
  const r2 = await hostSubmitCommit(hostId, { ...body, commitId: good, meta: m.meta });
  expect(r2.status).toBe(200);
  expect(r2.body.outcome).toBe('fast');
  const [c] = await pg`SELECT meta_flushed, s3_written FROM volume_commits WHERE id = ${good}`;
  expect(c!.meta_flushed).toBe(false);
  expect(c!.s3_written).toBe(false); // commit.json waits for the metadata
  const held = await pg`SELECT kind, sha FROM volume_commit_meta WHERE commit_id = ${good} ORDER BY kind`;
  expect(held.map((h: any) => h.kind)).toEqual(['image', 'index', 'maps']);

  // A retry of the same commit is the stored disposition, not a second copy.
  const r3 = await hostSubmitCommit(hostId, { ...body, commitId: good, meta: m.meta });
  expect(r3.body.outcome).toBe('fast');
  expect((await pg`SELECT count(*)::int AS n FROM volume_commit_meta WHERE commit_id = ${good}`)[0]!.n).toBe(3);

  // Read back: the mounting host gets the bytes, another host does not.
  const { hostGetMeta } = await import('./hostApi');
  const got = await hostGetMeta(hostId, 'maps', m.mapSha, { volumeId: v.id });
  expect('bytes' in got && Buffer.from(got.bytes).equals(Buffer.from(m.map))).toBe(true);
  const imageBack = await hostGetMeta(hostId, 'image', m.imageSha, { volumeId: v.id, commitId: good });
  expect('bytes' in imageBack && hash((imageBack as any).bytes) === m.imageSha).toBe(true);
  expect((await hostGetMeta(`${hostId}_x`, 'maps', m.mapSha, { volumeId: v.id })).status).toBe(403);
  expect((await hostGetMeta(hostId, 'maps', fakeSha('9'), { volumeId: v.id })).status).toBe(404);
  // The gateway may read it too (merges and sub_path images read side commits).
  expect((await hostGetMeta(otherHost, 'maps', m.mapSha, { volumeId: v.id })).status).toBe(200);
});

dbTest('a fast-acked commit holds durable_seq and merges back until its blocks are in S3', async () => {
  const { submitCommit } = await import('./commits');
  const { blocksFlushed, mergeWaitUntil } = await import('./fastack');
  const v = await volume();
  const c2 = newCommitId();
  const blocks = [fakeSha('c'), fakeSha('d')];
  const common = { volumeId: v.id, imageSha: fakeSha('3'), indexSha: fakeSha('4'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox' as const };
  const r = await submitCommit({ ...common, commitId: c2, baseCommitId: v.head, mountId: v.mount, hostId, pendingBlocks: blocks, l2Node: 'l2-1' });
  expect(r.outcome).toBe('fast');
  expect(await vrow(v.id)).toMatchObject({ head_commit_id: c2, seq: 2, durable: 1 });

  // A stale writer's side commit with blocks still in flight: its merge waits.
  const side = newCommitId();
  const q = await submitCommit({ ...common, imageSha: fakeSha('5'), commitId: side, baseCommitId: v.head, hostId, pendingBlocks: [fakeSha('e')], l2Node: 'l2-1' });
  expect(q.outcome).toBe('queued');
  expect(await mergeWaitUntil(v.id)).not.toBeNull();

  // Only the writer's own report clears its rows.
  expect(await blocksFlushed(otherHost, blocks)).toBe(0);
  expect((await vrow(v.id)).durable).toBe(1);
  expect(await blocksFlushed(hostId, blocks)).toBe(2);
  expect((await vrow(v.id)).durable).toBe(2);
  await blocksFlushed(hostId, [fakeSha('e')]);
  expect(await mergeWaitUntil(v.id)).toBeNull();
  await pg`UPDATE volume_merge_jobs SET state = 'failed', superseded_at = now() WHERE volume_id = ${v.id}`;
});

dbTest('a gateway without the L2 waits for a side commit\'s blocks to reach S3, past the cap', async () => {
  const { submitCommit } = await import('./commits');
  const { blocksFlushed, hostReadsL2, mergeWaitUntil, pendingBlockWaits } = await import('./fastack');
  const v = await volume();
  const common = { volumeId: v.id, sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox' as const };
  const c2 = newCommitId();
  await submitCommit({ ...common, commitId: c2, baseCommitId: v.head, imageSha: fakeSha('6'), indexSha: fakeSha('7') });
  // A stale writer's side commit, its block still only on the writer and L2.
  const side = newCommitId();
  const q = await submitCommit({ ...common, commitId: side, baseCommitId: v.head, imageSha: fakeSha('8'), indexSha: fakeSha('9'),
    hostId, pendingBlocks: [fakeSha('1')], l2Node: 'l2-1' });
  expect(q.outcome).toBe('queued');
  const later = Date.now() + 60_000; // well past the wait cap

  // Through the L2, the merge goes ahead once the cap is up.
  expect(await mergeWaitUntil(v.id, later, true)).toBeNull();
  expect((await pendingBlockWaits(v.id, later, undefined, true)).size).toBe(0);
  // Without it the gateway could read the block nowhere: the job keeps waiting.
  expect(await mergeWaitUntil(v.id, later, false)).toBeGreaterThan(later);
  expect((await pendingBlockWaits(v.id, later, undefined, false)).size).toBe(1);

  // The flag a host reads the L2 by is its row's.
  await pg`UPDATE hosts SET regional_cache_enabled = false WHERE id = ${otherHost}`;
  expect(await hostReadsL2(otherHost)).toBe(false);
  await pg`UPDATE hosts SET regional_cache_enabled = true WHERE id = ${otherHost}`;
  expect(await hostReadsL2(otherHost)).toBe(true);

  // Once its blocks are in S3 nothing holds it.
  await blocksFlushed(hostId, [fakeSha('1')]);
  expect(await mergeWaitUntil(v.id, later, false)).toBeNull();
  await pg`UPDATE volume_merge_jobs SET state = 'failed', superseded_at = now() WHERE volume_id = ${v.id}`;
});

dbTest('a fast ack lost with both copies rewinds the head to the last durable commit and marks the writer lost', async () => {
  const { submitCommit } = await import('./commits');
  const { fastAckLost } = await import('./fastack');
  const v = await volume();
  const c2 = newCommitId();
  const common = { volumeId: v.id, sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox' as const, mountId: v.mount, hostId };
  await submitCommit({ ...common, commitId: c2, baseCommitId: v.head, imageSha: fakeSha('6'), indexSha: fakeSha('7') });
  const c3 = newCommitId();
  await submitCommit({ ...common, commitId: c3, baseCommitId: c2, imageSha: fakeSha('8'), indexSha: fakeSha('9'), pendingBlocks: [fakeSha('f')], l2Node: 'l2-1' });
  expect(await vrow(v.id)).toMatchObject({ head_commit_id: c3, seq: 3, durable: 2 });

  const { rewoundTo } = await fastAckLost(v.id, hostId, [fakeSha('f')]);
  expect(rewoundTo).toBe(c2);
  const after = await vrow(v.id);
  expect(after.seq).toBe(4);
  expect(after.durable).toBe(4);
  const [head] = await pg`SELECT kind, base_id, image_sha, index_sha FROM volume_commits WHERE id = ${after.head_commit_id}`;
  expect(head).toMatchObject({ kind: 'restore', base_id: c2, image_sha: fakeSha('6'), index_sha: fakeSha('7') });
  const [mount] = await pg`SELECT state FROM volume_mounts WHERE id = ${v.mount}`;
  expect(mount!.state).toBe('lost');
  const [lost] = await pg`SELECT lost_at FROM volume_pending_rows WHERE commit_id = ${c3}`;
  expect(lost!.lost_at).not.toBeNull();
});

dbTest('the block sweep refuses to run over inline metadata stuck outside S3 for an hour', async () => {
  const { sweepOrg } = await import('./gc');
  const v = await volume();
  await pg`UPDATE volume_commits SET meta_flushed = false, created_at = now() - interval '2 hours' WHERE id = ${v.head}`;
  const r = await sweepOrg(orgId, { dryRun: true });
  expect(r.ran).toBe(false);
  expect(r.reason).toContain('unflushed');
  await pg`UPDATE volume_commits SET meta_flushed = true WHERE id = ${v.head}`;
});

dbTest('a silent writer\'s pending blocks are copied from L2 by another host, once at a time', async () => {
  const { submitCommit } = await import('./commits');
  const { reconcileFastAck, onFlushL2Complete } = await import('./fastack');
  const v = await volume();
  const writer = await makeHost(pg, { state: 'ready' });
  const c2 = newCommitId();
  const blocks = [fakeSha('7'), fakeSha('8')];
  await submitCommit({ volumeId: v.id, commitId: c2, baseCommitId: v.head, imageSha: fakeSha('a'), indexSha: fakeSha('b'), sizeBytes: 1073741824,
    logicalBytes: 0, fileCount: 0, authorKind: 'system', hostId: writer, pendingBlocks: blocks, l2Node: 'l2-1' });
  // The same bytes pending for another volume of the same writer: the copy
  // for this volume must not clear them.
  const v2 = await volume();
  const c9 = newCommitId();
  await submitCommit({ volumeId: v2.id, commitId: c9, baseCommitId: v2.head, imageSha: fakeSha('a'), indexSha: fakeSha('b'), sizeBytes: 1073741824,
    logicalBytes: 0, fileCount: 0, authorKind: 'system', hostId: writer, pendingBlocks: [blocks[0]!], l2Node: 'l2-1' });
  await pg`UPDATE volume_pending_blocks SET created_at = now() - interval '1 minute' WHERE commit_id IN (${c2}, ${c9})`;
  await pg`UPDATE volume_pending_commits SET created_at = now() - interval '1 minute' WHERE commit_id IN (${c2}, ${c9})`;
  await pg`UPDATE hosts SET last_heartbeat = now() - interval '5 minutes', region = 'gv-test' WHERE id = ${writer}`;
  // Only hosts in the writer's L2 ring (regional cache on, same region) copy.
  await pg`UPDATE hosts SET regional_cache_enabled = true, region = 'gv-test' WHERE id IN (${hostId}, ${otherHost})`;
  // This process has seen the fleet's beats for a minute: a stale one is a silent host.
  await pg`UPDATE hosts SET last_heartbeat = now() WHERE id IN (${hostId}, ${otherHost})`;
  (await import('./fastack')).__setHeartbeatWatch(Date.now() - 60_000);
  try {
    await reconcileFastAck();
    await reconcileFastAck(); // one in flight per (volume, writer, L2 node)
    const cmds = await pg`SELECT id, host_id, payload FROM host_commands WHERE op = 'volume.flush_l2' AND payload->>'fromHostId' = ${writer} AND payload->>'volumeId' = ${v.id}`;
    expect(cmds.length).toBe(1);
    expect([hostId, otherHost]).toContain(cmds[0]!.host_id);
    expect(cmds[0]!.payload.l2Node).toBe('l2-1');
    expect([...cmds[0]!.payload.blocks].sort()).toEqual([...blocks].sort());
    await onFlushL2Complete({ id: cmds[0]!.id, hostId: cmds[0]!.host_id, payload: cmds[0]!.payload }, 'done', { flushed: blocks, missing: [] });
    expect((await pg`SELECT count(*)::int AS n FROM volume_pending_rows WHERE commit_id = ${c2}`)[0]!.n).toBe(0);
    expect((await pg`SELECT count(*)::int AS n FROM volume_pending_rows WHERE commit_id = ${c9}`)[0]!.n).toBe(1);
    expect((await vrow(v.id)).durable).toBe(2);
  } finally {
    await pg`UPDATE hosts SET regional_cache_enabled = false WHERE id IN (${hostId}, ${otherHost})`;
    await pg`DELETE FROM host_commands WHERE payload->>'fromHostId' = ${writer}`;
    await pg`DELETE FROM volume_pending_blocks WHERE host_id = ${writer}`;
    await pg`DELETE FROM volume_pending_commits WHERE host_id = ${writer}`;
    await pg`DELETE FROM hosts WHERE id = ${writer}`;
  }
});

dbTest('a lost fast ack rewinds once: a second report of the same loss keeps the commits made since', async () => {
  const { submitCommit } = await import('./commits');
  const { fastAckLost } = await import('./fastack');
  const v = await volume();
  const common = { volumeId: v.id, sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox' as const, mountId: v.mount, hostId };
  const c2 = newCommitId();
  await submitCommit({ ...common, commitId: c2, baseCommitId: v.head, imageSha: fakeSha('6'), indexSha: fakeSha('7'), pendingBlocks: [fakeSha('a'), fakeSha('b')], l2Node: 'l2-1' });
  // The first report names one of the two blocks: every row of the commit goes.
  expect((await fastAckLost(v.id, hostId, [fakeSha('a')])).rewoundTo).toBe(v.head);
  expect((await pg`SELECT count(*)::int AS n FROM volume_pending_rows WHERE commit_id = ${c2} AND lost_at IS NULL`)[0]!.n).toBe(0);
  // A healthy commit on the rewound head, then the other block reported missing.
  const head = (await vrow(v.id)).head_commit_id;
  const c4 = newCommitId();
  await submitCommit({ ...common, mountId: undefined, commitId: c4, baseCommitId: head, imageSha: fakeSha('8'), indexSha: fakeSha('9') });
  expect((await vrow(v.id)).head_commit_id).toBe(c4);
  expect((await fastAckLost(v.id, hostId, [fakeSha('b')])).rewoundTo).toBeNull();
  expect((await vrow(v.id)).head_commit_id).toBe(c4);
});

dbTest('the writer reports its metadata flushed after its mount moved away', async () => {
  const { hostMetaFlushed, hostSubmitCommit } = await import('./hostApi');
  const v = await volume();
  const m = metaFor([fakeSha('c')], 7);
  const c2 = newCommitId();
  const r0 = await hostSubmitCommit(hostId, { volumeId: v.id, mountId: v.mount, baseCommitId: v.head, imageSha: m.imageSha, indexSha: m.indexSha,
    sizeBytes: 1073741824, commitId: c2, meta: m.meta });
  expect(r0.status).toBe(200);
  await pg`UPDATE volume_mounts SET host_id = ${otherHost} WHERE id = ${v.mount}`;
  // Past the authority check it HEADs S3, which is unreachable here: any
  // answer but a 403 (including that S3 error) means the report was let in.
  const r = await hostMetaFlushed(hostId, c2).then((x) => x.status, (e) => String(e?.code ?? e));
  expect(r).not.toBe(403);
  const stranger = await makeHost(pg, { state: 'ready' });
  try {
    await pg`UPDATE hosts SET vol_v = 2, vol_config_fingerprint = ${'e'.repeat(64)} WHERE id = ${stranger}`;
    expect((await hostMetaFlushed(stranger, c2)).status).toBe(403);
  } finally { await pg`DELETE FROM hosts WHERE id = ${stranger}`; }
  await pg`UPDATE volume_commits SET meta_flushed = true WHERE id = ${c2}`;
});

dbTest('a job whose blocks are still in flight ends the batch; the jobs before it merge now, the ones after it with it', async () => {
  const { dispatchMerge } = await import('./commits');
  const { mergeWaitUntil } = await import('./fastack');
  const v = await volume();
  const jobs: string[] = [];
  for (const i of [1, 2, 3]) {
    const side = newCommitId();
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, on_head, kind, base_id, author_kind, image_sha, index_sha, size_bytes, s3_written)
             VALUES (${side}, ${v.id}, ${orgId}, false, 'side', ${v.head}, 'sandbox', ${fakeSha(String(4 + i))}, ${fakeSha('2')}, 1073741824, true)`;
    const [j] = await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, sub_path) VALUES (${'vj_' + side.slice(3)}, ${v.id}, ${side}, '') RETURNING id`;
    jobs.push(j!.id);
    // The second writer's commit was fast-acked: one block is still only on its NVMe and L2.
    if (i === 2) {
      await pg`INSERT INTO volume_pending_blocks (commit_id, sha, org_id, volume_id, host_id, l2_node)
               VALUES (${side}, ${fakeSha('a')}, ${orgId}, ${v.id}, ${hostId}, 'l2-1')`;
    }
  }
  const sent = async () => {
    const rows = await pg`SELECT payload FROM host_commands WHERE op = 'volume.gateway.merge' AND payload->>'volumeId' = ${v.id} AND status = 'pending'`;
    return rows.flatMap((r: any) => r.payload.jobs.map((j: any) => j.jobId));
  };
  // Whichever host the gateway lands on reads the L2.
  const l2 = (on: boolean) => pg`UPDATE hosts SET regional_cache_enabled = ${on} WHERE id IN (${hostId}, ${otherHost})`;
  await l2(true);
  // The job ahead of it does not wait for it: it goes alone, at once.
  expect(await dispatchMerge(v.id)).toBeTruthy();
  expect(await sent()).toEqual([jobs[0]]);

  // Its hand-off done, the FIFO's head is the waiting job: nothing overtakes it.
  await pg`UPDATE volume_merge_jobs SET state = 'done' WHERE id = ${jobs[0]!}`;
  await pg`UPDATE host_commands SET status = 'done' WHERE op = 'volume.gateway.merge' AND payload->>'volumeId' = ${v.id}`;
  expect(await mergeWaitUntil(v.id)).not.toBeNull();
  expect(await dispatchMerge(v.id)).toBeNull();
  expect(await sent()).toEqual([]);

  // Its wait over (or its blocks reported), it and everything behind it go together.
  await pg`UPDATE volume_commits SET created_at = now() - interval '6 seconds' WHERE id = (SELECT side_commit_id FROM volume_merge_jobs WHERE id = ${jobs[1]!})`;
  expect(await mergeWaitUntil(v.id)).toBeNull();
  // A gateway without the L2 could read its block nowhere: past the cap it still waits.
  await l2(false);
  expect(await dispatchMerge(v.id)).toBeNull();
  expect(await sent()).toEqual([]);
  await l2(true);
  expect(await dispatchMerge(v.id)).toBeTruthy();
  expect(await sent()).toEqual([jobs[1], jobs[2]]);
  await pg`UPDATE volume_merge_jobs SET state = 'failed', superseded_at = now() WHERE volume_id = ${v.id} AND state <> 'done'`;
});

dbTest('a pending block of a chunked volume is healed by its recipe, one of a format 1 volume only by the whole block', async () => {
  const { submitCommit } = await import('./commits');
  const { healStalePending } = await import('./fastack');
  const common = { imageSha: fakeSha('3'), indexSha: fakeSha('4'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox' as const };
  const pendingOf = async (id: string) => (await pg`SELECT count(*)::int AS n FROM volume_pending_rows WHERE volume_id = ${id}`)[0]!.n;
  const open = async (format: number, sha: string) => {
    const v = await volume(format);
    const c = newCommitId();
    await submitCommit({ ...common, volumeId: v.id, commitId: c, baseCommitId: v.head, mountId: v.mount, hostId, pendingBlocks: [sha], l2Node: 'l2-1' });
    await pg`UPDATE volume_pending_blocks SET created_at = now() - interval '10 minutes' WHERE volume_id = ${v.id}`;
    await pg`UPDATE volume_pending_commits SET created_at = now() - interval '10 minutes' WHERE volume_id = ${v.id}`;
    return v;
  };
  const f2 = await open(2, fakeSha('6'));
  const f1 = await open(1, fakeSha('7'));
  // Only a recipe exists: the chunked volume's row goes, the format 1 volume's stays.
  await healStalePending(async (key) => (key.includes('/recipes/') ? { size: 1 } : null));
  expect(await pendingOf(f2.id)).toBe(0);
  expect(await pendingOf(f1.id)).toBe(1);
  expect((await vrow(f2.id)).durable).toBe(2);
  // The whole block heals either.
  await healStalePending(async (key) => (key.includes('/blocks/') ? { size: 1 } : null));
  expect(await pendingOf(f1.id)).toBe(0);
});

dbTest('a fast ack loss is claimed and rewound in one transaction: a rewind that dies part way leaves nothing claimed and nothing rewound', async () => {
  const { submitCommit } = await import('./commits');
  const { fastAckLost } = await import('./fastack');
  const v = await volume();
  const common = { volumeId: v.id, sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox' as const, mountId: v.mount, hostId };
  const c2 = newCommitId();
  await submitCommit({ ...common, commitId: c2, baseCommitId: v.head, imageSha: fakeSha('6'), indexSha: fakeSha('7'), pendingBlocks: [fakeSha('c')], l2Node: 'l2-1' });
  const before = await vrow(v.id);
  // The rewind's last step (the writer's mounts to lost) fails, as a process
  // that dies there would leave it: the head must not have moved without the
  // rest, and the loss must still be there for the next report to find.
  const fn = `pt_test_fail_lost_${v.id.toLowerCase()}`;
  await pg.unsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.volume_id = '${v.id}' AND NEW.state = 'lost' THEN RAISE EXCEPTION 'injected: the rewind died here'; END IF; RETURN NEW; END $$`);
  await pg.unsafe(`CREATE TRIGGER ${fn} BEFORE UPDATE ON volume_mounts FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
  try {
    await expect(fastAckLost(v.id, hostId, [fakeSha('c')])).rejects.toThrow();
  } finally {
    await pg.unsafe(`DROP TRIGGER ${fn} ON volume_mounts`);
    await pg.unsafe(`DROP FUNCTION ${fn}()`);
  }
  expect(await vrow(v.id)).toMatchObject({ head_commit_id: before.head_commit_id, seq: before.seq });
  expect((await pg`SELECT count(*)::int AS n FROM volume_pending_rows WHERE commit_id = ${c2} AND lost_at IS NULL`)[0]!.n).toBe(1);
  expect((await pg`SELECT state FROM volume_mounts WHERE id = ${v.mount}`)[0]!.state).toBe('mounted');
  // The next report of the same loss rewinds it, once.
  expect((await fastAckLost(v.id, hostId, [fakeSha('c')])).rewoundTo).toBe(v.head);
  const after = await vrow(v.id);
  expect(after.seq).toBe(before.seq + 1);
  expect((await pg`SELECT state FROM volume_mounts WHERE id = ${v.mount}`)[0]!.state).toBe('lost');
  expect((await pg`SELECT count(*)::int AS n FROM volume_pending_rows WHERE commit_id = ${c2} AND lost_at IS NULL`)[0]!.n).toBe(0);
});

const rec = async (table: 'volumes' | 'volume_commits', id: string) => {
  const { db: d } = await import('../db/client');
  const s = await import('../db/schema');
  const { eq: eqq } = await import('drizzle-orm');
  const t = table === 'volumes' ? s.volumes : s.volumeCommits;
  const [r] = await d.select().from(t as any).where(eqq((t as any).id, id));
  return r as any;
};

dbTest('a stale pending row is healed only for the org whose copy is in S3: the same bytes pending for another org stay', async () => {
  const { submitCommit } = await import('./commits');
  const { healStalePending } = await import('./fastack');
  const orgB = await makeOrg(pg);
  try {
    const sha = fakeSha('d');
    const common = { imageSha: fakeSha('3'), indexSha: fakeSha('4'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox' as const };
    const a = await volume(1);
    const b = await volume(1, { org: orgB });
    for (const v of [a, b]) {
      await submitCommit({ ...common, volumeId: v.id, commitId: newCommitId(), baseCommitId: v.head, mountId: v.mount, hostId, pendingBlocks: [sha], l2Node: 'l2-1' });
      await pg`UPDATE volume_pending_blocks SET created_at = now() - interval '10 minutes' WHERE volume_id = ${v.id}`;
      await pg`UPDATE volume_pending_commits SET created_at = now() - interval '10 minutes' WHERE volume_id = ${v.id}`;
    }
    // Only org A's copy exists.
    await healStalePending(async (key) => (key.includes(`/${orgId}/`) && key.includes('/blocks/') ? { size: 1 } : null));
    expect((await pg`SELECT count(*)::int AS n FROM volume_pending_rows WHERE volume_id = ${a.id}`)[0]!.n).toBe(0);
    expect((await pg`SELECT count(*)::int AS n FROM volume_pending_rows WHERE volume_id = ${b.id} AND lost_at IS NULL`)[0]!.n).toBe(1);
    expect((await vrow(a.id)).durable).toBe(2);
    expect((await vrow(b.id)).durable).toBe(1);
  } finally {
    await pg`DELETE FROM volume_pending_blocks WHERE org_id = ${orgB}`;
    await pg`DELETE FROM volume_pending_commits WHERE org_id = ${orgB}`;
    for (const v of await pg`SELECT id FROM volumes WHERE org_id = ${orgB}`) {
      await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v.id}`;
      await pg`DELETE FROM volume_mounts WHERE volume_id = ${v.id}`;
      await pg`DELETE FROM volume_commits WHERE volume_id = ${v.id}`;
      await pg`DELETE FROM volume_billing_intervals WHERE resource_id = ${v.id}`;
      await pg`DELETE FROM volumes WHERE id = ${v.id}`;
    }
    await cleanupOrg(pg, orgB);
  }
});

dbTest('a writer\'s report that names no commit clears only the rows of orgs whose copy is in S3', async () => {
  const { submitCommit } = await import('./commits');
  const { blocksFlushedUnscoped } = await import('./fastack');
  const { hostBlocksFlushed } = await import('./hostApi');
  const orgB = await makeOrg(pg);
  try {
    const sha = fakeSha('c');
    const common = { imageSha: fakeSha('3'), indexSha: fakeSha('4'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox' as const };
    const a = await volume(1);
    const b = await volume(1, { org: orgB });
    for (const v of [a, b]) {
      await submitCommit({ ...common, volumeId: v.id, commitId: newCommitId(), baseCommitId: v.head, mountId: v.mount, hostId, pendingBlocks: [sha], l2Node: 'l2-1' });
    }
    const pendingOf = async (id: string) => (await pg`SELECT count(*)::int AS n FROM volume_pending_rows WHERE volume_id = ${id} AND lost_at IS NULL`)[0]!.n;
    // Through the host route, with S3 unreachable: nothing is confirmed, nothing goes.
    expect((await hostBlocksFlushed(hostId, { shas: [sha] })).status).toBe(200);
    expect(await pendingOf(a.id)).toBe(1);
    expect(await pendingOf(b.id)).toBe(1);
    // Only org A's copy exists: only org A's row goes.
    expect(await blocksFlushedUnscoped(hostId, [sha], async (key) => (key.includes(`/${orgId}/`) && key.includes('/blocks/') ? { size: 1 } : null))).toBe(1);
    expect(await pendingOf(a.id)).toBe(0);
    expect(await pendingOf(b.id)).toBe(1);
    expect((await vrow(a.id)).durable).toBe(2);
    expect((await vrow(b.id)).durable).toBe(1);
  } finally {
    await pg`DELETE FROM volume_pending_blocks WHERE org_id = ${orgB}`;
    await pg`DELETE FROM volume_pending_commits WHERE org_id = ${orgB}`;
    for (const v of await pg`SELECT id FROM volumes WHERE org_id = ${orgB}`) {
      await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v.id}`;
      await pg`DELETE FROM volume_mounts WHERE volume_id = ${v.id}`;
      await pg`DELETE FROM volume_commits WHERE volume_id = ${v.id}`;
      await pg`DELETE FROM volume_billing_intervals WHERE resource_id = ${v.id}`;
      await pg`DELETE FROM volumes WHERE id = ${v.id}`;
    }
    await cleanupOrg(pg, orgB);
  }
});

dbTest('the heal checks each (org, sha) once, however many volumes hold it', async () => {
  const { submitCommit } = await import('./commits');
  const { healStalePending } = await import('./fastack');
  const sha = fakeSha('4');
  const common = { imageSha: fakeSha('3'), indexSha: fakeSha('4'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox' as const };
  const vs = [await volume(1), await volume(1), await volume(1)];
  for (const v of vs) {
    await submitCommit({ ...common, volumeId: v.id, commitId: newCommitId(), baseCommitId: v.head, mountId: v.mount, hostId, pendingBlocks: [sha], l2Node: 'l2-1' });
    await pg`UPDATE volume_pending_blocks SET created_at = now() - interval '10 minutes' WHERE volume_id = ${v.id}`;
    await pg`UPDATE volume_pending_commits SET created_at = now() - interval '10 minutes' WHERE volume_id = ${v.id}`;
  }
  const asked: string[] = [];
  await healStalePending(async (key) => { if (key.endsWith(sha)) asked.push(key); return key.includes(`/${orgId}/`) ? { size: 1 } : null; });
  expect(asked.length).toBe(1);
  for (const v of vs) expect((await vrow(v.id)).durable).toBe(2);
});

dbTest('a rewind deletes its copied restore only when its own work rolled back, never after an error at COMMIT', async () => {
  const { submitCommit } = await import('./commits');
  const { fastAckLost } = await import('./fastack');
  const s3 = (await import('./s3')).volS3()!;
  const deletes: string[] = [];
  const orig = s3.client.delete;
  s3.client.delete = async (k: string) => { deletes.push(k); };
  const fn = `pt_test_fail_commit_${newVolumeId().toLowerCase()}`;
  try {
    const v = await volume();
    const c2 = newCommitId();
    await submitCommit({ volumeId: v.id, commitId: c2, baseCommitId: v.head, imageSha: fakeSha('6'), indexSha: fakeSha('7'), sizeBytes: 1073741824,
      logicalBytes: 0, fileCount: 0, authorKind: 'sandbox', mountId: v.mount, hostId, pendingBlocks: [fakeSha('8')], l2Node: 'l2-1' });
    // The COMMIT itself fails (as a connection lost mid-COMMIT can look): the
    // restore may have landed, so its files stay.
    await pg.unsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.volume_id = '${v.id}' AND NEW.kind = 'restore' THEN RAISE EXCEPTION 'injected: the COMMIT failed'; END IF; RETURN NEW; END $$`);
    await pg.unsafe(`CREATE CONSTRAINT TRIGGER ${fn} AFTER INSERT ON volume_commits DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
    await expect(fastAckLost(v.id, hostId, [fakeSha('8')])).rejects.toThrow();
    expect(deletes).toEqual([]);
    await pg.unsafe(`DROP TRIGGER ${fn} ON volume_commits`);
    // The work inside the transaction fails: nothing was committed, the copy goes.
    await pg.unsafe(`CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.volume_id = '${v.id}' AND NEW.state = 'lost' THEN RAISE EXCEPTION 'injected: the rewind died here'; END IF; RETURN NEW; END $$`);
    await pg.unsafe(`CREATE TRIGGER ${fn} BEFORE UPDATE ON volume_mounts FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
    await expect(fastAckLost(v.id, hostId, [fakeSha('8')])).rejects.toThrow();
    await pg.unsafe(`DROP TRIGGER ${fn} ON volume_mounts`);
    expect(deletes.some((k) => k.endsWith('/image.json') && k.includes(`/${v.id}/`))).toBe(true);
  } finally {
    s3.client.delete = orig;
    await pg.unsafe(`DROP TRIGGER IF EXISTS ${fn} ON volume_commits`);
    await pg.unsafe(`DROP TRIGGER IF EXISTS ${fn} ON volume_mounts`);
    await pg.unsafe(`DROP FUNCTION IF EXISTS ${fn}()`);
  }
});

dbTest('a fork of an unmerged side commit carries its base\'s pending blocks and its own', async () => {
  const { submitCommit } = await import('./commits');
  const { forkVolume } = await import('./service');
  const v = await volume();
  const common = { volumeId: v.id, sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox' as const, hostId };
  const c2 = newCommitId();
  await submitCommit({ ...common, mountId: v.mount, commitId: c2, baseCommitId: v.head, imageSha: fakeSha('6'), indexSha: fakeSha('7'), pendingBlocks: [fakeSha('a')], l2Node: 'l2-1' });
  const c3 = newCommitId();
  await submitCommit({ ...common, mountId: v.mount, commitId: c3, baseCommitId: c2, imageSha: fakeSha('8'), indexSha: fakeSha('9') });
  // A writer behind the head: its commit on c2 is a side commit, queued.
  const side = newCommitId();
  const q = await submitCommit({ ...common, commitId: side, baseCommitId: c2, imageSha: fakeSha('5'), indexSha: fakeSha('9'), pendingBlocks: [fakeSha('e')], l2Node: 'l2-1' });
  expect(q.outcome).toBe('queued');
  try {
    const fork = await forkVolume(await rec('volumes', v.id), await rec('volume_commits', side), `side-${v.id.slice(-12).toLowerCase()}`, { kind: 'system', id: null } as any, { root: true });
    vols.push(fork.id);
    const rows = await pg`SELECT sha FROM volume_pending_rows WHERE volume_id = ${fork.id} ORDER BY sha`;
    expect(rows.map((r: any) => r.sha)).toEqual([fakeSha('a'), fakeSha('e')]);
    expect((await vrow(fork.id)).durable).toBe(0);
  } finally {
    await pg`UPDATE volume_merge_jobs SET state = 'failed', superseded_at = now() WHERE volume_id = ${v.id} AND state <> 'done'`;
  }
});

dbTest('a fork of a side commit built on another side commit carries the whole chain\'s pending blocks, merged or not', async () => {
  const { forkVolume } = await import('./service');
  const v = await volume(1, { mountPath: null });
  const pend = (commit: string, sha: string) => pg`INSERT INTO volume_pending_blocks (commit_id, sha, org_id, volume_id, host_id, l2_node)
    VALUES (${commit}, ${sha}, ${orgId}, ${v.id}, ${hostId}, 'l2-1')`;
  const headCommit = async (seq: number, img: string) => {
    const id = newCommitId();
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
             VALUES (${id}, ${v.id}, ${orgId}, ${seq}, true, 'fast', 'sandbox', ${fakeSha(img)}, ${fakeSha('2')}, 1073741824, true)`;
    await pg`UPDATE volumes SET head_commit_id = ${id}, commit_seq = ${seq} WHERE id = ${v.id}`;
    return id;
  };
  const sideCommit = async (base: string, img: string) => {
    const id = newCommitId();
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, on_head, kind, base_id, author_kind, image_sha, index_sha, size_bytes, s3_written)
             VALUES (${id}, ${v.id}, ${orgId}, false, 'side', ${base}, 'sandbox', ${fakeSha(img)}, ${fakeSha('2')}, 1073741824, true)`;
    return id;
  };
  const ck = await headCommit(2, '6');
  await pend(ck, fakeSha('a'));
  const s1 = await sideCommit(ck, '7');
  await pend(s1, fakeSha('b'));
  const s2 = await sideCommit(s1, '8');
  await pend(s2, fakeSha('e'));
  const forkAt = async (name: string) => {
    const f = await forkVolume(await rec('volumes', v.id), await rec('volume_commits', s2), `${name}-${v.id.slice(-12).toLowerCase()}`, { kind: 'system', id: null } as any, { root: true });
    vols.push(f.id);
    return (await pg`SELECT sha FROM volume_pending_rows WHERE volume_id = ${f.id} ORDER BY sha`).map((r: any) => r.sha);
  };
  // Neither merged: Ck's, S1's and S2's blocks.
  expect(await forkAt('chain')).toEqual([fakeSha('a'), fakeSha('b'), fakeSha('e')]);
  // A walk cut off by its cap (S2, S1, then the cap) never reaches Ck: every
  // pending row of the source is copied, Ck's included.
  const { __setForkChainMax } = await import('./fastack');
  __setForkChainMax(1);
  try {
    expect(await forkAt('capped')).toEqual([fakeSha('a'), fakeSha('b'), fakeSha('e')]);
  } finally { __setForkChainMax(null); }
  // S1 merged as head seq 3 (which brought a block of its own), S2 not: that merge's blocks too.
  const m = await headCommit(3, '9');
  await pend(m, fakeSha('d'));
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, sub_path, state, result_commit_id) VALUES (${'vj_' + s1.slice(3)}, ${v.id}, ${s1}, '', 'done', ${m})`;
  expect(await forkAt('merged')).toEqual([fakeSha('a'), fakeSha('b'), fakeSha('d'), fakeSha('e')]);
});

dbTest('a rewind ends a sole-writer mount on another host too: it could only be refused on the moved head', async () => {
  const { submitCommit } = await import('./commits');
  const { fastAckLost } = await import('./fastack');
  const v = await volume(1, { mountPath: null });
  const c2 = newCommitId();
  // A shared writer's fast-acked commit, then a root mount on another host based before it.
  await submitCommit({ volumeId: v.id, commitId: c2, baseCommitId: v.head, imageSha: fakeSha('6'), indexSha: fakeSha('7'), sizeBytes: 1073741824,
    logicalBytes: 0, fileCount: 0, authorKind: 'system', hostId, pendingBlocks: [fakeSha('f')], l2Node: 'l2-1' });
  const m = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state, created_at)
           VALUES (${m}, ${v.id}, ${orgId}, ${'sbx_' + m.slice(3)}, ${otherHost}, '/', 1, ${v.head}, ${v.head}, 'mounted', now() - interval '1 hour')`;
  await pg`UPDATE volume_commits SET created_at = now() - interval '2 hours' WHERE id = ${v.head}`;
  expect((await fastAckLost(v.id, hostId, [fakeSha('f')])).rewoundTo).toBe(v.head);
  expect((await pg`SELECT state FROM volume_mounts WHERE id = ${m}`)[0]!.state).toBe('lost');
});

dbTest('a fast ack lost under a running root disk rewinds: the writer\'s mount goes lost in the same transaction, not a refusal on every tick', async () => {
  const { submitCommit } = await import('./commits');
  const { fastAckLost } = await import('./fastack');
  const v = await volume(1, { mountPath: '/' });
  const common = { volumeId: v.id, sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox' as const, mountId: v.mount, hostId, generation: 1 };
  const c2 = newCommitId();
  await submitCommit({ ...common, commitId: c2, baseCommitId: v.head, imageSha: fakeSha('6'), indexSha: fakeSha('7'), pendingBlocks: [fakeSha('e')], l2Node: 'l2-1' });
  expect((await fastAckLost(v.id, hostId, [fakeSha('e')])).rewoundTo).toBe(v.head);
  const after = await vrow(v.id);
  expect(after.seq).toBe(3);
  expect((await pg`SELECT kind FROM volume_commits WHERE id = ${after.head_commit_id}`)[0]!.kind).toBe('restore');
  expect((await pg`SELECT state FROM volume_mounts WHERE id = ${v.mount}`)[0]!.state).toBe('lost');
  expect((await pg`SELECT count(*)::int AS n FROM volume_pending_rows WHERE commit_id = ${c2} AND lost_at IS NULL`)[0]!.n).toBe(0);
  // A user's restore under a live root disk is still refused.
  const { restoreVolume } = await import('./service');
  const m2 = newMountId();
  await pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE id = ${v.mount}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${m2}, ${v.id}, ${orgId}, ${'sbx_' + m2.slice(3)}, ${hostId}, '/', 2, ${after.head_commit_id}, ${after.head_commit_id}, 'mounted')`;
  await expect(restoreVolume(await rec('volumes', v.id), await rec('volume_commits', v.head), { kind: 'system', id: null } as any)).rejects.toThrow(/root disk/);
});

dbTest('a fork of a head with blocks still pending is not durable until they are in S3, and a writer\'s report clears every copy', async () => {
  const { submitCommit } = await import('./commits');
  const { blocksFlushed } = await import('./fastack');
  const { forkVolume } = await import('./service');
  const v = await volume();
  const c2 = newCommitId();
  const blocks = [fakeSha('a'), fakeSha('b')];
  await submitCommit({ volumeId: v.id, commitId: c2, baseCommitId: v.head, imageSha: fakeSha('6'), indexSha: fakeSha('7'), sizeBytes: 1073741824,
    logicalBytes: 0, fileCount: 0, authorKind: 'sandbox', mountId: v.mount, hostId, pendingBlocks: blocks, l2Node: 'l2-1' });
  const author = { kind: 'system', id: null } as any;
  const fork = await forkVolume(await rec('volumes', v.id), await rec('volume_commits', c2), `fork-${v.id.slice(-12).toLowerCase()}`, author, { root: true });
  vols.push(fork.id);
  // A format 2 fork of a format 1 source: the writer's report for the source still clears its copies below.
  expect(Number(fork.volFormat)).toBe(2);
  const f = await vrow(fork.id);
  expect(f).toMatchObject({ seq: 1, durable: 0 });
  const rows = await pg`SELECT sha, host_id, l2_node FROM volume_pending_rows WHERE volume_id = ${fork.id} ORDER BY sha`;
  expect(rows.map((r: any) => r.sha)).toEqual([...blocks].sort());
  expect(rows.every((r: any) => r.host_id === hostId && r.l2_node === 'l2-1')).toBe(true);
  // A fork of the fork carries them too.
  const fork2 = await forkVolume(await rec('volumes', fork.id), await rec('volume_commits', f.head_commit_id), `fork2-${v.id.slice(-12).toLowerCase()}`, author, { root: true });
  vols.push(fork2.id);
  expect((await vrow(fork2.id)).durable).toBe(0);
  // Another host's report clears none of them; the writer's for the source commit clears every copy.
  expect(await blocksFlushed(otherHost, blocks, c2)).toBe(0);
  expect(await blocksFlushed(hostId, blocks, c2)).toBe(6);
  expect((await vrow(v.id)).durable).toBe(2);
  expect((await vrow(fork.id)).durable).toBe(1);
  expect((await vrow(fork2.id)).durable).toBe(1);
});

dbTest('a stale heartbeat is a silent writer only once this process has seen the fleet\'s beats for 30 s', async () => {
  const { submitCommit } = await import('./commits');
  const { reconcileFastAck, __setHeartbeatWatch } = await import('./fastack');
  const v = await volume();
  const writer = await makeHost(pg, { state: 'ready' });
  await submitCommit({ volumeId: v.id, commitId: newCommitId(), baseCommitId: v.head, imageSha: fakeSha('a'), indexSha: fakeSha('b'), sizeBytes: 1073741824,
    logicalBytes: 0, fileCount: 0, authorKind: 'system', hostId: writer, pendingBlocks: [fakeSha('9')], l2Node: 'l2-1' });
  await pg`UPDATE volume_pending_blocks SET created_at = now() - interval '1 minute' WHERE volume_id = ${v.id}`;
  await pg`UPDATE volume_pending_commits SET created_at = now() - interval '1 minute' WHERE volume_id = ${v.id}`;
  await pg`UPDATE hosts SET last_heartbeat = now() - interval '5 minutes', region = 'gv-hb' WHERE id = ${writer}`;
  await pg`UPDATE hosts SET regional_cache_enabled = true, region = 'gv-hb', last_heartbeat = now() WHERE id IN (${hostId}, ${otherHost})`;
  const sent = async () => (await pg`SELECT count(*)::int AS n FROM host_commands WHERE op = 'volume.flush_l2' AND payload->>'volumeId' = ${v.id}`)[0]!.n;
  try {
    // A control plane just up (or back from an outage): every last beat is old news.
    __setHeartbeatWatch(null);
    const t = Date.now();
    for (const dt of [0, 10_000, 20_000]) {
      await reconcileFastAck({ now: t + dt });
      expect(await sent()).toBe(0);
    }
    // A gap of minutes (a stall, a spell not leading) starts the count again.
    await reconcileFastAck({ now: t + 6 * 60_000 });
    expect(await sent()).toBe(0);
    // A slow tick (40 s after the last, longer than a writer is given) does
    // not: the count from the restart has run 40 s, and the writer is copied.
    await reconcileFastAck({ now: t + 6 * 60_000 + 40_000 });
    expect(await sent()).toBe(1);
  } finally {
    __setHeartbeatWatch(null);
    await pg`UPDATE hosts SET regional_cache_enabled = false WHERE id IN (${hostId}, ${otherHost})`;
    await pg`DELETE FROM host_commands WHERE payload->>'fromHostId' = ${writer}`;
    await pg`DELETE FROM volume_pending_blocks WHERE host_id = ${writer}`;
    await pg`DELETE FROM volume_pending_commits WHERE host_id = ${writer}`;
    await pg`DELETE FROM hosts WHERE id = ${writer}`;
  }
});

dbTest('the format flip waits for a mount being created under the volume lock, and sees it', async () => {
  const { flipVolumeFormat } = await import('./convert');
  const v = await volume(1, { mountPath: null });
  const other = intPg();
  try {
    const m = newMountId();
    let flip: Promise<string> | null = null;
    await other.begin(async (tx: any) => {
      await tx`SELECT pg_advisory_xact_lock_shared(hashtext(${`rootvol:${v.id}`}))`;
      await tx`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
               VALUES (${m}, ${v.id}, ${orgId}, ${'sbx_' + m.slice(3)}, ${hostId}, '/data', 1, ${v.head}, ${v.head}, 'pending')`;
      flip = flipVolumeFormat(v.id, v.head);
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(await flip!).toBe('volume_mounted');
    expect(Number((await pg`SELECT vol_format FROM volumes WHERE id = ${v.id}`)[0]!.vol_format)).toBe(1);
  } finally { await other.end(); }
});

dbTest('a conversion running on a host may use the chunk catalog while the volume is still format 1; no other host may', async () => {
  const { hostClaimChunks } = await import('./hostApi');
  const v = await volume(1, { mountPath: null });
  const conv = await makeHost(pg, { state: 'ready' });
  const body = (i: number) => ({ volumeId: v.id, upload: `convert-test-${v.id}-${i}`, chunks: [{ sha: hash(new TextEncoder().encode(`${v.id}-${i}`)), raw: 4096 }], gone: [] });
  const cmd = `hc_${v.id}`;
  try {
    expect((await hostClaimChunks(conv, body(1))).status).toBe(403);
    expect((await hostClaimChunks(otherHost, body(1))).status).toBe(409); // the gateway: format 1
    await pg`INSERT INTO host_commands (id, host_id, op, payload, status) VALUES (${cmd}, ${conv}, 'volume.gateway.convert',
             ${pg.json({ volumeId: v.id, orgId })}, 'in_progress')`;
    expect((await hostClaimChunks(conv, body(2))).status).toBe(200);
    expect((await hostClaimChunks(conv, body(3))).status).toBe(200); // the remembered org's path
    expect((await hostClaimChunks(otherHost, body(4))).status).toBe(409);
    await pg`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${cmd}`;
    expect((await hostClaimChunks(conv, body(5))).status).toBe(403);
  } finally {
    await pg`DELETE FROM volume_chunk_refs WHERE org_id = ${orgId}`;
    await pg`DELETE FROM host_commands WHERE host_id = ${conv}`;
    await pg`DELETE FROM hosts WHERE id = ${conv}`;
  }
});
