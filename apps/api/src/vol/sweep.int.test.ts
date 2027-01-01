// The block sweep reads each volume's recorded reach instead of re-walking
// unchanged commits. The costly regression is a record that hides a live
// block (deleted) or that is used after the volume's roots changed. Real
// Postgres, real gc.ts IO, an in-process S3 that counts its requests.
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
    const sec = () => Math.floor(Date.now() / 1000) * 1000;
    if (req.method === 'GET' && !key) {
      const prefix = u.searchParams.get('prefix') ?? '';
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const items = keys.map((k) => `<Contents><Key>${k}</Key><LastModified>${new Date(store.get(k)!.mtime).toISOString()}</LastModified><ETag>"e"</ETag><Size>${store.get(k)!.body.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join('');
      return new Response(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>b</Name><Prefix>${prefix}</Prefix><KeyCount>${keys.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`);
    }
    const o = store.get(key);
    if (req.method === 'GET') { gets.push(key); return o ? new Response(o.body, { headers: { 'last-modified': new Date(o.mtime).toUTCString() } }) : nf(); }
    if (req.method === 'HEAD') return o ? new Response(null, { headers: { 'last-modified': new Date(o.mtime).toUTCString(), 'content-length': String(o.body.length) } }) : new Response(null, { status: 404 });
    if (req.method === 'DELETE') { store.delete(key); return new Response(null, { status: 204 }); }
    if (req.method === 'PUT') {
      const src = req.headers.get('x-amz-copy-source');
      if (src) {
        const s = store.get(decodeURIComponent(src.replace(/^\/[^/]+\//, '')));
        if (!s) return nf();
        store.set(key, { body: s.body, mtime: sec() });
        return new Response('<CopyObjectResult></CopyObjectResult>');
      }
      store.set(key, { body: new Uint8Array(await req.arrayBuffer()), mtime: sec() });
      return new Response(null);
    }
    return new Response(null, { status: 400 });
  },
});
process.env.PT_S3_BUCKET = `sweep-${crypto.randomUUID()}`;
process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${server.port}`;
process.env.PT_S3_REGION = 'test';
process.env.PT_S3_PREFIX = 'it';
process.env.PT_S3_ACCESS_KEY = 'test';
process.env.PT_S3_SECRET_KEY = 'test';

const pg = intPg();
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const OLD = Math.floor(Date.now() / 1000) * 1000 - 100 * 3_600_000;
let org = '';
const P = () => `it/vol/${org}/`;
const ok = (kind: string, s: string) => `${P()}${kind}/${s.slice(0, 2)}/${s}`;
const crock = (n: number) => n.toString(32).toUpperCase().replace(/I/g, 'X').replace(/L/g, 'Y').replace(/O/g, 'Z').replace(/U/g, 'W').padStart(26, '0');
const volId = (v: number) => `vol_${crock(v + 7_000_000)}`;
const commitId = (v: number, c: number) => `vc_${crock(v * 100 + c + 9_000_000)}`;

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
/** Commit c of volume v: shared base blocks plus two of its own. */
const blocksOf = (v: number, c: number) => [sha(`base-${v % 3}`), sha(`own-${v}-${c}-0`), sha(`own-${v}-${c}-1`)];
async function addCommit(v: number, c: number) {
  const blocks = blocksOf(v, c);
  const map = mapSeg(blocks);
  const mapSha = sha(`map-${v}-${c}`);
  const page = sha(`page-${v}-${c}`);
  const image = new TextEncoder().encode(JSON.stringify({ v: 1, blockSize: 1048576, sizeBytes: 1073741824, segmentBlocks: 4096, segments: [mapSha] }));
  const dir = `${P()}${volId(v)}/commits/${commitId(v, c)}/`;
  store.set(`${dir}image.json`, { body: image, mtime: OLD });
  store.set(`${dir}index.bin`, { body: indexRoot(page), mtime: OLD });
  store.set(ok('maps', mapSha), { body: map, mtime: OLD });
  store.set(ok('idx', page), { body: new Uint8Array(10), mtime: OLD });
  for (const b of blocks) store.set(ok('blocks', b), { body: new Uint8Array(100), mtime: OLD });
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at)
           VALUES (${commitId(v, c)}, ${volId(v)}, ${org}, ${c + 1}, true, 'fast', 'system', ${sha(`i-${v}-${c}`)}, ${sha(`x-${v}-${c}`)}, 1073741824, true, ${new Date(OLD + c * 1000)})`;
}
const rootReads = () => gets.filter((k) => k.endsWith('/image.json')).length;
const N = 12;

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  for (let v = 0; v < N; v++) {
    await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, created_at)
             VALUES (${volId(v)}, ${org}, ${`v${v}`}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, ${new Date(OLD + v * 1000)})`;
    for (let c = 0; c < 3; c++) await addCommit(v, c);
    store.set(ok('blocks', sha(`garbage-${v}`)), { body: new Uint8Array(100), mtime: OLD });
  }
});
afterAll(async () => {
  server.stop(true);
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_merge_jobs WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${org})`;
  await pg`DELETE FROM volume_mounts WHERE org_id = ${org}`;
  await pg`DELETE FROM volume_commits WHERE org_id = ${org}`;
  await pg`DELETE FROM volumes WHERE org_id = ${org}`;
  await pg`DELETE FROM region_state WHERE key = ${'vol.gc.block_sweep.org.' + org}`;
  await cleanupOrg(pg, org);
  await pg.end();
});

/** Every object a retained commit of `retained` reaches is still at its key. */
function assertLive(retained: Array<[number, number]>) {
  for (const [v, c] of retained) {
    for (const b of blocksOf(v, c)) expect(store.has(ok('blocks', b))).toBe(true);
    expect(store.has(ok('maps', sha(`map-${v}-${c}`)))).toBe(true);
    expect(store.has(ok('idx', sha(`page-${v}-${c}`)))).toBe(true);
  }
}

dbTest('the sweep re-walks only volumes whose roots changed, and a recorded reach never hides a live block', async () => {
  const { sweepOrg } = await import('./gc');
  const all = () => Array.from({ length: N }, (_, v) => [0, 1, 2].map((c) => [v, c] as [number, number])).flat();

  // Cold: every root walked once (not once per pass), garbage quarantined, bills set.
  const r1 = await sweepOrg(org);
  expect(r1.reason).toBeUndefined();
  expect(rootReads()).toBe(N * 3);
  expect(r1.quarantined).toBe(N);
  assertLive(all());
  const billed = await pg`SELECT count(*)::int AS n FROM volumes WHERE org_id = ${org} AND unique_bytes > 0`;
  expect(billed[0]!.n).toBe(N);

  // Unchanged: no root is read again.
  gets.length = 0;
  const r2 = await sweepOrg(org, { now: Date.now() + 1000 });
  expect(r2.reason).toBeUndefined();
  expect(rootReads()).toBe(0);
  assertLive(all());

  // Volume 0 gains a commit, volume 1 loses its oldest, volume 2's record is torn.
  await addCommit(0, 3);
  await pg`UPDATE volume_commits SET expired_at = now() WHERE id = ${commitId(1, 0)}`;
  const rk = `${P()}${volId(2)}/sweep-reach.bin`;
  store.set(rk, { body: store.get(rk)!.body.slice(0, 40), mtime: OLD });
  gets.length = 0;
  const r3 = await sweepOrg(org, { now: Date.now() + 2000 });
  expect(r3.reason).toBeUndefined();
  // 1 new root on volume 0, volume 1's two left, volume 2's three.
  expect(rootReads()).toBe(1 + 2 + 3);
  assertLive([...all().filter(([v, c]) => !(v === 1 && c === 0)), [0, 3]]);
  // What only the expired commit reached is reclaimed; the shared base is not.
  expect(store.has(ok('blocks', sha('own-1-0-0')))).toBe(false);
  expect(store.has(ok('maps', sha('map-1-0')))).toBe(false);
  expect(store.has(ok('blocks', sha('base-1')))).toBe(true);
}, 60_000);

dbTest('a sub_path image derived again with other bytes at the same key is walked, not served from the recorded reach', async () => {
  const { sweepOrg } = await import('./gc');
  const v = 4;
  const sub = '/data';
  const dir = `${P()}${volId(v)}/sub/${commitId(v, 2)}/${sha(sub)}/`;
  // A derived image: its own map (of the commit's blocks) and its own page.
  const derive = async (gen: number) => {
    const mapSha = sha(`submap-${gen}`);
    const page = sha(`subpage-${gen}`);
    const image = new TextEncoder().encode(JSON.stringify({ v: 1, blockSize: 1048576, sizeBytes: 1073741824, segmentBlocks: 4096, segments: [mapSha] }));
    store.set(`${dir}image.json`, { body: image, mtime: OLD });
    store.set(`${dir}index.bin`, { body: indexRoot(page), mtime: OLD });
    store.set(ok('maps', mapSha), { body: mapSeg(blocksOf(v, 2)), mtime: OLD });
    store.set(ok('idx', page), { body: new Uint8Array(10), mtime: OLD });
    await pg`INSERT INTO volume_subimages (volume_id, commit_id, sub_path, image_sha, index_sha, size_bytes)
             VALUES (${volId(v)}, ${commitId(v, 2)}, ${sub}, ${sha(`subimage-${gen}`)}, ${sha(`subindex-${gen}`)}, 1073741824)
             ON CONFLICT (volume_id, commit_id, sub_path) DO UPDATE SET image_sha = EXCLUDED.image_sha, index_sha = EXCLUDED.index_sha`;
    return { mapSha, page };
  };
  const first = await derive(1);
  const r1 = await sweepOrg(org, { now: Date.now() + 3000 });
  expect(r1.reason).toBeUndefined();
  expect(store.has(ok('maps', first.mapSha))).toBe(true);

  // Derived again (the first build's root objects replaced in place): the
  // first build's map and page are garbage now, the second's are live.
  const second = await derive(2);
  gets.length = 0;
  const r2 = await sweepOrg(org, { now: Date.now() + 4000 });
  expect(r2.reason).toBeUndefined();
  // Walked: its roots were read again, not taken from the record.
  expect(gets).toContain(`${dir}image.json`);
  // Past the trash window as well: nothing of the live build is in trash or gone.
  const r3 = await sweepOrg(org, { now: Date.now() + 49 * 3_600_000 });
  expect(r3.reason).toBeUndefined();
  expect(store.has(ok('maps', second.mapSha))).toBe(true);
  expect(store.has(ok('idx', second.page))).toBe(true);
  expect(store.has(ok('maps', first.mapSha))).toBe(false);
  await pg`DELETE FROM volume_subimages WHERE volume_id = ${volId(v)}`;
}, 60_000);

dbTest('what an fsync-class mount acknowledged and no commit holds survives the sweep and the trash window', async () => {
  const { sweepOrg } = await import('./gc');
  const v = 50;
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, durability, created_at)
           VALUES (${volId(v)}, ${org}, ${`v${v}`}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, 'fsync', ${new Date(OLD)})`;
  // One acknowledged flush (epoch 1) of mount mnt_x generation 2: its link,
  // its manifest and the block it names, all old and reached by no commit.
  const blk = sha('flushed-block');
  const mf = new TextEncoder().encode(JSON.stringify({ v: 1, volumeId: volId(v), mountId: 'mnt_x', generation: 2, seq: 1, epoch: 1, blocks: { 0: blk } }));
  const mfSha = createHash('sha256').update(mf).digest('hex');
  store.set(ok('blocks', mfSha), { body: mf, mtime: OLD });
  store.set(ok('blocks', blk), { body: new Uint8Array(100), mtime: OLD });
  store.set(`${P()}${volId(v)}/flushchain/mnt_x/g2/${'1'.padStart(20, '0')}`,
    { body: new TextEncoder().encode(JSON.stringify({ v: 1, kind: 'flush', seq: 1, head: mfSha, epoch: 1 })), mtime: OLD });
  try {
    const r1 = await sweepOrg(org, { now: Date.now() + 6000 });
    expect(r1.reason).toBeUndefined();
    const r2 = await sweepOrg(org, { now: Date.now() + 50 * 3_600_000 });
    expect(r2.reason).toBeUndefined();
    expect(store.has(ok('blocks', mfSha))).toBe(true);
    expect(store.has(ok('blocks', blk))).toBe(true);
  } finally {
    await pg`DELETE FROM volumes WHERE id = ${volId(v)}`;
  }
}, 60_000);

// A one-writer disk goes from sandbox to sandbox, and the next one can save every few seconds: an hour later what the one
// before left was neither among the newest 50 nor the newest of its ten minutes, and there was no way back to it.
dbTest('what a one-writer mount left can be restored after the expiry, the purge and the sweep, whatever the next one wrote', async () => {
  const { retainVolume, runRetention, sweepOrg } = await import('./gc');
  const { restoreVolume, resolveRef, resolveVolume } = await import('./service');
  const { submitCommit } = await import('./commits');
  const H = 3_600_000, v = 90, vol = volId(v), save = (c: number) => commitId(v, c);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, head_commit_id, commit_seq)
           VALUES (${vol}, ${org}, 'handed-over', 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, ${save(60)}, 61)`;
  for (let c = 0; c <= 60; c++) await addCommit(v, c);
  // One a second from the start of ten minutes.
  await pg`UPDATE volume_commits SET created_at = to_timestamp(floor(${OLD / 1000}::float8 / 600) * 600 + seq) WHERE volume_id = ${vol}`;
  // Each restarted since it was given the disk, so its row no longer names what the one before left.
  const mount = async (id: string, began: number, left: number, endedAgo: string) => pg`
    INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, mount_path, generation, mounted_commit_id, base_commit_id, state, exclusive, created_at, unmounted_at)
    VALUES (${id}, ${vol}, ${org}, ${`sbx_${id}`}, '/data', 1, ${save(began)}, ${save(left)}, 'unmounted', true, now() - ${endedAgo}::interval - interval '1 minute', now() - ${endedAgo}::interval)`;
  await mount('vm_1st', 0, 5, '99 hours');
  await mount('vm_2nd', 7, 8, '98 hours');
  await mount('vm_3rd', 55, 60, '97 hours');
  // A save of the second that comes too late is kept aside: it is not what that one left the disk at.
  const late = await submitCommit({ volumeId: vol, commitId: commitId(v, 99), baseCommitId: save(8), mountId: 'vm_2nd', generation: 1, hostId: null, imageSha: sha('late'), indexSha: sha('late-x'),
    sizeBytes: 1073741824, logicalBytes: 0, fileCount: 0, authorKind: 'sandbox' });
  expect(late.outcome).toBe('queued');
  for (const f of ['image.json', 'index.bin']) store.set(`${P()}${vol}/commits/${commitId(v, 99)}/${f}`, store.get(`${P()}${vol}/commits/${save(8)}/${f}`)!);

  // This volume only: the tests above expired saves by hand, and the pass would take that back.
  for (const at of [0, 49 * H]) await runRetention(Date.now() + at, async (id, now, d) => (id === vol ? retainVolume(id, now, d) : 0));
  // Later than any sweep above.
  for (const at of [60 * H, 120 * H]) expect((await sweepOrg(org, { now: Date.now() + at })).reason).toBeUndefined();
  // They did run: the saves around those two are gone.
  for (const c of [4, 6, 9]) expect(store.has(ok('blocks', sha(`own-${v}-${c}-0`)))).toBe(false);

  for (const c of [5, 8]) {
    const disk = (await resolveVolume(org, vol))!, way = await resolveRef(disk, save(c));
    expect(way?.id).toBe(save(c));
    const back = await restoreVolume(disk, way!, { kind: 'user', id: 'u' } as any);
    expect((await resolveVolume(org, vol))!.headCommitId).toBe(back.id);
    expect(store.has(`${P()}${vol}/commits/${back.id}/image.json`)).toBe(true);
  }
  assertLive([[v, 5], [v, 8]]);
}, 60_000);

dbTest('that is for 7 days, for the last 20 such saves of a volume, and for one-writer mounts only', async () => {
  const { pinnedCommitIds } = await import('./gc');
  const v = 91, vol = volId(v);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format) VALUES (${vol}, ${org}, 'many-hands', 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1)`;
  let n = 0;
  const ended = (left: string, hoursAgo: number, exclusive = true) => pg`
    INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, mount_path, generation, base_commit_id, state, exclusive, unmounted_at)
    VALUES (${`vm_${v}_${n}`}, ${vol}, ${org}, ${`sbx_${v}_${n++}`}, '/data', 1, ${left}, 'unmounted', ${exclusive}, now() - make_interval(hours => ${hoursAgo}))`;
  await ended('plain', 1, false);
  await ended('week-old', 7 * 24 + 1);
  expect(await pinnedCommitIds(vol)).toEqual(new Set());
  await ended('almost', 7 * 24 - 1);
  expect(await pinnedCommitIds(vol)).toEqual(new Set(['almost']));
  // Two that left the same save count once.
  for (let h = 1; h <= 21; h++) for (const _ of [0, 1]) await ended(`left-${h}`, h);
  expect(await pinnedCommitIds(vol)).toEqual(new Set(Array.from({ length: 20 }, (_, i) => `left-${i + 1}`)));
});
