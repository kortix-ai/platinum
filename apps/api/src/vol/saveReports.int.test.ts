// A FAST-ACKED SAVE COSTS ONE PENDING ROW, AND ITS REPORTS ONE REQUEST.
//
// A fast-acked commit's blocks are recorded as one volume_pending_commits row
// (the block shas in an array), not one volume_pending_blocks row each: a
// flush report takes its shas out of the array, and the row goes with the
// last of them. durable_seq, the merge gate and the sweep's live set read
// both tables (volume_pending_rows), so rows of the legacy table written
// before the switch keep holding them until they flush.
//
// A host at vol_v 17 sends its flushed, meta-flushed and stored reports in
// one POST /vol/reports, each item answered as its own route answers it.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';

process.env.PT_S3_BUCKET ??= 'savereports-test';
process.env.PT_S3_ENDPOINT ??= 'http://127.0.0.1:9';
process.env.PT_S3_ACCESS_KEY ??= 'test';
process.env.PT_S3_SECRET_KEY ??= 'test';

const pg = intPg();
let orgId = '';
let hostId = '';
let otherHost = '';
const vols: string[] = [];
const FP = 'e'.repeat(64);
const sha = (s = '') => createHash('sha256').update(`${s}/${randomBytes(8).toString('hex')}`).digest('hex');
const shas = (n: number) => Array.from({ length: n }, (_, i) => sha(String(i)));

beforeAll(async () => {
  if (!DB_READY) return;
  const { __setVolCopyImpl } = await import('./s3');
  __setVolCopyImpl(async () => {});
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  otherHost = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 17, vol_config_fingerprint = ${FP} WHERE id IN (${hostId}, ${otherHost})`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  const { __setVolCopyImpl } = await import('./s3');
  __setVolCopyImpl(null);
  await pg`DELETE FROM volume_chunk_refs WHERE org_id = ${orgId}`;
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

/** A volume at its init commit with one read/write mount on hostId. */
async function volume(format = 1): Promise<{ id: string; head: string; mount: string }> {
  const id = newVolumeId();
  const head = newCommitId();
  const mount = newMountId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, durable_seq)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${otherHost}, ${format}, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${sha('i')}, ${sha('x')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mount}, ${id}, ${orgId}, ${'sbx_' + mount.slice(3)}, ${hostId}, '/data', 1, ${head}, ${head}, 'mounted')`;
  return { id, head, mount };
}

const vrow = async (id: string) => (await pg`SELECT head_commit_id, commit_seq::int AS seq, durable_seq::int AS durable FROM volumes WHERE id = ${id}`)[0]!;
const rowsOf = async (commit: string) => (await pg`SELECT host_id, l2_node, shas, nodes FROM volume_pending_commits WHERE commit_id = ${commit}`) as any[];

/** A fast-acked commit of `pending` on v, from hostId, through the host route. */
async function fastAck(v: { id: string; mount: string }, base: string, pending: string[], nodes?: string[]): Promise<string> {
  const { hostSubmitCommit } = await import('./hostApi');
  const commitId = newCommitId();
  const r = await hostSubmitCommit(hostId, {
    volumeId: v.id, mountId: v.mount, commitId, baseCommitId: base, imageSha: sha('img'), indexSha: sha('idx'), sizeBytes: 1073741824,
    pendingBlocks: pending, l2Node: 'l2-a', ...(nodes ? { pendingNodes: nodes } : {}),
  });
  expect(r.status).toBe(200);
  return commitId;
}

dbTest('a fast-acked commit is one pending row however many blocks it names, and goes with its last block', async () => {
  const { blocksFlushed } = await import('./fastack');
  const v = await volume();
  const blocks = shas(200);
  const c2 = await fastAck(v, v.head, blocks);
  expect((await pg`SELECT count(*)::int AS n FROM volume_pending_blocks WHERE commit_id = ${c2}`)[0]!.n).toBe(0);
  const [row] = await rowsOf(c2);
  expect(row.shas.length).toBe(200);
  expect(row.nodes).toBeNull(); // every block on l2Node
  expect((await pg`SELECT count(*)::int AS n FROM volume_pending_rows WHERE commit_id = ${c2}`)[0]!.n).toBe(200);
  expect(await vrow(v.id)).toMatchObject({ seq: 2, durable: 1 });

  // A report of some of them: the array shrinks, the commit is not durable.
  expect(await blocksFlushed(hostId, blocks.slice(0, 120), c2)).toBe(120);
  expect((await rowsOf(c2))[0]!.shas).toEqual(blocks.slice(120));
  expect((await vrow(v.id)).durable).toBe(1);
  // Another host's word clears nothing.
  expect(await blocksFlushed(otherHost, blocks.slice(120), c2)).toBe(0);
  expect((await vrow(v.id)).durable).toBe(1);
  // The rest (named again, in any order, with some already gone): the row goes.
  expect(await blocksFlushed(hostId, [...blocks.slice(100)].reverse(), c2)).toBe(80);
  expect(await rowsOf(c2)).toEqual([]);
  expect((await vrow(v.id)).durable).toBe(2);
});

dbTest('a commit spread over L2 nodes keeps each block at its node through a partial report', async () => {
  const { blocksFlushed } = await import('./fastack');
  const v = await volume();
  const blocks = shas(6);
  const nodes = ['l2-a', 'l2-b', 'l2-a', 'l2-c', 'l2-b', 'l2-a'];
  // A block named twice keeps the node it was first named with.
  const c2 = await fastAck(v, v.head, [...blocks, blocks[1]!], [...nodes, 'l2-z']);
  const at = async () => Object.fromEntries((await pg`SELECT sha, l2_node FROM volume_pending_rows WHERE commit_id = ${c2}`).map((r: any) => [r.sha, r.l2_node]));
  expect(await at()).toEqual(Object.fromEntries(blocks.map((b, i) => [b, nodes[i]])));
  await blocksFlushed(hostId, [blocks[0]!, blocks[3]!], c2);
  expect(await at()).toEqual(Object.fromEntries(blocks.map((b, i) => [b, nodes[i]]).filter((_, i) => i !== 0 && i !== 3)));
});

dbTest('legacy per-block rows keep holding durable_seq and the merge gate, and a report clears them with the new ones', async () => {
  const { blocksFlushed, mergeWaitUntil, pendingBlockShas } = await import('./fastack');
  const v = await volume();
  // c2 recorded by a control plane before the switch: one legacy row per block.
  const c2 = await fastAck(v, v.head, []);
  const old = shas(3);
  await pg`UPDATE volumes SET durable_seq = 1 WHERE id = ${v.id}`;
  for (const s of old) {
    await pg`INSERT INTO volume_pending_blocks (commit_id, sha, org_id, volume_id, host_id, l2_node) VALUES (${c2}, ${s}, ${orgId}, ${v.id}, ${hostId}, 'l2-a')`;
  }
  // c3 by this one: a per-commit row.
  const c3 = await fastAck(v, c2, shas(2));
  expect(await vrow(v.id)).toMatchObject({ seq: 3, durable: 1 });
  expect((await pendingBlockShas(orgId)).size).toBeGreaterThanOrEqual(5);
  // c3's blocks flushed: still held by c2's legacy rows.
  const c3Blocks = (await rowsOf(c3))[0]!.shas as string[];
  await blocksFlushed(hostId, c3Blocks, c3);
  expect((await vrow(v.id)).durable).toBe(1);
  await blocksFlushed(hostId, old, c2);
  expect((await pg`SELECT count(*)::int AS n FROM volume_pending_blocks WHERE commit_id = ${c2}`)[0]!.n).toBe(0);
  expect((await vrow(v.id)).durable).toBe(3);
  expect(await mergeWaitUntil(v.id)).toBeNull();
});

dbTest('reports racing on one commit lose no block and resurrect none', async () => {
  const { blocksFlushed } = await import('./fastack');
  for (let round = 0; round < 10; round++) {
    const v = await volume();
    const blocks = shas(40);
    const c2 = await fastAck(v, v.head, blocks);
    // Four reports of overlapping slices at once.
    await Promise.all([blocks.slice(0, 15), blocks.slice(10, 25), blocks.slice(20, 35), blocks.slice(30)].map((p) => blocksFlushed(hostId, p, c2)));
    expect(await rowsOf(c2)).toEqual([]);
    expect((await vrow(v.id)).durable).toBe(2);
  }
  // Disjoint halves at once, where a lost update would bring the other half back.
  for (let round = 0; round < 10; round++) {
    const v = await volume();
    const blocks = shas(30);
    const c2 = await fastAck(v, v.head, blocks);
    await Promise.all([blocksFlushed(hostId, blocks.slice(0, 10), c2), blocksFlushed(hostId, blocks.slice(10, 20), c2)]);
    expect([...((await rowsOf(c2))[0]?.shas ?? [])].sort()).toEqual(blocks.slice(20).sort());
  }
});

dbTest('a fast ack lost marks the per-commit row lost, and a loss reported again rewinds nothing more', async () => {
  const { fastAckLost } = await import('./fastack');
  const v = await volume();
  const blocks = shas(4);
  const c2 = await fastAck(v, v.head, blocks);
  expect((await fastAckLost(v.id, hostId, [blocks[2]!])).rewoundTo).toBe(v.head);
  const [row] = await pg`SELECT lost_at, cardinality(shas)::int AS n FROM volume_pending_commits WHERE commit_id = ${c2}`;
  expect(row!.lost_at).not.toBeNull();
  expect(row!.n).toBe(4);
  expect((await fastAckLost(v.id, hostId, [blocks[0]!])).rewoundTo).toBeNull();
});

dbTest('one batched report is answered item by item, as each route would answer it', async () => {
  const { hostReports } = await import('./hostApi');
  const v = await volume();
  const a = shas(3), b = shas(2);
  const c2 = await fastAck(v, v.head, a);
  const c3 = await fastAck(v, c2, b);
  const f1 = await volume(1); // format 1: the chunk catalog refuses it
  const f2 = await volume(2);
  const ref = (s: string) => ({ sha: s, pack: sha('p'), off: 0, stored: 100, frameRaw: 100, at: 0, raw: 100 });
  const r = await hostReports(hostId, {
    flushed: [{ commitId: c2, shas: a }, { commitId: c3, shas: [b[0]] }, { commitId: c3, shas: ['not-a-sha'] }],
    metaFlushed: [{ commitId: newCommitId(), volumeId: v.id }],
    stored: [{ volumeId: f1.id, upload: newCommitId(), refs: [ref(sha('c'))] }, { volumeId: f2.id, upload: newCommitId(), refs: [ref(sha('d'))] }],
  });
  expect(r.status).toBe(200);
  const body = r.body as any;
  expect(body.flushed.map((x: any) => x.status)).toEqual([200, 200, 400]);
  expect(body.flushed[0].deleted).toBe(3);
  expect(body.metaFlushed[0].status).toBe(404); // a commit the CP never recorded
  expect(body.stored.map((x: any) => x.status)).toEqual([409, 200]);
  expect(await rowsOf(c2)).toEqual([]);
  expect((await rowsOf(c3))[0]!.shas).toEqual([b[1]]);
  expect((await vrow(v.id)).durable).toBe(2);

  // A body past the bounds is refused whole, before anything is recorded.
  const tooMany = await hostReports(hostId, { flushed: [{ commitId: c3, shas: Array.from({ length: 20_001 }, () => b[1]) }] });
  expect(tooMany.status).toBe(400);
  expect((await rowsOf(c3))[0]!.shas).toEqual([b[1]]);
});

dbTest('a commit answer tells the host the control plane takes batched reports', async () => {
  const { hostSubmitCommit } = await import('./hostApi');
  const v = await volume();
  const r = await hostSubmitCommit(hostId, { volumeId: v.id, mountId: v.mount, commitId: newCommitId(), baseCommitId: v.head,
    imageSha: sha('img'), indexSha: sha('idx'), sizeBytes: 1073741824 });
  expect((r.body as any).ackPolicy.reports).toBe(true);
});

dbTest('row writes per fast-acked commit: one insert and one delete, whatever its block count', async () => {
  const { blocksFlushed } = await import('./fastack');
  // Every row written to either pending table, counted by a trigger.
  await pg`CREATE SEQUENCE IF NOT EXISTS rt_pending_writes`;
  // Only this file's org: other suites write these tables at the same time.
  await pg.unsafe(`CREATE OR REPLACE FUNCTION rt_pending_count() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF (CASE WHEN TG_OP = 'DELETE' THEN OLD.org_id ELSE NEW.org_id END) = '${orgId}' THEN PERFORM nextval('rt_pending_writes'); END IF;
    RETURN NULL; END $$`);
  for (const t of ['volume_pending_blocks', 'volume_pending_commits']) {
    await pg.unsafe(`CREATE TRIGGER rt_pending_count AFTER INSERT OR UPDATE OR DELETE ON ${t} FOR EACH ROW EXECUTE FUNCTION rt_pending_count()`);
  }
  const count = async () => Number((await pg`SELECT nextval('rt_pending_writes')::int AS n`)[0]!.n);
  try {
    const commits = 10, perCommit = 200;
    const before = await count();
    for (let i = 0; i < commits; i++) {
      const v = await volume();
      const blocks = shas(perCommit);
      const c = await fastAck(v, v.head, blocks);
      // As the writer reports them: in three parts.
      await blocksFlushed(hostId, blocks.slice(0, 50), c);
      await blocksFlushed(hostId, blocks.slice(50, 120), c);
      await blocksFlushed(hostId, blocks.slice(120), c);
    }
    const writes = await count() - before - 1;
    console.log(`[saveReports] pending-block row writes for ${commits} commits of ${perCommit} blocks, reported in 3 parts: ${writes} (one row per block: ${commits * perCommit * 2})`);
    // An insert, two partial updates and a delete per commit.
    expect(writes).toBe(commits * 4);
  } finally {
    for (const t of ['volume_pending_blocks', 'volume_pending_commits']) await pg.unsafe(`DROP TRIGGER rt_pending_count ON ${t}`);
  }
});

dbTest('the reports of saves on one host: one request and fewer statements than one route each', async () => {
  const { hostReports, hostBlocksFlushed, hostMetaFlushed, hostChunksStored } = await import('./hostApi');
  const { roundTrips } = await import('../test/roundTrips');
  const v = await volume(2);
  const ref = (s: string) => ({ sha: s, pack: sha('p'), off: 0, stored: 100, frameRaw: 100, at: 0, raw: 100 });
  // Four saves' worth of reports, as a host has them queued: each save's
  // flushed blocks, its metadata flushed, and two packs stored.
  const saves = async () => {
    const out = [];
    let base = v.head;
    for (let i = 0; i < 4; i++) {
      const blocks = shas(8);
      const c = await fastAck(v, base, blocks);
      base = c;
      out.push({ c, blocks, packs: [[ref(sha('a')), ref(sha('b'))], [ref(sha('c'))]] });
    }
    return out;
  };
  const one = await saves();
  const old = await roundTrips(async () => {
    for (const s of one) {
      await hostBlocksFlushed(hostId, { commitId: s.c, shas: s.blocks });
      await hostMetaFlushed(hostId, s.c);
      for (const p of s.packs) await hostChunksStored(hostId, { volumeId: v.id, upload: s.c, refs: p });
    }
  });
  const two = await saves();
  const batched = await roundTrips(() => hostReports(hostId, {
    flushed: two.map((s) => ({ commitId: s.c, shas: s.blocks })),
    metaFlushed: two.map((s) => ({ commitId: s.c, volumeId: v.id })),
    stored: two.flatMap((s) => s.packs.map((p) => ({ volumeId: v.id, upload: s.c, refs: p }))),
  }));
  console.log(`[saveReports] 4 saves' reports: one route each ${one.length * 4} requests, ${old.stmts.length} statements, ${old.rt} sequential round trips; ` +
    `batched 1 request, ${batched.stmts.length} statements, ${batched.rt} sequential round trips`);
  expect((batched.result.body as any).flushed.every((x: any) => x.status === 200)).toBe(true);
  expect(await rowsOf(two[3]!.c)).toEqual([]);
  expect(batched.stmts.length).toBeLessThanOrEqual(old.stmts.length);
  expect(batched.rt).toBeLessThan(old.rt);
});
