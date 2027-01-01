// Inline commit metadata outlives its flush until the bucket has shown it
// back. 2026-12-03 the bucket lost 16 map segments it had acknowledged, and
// this table had dropped them at the flush, so nothing else held them. Here:
// the flush keeps the bodies, the checks read each object back and rehash it,
// a missing or wrong object gets the held bytes back and is marked lost,
// readers fall back to the held copy meanwhile, and rows that no longer guard
// anything (an expired commit, an image.json the commit moved on from) are
// dropped without a write.
import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { createHash } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { MemVolS3 } from '../test/memVolS3';
import { newCommitId, newVolumeId } from './paths';

process.env.PT_S3_BUCKET ??= 'held-meta-test';
process.env.PT_S3_ENDPOINT ??= 'http://127.0.0.1:9';
process.env.PT_S3_ACCESS_KEY ??= 'test';
process.env.PT_S3_SECRET_KEY ??= 'test';

const mem = new MemVolS3();
const realS3 = await import('./s3');
mock.module('./s3', () => ({ ...realS3, volS3: () => mem }));
const meta = await import('./meta');

const pg = intPg();
let orgId = '';
const vols: string[] = [];
const hash = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

function mapSegment(blocks: string[]): Uint8Array {
  const buf = Buffer.alloc(12 + blocks.length * 32);
  buf.write('PTVM', 0); buf.writeUInt16LE(1, 4); buf.writeUInt32LE(blocks.length, 8);
  blocks.forEach((b, i) => Buffer.from(b, 'hex').copy(buf, 12 + i * 32));
  return new Uint8Array(buf);
}

type Held = { volumeId: string; commitId: string; map: Uint8Array; mapSha: string; image: Uint8Array; imageSha: string };

/** A volume with one commit whose image.json and one map segment are held, not yet flushed. */
async function heldCommit(salt: string): Promise<Held> {
  const volumeId = newVolumeId();
  const commitId = newCommitId();
  vols.push(volumeId);
  const map = mapSegment([salt.repeat(64).slice(0, 64)]);
  const image = new TextEncoder().encode(JSON.stringify({ v: 1, blockSize: 1048576, sizeBytes: 1073741824, segmentBlocks: 4096, segments: [hash(map)], nonZeroBlocks: 1 }));
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, commit_seq, durable_seq)
           VALUES (${volumeId}, ${orgId}, ${volumeId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, meta_flushed)
           VALUES (${commitId}, ${volumeId}, ${orgId}, 1, true, 'fast', 'sandbox', ${hash(image)}, ${'e'.repeat(64)}, 1073741824, true, false)`;
  await pg`UPDATE volumes SET head_commit_id = ${commitId} WHERE id = ${volumeId}`;
  await pg`INSERT INTO volume_commit_meta (commit_id, volume_id, org_id, kind, sha, body) VALUES
           (${commitId}, ${volumeId}, ${orgId}, 'maps', ${hash(map)}, ${Buffer.from(map)}),
           (${commitId}, ${volumeId}, ${orgId}, 'image', ${hash(image)}, ${Buffer.from(image)})`;
  return { volumeId, commitId, map, mapSha: hash(map), image, imageSha: hash(image) };
}

const mapKey = (h: Held) => realS3.objKey(mem.cfg, orgId, 'maps', h.mapSha);
const imageKey = (h: Held) => `${realS3.commitDir(mem.cfg, orgId, h.volumeId, h.commitId)}image.json`;
const rows = (h: Held) => pg`SELECT kind, flushed_at, check_at, checks, lost_at, EXTRACT(EPOCH FROM check_at - flushed_at)::int AS due_s,
                                    EXTRACT(EPOCH FROM check_at - now())::int AS in_s
                               FROM volume_commit_meta WHERE commit_id = ${h.commitId} ORDER BY kind`;
/** Make every held row of `h` due now, its flush `agoH` hours back. */
const due = (h: Held, agoH = 1.1) => pg`UPDATE volume_commit_meta SET check_at = now() - interval '1 second',
                                         flushed_at = now() - make_interval(secs => ${agoH * 3600})
                                        WHERE commit_id = ${h.commitId}`;

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_commit_meta WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('the flush keeps the bodies and makes them due an hour later; the sweep still sees only unflushed ones', async () => {
  const h = await heldCommit('a');
  expect((await meta.heldMetaShas(orgId)).shas.has(h.mapSha)).toBe(true);
  expect(await meta.flushCommitMeta({ id: h.commitId, volumeId: h.volumeId, orgId })).toBe(true);
  expect((await pg`SELECT meta_flushed FROM volume_commits WHERE id = ${h.commitId}`)[0]!.meta_flushed).toBe(true);
  expect(Buffer.from(mem.objects.get(mapKey(h))!.body).equals(Buffer.from(h.map))).toBe(true);
  const r = await rows(h);
  expect(r.map((x: any) => x.kind)).toEqual(['image', 'maps']);
  for (const x of r) {
    expect(x.flushed_at).not.toBeNull();
    expect(x.checks).toBe(0);
    expect(x.due_s).toBe(3600);
  }
  // Flushed bodies are named by the commit's root in S3: not the sweep's held set.
  expect((await meta.heldMetaShas(orgId)).shas.has(h.mapSha)).toBe(false);
});

dbTest('two passing checks at 1 h and 24 h, then the row goes at 48 h', async () => {
  const h = await heldCommit('b');
  await meta.flushCommitMeta({ id: h.commitId, volumeId: h.volumeId, orgId });
  await due(h, 1.1);
  const before = mem.gets.length;
  const r1 = await meta.verifyHeldMeta();
  expect(r1.passed).toBeGreaterThanOrEqual(2);
  expect(mem.gets.slice(before)).toEqual(expect.arrayContaining([mapKey(h), imageKey(h)])); // read whole, not HEADed
  for (const x of await rows(h)) { expect(x.checks).toBe(1); expect(x.due_s).toBe(86_400); }
  await due(h, 25);
  await meta.verifyHeldMeta();
  for (const x of await rows(h)) { expect(x.checks).toBe(2); expect(x.due_s).toBe(48 * 3600); }
  await due(h, 49);
  const r3 = await meta.verifyHeldMeta();
  expect(r3.pruned).toBeGreaterThanOrEqual(2);
  expect((await rows(h)).length).toBe(0);
});

dbTest('a map the bucket lost is written back from the held copy, marked lost, and looked at again in 10 minutes', async () => {
  const h = await heldCommit('c');
  await meta.flushCommitMeta({ id: h.commitId, volumeId: h.volumeId, orgId });
  mem.objects.delete(mapKey(h)); // the store drops a write it acknowledged
  // A reader meanwhile gets the held bytes.
  const read = await meta.readWithMetaFallback(mem, mapKey(h), orgId, 'maps', h.mapSha);
  expect(Buffer.from(read!).equals(Buffer.from(h.map))).toBe(true);
  await due(h, 1.1);
  const r = await meta.verifyHeldMeta();
  expect(r.lost).toBe(1);
  expect(r.healed).toBe(1);
  expect(Buffer.from(mem.objects.get(mapKey(h))!.body).equals(Buffer.from(h.map))).toBe(true);
  const map = (await rows(h)).find((x: any) => x.kind === 'maps')!;
  expect(map.lost_at).not.toBeNull();
  expect(map.checks).toBe(0);
  expect(map.in_s).toBeGreaterThan(9 * 60);
  expect(map.in_s).toBeLessThanOrEqual(10 * 60);
  // The image was fine: one check passed.
  expect((await rows(h)).find((x: any) => x.kind === 'image')!.checks).toBe(1);
  // The alert's count.
  expect((await pg`SELECT count(*)::int AS n FROM volume_commit_meta WHERE lost_at > now() - interval '24 hours' AND commit_id = ${h.commitId}`)[0]!.n).toBe(1);
});

dbTest('an object holding other bytes is written over with the held ones; a codec envelope of the right bytes passes', async () => {
  const h = await heldCommit('d');
  await meta.flushCommitMeta({ id: h.commitId, volumeId: h.volumeId, orgId });
  mem.put(mapKey(h), new TextEncoder().encode('not the segment'));
  // The image as a host stores it: zstd in the CAS envelope.
  mem.put(imageKey(h), new Uint8Array([0xca, 0x5f, 0x00, 0x02, ...Bun.zstdCompressSync(h.image)]));
  await due(h, 1.1);
  const r = await meta.verifyHeldMeta();
  expect(r.lost).toBe(1);
  expect(Buffer.from(mem.objects.get(mapKey(h))!.body).equals(Buffer.from(h.map))).toBe(true);
  expect((await rows(h)).find((x: any) => x.kind === 'image')!.checks).toBe(1);
});

dbTest('a store that does not answer is asked again in 5 minutes, and nothing is marked lost', async () => {
  const h = await heldCommit('f');
  await meta.flushCommitMeta({ id: h.commitId, volumeId: h.volumeId, orgId });
  mem.failing.add(mapKey(h));
  await due(h, 1.1);
  const r = await meta.verifyHeldMeta();
  mem.failing.delete(mapKey(h));
  expect(r.lost).toBe(0);
  expect(r.retried).toBeGreaterThanOrEqual(1);
  const map = (await rows(h)).find((x: any) => x.kind === 'maps')!;
  expect(map.lost_at).toBeNull();
  expect(map.in_s).toBeGreaterThan(4 * 60);
  expect(map.in_s).toBeLessThanOrEqual(5 * 60);
}, 30_000);

dbTest('rows that guard nothing any more are dropped unread: an expired commit, an image.json the commit moved on from', async () => {
  const gone = await heldCommit('1');
  await meta.flushCommitMeta({ id: gone.commitId, volumeId: gone.volumeId, orgId });
  mem.objects.delete(mapKey(gone)); // retention's purge deleted it
  await pg`UPDATE volume_commits SET expired_at = now() WHERE id = ${gone.commitId}`;
  const moved = await heldCommit('2');
  await meta.flushCommitMeta({ id: moved.commitId, volumeId: moved.volumeId, orgId });
  // A redaction (or an index repair) gave the commit another image.json.
  const other = new TextEncoder().encode('{"v":1,"blockSize":1048576,"sizeBytes":1073741824,"segmentBlocks":4096,"segments":[null]}');
  mem.put(imageKey(moved), other);
  await pg`UPDATE volume_commits SET image_sha = ${hash(other)} WHERE id = ${moved.commitId}`;
  await due(gone, 1.1);
  await due(moved, 1.1);
  const puts = mem.puts.length;
  const r = await meta.verifyHeldMeta();
  expect(r.lost).toBe(0);
  expect(mem.puts.length).toBe(puts); // nothing written back
  expect((await rows(gone)).length).toBe(0);
  expect((await rows(moved)).map((x: any) => x.kind)).toEqual(['maps']);
  expect(Buffer.from(mem.objects.get(imageKey(moved))!.body).equals(Buffer.from(other))).toBe(true);
});

dbTest('a later flush of the same commit writes only its new bodies, never a flushed one back over them', async () => {
  const h = await heldCommit('3');
  await meta.flushCommitMeta({ id: h.commitId, volumeId: h.volumeId, orgId });
  const scrubbed = new TextEncoder().encode('{"v":1,"blockSize":1048576,"sizeBytes":1073741824,"segmentBlocks":4096,"segments":[null],"scrubbed":1}');
  await pg`UPDATE volume_commits SET image_sha = ${hash(scrubbed)}, meta_flushed = false WHERE id = ${h.commitId}`;
  await pg`INSERT INTO volume_commit_meta (commit_id, volume_id, org_id, kind, sha, body)
           VALUES (${h.commitId}, ${h.volumeId}, ${orgId}, 'image', ${hash(scrubbed)}, ${Buffer.from(scrubbed)})`;
  const puts = mem.puts.length;
  expect(await meta.flushCommitMeta({ id: h.commitId, volumeId: h.volumeId, orgId })).toBe(true);
  expect(mem.puts.slice(puts)).toEqual([imageKey(h)]);
  expect(Buffer.from(mem.objects.get(imageKey(h))!.body).equals(Buffer.from(scrubbed))).toBe(true);
});

dbTest('past the ceiling the oldest checked bodies go first; one never checked stays', async () => {
  const checked = await heldCommit('4');
  await meta.flushCommitMeta({ id: checked.commitId, volumeId: checked.volumeId, orgId });
  await pg`UPDATE volume_commit_meta SET checks = 1, check_at = now() + interval '1 hour', flushed_at = now() - interval '30 days' WHERE commit_id = ${checked.commitId}`;
  const fresh = await heldCommit('5');
  await meta.flushCommitMeta({ id: fresh.commitId, volumeId: fresh.volumeId, orgId });
  const r = await meta.verifyHeldMeta({ maxBytes: 1 });
  expect(r.pruned).toBeGreaterThanOrEqual(2);
  expect((await rows(checked)).length).toBe(0);
  expect((await rows(fresh)).length).toBe(2);
});

dbTest('past the ceiling the prune drops checked rows in small statements, not one big one', async () => {
  const old = [await heldCommit('8'), await heldCommit('9'), await heldCommit('a')];
  for (const [i, h] of old.entries()) {
    await meta.flushCommitMeta({ id: h.commitId, volumeId: h.volumeId, orgId });
    await pg`UPDATE volume_commit_meta SET checks = 1, check_at = now() + interval '1 hour', flushed_at = now() - make_interval(days => ${40 - i}) WHERE commit_id = ${h.commitId}`;
  }
  const fresh = await heldCommit('b');
  await meta.flushCommitMeta({ id: fresh.commitId, volumeId: fresh.volumeId, orgId });
  // One row a statement: six checked rows (two kinds each) take at least six deletes, each dropping one.
  const r = await meta.verifyHeldMeta({ maxBytes: 1, pruneBatch: 1, prunePauseMs: 0 });
  expect(r.pruned).toBeGreaterThanOrEqual(6);
  expect(r.pruneStatements).toBe(r.pruned);
  for (const h of old) expect((await rows(h)).length).toBe(0);
  expect((await rows(fresh)).length).toBe(2);
});

dbTest('a purge or an index repair while the check reads is seen before anything is written back', async () => {
  // The purge of a deleted volume sets purged_at with no expired_at first, and deletes the files.
  const purged = await heldCommit('6');
  await meta.flushCommitMeta({ id: purged.commitId, volumeId: purged.volumeId, orgId });
  mem.objects.delete(mapKey(purged));
  mem.onGet.set(mapKey(purged), async () => { await pg`UPDATE volume_commits SET purged_at = now() WHERE id = ${purged.commitId}`; });
  // Index repair moves the row to the stored index.bin while the held one is checked.
  const repaired = await heldCommit('7');
  const recorded = new TextEncoder().encode('index recorded');
  const stored = new TextEncoder().encode('index stored by a retry');
  await pg`UPDATE volume_commits SET index_sha = ${hash(recorded)} WHERE id = ${repaired.commitId}`;
  await pg`INSERT INTO volume_commit_meta (commit_id, volume_id, org_id, kind, sha, body)
           VALUES (${repaired.commitId}, ${repaired.volumeId}, ${orgId}, 'index', ${hash(recorded)}, ${Buffer.from(recorded)})`;
  await meta.flushCommitMeta({ id: repaired.commitId, volumeId: repaired.volumeId, orgId });
  const indexKey = `${realS3.commitDir(mem.cfg, orgId, repaired.volumeId, repaired.commitId)}index.bin`;
  mem.put(indexKey, stored);
  mem.onGet.set(indexKey, async () => { await pg`UPDATE volume_commits SET index_sha = ${hash(stored)} WHERE id = ${repaired.commitId}`; });
  await due(purged, 1.1);
  await due(repaired, 1.1);
  const puts = mem.puts.length;
  const r = await meta.verifyHeldMeta();
  expect(r.lost).toBe(0);
  expect(mem.puts.slice(puts)).toEqual([]);
  expect(Buffer.from(mem.objects.get(indexKey)!.body).equals(Buffer.from(stored))).toBe(true);
  expect((await rows(purged)).filter((x: any) => x.kind === 'maps').length).toBe(0);
  expect((await rows(repaired)).map((x: any) => x.kind)).not.toContain('index');
});
