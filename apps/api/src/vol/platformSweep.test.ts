// The _platform sweep's reference rule (platformSweep.ts), run by the real
// engine (sweep.ts) over an in-process S3. A _platform object is live when a
// seed or empty image dir names it, or when a retained commit of ANY volume of
// ANY org names it, directly or through one of that org's own map segments.
// The costly mistake is the obvious rule "a seed's blocks are live while the
// seed is": a root volume made from a retired seed still reads them, through
// the seed's segments it never rewrote and through its own segments that name
// the seed blocks it never wrote. Its guest would read nothing (hosts do not
// look in _platform's trash before the fallback this PR adds).
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';

type Obj = { body: Uint8Array; mtime: number };
const store = new Map<string, Obj>();
/** Keys a deduping writer refreshes between the sweep's listing and its re-stat (a seed build reusing a block). */
const claimed = new Set<string>();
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
    if (req.method === 'PUT') { store.set(key, { body: new Uint8Array(await req.arrayBuffer()), mtime: sec(Date.now()) }); return new Response(null); }
    return new Response(null, { status: 400 });
  },
});
process.env.PT_S3_BUCKET = `platform-sweep-${crypto.randomUUID()}`;
process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${server.port}`;
process.env.PT_S3_REGION = 'test';
process.env.PT_S3_PREFIX = 'it';
process.env.PT_S3_ACCESS_KEY = 'test';
process.env.PT_S3_SECRET_KEY = 'test';

const { volS3, __setVolCopyImpl, objKey, platformObjKey, platformTrashKey, trashKey, getObject } = await import('./s3');
const { platformSweepIO, platformRoots } = await import('./platformSweep');
const { sweepSharded } = await import('./sweep');
const { mapSegmentRaw, parseImageJson, parseIndexRoot } = await import('./format');
type SweepIO = import('./sweep').SweepIO;
type SweepRoot = import('./sweep').SweepRoot;
type ObjKind = import('./s3').ObjKind;

const H = 3_600_000;
const sec = (ms: number) => Math.floor(ms / 1000) * 1000;
const NOW = sec(Date.now());
const OLD = NOW - 100 * H;
const TRASH_MS = 48 * H;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const s3 = volS3()!;

// A server-side copy: the copy is new (now), and a claimed source moves its
// own LastModified at the same moment (the writer's refresh the re-stat sees).
__setVolCopyImpl(async (src, dst) => {
  const o = store.get(src);
  if (!o) throw new Error(`CopyObject ${src} -> ${dst}: HTTP 404: NoSuchKey`);
  store.set(dst, { body: o.body, mtime: sec(Date.now()) });
  if (claimed.has(src)) store.set(src, { body: o.body, mtime: sec(Date.now()) + 1000 });
});
afterAll(() => { __setVolCopyImpl(null); server.stop(true); });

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
const put = (key: string, body: Uint8Array, mtime = OLD) => store.set(key, { body, mtime: sec(mtime) });
const P = 'it/vol/_platform/';
const B = (n: string) => sha(`block-${n}`);
const M = (n: string) => sha(`map-${n}`);
const X = (n: string) => sha(`page-${n}`);

/** A map segment stored under _platform (a seed's or an empty image's). */
function platformMap(name: string, blocks: string[]) {
  put(platformObjKey(s3.cfg, 'maps', M(name)), mapSeg(blocks.map(B)));
  for (const b of blocks) put(platformObjKey(s3.cfg, 'blocks', B(b)), new Uint8Array(64));
}
/** A seed or empty image dir and its objects. `files` false: the dir is gone (retired past its grace), its objects are not. */
function platformImage(dir: string, maps: Record<string, string[]>, page: string, files: 'both' | 'image' | false = 'both') {
  for (const [m, blocks] of Object.entries(maps)) platformMap(m, blocks);
  // A seed still being built wrote its index pages minutes ago.
  put(platformObjKey(s3.cfg, 'idx', X(page)), new Uint8Array(8), files === 'image' ? NOW - H : OLD);
  if (files) put(`${P}${dir}/image.json`, image(Object.keys(maps).map(M)));
  if (files === 'both') put(`${P}${dir}/index.bin`, indexRoot(X(page)));
}

type Vol = { id: string; deleted: boolean; commits: Array<{ segments: string[]; page: string }> };
type Org = { id: string; vols: Vol[]; maps: Record<string, string[]> };

/** An org's commits and its own segments (which may name _platform blocks it never wrote). */
function orgWorld(o: Org) {
  for (const [m, blocks] of Object.entries(o.maps)) {
    put(objKey(s3.cfg, o.id, 'maps', M(m)), mapSeg(blocks.map(B)));
    for (const b of blocks) if (b.startsWith('own')) put(objKey(s3.cfg, o.id, 'blocks', B(b)), new Uint8Array(64));
  }
  for (const v of o.vols) v.commits.forEach((c, i) => {
    const dir = `it/vol/${o.id}/${v.id}/commits/c${i}/`;
    put(`${dir}image.json`, image(c.segments.map(M)));
    put(`${dir}index.bin`, indexRoot(X(c.page)));
    put(objKey(s3.cfg, o.id, 'idx', X(c.page)), new Uint8Array(8));
  });
}

/** An org's sweep IO as gc.ts orgSweepIO reads: its retained roots, and a segment from the org, _platform, its trash, then _platform's trash. */
function fakeOrgIO(o: Org): SweepIO {
  const readObj = async (kind: ObjKind, s: string) => await getObject(s3, objKey(s3.cfg, o.id, kind, s))
    ?? await getObject(s3, platformObjKey(s3.cfg, kind, s))
    ?? await getObject(s3, trashKey(s3.cfg, o.id, kind, s))
    ?? await getObject(s3, platformTrashKey(s3.cfg, kind, s));
  return {
    async *volumes() { yield o.vols.map((v, i) => ({ id: v.id, ageKey: `2026-01-0${i + 1}|${v.id}`, deleted: v.deleted, chunked: false })); },
    async roots(v) {
      const vol = o.vols.find((x) => x.id === v.id)!;
      return vol.commits.map((_, i): SweepRoot => ({ imageKey: `it/vol/${o.id}/${v.id}/commits/c${i}/image.json`, indexKey: `it/vol/${o.id}/${v.id}/commits/c${i}/index.bin` }));
    },
    async readRoot(r) {
      const [img, idx] = await Promise.all([getObject(s3, r.imageKey), getObject(s3, r.indexKey)]);
      if (!img || !idx) return null;
      const root = parseIndexRoot(idx);
      return { segments: parseImageJson(img).segments, pages: [...root.pages, ...root.inoPages] };
    },
    async readMap(s) { const body = await readObj('maps', s); return body ? mapSegmentRaw(body) : null; },
    async held() { return []; },
    async oldestIntentMs() { return null; },
    listObjects: () => { throw new Error('the _platform sweep never lists an org'); },
    listTrash: () => { throw new Error('the _platform sweep never lists an org'); },
    objKey: () => { throw new Error('unused'); },
    trashKey: () => { throw new Error('unused'); },
    stat: async () => null,
    copy: async () => {},
    del: async () => {},
    loadProgress: async () => null,
    saveProgress: async () => {},
  };
}

let orgs: Org[] = [];
let oldestIntentMs: number | null = null;

/**
 * The world, rebuilt for each test:
 *
 * - seed `live` (dir present): maps L [L1, L2, S], page live.
 * - seed `dead` (retired, dir gone): maps D1 [D1, D2], D2 [D3, D4, S], page dead.
 * - seed `dead2` (dir gone): map X [X1, X2], page dead2.
 * - seed `building` (image.json only, no index yet): map Q [Q1].
 * - empty image 1 GiB: map E [E1], page empty.
 * - org A, root volume rv made from `dead`: its commit names the seed's D1
 *   (never rewritten) and its own A2 [D3, ownA1, T1], which it rewrote from D2.
 * - org B, a data volume dv from the empty image (B1 [E1, ownB1]); a fork fv
 *   of a root volume (F [X1]); a volume dw deleted inside the trash window (W [Z]).
 *
 * Reclaimable: D4, map D2 and page `dead` (only the dead seed named them),
 * X2, map X and page `dead2`. Everything else stays.
 */
function build() {
  store.clear();
  claimed.clear();
  platformImage('rootfs/live-000000000000-10', { L: ['L1', 'L2', 'S'] }, 'live');
  platformImage('rootfs/dead-000000000000-10', { D1: ['D1', 'D2'], D2: ['D3', 'D4', 'S'] }, 'dead', false);
  platformImage('rootfs/dead2-000000000000-10', { X: ['X1', 'X2'] }, 'dead2', false);
  platformImage('rootfs/building-000000000000-10', { Q: ['Q1'] }, 'building', 'image');
  platformImage('empty/1', { E: ['E1'] }, 'empty');
  // A block only a volume deleted inside the trash window names.
  put(platformObjKey(s3.cfg, 'blocks', B('Z')), new Uint8Array(64));
  // Unreferenced _platform objects the rules keep: young, newer than the
  // oldest intent, and one a seed build claims while the sweep runs.
  put(platformObjKey(s3.cfg, 'blocks', B('young')), new Uint8Array(64), NOW - H);
  put(platformObjKey(s3.cfg, 'blocks', B('intent')), new Uint8Array(64), NOW - 60 * H);
  put(platformObjKey(s3.cfg, 'blocks', B('claimed')), new Uint8Array(64));
  claimed.add(platformObjKey(s3.cfg, 'blocks', B('claimed')));
  // Trash: T1 is live (rv's own segment names it) and was quarantined:
  // restored. T2 is dead and a window old: deleted. T3 is dead and young: kept.
  put(platformTrashKey(s3.cfg, 'blocks', B('T1')), new Uint8Array(64));
  put(platformTrashKey(s3.cfg, 'blocks', B('T2')), new Uint8Array(64));
  put(platformTrashKey(s3.cfg, 'blocks', B('T3')), new Uint8Array(64), NOW - 10 * H);
  orgs = [
    { id: 'org_a', maps: { A2: ['D3', 'ownA1', 'T1'] }, vols: [{ id: 'vol_rv', deleted: false, commits: [{ segments: ['D1', 'A2'], page: 'rv' }] }] },
    {
      id: 'org_b', maps: { B1: ['E1', 'ownB1'], F: ['X1'], W: ['Z'] },
      vols: [
        { id: 'vol_dv', deleted: false, commits: [{ segments: ['B1'], page: 'dv' }] },
        { id: 'vol_fv', deleted: false, commits: [{ segments: ['F'], page: 'fv' }] },
        { id: 'vol_dw', deleted: true, commits: [{ segments: ['W'], page: 'dw' }] },
      ],
    },
  ];
  for (const o of orgs) orgWorld(o);
  oldestIntentMs = NOW - 70 * H;
}

const RECLAIMABLE: Array<[ObjKind, string]> = [['blocks', B('D4')], ['maps', M('D2')], ['idx', X('dead')], ['blocks', B('X2')], ['maps', M('X')], ['idx', X('dead2')]];
const LIVE: Array<[ObjKind, string]> = [
  ...['L1', 'L2', 'S', 'D1', 'D2', 'D3', 'X1', 'Q1', 'E1', 'Z', 'young', 'intent', 'claimed'].map((b): [ObjKind, string] => ['blocks', B(b)]),
  ...['L', 'D1', 'Q', 'E'].map((m): [ObjKind, string] => ['maps', M(m)]),
  ['idx', X('live')], ['idx', X('empty')], ['idx', X('building')],
];

function io(over: Partial<{ orgs: Org[] }> = {}) {
  const list = over.orgs ?? orgs;
  return platformSweepIO(s3, {
    orgs: async () => list.map((o) => o.id),
    orgIO: (id) => fakeOrgIO(list.find((o) => o.id === id)!),
    oldestIntentMs: async () => oldestIntentMs,
    loadProgress: async () => null,
    saveProgress: async () => {},
  });
}
const has = (k: string) => store.has(k);

beforeEach(build);

describe('the _platform reference rule', () => {
  test('the seeds and empty images listed are roots: a dir with an image.json, an index or not', async () => {
    const roots = await platformRoots(s3);
    expect(roots.map((r) => r.imageKey).sort()).toEqual([
      `${P}empty/1/image.json`, `${P}rootfs/building-000000000000-10/image.json`, `${P}rootfs/live-000000000000-10/image.json`,
    ]);
    expect(roots.find((r) => r.imageKey.includes('building'))!.indexPending).toBe(true);
  });

  test('reclaims exactly what no seed, no empty image and no retained commit of any volume names', async () => {
    const out = await sweepSharded(io(), { now: NOW, trashMs: TRASH_MS, shards: 16, parallel: 4 });
    expect(out.complete).toBe(true);
    for (const [kind, s] of RECLAIMABLE) {
      expect({ kind, s, at: has(platformObjKey(s3.cfg, kind, s)) }).toEqual({ kind, s, at: false });
      expect(has(platformTrashKey(s3.cfg, kind, s))).toBe(true);
    }
    for (const [kind, s] of LIVE) expect({ kind, s, at: has(platformObjKey(s3.cfg, kind, s)) }).toEqual({ kind, s, at: true });
    expect(out.quarantined).toBe(RECLAIMABLE.length);
    expect(out.skippedRelive).toBe(1);
    // The trash: the live one back in place, the old dead one gone, the young one kept.
    expect(has(platformObjKey(s3.cfg, 'blocks', B('T1')))).toBe(true);
    expect(has(platformTrashKey(s3.cfg, 'blocks', B('T1')))).toBe(false);
    expect(has(platformTrashKey(s3.cfg, 'blocks', B('T2')))).toBe(false);
    expect(has(platformTrashKey(s3.cfg, 'blocks', B('T3')))).toBe(true);
    expect(out.trashRestored).toBe(1);
    expect(out.trashDeleted).toBe(1);
    // Nothing of any org was touched.
    for (const k of store.keys()) if (k.startsWith('it/vol/org_')) expect(k.includes('/trash/')).toBe(false);
    expect(has(objKey(s3.cfg, 'org_a', 'blocks', B('ownA1')))).toBe(true);
  });

  test('a block only a root volume\'s own segment names stays when its seed is retired', async () => {
    // The trap: D3 is in no seed dir there is and in no _platform segment a
    // live commit names. Only org A's segment A2, which the root volume
    // rewrote from the seed's D2, names it.
    await sweepSharded(io(), { now: NOW, trashMs: TRASH_MS, shards: 16, parallel: 4 });
    expect(has(platformObjKey(s3.cfg, 'blocks', B('D3')))).toBe(true);
    // And D1, D2 through the seed segment D1 the volume never rewrote.
    expect(has(platformObjKey(s3.cfg, 'maps', M('D1')))).toBe(true);
    expect(has(platformObjKey(s3.cfg, 'blocks', B('D2')))).toBe(true);
    // A fork's segment of another org, and a volume deleted inside the window.
    expect(has(platformObjKey(s3.cfg, 'blocks', B('X1')))).toBe(true);
    expect(has(platformObjKey(s3.cfg, 'blocks', B('Z')))).toBe(true);
  });

  test('once the volume goes, the seed blocks only it named are reclaimed', async () => {
    const withoutRv = orgs.map((o) => (o.id === 'org_a' ? { ...o, vols: [] } : o));
    await sweepSharded(io({ orgs: withoutRv }), { now: NOW, trashMs: TRASH_MS, shards: 16, parallel: 4 });
    for (const s of ['D1', 'D2', 'D3', 'T1']) expect(has(platformObjKey(s3.cfg, 'blocks', B(s)))).toBe(false);
    expect(has(platformObjKey(s3.cfg, 'maps', M('D1')))).toBe(false);
    // S is still the live seed's.
    expect(has(platformObjKey(s3.cfg, 'blocks', B('S')))).toBe(true);
  });

  test('a dry run deletes nothing and reports exactly what the real run quarantines', async () => {
    const before = new Map([...store].map(([k, v]) => [k, v.mtime]));
    const dry = await sweepSharded(io(), { now: NOW, trashMs: TRASH_MS, shards: 16, parallel: 4, dryRun: true });
    expect(new Map([...store].map(([k, v]) => [k, v.mtime]))).toEqual(before);
    // The claimed one is a candidate when listed; the real run's re-stat withdraws it.
    expect(dry.dryRunCandidates!.objects).toBe(RECLAIMABLE.length + 1);
    expect(dry.dryRunCandidates!.kinds.blocks!.objects).toBe(3);
    expect(dry.dryRunCandidates!.kinds.maps!.objects).toBe(2);
    expect(dry.dryRunCandidates!.kinds.idx!.objects).toBe(2);
    expect(dry.dryRunCandidates!.bytes).toBe(3 * 64 + [M('D2'), M('X')].reduce((n, m) => n + store.get(platformObjKey(s3.cfg, 'maps', m))!.body.length, 0) + 2 * 8);
    expect(dry.quarantined).toBe(0);
  });

  test('a capped run quarantines at most its cap and leaves the rest for the next run', async () => {
    const first = await sweepSharded(io(), { now: NOW, trashMs: TRASH_MS, shards: 16, parallel: 4, quarantineMax: 2 });
    expect(first.quarantined + first.skippedRelive).toBe(2);
    expect(first.capped).toBe(RECLAIMABLE.length + 1 - 2);
    const left = RECLAIMABLE.filter(([kind, s]) => has(platformObjKey(s3.cfg, kind, s))).length;
    expect(left).toBe(RECLAIMABLE.length - first.quarantined);
    const second = await sweepSharded(io(), { now: NOW, trashMs: TRASH_MS, shards: 16, parallel: 4 });
    expect(first.quarantined + second.quarantined).toBe(RECLAIMABLE.length);
    for (const [kind, s] of LIVE) expect(has(platformObjKey(s3.cfg, kind, s))).toBe(true);
  });

  test('an org segment that cannot be read holds every delete of the sweep', async () => {
    store.delete(objKey(s3.cfg, 'org_a', 'maps', M('A2')));
    const before = new Set(store.keys());
    const out = await sweepSharded(io(), { now: NOW, trashMs: TRASH_MS, shards: 16, parallel: 4 });
    expect(out.held).toMatch(/maps\/.* is referenced but missing/);
    expect(new Set(store.keys())).toEqual(before);
  });
});
