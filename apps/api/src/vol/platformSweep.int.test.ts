// The _platform sweep end to end (gc.ts sweepPlatform, runPlatformSweepIfDue)
// against a real schema: every org's volumes walked through that org's own
// sweep IO (orgSweepIO), the seed dirs listed, an in-process S3. Off by
// default; a dry run changes nothing and says what a real run quarantines; a
// capped run quarantines at most its cap; and a restore of an expired commit
// that named a quarantined seed object puts it back (claimCommitObjects).
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

type Obj = { body: Uint8Array; mtime: number };
const store = new Map<string, Obj>();
const sec = (ms: number) => Math.floor(ms / 1000) * 1000;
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
    if (req.method === 'GET') return o ? new Response(o.body, { headers: { 'last-modified': new Date(o.mtime).toUTCString() } }) : nf();
    if (req.method === 'HEAD') return o ? new Response(null, { headers: { 'last-modified': new Date(o.mtime).toUTCString(), 'content-length': String(o.body.length) } }) : new Response(null, { status: 404 });
    if (req.method === 'DELETE') { store.delete(key); return new Response(null, { status: 204 }); }
    if (req.method === 'PUT') {
      const src = req.headers.get('x-amz-copy-source');
      if (src) {
        const s = store.get(decodeURIComponent(src.replace(/^\/[^/]+\//, '')));
        if (!s) return nf();
        store.set(key, { body: s.body, mtime: sec(Date.now()) });
        return new Response('<CopyObjectResult></CopyObjectResult>');
      }
      store.set(key, { body: new Uint8Array(await req.arrayBuffer()), mtime: sec(Date.now()) });
      return new Response(null);
    }
    return new Response(null, { status: 400 });
  },
});
process.env.PT_S3_BUCKET = `platform-${crypto.randomUUID()}`;
process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${server.port}`;
process.env.PT_S3_REGION = 'test';
process.env.PT_S3_PREFIX = 'it';
process.env.PT_S3_ACCESS_KEY = 'test';
process.env.PT_S3_SECRET_KEY = 'test';

const pg = intPg();
const by = 'platformSweep.int';
const H = 3_600_000;
const OLD = sec(Date.now()) - 100 * H;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const B = (n: string) => sha(`blk-${n}`);
const M = (n: string) => sha(`map-${n}`);
const X = (n: string) => sha(`page-${n}`);
const crock = (n: number) => n.toString(32).toUpperCase().replace(/I/g, 'X').replace(/L/g, 'Y').replace(/O/g, 'Z').replace(/U/g, 'W').padStart(26, '0');
const VOL = `vol_${crock(8_100_000)}`;
const C1 = `vc_${crock(8_200_001)}`;
const C0 = `vc_${crock(8_200_000)}`;
let org = '';
const PL = 'it/vol/_platform/';
const pk = (kind: string, s: string) => `${PL}${kind}/${s.slice(0, 2)}/${s}`;
const tk = (kind: string, s: string) => `${PL}trash/${kind}/${s}`;
const ok = (kind: string, s: string) => `it/vol/${org}/${kind}/${s.slice(0, 2)}/${s}`;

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
const image = (segments: string[]) => new TextEncoder().encode(JSON.stringify({ v: 1, blockSize: 1048576, sizeBytes: 1073741824, segmentBlocks: 4096, segments }));
const put = (key: string, body: Uint8Array, mtime = OLD) => store.set(key, { body, mtime });

/** Reclaimable: the retired seed's D4, its map D2 and page `dead`. */
const RECLAIM = [pk('blocks', B('D4')), pk('maps', M('D2')), pk('idx', X('dead'))];
const LIVE = [pk('blocks', B('L1')), pk('maps', M('L')), pk('idx', X('live')), pk('blocks', B('D1')), pk('blocks', B('D2')), pk('maps', M('D1')), pk('blocks', B('D3'))];

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  // A live seed (its dir is there) and a retired one (its dir is gone).
  put(pk('maps', M('L')), mapSeg([B('L1')])); put(pk('blocks', B('L1')), new Uint8Array(64)); put(pk('idx', X('live')), new Uint8Array(8));
  put(`${PL}rootfs/live-000000000000-10/image.json`, image([M('L')]));
  put(`${PL}rootfs/live-000000000000-10/index.bin`, indexRoot(X('live')));
  put(pk('maps', M('D1')), mapSeg([B('D1'), B('D2')])); put(pk('maps', M('D2')), mapSeg([B('D3'), B('D4')]));
  for (const b of ['D1', 'D2', 'D3', 'D4']) put(pk('blocks', B(b)), new Uint8Array(64));
  put(pk('idx', X('dead')), new Uint8Array(8));
  // The root volume made from the retired seed: its head names the seed's D1
  // and its own A, rewritten from the seed's D2, which still names D3.
  put(ok('maps', M('A')), mapSeg([B('D3'), B('ownA')])); put(ok('blocks', B('ownA')), new Uint8Array(64)); put(ok('idx', X('rv')), new Uint8Array(8));
  const dir = (c: string) => `it/vol/${org}/${VOL}/commits/${c}/`;
  put(`${dir(C1)}image.json`, image([M('D1'), M('A')])); put(`${dir(C1)}index.bin`, indexRoot(X('rv')));
  // An expired commit: the seed's image as the volume started.
  put(`${dir(C0)}image.json`, image([M('D1'), M('D2')])); put(`${dir(C0)}index.bin`, indexRoot(X('dead')));
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, mount_path, created_at)
           VALUES (${VOL}, ${org}, 'root-test', 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, '/', ${new Date(OLD)})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at, expired_at)
           VALUES (${C0}, ${VOL}, ${org}, 1, true, 'init', 'system', ${sha('i0')}, ${sha('x0')}, 1073741824, true, ${new Date(OLD)}, now())`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at)
           VALUES (${C1}, ${VOL}, ${org}, 2, true, 'fast', 'system', ${sha('i1')}, ${sha('x1')}, 1073741824, true, ${new Date(OLD + 1000)})`;
  await pg`UPDATE volumes SET head_commit_id = ${C1} WHERE id = ${VOL}`;
});
afterAll(async () => {
  server.stop(true);
  if (!DB_READY) return pg.end();
  const { resetConfig, K } = await import('../config');
  for (const k of [K.VOL_PLATFORM_SWEEP, K.VOL_PLATFORM_SWEEP_MAX_QUARANTINE]) await resetConfig(k, by).catch(() => {});
  await pg`DELETE FROM volume_commits WHERE org_id = ${org}`;
  await pg`DELETE FROM volumes WHERE org_id = ${org}`;
  await pg`DELETE FROM region_state WHERE key LIKE 'vol.gc.platform_sweep%' OR key LIKE ${'vol.gc.block_sweep.org.' + org}`;
  await cleanupOrg(pg, org);
  await pg.end();
});

const snapshot = () => new Map([...store].map(([k, v]) => [k, v.mtime]));

dbTest('off by default: nothing runs, nothing is read', async () => {
  const gc = await import('./gc');
  const before = snapshot();
  expect(await gc.runPlatformSweepIfDue()).toBeNull();
  expect(snapshot()).toEqual(before);
});

dbTest('a dry run changes nothing and names what a real run quarantines', async () => {
  const gc = await import('./gc');
  const before = snapshot();
  const r = await gc.sweepPlatform({ dryRun: true, shards: 16 });
  expect(r.reason).toBeUndefined();
  expect(r.ran).toBe(true);
  expect(r.roots).toBe(1);
  expect(r.wouldQuarantine!.objects).toBe(RECLAIM.length);
  expect(r.wouldQuarantine!.kinds).toEqual({ blocks: { objects: 1, bytes: 64 }, maps: { objects: 1, bytes: store.get(pk('maps', M('D2')))!.body.length }, idx: { objects: 1, bytes: 8 } });
  expect(snapshot()).toEqual(before);
});

dbTest('the due runner: dry_run records what it found, once per interval; on with a cap quarantines at most the cap', async () => {
  const gc = await import('./gc');
  const { setConfig, K } = await import('../config');
  await setConfig(K.VOL_PLATFORM_SWEEP, 'dry_run', by);
  const before = snapshot();
  const r = await gc.runPlatformSweepIfDue();
  expect(r?.dryRun).toBe(true);
  expect(snapshot()).toEqual(before);
  const st = await gc.readLoop(gc.PLATFORM_SWEEP_STATE);
  expect(st.mode).toBe('dry_run');
  expect(st.result?.wouldQuarantine?.objects).toBe(RECLAIM.length);
  expect(await gc.runPlatformSweepIfDue()).toBeNull(); // not due again for vol.gc.platform_sweep_days

  // on, capped at 1: due at once (the mode changed), one object quarantined.
  await setConfig(K.VOL_PLATFORM_SWEEP, 'on', by);
  await setConfig(K.VOL_PLATFORM_SWEEP_MAX_QUARANTINE, 1, by);
  const capped = await gc.runPlatformSweepIfDue();
  expect(capped?.dryRun).toBe(false);
  expect(capped?.quarantined).toBe(1);
  expect(capped?.capped).toBe(RECLAIM.length - 1);
  expect(RECLAIM.filter((k) => !store.has(k)).length).toBe(1);
  for (const k of LIVE) expect(store.has(k)).toBe(true);

  // Uncapped (0): the rest, and every live object still in place.
  await setConfig(K.VOL_PLATFORM_SWEEP_MAX_QUARANTINE, 0, by);
  const rest = await gc.runPlatformSweepIfDue();
  expect(rest?.quarantined).toBe(RECLAIM.length - 1);
  for (const k of RECLAIM) expect(store.has(k)).toBe(false);
  for (const k of RECLAIM) expect(store.has(`${PL}trash/${k.split('/').slice(3, 4)[0]}/${k.slice(k.lastIndexOf('/') + 1)}`)).toBe(true);
  for (const k of LIVE) expect(store.has(k)).toBe(true);
  // The org's own objects were never candidates.
  expect(store.has(ok('blocks', B('ownA')))).toBe(true);
  expect(store.has(ok('maps', M('A')))).toBe(true);
});

dbTest('a restore of an expired commit that named quarantined seed objects puts them back', async () => {
  const gc = await import('./gc');
  // The previous test quarantined D2 (map), D4 and the page; the expired
  // commit C0 names all three.
  for (const k of RECLAIM) expect(store.has(k)).toBe(false);
  const [c0] = await pg`SELECT id, expired_at AS "expiredAt", purged_at AS "purgedAt", image_sha AS "imageSha", index_sha AS "indexSha" FROM volume_commits WHERE id = ${C0}`;
  const out = await gc.claimCommitObjects({ id: VOL, orgId: org }, c0 as any);
  expect(out.resurrected).toBe(3);
  for (const k of RECLAIM) expect(store.has(k)).toBe(true);
  expect(store.has(tk('blocks', B('D4')))).toBe(true); // the trash copy goes with the next sweep's trash pass
  const [after] = await pg`SELECT expired_at FROM volume_commits WHERE id = ${C0}`;
  expect(after.expired_at).toBeNull();
});
