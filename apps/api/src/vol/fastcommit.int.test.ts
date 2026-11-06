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
async function volume(format = 1): Promise<{ id: string; head: string; mount: string }> {
  const id = newVolumeId();
  const head = newCommitId();
  const mount = newMountId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, durable_seq)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${otherHost}, ${format}, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${fakeSha('1')}, ${fakeSha('2')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mount}, ${id}, ${orgId}, ${'sbx_' + mount.slice(3)}, ${hostId}, '/data', 1, ${head}, ${head}, 'mounted')`;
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
  const [lost] = await pg`SELECT lost_at FROM volume_pending_blocks WHERE commit_id = ${c3}`;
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
  await pg`UPDATE hosts SET last_heartbeat = now() - interval '5 minutes', region = 'gv-test' WHERE id = ${writer}`;
  // Only hosts in the writer's L2 ring (regional cache on, same region) copy.
  await pg`UPDATE hosts SET regional_cache_enabled = true, region = 'gv-test' WHERE id IN (${hostId}, ${otherHost})`;
  try {
    await reconcileFastAck();
    await reconcileFastAck(); // one in flight per (volume, writer, L2 node)
    const cmds = await pg`SELECT id, host_id, payload FROM host_commands WHERE op = 'volume.flush_l2' AND payload->>'fromHostId' = ${writer} AND payload->>'volumeId' = ${v.id}`;
    expect(cmds.length).toBe(1);
    expect([hostId, otherHost]).toContain(cmds[0]!.host_id);
    expect(cmds[0]!.payload.l2Node).toBe('l2-1');
    expect([...cmds[0]!.payload.blocks].sort()).toEqual([...blocks].sort());
    await onFlushL2Complete({ id: cmds[0]!.id, hostId: cmds[0]!.host_id, payload: cmds[0]!.payload }, 'done', { flushed: blocks, missing: [] });
    expect((await pg`SELECT count(*)::int AS n FROM volume_pending_blocks WHERE commit_id = ${c2}`)[0]!.n).toBe(0);
    expect((await pg`SELECT count(*)::int AS n FROM volume_pending_blocks WHERE commit_id = ${c9}`)[0]!.n).toBe(1);
    expect((await vrow(v.id)).durable).toBe(2);
  } finally {
    await pg`UPDATE hosts SET regional_cache_enabled = false WHERE id IN (${hostId}, ${otherHost})`;
    await pg`DELETE FROM host_commands WHERE payload->>'fromHostId' = ${writer}`;
    await pg`DELETE FROM volume_pending_blocks WHERE host_id = ${writer}`;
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
  expect((await pg`SELECT count(*)::int AS n FROM volume_pending_blocks WHERE commit_id = ${c2} AND lost_at IS NULL`)[0]!.n).toBe(0);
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
  expect(await dispatchMerge(v.id)).toBeTruthy();
  expect(await sent()).toEqual([jobs[1], jobs[2]]);
  await pg`UPDATE volume_merge_jobs SET state = 'failed', superseded_at = now() WHERE volume_id = ${v.id} AND state <> 'done'`;
});

dbTest('a pending block of a chunked volume is healed by its recipe, one of a format 1 volume only by the whole block', async () => {
  const { submitCommit } = await import('./commits');
  const { healStalePending } = await import('./fastack');
  const common = { imageSha: fakeSha('3'), indexSha: fakeSha('4'), sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox' as const };
  const pendingOf = async (id: string) => (await pg`SELECT count(*)::int AS n FROM volume_pending_blocks WHERE volume_id = ${id}`)[0]!.n;
  const open = async (format: number, sha: string) => {
    const v = await volume(format);
    const c = newCommitId();
    await submitCommit({ ...common, volumeId: v.id, commitId: c, baseCommitId: v.head, mountId: v.mount, hostId, pendingBlocks: [sha], l2Node: 'l2-1' });
    await pg`UPDATE volume_pending_blocks SET created_at = now() - interval '10 minutes' WHERE volume_id = ${v.id}`;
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
  expect((await pg`SELECT count(*)::int AS n FROM volume_pending_blocks WHERE commit_id = ${c2} AND lost_at IS NULL`)[0]!.n).toBe(1);
  expect((await pg`SELECT state FROM volume_mounts WHERE id = ${v.mount}`)[0]!.state).toBe('mounted');
  // The next report of the same loss rewinds it, once.
  expect((await fastAckLost(v.id, hostId, [fakeSha('c')])).rewoundTo).toBe(v.head);
  const after = await vrow(v.id);
  expect(after.seq).toBe(before.seq + 1);
  expect((await pg`SELECT state FROM volume_mounts WHERE id = ${v.mount}`)[0]!.state).toBe('lost');
  expect((await pg`SELECT count(*)::int AS n FROM volume_pending_blocks WHERE commit_id = ${c2} AND lost_at IS NULL`)[0]!.n).toBe(0);
});
