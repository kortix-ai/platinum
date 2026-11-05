// The status page's dedup ratio, measured by the block sweep (sweep.ts
// HeadDedup): file bytes at the heads of live format 2 data volumes ÷ the raw
// bytes those heads reference, each distinct chunk once. Real Postgres, real
// gc.ts IO, an in-process S3. The fixtures are the three cases that bent the
// old figure (logical ÷ unique_bytes): a churny volume whose retained history
// outweighs its head, a fork, and a format 1 volume, beside volumes made from
// scratch that wrote the same files.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

type Obj = { body: Uint8Array; mtime: number };
const store = new Map<string, Obj>();
const gets: string[] = [];
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    const key = u.pathname.split('/').slice(2).map(decodeURIComponent).join('/');
    const nf = () => new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    if (req.method === 'GET' && !key) {
      const prefix = u.searchParams.get('prefix') ?? '';
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const items = keys.map((k) => `<Contents><Key>${k}</Key><LastModified>${new Date(store.get(k)!.mtime).toISOString()}</LastModified><ETag>"e"</ETag><Size>${store.get(k)!.body.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join('');
      return new Response(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>b</Name><Prefix>${prefix}</Prefix><KeyCount>${keys.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`);
    }
    const o = store.get(key);
    if (req.method === 'GET') gets.push(key);
    if (req.method === 'GET') return o ? new Response(o.body, { headers: { 'last-modified': new Date(o.mtime).toUTCString() } }) : nf();
    if (req.method === 'HEAD') return o ? new Response(null, { headers: { 'last-modified': new Date(o.mtime).toUTCString(), 'content-length': String(o.body.length) } }) : new Response(null, { status: 404 });
    if (req.method === 'DELETE') { store.delete(key); return new Response(null, { status: 204 }); }
    if (req.method === 'PUT') { store.set(key, { body: new Uint8Array(await req.arrayBuffer()), mtime: Date.now() }); return new Response(null); }
    return new Response(null, { status: 400 });
  },
});
process.env.PT_S3_BUCKET = `dedup-${crypto.randomUUID()}`;
process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${server.port}`;
process.env.PT_S3_REGION = 'test';
process.env.PT_S3_PREFIX = 'it';
process.env.PT_S3_ACCESS_KEY = 'test';
process.env.PT_S3_SECRET_KEY = 'test';

const pg = intPg();
const MiB = 1 << 20;
const CHUNK = 256 << 10; // four chunks a 1 MiB block
const STORED = 0.4; // what compression leaves of a pack
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const OLD = Date.now() - 100 * 3_600_000;
let org = '';
const orgs: string[] = [];
const P = () => `it/vol/${org}/`;
const ok = (kind: string, s: string) => `${P()}${kind}/${s.slice(0, 2)}/${s}`;
const crock = (n: number) => n.toString(32).toUpperCase().replace(/I/g, 'X').replace(/L/g, 'Y').replace(/O/g, 'Z').replace(/U/g, 'W').padStart(26, '0');
let seq = 0;
const vid = () => `vol_${crock(8_100_000 + ++seq)}`;
const cid = () => `vc_${crock(8_200_000 + ++seq)}`;

function mapSeg(blocks: string[]) {
  const b = Buffer.alloc(12 + blocks.length * 32);
  b.write('PTVM', 0, 'latin1'); b.writeUInt16LE(1, 4); b.writeUInt32LE(blocks.length, 8);
  blocks.forEach((s, i) => b.write(s, 12 + i * 32, 32, 'hex'));
  return new Uint8Array(b);
}
function indexRoot(page: string) {
  const b = Buffer.alloc(20 + 39 + 4);
  b.write('PTVI', 0, 'latin1'); b.writeUInt16LE(1, 4); b.writeUInt32LE(1, 16);
  b.writeUInt16LE(1, 20); b.write('k', 22); b.write(page, 23, 32, 'hex');
  return new Uint8Array(b);
}
/** A recipe as volimg EncodeRecipe writes it: every chunk in one pack, no spans. */
function recipe(pack: string, chunks: string[]) {
  const b = Buffer.alloc(12 + 32 + 4 + chunks.length * 60 + 4);
  b.write('PTVR', 0, 'latin1'); b.writeUInt16LE(1, 4); b.writeUInt32LE(1, 8);
  b.write(pack, 12, 32, 'hex');
  b.writeUInt32LE(chunks.length, 44);
  chunks.forEach((c, i) => {
    const at = 48 + i * 60;
    b.write(c, at, 32, 'hex');
    b.writeUInt32LE(Math.round(CHUNK * STORED), at + 44); // the frame's stored bytes (one chunk a frame)
    b.writeUInt32LE(CHUNK, at + 48);
    b.writeUInt32LE(CHUNK, at + 56);
  });
  return new Uint8Array(b);
}

/** A block of four chunks; its recipe names `pack`. */
type Block = { sha: string; chunks: string[]; pack: string };
const block = (name: string, chunks: string[], pack: string): Block => ({ sha: sha(`blk-${name}`), chunks, pack });
const chunks = (name: string) => [0, 1, 2, 3].map((j) => sha(`chunk-${name}-${j}`));
/** A pack holding `n` new chunks, stored compressed. */
function putPack(name: string, n: number) {
  const s = sha(`pack-${name}`);
  store.set(ok('packs', s), { body: new Uint8Array(Math.round(n * CHUNK * STORED)), mtime: OLD });
  return s;
}

async function volume(opts: { format: 1 | 2; logical: number; forkOf?: string; commits: Block[][] }) {
  const id = vid();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, forked_from_volume_id, created_at)
           VALUES (${id}, ${org}, ${id}, 'vol', 'vold', 'volume', 'available', 1, ${1024 * MiB}, ${opts.format}, ${opts.forkOf ?? null}, ${new Date(OLD + seq * 1000)})`;
  let head = '';
  for (const [c, blocks] of opts.commits.entries()) {
    const commit = cid();
    head = commit;
    const mapSha = sha(`map-${commit}`);
    const page = sha(`page-${commit}`);
    const image = new TextEncoder().encode(JSON.stringify({ v: 1, blockSize: MiB, sizeBytes: 1024 * MiB, segmentBlocks: 4096, segments: [mapSha] }));
    const dir = `${P()}${id}/commits/${commit}/`;
    store.set(`${dir}image.json`, { body: image, mtime: OLD });
    store.set(`${dir}index.bin`, { body: indexRoot(page), mtime: OLD });
    store.set(ok('maps', mapSha), { body: mapSeg(blocks.map((b) => b.sha)), mtime: OLD });
    store.set(ok('idx', page), { body: new Uint8Array(10), mtime: OLD });
    for (const b of blocks) {
      if (opts.format === 2) store.set(ok('recipes', b.sha), { body: recipe(b.pack, b.chunks), mtime: OLD });
      else store.set(ok('blocks', b.sha), { body: new Uint8Array(Math.round(MiB * STORED)), mtime: OLD });
    }
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, logical_bytes, s3_written, created_at)
             VALUES (${commit}, ${id}, ${org}, ${c + 1}, true, 'fast', 'system', ${sha(`i-${commit}`)}, ${sha(`x-${commit}`)}, ${1024 * MiB}, ${opts.logical}, true, ${new Date(OLD + seq * 1000)})`;
  }
  await pg`UPDATE volumes SET head_commit_id = ${head}, logical_bytes = ${opts.logical}, commit_seq = ${opts.commits.length} WHERE id = ${id}`;
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  orgs.push(org);
});
afterAll(async () => {
  server.stop(true);
  if (!DB_READY) return pg.end();
  for (const o of orgs) {
    await pg`DELETE FROM volume_commits WHERE org_id = ${o}`;
    await pg`DELETE FROM volumes WHERE org_id = ${o}`;
    await pg`DELETE FROM region_state WHERE key LIKE ${'%' + o}`;
    await cleanupOrg(pg, o);
  }
  await pg.end();
});

dbTest('the dedup ratio counts head bytes once, leaves out history, compression, forks and format 1', async () => {
  // A: four blocks, sixteen new chunks, 3.5 MiB of files.
  const aPack = putPack('a', 16);
  const a = [1, 2, 3, 4].map((i) => block(`a${i}`, chunks(`a${i}`), aPack));
  const A = await volume({ format: 2, logical: 3.5 * MiB, commits: [a] });
  // B1..B3, made from scratch: the same files written by other sessions. The
  // image lays them out elsewhere (other block shas) but they cut into the
  // same chunks; each adds one block of its own.
  for (const k of [1, 2, 3]) {
    const pack = putPack(`b${k}`, 4);
    const own = [1, 2, 3].map((i) => block(`b${k}-${i}`, chunks(`a${i}`), aPack));
    await volume({ format: 2, logical: 3.5 * MiB, commits: [[...own, block(`b${k}-4`, chunks(`b${k}`), pack)]] });
  }
  // F: a fork of A with one block more.
  const fPack = putPack('f', 4);
  await volume({ format: 2, logical: 4.5 * MiB, forkOf: A, commits: [[...a, block('f5', chunks('f5'), fPack)]] });
  // C: churny. Twenty retained commits, each rewriting its two blocks.
  const commits: Block[][] = [];
  for (let c = 0; c < 20; c++) {
    const pack = putPack(`c${c}`, 8);
    commits.push([block(`c${c}-1`, chunks(`c${c}-1`), pack), block(`c${c}-2`, chunks(`c${c}-2`), pack)]);
  }
  await volume({ format: 2, logical: 1.5 * MiB, commits });
  // D: format 1, two whole blocks.
  await volume({ format: 1, logical: 1.5 * MiB, commits: [[block('d1', [], ''), block('d2', [], '')]] });

  const { sweepOrg, sweepDedupKey } = await import('./gc');
  const r = await sweepOrg(org);
  expect(r.reason).toBeUndefined();

  // Old: logical ÷ unique_bytes (the bill: compressed, history included, every format).
  const [old] = await pg`SELECT sum(logical_bytes)::float8 / nullif(sum(unique_bytes), 0) AS ratio
    FROM volumes WHERE org_id = ${org} AND deleted_at IS NULL AND swept_at IS NOT NULL`;
  // New: from the sweep's figure.
  const [row] = await pg`SELECT value FROM region_state WHERE key = ${sweepDedupKey(org)}`;
  const d = row!.value as { own: { volumes: number; logical: number; raw: number; stored: number }; all: { volumes: number; logical: number; raw: number; stored: number }; sampleLevel: number };
  // Not forks: A + B1..B3 + C's head. A's 16 chunks, one block of each B, C's head's 8 chunks.
  // Stored: each chunk's share of its frame (compression leaves STORED of a chunk).
  const stored = (chunks: number) => chunks * Math.round(CHUNK * STORED);
  expect(d.own).toEqual({ volumes: 5, logical: 15.5 * MiB, raw: 9 * MiB, stored: stored(36) });
  // With forks: F adds its 4.5 MiB of files and one block.
  expect(d.all).toEqual({ volumes: 6, logical: 20 * MiB, raw: 10 * MiB, stored: stored(40) });
  expect(d.sampleLevel).toBe(0);

  const { queryVolumes } = await import('../status');
  const v = await queryVolumes();
  // Per fixture, the old figure (each volume's files ÷ its bill).
  for (const x of await pg`SELECT name, vol_format, forked_from_volume_id IS NOT NULL AS fork, logical_bytes, unique_bytes FROM volumes WHERE org_id = ${org} ORDER BY created_at`) {
    console.log(`[dedup fixture] ${x.name} format ${x.vol_format}${x.fork ? ' fork' : ''}: old ${(Number(x.logical_bytes) / Number(x.unique_bytes)).toFixed(2)}x`);
  }
  console.log(`[dedup fixture] old ${Number(old!.ratio).toFixed(2)}x -> new ${v.dedup_ratio}x (with forks ${(d.all.logical / d.all.raw).toFixed(2)}x)`);
  expect(v.dedup_ratio).toBe(1.72);
  // File bytes of every head, forks at full size, over their stored bytes: compression included.
  expect(v.storage_ratio).toBe(Math.round((20 * MiB / stored(40)) * 100) / 100);
  // The old figure fell under the new one: C's history and format 1 drag it down.
  expect(Number(old!.ratio)).toBeLessThan(1.2);

  // The next run: unchanged heads come from their records, not their images.
  gets.length = 0;
  const r2 = await sweepOrg(org, { now: Date.now() + 1000 });
  expect(r2.reason).toBeUndefined();
  expect(gets.filter((k) => k.endsWith('/image.json'))).toEqual([]);
  const [row2] = await pg`SELECT value FROM region_state WHERE key = ${sweepDedupKey(org)}`;
  expect((row2!.value as typeof d).own).toEqual(d.own);
}, 60_000);


dbTest('an org past the slice threshold is measured across slices, and its census sums to its bill', async () => {
  org = await makeOrg(pg);
  orgs.push(org);
  // The first test's figure would join the status aggregate below.
  for (const o of orgs.slice(0, -1)) await pg`DELETE FROM region_state WHERE key LIKE ${'vol.gc.dedup.org.' + o}`;
  // Six volumes of two blocks: one block they all share (one pack), one each
  // (a pack each), 2 MiB of files apiece.
  const sharedPack = putPack('s', 4);
  const shared = block('s', chunks('s'), sharedPack);
  for (let k = 1; k <= 6; k++) {
    await volume({ format: 2, logical: 2 * MiB, commits: [[shared, block(`o${k}`, chunks(`o${k}`), putPack(`o${k}`, 4))]] });
  }
  const { sweepOrg, sweepDedupKey } = await import('./gc');
  // Sliced, with room to measure three heads: each call stops after one pass
  // of shards, the next resumes. The figure comes from the first call and
  // rides in the progress to the last.
  let calls = 0;
  for (let r = await sweepOrg(org, { sliceMs: 1, headSampleMax: 3 }); ; r = await sweepOrg(org, { sliceMs: 1, headSampleMax: 3 })) {
    calls++;
    expect(r.reason).toBeUndefined();
    if (!r.paused) break;
    expect(calls).toBeLessThan(40);
  }
  expect(calls).toBeGreaterThan(1);
  const [row] = await pg`SELECT value FROM region_state WHERE key = ${sweepDedupKey(org)}`;
  const d = row!.value as any;
  const pack = Math.round(4 * CHUNK * STORED);
  const stored = 16 * Math.round(CHUNK * STORED); // the shared block and three of their own, 4 chunks each
  expect(d.sample).toEqual({ heads: 3, of: 6 });
  expect(d.all).toEqual({ volumes: 3, logical: 6 * MiB, raw: 4 * MiB, stored });
  expect(d.sampleLevel).toBe(0);

  // The census: every object listed lands in a kind, and the kinds' billed bytes are the bill.
  const c = d.census;
  const [bill] = await pg`SELECT sum(unique_bytes)::float8 AS n FROM volumes WHERE org_id = ${org}`;
  const kinds = Object.entries(c.kinds) as Array<[string, { objects: number; billed: number; held: number; unreferenced: number; atHead?: number }]>;
  expect(kinds.reduce((n, [, k]) => n + k.billed, 0)).toBe(c.billed);
  expect(c.billed).toBe(Number(bill!.n));
  expect(c.billedHeads).toBe(c.billed); // every volume is a format 2 data volume
  expect(c.logical).toBe(12 * MiB);
  expect(c.kinds.packs.objects).toBe(7);
  expect(c.kinds.packs.billed).toBe(7 * pack);
  // Of those packs, the shared one and the three measured heads' own.
  expect(c.kinds.packs.atHead).toBe(4 * pack);
  expect(c.kinds.recipes.objects).toBe(7);
  expect(c.kinds.maps.objects).toBe(6);
  expect(c.heads).toEqual({ measured: 3, of: 6 });
  expect(kinds.every(([, k]) => k.held === 0 && k.unreferenced === 0)).toBe(true);

  // The status page's two ratios, side by side.
  const { queryVolumes } = await import('../status');
  const v = await queryVolumes();
  // Other suites' orgs may have left figures: the ratios are over all of them.
  const [agg] = await pg`SELECT sum((value->'all'->>'logical')::float8) FILTER (WHERE value->'all'->>'stored' IS NOT NULL) AS sl,
      sum((value->'all'->>'stored')::float8) AS ss,
      sum((value->'census'->>'logical')::float8) FILTER (WHERE (value->'census'->>'billed')::float8 > 0) AS bl,
      sum((value->'census'->>'billed')::float8) AS bb
    FROM region_state WHERE key LIKE 'vol.gc.dedup.org.%' AND updated_at > now() - interval '14 days'`;
  expect(v.storage_ratio).toBe(Math.round((Number(agg!.sl) / Number(agg!.ss)) * 100) / 100);
  expect(v.bill_ratio).toBe(Math.round((Number(agg!.bl) / Number(agg!.bb)) * 100) / 100);
  expect(Number(agg!.ss)).toBeGreaterThanOrEqual(stored);

  // A call that is not sliced measures every head, and the sample goes.
  const r3 = await sweepOrg(org, { now: Date.now() + 1000 });
  expect(r3.reason).toBeUndefined();
  const [row3] = await pg`SELECT value FROM region_state WHERE key = ${sweepDedupKey(org)}`;
  const d3 = row3!.value as any;
  expect(d3.sample).toBeUndefined();
  expect(d3.all.volumes).toBe(6);
  expect(d3.all.raw).toBe(7 * MiB);
  expect(d3.census.kinds.packs.atHead).toBe(7 * pack);
}, 120_000);

dbTest('a run resumed and re-measured keeps no blended at-head split, and a census-only sweep keeps the last figure', async () => {
  org = await makeOrg(pg);
  orgs.push(org);
  const sharedPack = putPack('s2', 4);
  const shared = block('s2', chunks('s2'), sharedPack);
  for (let k = 1; k <= 4; k++) await volume({ format: 2, logical: 2 * MiB, commits: [[shared, block(`p${k}`, chunks(`p${k}`), putPack(`p${k}`, 4))]] });
  const { sweepOrg, sweepDedupKey } = await import('./gc');
  // One slice, sampled; then a call that is not sliced resumes the run and measures every head.
  const r1 = await sweepOrg(org, { sliceMs: 1, headSampleMax: 2 });
  expect(r1.paused).toBe(true);
  const r2 = await sweepOrg(org);
  expect(r2.reason).toBeUndefined();
  expect(r2.paused).toBeUndefined();
  const [row] = await pg`SELECT value FROM region_state WHERE key = ${sweepDedupKey(org)}`;
  const d = row!.value as any;
  expect(d.sample).toBeUndefined();
  expect(d.all.volumes).toBe(4);
  const [bill] = await pg`SELECT sum(unique_bytes)::float8 AS n FROM volumes WHERE org_id = ${org}`;
  expect(d.census.billed).toBe(Number(bill!.n));
  for (const k of Object.values(d.census.kinds) as any[]) expect(k.atHead).toBeUndefined();

  // An org with no format 2 volume yields a census and no figure: the row's last figure stays.
  org = await makeOrg(pg);
  orgs.push(org);
  await volume({ format: 1, logical: MiB, commits: [[block('f1', [], '')]] });
  await pg`INSERT INTO region_state (key, value) VALUES (${sweepDedupKey(org)}, ${pg.json({ own: { volumes: 1, logical: 5, raw: 1, stored: 1 }, all: { volumes: 1, logical: 5, raw: 1, stored: 1 }, sampleLevel: 0, at: 1 })})`;
  const r3 = await sweepOrg(org);
  expect(r3.reason).toBeUndefined();
  const [row3] = await pg`SELECT value FROM region_state WHERE key = ${sweepDedupKey(org)}`;
  const d3 = row3!.value as any;
  expect(d3.own.logical).toBe(5);
  expect(d3.census.logical).toBe(MiB);
}, 120_000);
