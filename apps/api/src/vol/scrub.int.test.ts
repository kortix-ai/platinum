// The scrub finds what a live commit references and the bucket lost, in the
// tick after it happens, writes it back when a copy is held, and keeps what
// it could not on the list the alert cron pages on. Retention's deletes are
// never reported, and a tick stays inside its request budget.
import { afterAll, beforeAll, beforeEach, expect, mock } from 'bun:test';
import { createHash } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { MemVolS3 } from '../test/memVolS3';
import { encodeTime, ulid } from 'ulid';
import { newVolumeId } from './paths';

process.env.PT_S3_BUCKET ??= 'scrub-test';
process.env.PT_S3_ENDPOINT ??= 'http://127.0.0.1:9';
process.env.PT_S3_ACCESS_KEY ??= 'test';
process.env.PT_S3_SECRET_KEY ??= 'test';

const mem = new MemVolS3();
const realS3 = await import('./s3');
mock.module('./s3', () => ({ ...realS3, volS3: () => mem }));
const { runScrub, readScrubState, SCRUB_STATE } = await import('./scrub');

const pg = intPg();
let orgId = '';
const vols: string[] = [];
const hash = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

function mapSegment(blocks: string[]): Uint8Array {
  const buf = Buffer.alloc(12 + blocks.length * 32);
  buf.write('PTVM', 0); buf.writeUInt16LE(1, 4); buf.writeUInt32LE(blocks.length, 8);
  blocks.forEach((b, i) => Buffer.from(b, 'hex').copy(buf, 12 + i * 32));
  return new Uint8Array(buf);
}

type Vol = { volumeId: string; commitId: string; map: Uint8Array; mapSha: string; block: Uint8Array; blockSha: string; image: Uint8Array };

/** A live volume whose head commit (its id minted `ageMin` ago) is fully stored: image.json, index.bin, one map, one block. */
async function storedVolume(salt: string, ageMin = 10): Promise<Vol> {
  const volumeId = newVolumeId();
  const commitId = `vc_${ulid(Date.now() - ageMin * 60_000)}`;
  vols.push(volumeId);
  const block = new TextEncoder().encode(`block ${salt} ${volumeId}`);
  const map = mapSegment([hash(block)]);
  const image = new TextEncoder().encode(JSON.stringify({ v: 1, blockSize: 1048576, sizeBytes: 1073741824, segmentBlocks: 4096, segments: [hash(map)], nonZeroBlocks: 1 }));
  const index = new TextEncoder().encode(`index ${salt}`);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, commit_seq, durable_seq)
           VALUES (${volumeId}, ${orgId}, ${volumeId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, meta_flushed, created_at)
           VALUES (${commitId}, ${volumeId}, ${orgId}, 1, true, 'fast', 'sandbox', ${hash(image)}, ${hash(index)}, 1073741824, true, true, ${ago(ageMin)})`;
  await pg`UPDATE volumes SET head_commit_id = ${commitId} WHERE id = ${volumeId}`;
  const dir = realS3.commitDir(mem.cfg, orgId, volumeId, commitId);
  mem.put(`${dir}image.json`, image).put(`${dir}index.bin`, index)
    .put(realS3.objKey(mem.cfg, orgId, 'maps', hash(map)), map)
    .put(realS3.objKey(mem.cfg, orgId, 'blocks', hash(block)), block);
  return { volumeId, commitId, map, mapSha: hash(map), block, blockSha: hash(block), image };
}
const mapKey = (v: Vol) => realS3.objKey(mem.cfg, orgId, 'maps', v.mapSha);
const blockKey = (v: Vol) => realS3.objKey(mem.cfg, orgId, 'blocks', v.blockSha);

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
});
beforeEach(async () => {
  if (!DB_READY) return;
  // Each test starts the lanes where its own rows are: the recent lane from
  // an hour back, the heads lane from the start.
  await pg`DELETE FROM region_state WHERE key = ${SCRUB_STATE}`;
  await pg`INSERT INTO region_state (key, value) VALUES (${SCRUB_STATE}, ${pg.json({ recentId: `vc_${encodeTime(Date.now() - 60 * 60_000, 10)}` })})`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM region_state WHERE key = ${SCRUB_STATE}`;
  for (const v of vols) {
    await pg`DELETE FROM volume_commit_meta WHERE volume_id = ${v}`;
    await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await cleanupOrg(pg, orgId);
  await pg.end();
});

/** Ticks until the heads lane has been all the way round. */
async function fullPass(budget = 100_000) {
  const all = { missing: 0, healed: 0, heads: 0, commits: 0, requests: 0 };
  for (let i = 0; i < 50; i++) {
    const r = await runScrub({ budget });
    all.missing += r.missing; all.healed += r.healed; all.heads += r.heads; all.commits += r.commits; all.requests += r.requests;
    if (r.wrapped) return all;
  }
  throw new Error('the heads lane never wrapped');
}

dbTest('a sound volume passes: its recent commit and its head are read, nothing is reported', async () => {
  const v = await storedVolume('a');
  const gets = mem.gets.length;
  const r = await fullPass();
  expect(r.missing).toBe(0);
  expect(r.commits).toBeGreaterThanOrEqual(1);
  expect(mem.gets.slice(gets)).toContain(`${realS3.commitDir(mem.cfg, orgId, v.volumeId, v.commitId)}image.json`);
  expect((await readScrubState()).missing ?? []).toEqual([]);
});

dbTest('a lost map with a held copy is written back in the same tick; without one it stays on the list until it is back', async () => {
  const healed = await storedVolume('b');
  const lost = await storedVolume('c');
  // The held copy of b's map (vol/meta.ts keeps flushed bodies for 48 h).
  await pg`INSERT INTO volume_commit_meta (commit_id, volume_id, org_id, kind, sha, body, flushed_at, check_at)
           VALUES (${healed.commitId}, ${healed.volumeId}, ${orgId}, 'maps', ${healed.mapSha}, ${Buffer.from(healed.map)}, now(), now() + interval '1 hour')`;
  mem.objects.delete(mapKey(healed));
  mem.objects.delete(mapKey(lost));
  const r = await fullPass();
  expect(r.missing).toBeGreaterThanOrEqual(2);
  expect(r.healed).toBeGreaterThanOrEqual(1);
  expect(Buffer.from(mem.objects.get(mapKey(healed))!.body).equals(Buffer.from(healed.map))).toBe(true);
  const st = await readScrubState();
  expect(st.missing!.map((m) => m.key)).toEqual([mapKey(lost)]);
  expect(st.missing![0]!.commitId).toBe(lost.commitId);
  // The alert cron's count.
  const [n] = await pg`SELECT jsonb_array_length(value->'missing')::int AS n FROM region_state WHERE key = ${SCRUB_STATE}`;
  expect(n!.n).toBe(1);
  // Back (a host's cache put it back by hand): off the list on the next tick.
  mem.put(mapKey(lost), lost.map);
  await runScrub();
  expect((await readScrubState()).missing).toEqual([]);
});

dbTest('a lost block of a head is found by the sample and written back from the sweep\'s trash copy', async () => {
  const v = await storedVolume('d', 90);
  const block = mem.objects.get(blockKey(v))!.body;
  mem.objects.delete(blockKey(v));
  mem.put(realS3.trashKey(mem.cfg, orgId, 'blocks', v.blockSha), block);
  const r = await fullPass();
  expect(r.missing).toBeGreaterThanOrEqual(1);
  expect(r.healed).toBeGreaterThanOrEqual(1);
  expect(mem.objects.has(blockKey(v))).toBe(true);
});

dbTest('objects of an expired or purged head are retention\'s to delete: never reported', async () => {
  const v = await storedVolume('e');
  await pg`UPDATE volume_commits SET expired_at = now() WHERE id = ${v.commitId}`;
  mem.objects.delete(mapKey(v));
  mem.objects.delete(`${realS3.commitDir(mem.cfg, orgId, v.volumeId, v.commitId)}image.json`);
  const r = await fullPass();
  expect(r.missing).toBe(0);
  expect((await readScrubState()).missing ?? []).toEqual([]);
});

dbTest('a tick stays inside its budget and the heads lane goes on from where it stopped', async () => {
  for (let i = 0; i < 6; i++) await storedVolume(`f${i}`, 90); // older than the recent lane's start
  const before = (await readScrubState()).headAfter ?? '';
  const r1 = await runScrub({ budget: 40 });
  expect(r1.requests).toBeLessThanOrEqual(40);
  expect(r1.heads).toBeGreaterThanOrEqual(1);
  const after = (await readScrubState()).headAfter ?? '';
  expect(after > before).toBe(true);
  const r2 = await runScrub({ budget: 40 });
  expect(r2.requests).toBeLessThanOrEqual(40);
  expect(((await readScrubState()).headAfter ?? '') > after || r2.wrapped).toBe(true);
});

dbTest('blocks still on their way to the bucket are not sampled: a young head, or fast-acked blocks pending', async () => {
  const young = await storedVolume('g', 10);
  const pending = await storedVolume('h', 90);
  await pg`INSERT INTO volume_pending_commits (commit_id, host_id, org_id, volume_id, shas) VALUES (${pending.commitId}, 'host_x', ${orgId}, ${pending.volumeId}, ${[pending.blockSha]})`;
  mem.objects.delete(blockKey(young));
  mem.objects.delete(blockKey(pending));
  try {
    const r = await fullPass();
    expect(r.missing).toBe(0);
  } finally {
    await pg`DELETE FROM volume_pending_commits WHERE volume_id = ${pending.volumeId}`;
    mem.put(blockKey(young), young.block).put(blockKey(pending), pending.block);
  }
});

dbTest('a block reported missing leaves the list once a format 2 recipe of it is stored', async () => {
  const v = await storedVolume('i', 90);
  mem.objects.delete(blockKey(v));
  await fullPass();
  expect((await readScrubState()).missing!.map((m) => m.key)).toEqual([blockKey(v)]);
  mem.put(realS3.objKey(mem.cfg, orgId, 'recipes', v.blockSha), new TextEncoder().encode('PTVR'));
  // Off the list on the next tick that does not see it missing again (the sample may or may not pick it).
  for (let i = 0; i < 5 && ((await readScrubState()).missing ?? []).length; i++) await runScrub({ budget: 20 });
  expect((await readScrubState()).missing ?? []).toEqual([]);
});

dbTest('a commit whose row lands after the recent lane passed its id is checked by the late lane', async () => {
  // Id minted 70 minutes ago, row landed 20 minutes ago: below the recent lane's cursor.
  const v = await storedVolume('j', 70);
  await pg`UPDATE volume_commits SET created_at = now() - interval '20 minutes' WHERE id = ${v.commitId}`;
  // Not the head (the heads lane would see it anyway): an older head on top.
  await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${v.volumeId}`;
  mem.objects.delete(mapKey(v));
  await pg`UPDATE region_state SET value = ${pg.json({ recentId: `vc_${encodeTime(Date.now() - 6 * 60_000, 10)}`, lateId: `vc_${encodeTime(Date.now() - 80 * 60_000, 10)}` })} WHERE key = ${SCRUB_STATE}`;
  const r = await runScrub({ budget: 1000 });
  expect(r.missing).toBeGreaterThanOrEqual(1);
  expect((await readScrubState()).missing!.map((m) => m.key)).toContain(mapKey(v));
  mem.put(mapKey(v), v.map);
});
