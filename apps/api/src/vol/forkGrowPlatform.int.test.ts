// A fork grows to the org's per-volume size even when the source's short last
// map segment is not the org's. A root volume made from a template seed (and
// a volume made from the empty image) names the seed's segments, which live
// under _platform until a commit rewrites them. Growing read the last one
// from the org's maps only, so forking a 10 GiB root volume answered 500
// "grow: map segment ... not found"; 12 GiB (whole segments, nothing to pad)
// worked.
//
// Real Postgres, an in-process S3. The grown fork is read back block by block
// the way a mount resolves it (org, trash, then _platform): every block of
// the source reads the same bytes, the new tail reads as zeros.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { newCommitId, newVolumeId } from './paths';

const store = new Map<string, Uint8Array>();
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const key = new URL(req.url).pathname.split('/').slice(2).map(decodeURIComponent).join('/');
    const nf = () => new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    const o = store.get(key);
    if (req.method === 'GET') return o ? new Response(o) : nf();
    if (req.method === 'HEAD') return o ? new Response(null, { headers: { 'content-length': String(o.length) } }) : new Response(null, { status: 404 });
    if (req.method === 'PUT') {
      const src = req.headers.get('x-amz-copy-source');
      if (src) {
        const s = store.get(decodeURIComponent(src.replace(/^\/[^/]+\//, '')));
        if (!s) return nf();
        store.set(key, s);
        return new Response('<CopyObjectResult></CopyObjectResult>');
      }
      store.set(key, new Uint8Array(await req.arrayBuffer()));
      return new Response(null);
    }
    return new Response(null, { status: 400 });
  },
});
process.env.PT_S3_BUCKET = `forkgrow-${crypto.randomUUID()}`;
process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${server.port}`;
process.env.PT_S3_REGION = 'test';
process.env.PT_S3_PREFIX = 'it';
process.env.PT_S3_ACCESS_KEY = 'test';
process.env.PT_S3_SECRET_KEY = 'test';

const { K, setConfig, loadConfig, patchOrgOverride } = await import('../config');
const { encodeImageJson } = await import('./grow');
const { parseImageJson, BLOCK_SIZE, SEGMENT_BLOCKS } = await import('./format');
const { decodeEnvelope } = await import('./s3');

const pg = intPg();
const GIB = 1024 ** 3;
const ZERO = '0'.repeat(64);
const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const org = (o: string, kind: string, s: string) => `it/vol/${o}/${kind}/${s.slice(0, 2)}/${s}`;
const trash = (o: string, kind: string, s: string) => `it/vol/${o}/trash/${kind}/${s}`;
const plat = (kind: string, s: string) => `it/vol/_platform/${kind}/${s.slice(0, 2)}/${s}`;
const dirOf = (o: string, v: string, c: string) => `it/vol/${o}/${v}/commits/${c}/`;

let orgId = '';
let saved: any[] = [];
const vols: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  saved = await pg`SELECT key, value, updated_by FROM app_config WHERE key IN ('limits.org_overrides', ${K.VOL_FORK_GROW})` as any;
  await patchOrgOverride(orgId, { set: { volMaxGiB: 100, volMaxCount: 50, volMaxStoredGiB: 0 } }, 'forkGrowPlatform.int.test');
  await setConfig(K.VOL_FORK_GROW, true, 'forkGrowPlatform.int.test');
});

afterAll(async () => {
  server.stop(true);
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM app_config WHERE key IN ('limits.org_overrides', ${K.VOL_FORK_GROW})`;
  for (const row of saved) await pg`INSERT INTO app_config (key, value, updated_at, updated_by) VALUES (${row.key}, ${pg.json(row.value)}, NOW(), ${row.updated_by})`;
  await cleanupOrg(pg, orgId);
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

const block = (tag: string) => {
  const b = new Uint8Array(BLOCK_SIZE);
  b.set(Buffer.from(sha(tag), 'hex'));
  b[BLOCK_SIZE - 1] = 0x5a;
  return b;
};

/**
 * A 10 GiB volume made from a seed: its image.json is in its commit dir, its
 * map segments and blocks under _platform only. Data at the start and end of
 * every segment, the short last one included.
 */
async function seeded(mountPath: string | null, sizeBytes = 10 * GIB) {
  const id = newVolumeId();
  const head = newCommitId();
  vols.push(id);
  const nseg = Math.ceil(sizeBytes / BLOCK_SIZE / SEGMENT_BLOCKS);
  const segments: string[] = [];
  for (let i = 0; i < nseg; i++) {
    const n = Math.min(SEGMENT_BLOCKS, sizeBytes / BLOCK_SIZE - i * SEGMENT_BLOCKS);
    const entries = Array.from({ length: n }, () => ZERO);
    for (const j of [0, n - 1]) {
      const b = block(`${id}-${i}-${j}`);
      store.set(plat('blocks', sha(b)), b);
      entries[j] = sha(b);
    }
    const body = segment(entries);
    store.set(plat('maps', sha(body)), body);
    segments.push(sha(body));
  }
  const image = encodeImageJson({ v: 1, blockSize: BLOCK_SIZE, sizeBytes, segmentBlocks: SEGMENT_BLOCKS, segments, fs: { type: 'ext4', blockSize: 4096, uuid: id }, nonZeroBlocks: nseg * 2 });
  const index = new TextEncoder().encode(`index-${id}`);
  store.set(`${dirOf(orgId, id, head)}image.json`, image);
  store.set(`${dirOf(orgId, id, head)}index.bin`, index);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, mount_path, storage_config_fingerprint, vol_format, commit_seq, sync_mode)
           VALUES (${id}, ${orgId}, ${`src-${id.slice(-20).toLowerCase()}`}, 'vol', 'vold', 'volume', 'available', ${sizeBytes / GIB}, ${sizeBytes}, ${mountPath}, ${'a'.repeat(64)}, 1, 1, ${mountPath === '/' ? 'git' : 'drive'})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, logical_bytes, file_count)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${sha(image)}, ${sha(index)}, ${sizeBytes}, true, 0, 0)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return {
    vol: { id, orgId, name: `src-${id}`, syncMode: mountPath === '/' ? 'git' : 'drive', storageConfigFingerprint: 'a'.repeat(64), region: null, gatewayHostId: null, volFormat: 1, mountPath } as any,
    at: { id: head, volumeId: id, orgId, imageSha: sha(image), indexSha: sha(index), sizeBytes, logicalBytes: 0, fileCount: 0, metaFlushed: true } as any,
    image,
  };
}

/** An object as a mount resolves it: the org, its trash, then _platform. */
const resolve = (kind: string, s: string) => store.get(org(orgId, kind, s)) ?? store.get(trash(orgId, kind, s)) ?? store.get(plat(kind, s)) ?? null;

/** Every map entry of an image, in block order (a null segment is all holes). */
function entries(image: Uint8Array): string[] {
  const d = parseImageJson(image);
  const out: string[] = [];
  d.segments.forEach((s, i) => {
    const n = Math.min(SEGMENT_BLOCKS, d.sizeBytes / BLOCK_SIZE - i * SEGMENT_BLOCKS);
    if (!s) { for (let j = 0; j < n; j++) out.push(ZERO); return; }
    const body = resolve('maps', s);
    if (!body) throw new Error(`segment ${s} resolves nowhere`);
    // Positional (parseMapSegment drops holes): the count, then 32 bytes a block.
    const buf = Buffer.from(decodeEnvelope(body));
    expect(buf.readUInt32LE(8)).toBe(n);
    for (let j = 0; j < n; j++) out.push(buf.toString('hex', 12 + j * 32, 12 + (j + 1) * 32));
  });
  return out;
}

/** Block i's bytes: a hole reads as zeros. */
function readBlock(map: string[], i: number): Uint8Array {
  const s = map[i]!;
  if (s === ZERO) return new Uint8Array(BLOCK_SIZE);
  const b = resolve('blocks', s);
  if (!b) throw new Error(`block ${i} (${s}) resolves nowhere`);
  return b;
}

const author = { kind: 'system' as const, id: null };

for (const [what, mountPath] of [['root volume', '/'], ['volume made from the empty image', null]] as const) {
  dbTest(`a fork of a 10 GiB ${what} whose segments are _platform's grows to 100 GiB with the same data`, async () => {
    const { forkVolume } = await import('./service');
    const src = await seeded(mountPath);
    const before = new Map(store);
    const fork = await forkVolume(src.vol, src.at, `fork-${newVolumeId().slice(-20).toLowerCase()}`, author);
    vols.push(fork.id);
    expect(Number(fork.maxBytes)).toBe(100 * GIB);

    const [head] = await pg`SELECT * FROM volume_commits WHERE id = ${fork.headCommitId}`;
    expect(Number(head!.size_bytes)).toBe(100 * GIB);
    const image = store.get(`${dirOf(orgId, fork.id, head!.id)}image.json`)!;
    expect(sha(image)).toBe(head!.image_sha);
    const d = parseImageJson(image);
    const s = parseImageJson(src.image);
    expect(d.sizeBytes).toBe(100 * GIB);
    expect(d.segments.length).toBe(25);
    // Whole segments are shared as they are; the short last one is padded
    // into a new segment in the org's maps; the rest is holes.
    expect(d.segments.slice(0, 2)).toEqual(s.segments.slice(0, 2));
    expect(d.segments[2]).not.toBe(s.segments[2]);
    expect(store.has(org(orgId, 'maps', d.segments[2]!))).toBe(true);
    expect(d.segments.slice(3)).toEqual(Array(22).fill(null));

    const srcMap = entries(src.image);
    const map = entries(image);
    expect(srcMap.length).toBe(10 * 1024);
    expect(map.length).toBe(100 * 1024);
    expect(map.slice(0, srcMap.length)).toEqual(srcMap);
    expect(map.slice(srcMap.length).every((x) => x === ZERO)).toBe(true);
    // Read back: the data blocks (the old last one included) are the
    // source's bytes, the first new block and the very last read as zeros.
    for (let i = 0; i < srcMap.length; i++) if (srcMap[i] !== ZERO) expect(sha(readBlock(map, i))).toBe(sha(readBlock(srcMap, i)));
    expect(sha(readBlock(srcMap, srcMap.length - 1))).not.toBe(sha(new Uint8Array(BLOCK_SIZE)));
    expect(readBlock(map, srcMap.length).every((x) => x === 0)).toBe(true);
    expect(readBlock(map, map.length - 1).every((x) => x === 0)).toBe(true);

    // Nothing that was there changed: the seed's segments and blocks, the source's commit.
    for (const [k, v] of before) expect(store.get(k)).toBe(v);
  });
}
