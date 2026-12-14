// A fork grows to the org's current per-volume size, against a real S3 (the
// CI job's MinIO, PT_INT_S3_*) and a real schema: the grown image.json is in
// the bucket, names the source's blocks, and is what the fork commit records.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

const S3 = process.env.PT_INT_S3_ENDPOINT ?? '';
if (S3) {
  process.env.PT_S3_ENDPOINT = S3;
  process.env.PT_S3_BUCKET = process.env.PT_INT_S3_BUCKET ?? 'pt-int';
  process.env.PT_S3_ACCESS_KEY = process.env.PT_INT_S3_ACCESS_KEY ?? '';
  process.env.PT_S3_SECRET_KEY = process.env.PT_INT_S3_SECRET_KEY ?? '';
  process.env.PT_S3_REGION = process.env.PT_INT_S3_REGION ?? 'us-east-1';
  process.env.PT_S3_PREFIX = `forkgrow-${crypto.randomUUID().slice(0, 8)}`;
}
const s3Test = S3 ? dbTest : ((name: string, _fn: any) => test.skip(`SKIP: PT_INT_S3_ENDPOINT not set — ${name}`, () => {}));

const { volS3, commitDir, objKey, putObject, getObject } = await import('./s3');
const { newCommitId, newVolumeId } = await import('./paths');
const { encodeImageJson } = await import('./grow');
const { parseImageJson, parseMapSegment, BLOCK_SIZE, SEGMENT_BLOCKS } = await import('./format');

const pg = intPg();
const GIB = 1024 ** 3;
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
let orgId = '';
const vols: string[] = [];
let saved: Array<{ key: string; value: unknown; updated_by: string | null }> = [];

beforeAll(async () => {
  if (!DB_READY || !S3) return;
  orgId = await makeOrg(pg);
  saved = await pg`SELECT key, value, updated_by FROM app_config WHERE key IN ('limits.org_overrides', 'flags.vol_fork_grow')` as any;
  const { patchOrgOverride } = await import('../config');
  await patchOrgOverride(orgId, { set: { volMaxGiB: 100, volMaxCount: 50, volMaxStoredGiB: 0 } }, 'forkGrow.int.test');
});

afterAll(async () => {
  if (!DB_READY || !S3) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM app_config WHERE key IN ('limits.org_overrides', 'flags.vol_fork_grow')`;
  for (const row of saved) {
    await pg`INSERT INTO app_config (key, value, updated_at, updated_by) VALUES (${row.key}, ${pg.json(row.value as any)}, NOW(), ${row.updated_by})`;
  }
  await cleanupOrg(pg, orgId);
  const { loadConfig } = await import('../config');
  await loadConfig();
  await pg.end();
});

function segment(shas: string[]): Uint8Array {
  const b = Buffer.alloc(12 + shas.length * 32);
  b.write('PTVM', 0, 'latin1');
  b.writeUInt16LE(1, 4);
  b.writeUInt32LE(shas.length, 8);
  shas.forEach((s, i) => Buffer.from(s, 'hex').copy(b, 12 + i * 32));
  return new Uint8Array(b);
}

/** A source volume whose head is a 10 GiB image in the bucket, with data in its short last segment. */
async function source(sizeBytes = 10 * GIB) {
  const s3 = volS3()!;
  const id = newVolumeId();
  const head = newCommitId();
  vols.push(id);
  const segments: (string | null)[] = [];
  const nseg = Math.ceil(sizeBytes / BLOCK_SIZE / SEGMENT_BLOCKS);
  for (let i = 0; i < nseg; i++) {
    const n = Math.min(SEGMENT_BLOCKS, sizeBytes / BLOCK_SIZE - i * SEGMENT_BLOCKS);
    const body = segment(Array.from({ length: n }, (_, j) => (j === 0 || j === n - 1 ? sha256(Buffer.from(`${id}-${i}-${j}`)) : '0'.repeat(64))));
    await putObject(s3, objKey(s3.cfg, orgId, 'maps', sha256(body)), body);
    segments.push(sha256(body));
  }
  const image = encodeImageJson({ v: 1, blockSize: BLOCK_SIZE, sizeBytes, segmentBlocks: SEGMENT_BLOCKS, segments, fs: { type: 'ext4', blockSize: 4096, uuid: id }, nonZeroBlocks: nseg * 2 });
  const index = new TextEncoder().encode(`index-${id}`);
  const dir = commitDir(s3.cfg, orgId, id, head);
  await putObject(s3, `${dir}image.json`, image);
  await putObject(s3, `${dir}index.bin`, index);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq, sync_mode)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', ${sizeBytes / GIB}, ${sizeBytes}, ${'a'.repeat(64)}, 1, 1, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, logical_bytes, file_count)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${sha256(image)}, ${sha256(index)}, ${sizeBytes}, true, 5, 1)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return {
    vol: { id, orgId, name: id.toLowerCase(), syncMode: 'drive', storageConfigFingerprint: 'a'.repeat(64), region: null, gatewayHostId: null, volFormat: 1 } as any,
    at: { id: head, volumeId: id, orgId, imageSha: sha256(image), indexSha: sha256(index), sizeBytes, logicalBytes: 5, fileCount: 1, metaFlushed: true } as any,
    segments, image, index,
  };
}

const author = { kind: 'system' as const, id: null };

s3Test('a fork of a 10 GiB volume is made at the org\'s 100 GiB, sharing every block', async () => {
  const { forkVolume } = await import('./service');
  const src = await source();
  const trace = new TextEncoder().encode('PTBT boot trace');
  await putObject(volS3()!, `${commitDir(volS3()!.cfg, orgId, src.vol.id, src.at.id)}boottrace.bin`, trace);
  const fork = await forkVolume(src.vol, src.at, `big-${Date.now()}`, author);
  vols.push(fork.id);
  expect(Number(fork.sizeGb)).toBe(100);
  expect(Number(fork.maxBytes)).toBe(100 * GIB);

  const [head] = await pg`SELECT * FROM volume_commits WHERE id = ${fork.headCommitId}`;
  expect(head!.kind).toBe('fork');
  expect(Number(head!.size_bytes)).toBe(100 * GIB);
  expect(head!.index_sha).toBe(src.at.indexSha);

  const s3 = volS3()!;
  const dir = commitDir(s3.cfg, orgId, fork.id, head!.id);
  const image = (await getObject(s3, `${dir}image.json`))!;
  expect(sha256(image)).toBe(head!.image_sha);
  const d = parseImageJson(image);
  expect(d.sizeBytes).toBe(100 * GIB);
  expect(d.segments.length).toBe(25);
  expect(d.segments.slice(0, 2)).toEqual(src.segments.slice(0, 2));
  expect(d.segments.slice(3)).toEqual(Array(22).fill(null));
  const last = (await getObject(s3, objKey(s3.cfg, orgId, 'maps', d.segments[2]!)))!;
  expect(parseMapSegment(last)).toEqual(parseMapSegment((await getObject(s3, objKey(s3.cfg, orgId, 'maps', src.segments[2]!)))!));
  expect(Buffer.from(last).readUInt32LE(8)).toBe(SEGMENT_BLOCKS);
  expect(await getObject(s3, `${dir}index.bin`)).toEqual(src.index);
  // Growing only appends blocks: the boot trace goes with the fork.
  expect(await getObject(s3, `${dir}boottrace.bin`)).toEqual(trace);
  // The source is untouched.
  expect(await getObject(s3, `${commitDir(s3.cfg, orgId, src.vol.id, src.at.id)}image.json`)).toEqual(src.image);
});

s3Test('a fork asked for a size class (a runner cache\'s size_gb) grows past the eager size, within the org\'s limit', async () => {
  const { forkVolume } = await import('./service');
  const { patchOrgOverride } = await import('../config');
  await patchOrgOverride(orgId, { set: { volMaxGiB: 250 } }, 'forkGrow.int.test');
  try {
    const src = await source();
    const big = await forkVolume(src.vol, src.at, `asked-${Date.now()}`, author, { sizeGiB: 250 });
    vols.push(big.id);
    expect(Number(big.maxBytes)).toBe(250 * GIB);
    const [head] = await pg`SELECT * FROM volume_commits WHERE id = ${big.headCommitId}`;
    expect(Number(head!.size_bytes)).toBe(250 * GIB);
    // Never past the org's limit, whatever was asked.
    const capped = await forkVolume(src.vol, src.at, `asked-cap-${Date.now()}`, author, { sizeGiB: 500 });
    vols.push(capped.id);
    expect(Number(capped.maxBytes)).toBe(250 * GIB);
  } finally {
    await patchOrgOverride(orgId, { set: { volMaxGiB: 100 } }, 'forkGrow.int.test');
  }
});

s3Test('a root-volume fork, a source at the limit and the flag off all keep the source\'s size', async () => {
  const { forkVolume } = await import('./service');
  const { setConfig, K } = await import('../config');
  const same = async (src: Awaited<ReturnType<typeof source>>, fork: any) => {
    vols.push(fork.id);
    const [head] = await pg`SELECT * FROM volume_commits WHERE id = ${fork.headCommitId}`;
    expect(Number(head!.size_bytes)).toBe(src.at.sizeBytes);
    expect(head!.image_sha).toBe(src.at.imageSha);
    expect(Number(fork.maxBytes)).toBe(src.at.sizeBytes);
  };
  const root = await source();
  await same(root, await forkVolume(root.vol, root.at, `root-${Date.now()}`, author, { root: true }));

  const atLimit = await source(100 * GIB);
  await same(atLimit, await forkVolume(atLimit.vol, atLimit.at, `full-${Date.now()}`, author));

  // A size class past 100 GiB (an org override) does not grow a fork past 100:
  // the source's ext4 would have to stretch online to the larger class.
  const { patchOrgOverride } = await import('../config');
  await patchOrgOverride(orgId, { set: { volMaxGiB: 1024 } }, 'forkGrow.int.test');
  try {
    const small = await source();
    const f = await forkVolume(small.vol, small.at, `cap-${Date.now()}`, author);
    vols.push(f.id);
    expect(Number(f.maxBytes)).toBe(100 * GIB);
    await same(atLimit, await forkVolume(atLimit.vol, atLimit.at, `full2-${Date.now()}`, author));
  } finally {
    await patchOrgOverride(orgId, { set: { volMaxGiB: 100 } }, 'forkGrow.int.test');
  }

  await setConfig(K.VOL_FORK_GROW, false, 'forkGrow.int.test');
  try {
    const off = await source();
    await same(off, await forkVolume(off.vol, off.at, `off-${Date.now()}`, author));
  } finally {
    await setConfig(K.VOL_FORK_GROW, true, 'forkGrow.int.test');
  }
});

s3Test('a volume past half full grows one class at a writable mount, only while nobody else writes it', async () => {
  const { growOnDemand, resolveVolume } = await import('./service');
  const { newMountId } = await import('./paths');
  const src = await source();
  await pg`UPDATE volumes SET logical_bytes = ${6 * GIB}, file_count = 10, durable_seq = commit_seq WHERE id = ${src.vol.id}`;
  const load = async () => (await resolveVolume(orgId, src.vol.id))!;

  // A live writer on the current image: the head stays.
  const mount = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mount}, ${src.vol.id}, ${orgId}, ${'sbx_' + mount.slice(3)}, '/data', 1, ${src.at.id}, ${src.at.id}, 'mounted')`;
  try {
    expect(await growOnDemand(await load())).toBeNull();
    expect((await load()).headCommitId).toBe(src.at.id);
    // A read-only one does not hold it.
    await pg`UPDATE volume_mounts SET read_only = true WHERE id = ${mount}`;
    const grown = (await growOnDemand(await load()))!;
    expect(Number(grown.maxBytes)).toBe(50 * GIB);
    expect(Number(grown.sizeGb)).toBe(50);
    const [head] = await pg`SELECT * FROM volume_commits WHERE id = ${grown.headCommitId}`;
    expect([head!.kind, head!.base_id, Number(head!.size_bytes), head!.index_sha]).toEqual(['restore', src.at.id, 50 * GIB, src.at.indexSha]);
    expect(Number(head!.logical_bytes)).toBe(5);
    expect(Number(head!.stats.grown_from_bytes)).toBe(10 * GIB);
    // The commits API says why the commit is there.
    const { commitById } = await import('./commits');
    const { serializeCommit } = await import('./service');
    expect((serializeCommit((await commitById(head!.id))!) as any).stats.grown_from_bytes).toBe(10 * GIB);
    const s3 = volS3()!;
    const dir = commitDir(s3.cfg, orgId, src.vol.id, head!.id);
    const d = parseImageJson((await getObject(s3, `${dir}image.json`))!);
    expect(d.sizeBytes).toBe(50 * GIB);
    expect(d.segments.slice(0, 2)).toEqual(src.segments.slice(0, 2));
    expect(await getObject(s3, `${dir}index.bin`)).toEqual(src.index);
    // 6 GiB of 50 is under half: it stays.
    expect(await growOnDemand(grown)).toBeNull();
  } finally {
    await pg`DELETE FROM volume_mounts WHERE id = ${mount}`;
  }

  // At the org's ceiling (100 GiB here) a full volume stays as it is.
  const full = await source(100 * GIB);
  await pg`UPDATE volumes SET logical_bytes = ${90 * GIB}, durable_seq = commit_seq WHERE id = ${full.vol.id}`;
  expect(await growOnDemand((await resolveVolume(orgId, full.vol.id))!)).toBeNull();
});
