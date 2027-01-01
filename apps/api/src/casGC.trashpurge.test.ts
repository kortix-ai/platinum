// THE TRASH PURGE MAY ONLY DELETE WHAT NOTHING REFERENCES.
//
// chunks-trash/ is the reader's fallback for a chunk the sweep moved while a
// live manifest still pointed at it (prod 2026-08-08: 27,866 of them). The purge
// is safe only if every such SHA is spared, including one whose manifest is
// published while the purge is running. These drive the real sweep against a
// fake bucket and assert exactly which trash keys reached DeleteObjects.
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';

const DAY = 24 * 60 * 60 * 1000;
const sha = (c: string) => c.repeat(64);
const LIVE = sha('a'), DEAD_OLD = sha('b'), DEAD_YOUNG = sha('c'), RELIVE = sha('d'), DEAD_OLD2 = sha('e');
let templateQueries = 0;
let publishDuringPurge = false;
let chunkPassBlocked = false;
let manyPublished = false;
const manifests: Record<string, string[]> = { 'm/live.json': [LIVE], 'm/late.json': [RELIVE] };
// Six more manifests, each naming real SHAs, for the concurrent-revalidation case.
for (let i = 0; i < 6; i++) manifests[`m/late-${i}.json`] = Array.from({ length: 50 }, (_, j) => (i * 100 + j).toString(16).padStart(64, '0'));
type Barrier = { reached: Promise<void>; release: () => void };
function barrier(): Barrier {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { release = resolve; });
  return { reached, release };
}
let purgeOverlap: {
  manifestRequested: Barrier;
  listingConsumed: Barrier;
  resumeManifest: Barrier;
} | null = null;
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
  const key = decodeURIComponent(new URL(req.url).pathname.slice(1));
  const overlap = purgeOverlap;
  if (overlap && key === 'm/late-1.json') {
    // Reaching the next manifest proves the first one's body was consumed.
    overlap.manifestRequested.release();
    await overlap.resumeManifest.reached;
  }
  const body = Buffer.from(JSON.stringify({ chunks: manifests[key] ?? [] }));
  return new Response(body, { status: 206, headers: {
    'content-length': String(body.length), 'content-range': `bytes 0-${body.length - 1}/${body.length}`,
  } });
} });
const sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
  const q = strings.join('?');
  if (q.includes('SELECT now()::text AS t')) return [{ t: new Date().toISOString() }];   // readLiveSet's clock
  if (q.includes('SET LOCAL')) return [];   // readLiveSet's own transaction (casGC.ts)
  if (q.includes('INSERT INTO leader_lease')) return [{ holder: values[1] }];
  if (q.includes('DELETE FROM leader_lease')) return [];
  if (q.includes('FROM templates')) {
    templateQueries++;
    // The first read is the frozen live set; later reads are the revalidation.
    if (manyPublished && templateQueries > 1) {
      return [{ key: 'm/live.json' }, ...Array.from({ length: 6 }, (_, i) => ({ key: `m/late-${i}.json` }))];
    }
    return publishDuringPurge && templateQueries > 1
      ? [{ key: 'm/live.json' }, { key: 'm/late.json' }]
      : [{ key: 'm/live.json' }];
  }
  if (q.includes('FROM sandboxes')) return [];
  if (q.includes('FROM hosts')) return [{ id: 'h', cas_trash_v: chunkPassBlocked ? 0 : 1 }];
  throw new Error(`unexpected fixture query: ${q}`);
};
const now = Date.now();
const trash = [
  { key: `t/chunks-trash/aa/${LIVE}`, size: 10, lastModified: new Date(now - 30 * DAY) },
  { key: `t/chunks-trash/bb/${DEAD_OLD}`, size: 20, lastModified: new Date(now - 30 * DAY) },
  { key: `t/chunks-trash/cc/${DEAD_YOUNG}`, size: 40, lastModified: new Date(now - 2 * DAY) },
  { key: `t/chunks-trash/dd/${RELIVE}`, size: 80, lastModified: new Date(now - 30 * DAY) },
  { key: `t/chunks-trash/ee/${DEAD_OLD2}`, size: 160, lastModified: new Date(now - 15 * DAY) },
  { key: `t/chunks-trash/ee/${'e'.repeat(63)}f`, size: 320, lastModified: new Date(now - 15 * DAY) },
  { key: `t/chunks-trash/ee/${'e'.repeat(62)}ff`, size: 640, lastModified: new Date(now - 15 * DAY) },
];
// Shard 00 reaches revalidation first; the other 255 shards retain all 30
// objects and two-object pages. Hold one worker's first page until the second
// manifest is requested, then keep that manifest held until the worker asks
// for its next page: its intervening live-set lookups must have completed.
const manyTrash = (() => {
  const out: Array<{ key: string; size: number; lastModified: Date }> = [];
  for (let sh = 0; sh < 256; sh++) {
    const shard = sh.toString(16).padStart(2, '0');
    for (let j = 0; j < (sh === 0 ? 1 : 30); j++) {
      const sha = shard + (sh * 1000 + j + 7).toString(16).padStart(62, '0');
      out.push({ key: `t/chunks-trash/${shard}/${sha}`, size: 1, lastModified: new Date(now - 30 * DAY) });
    }
  }
  return out.sort((a, b) => (a.key < b.key ? -1 : 1));
})();
// sql.begin(fn) hands fn the transaction, which takes the same tagged queries.
(sql as any).begin = async (fn: (tx: typeof sql) => unknown) => fn(sql);
mock.module('./db/client', () => ({ sql, db: {} }));
mock.module('./regions', () => ({ myDatacenters: () => null }));
mock.module('./leader', () => ({ isLeader: () => true }));
mock.module('./capabilityLoss', () => ({ capabilityLost: () => {} }));
mock.module('./memoryWatch', () => ({ readOwnMemory: async () => ({ usedBytes: 1, limitBytes: 7 * 1024 ** 3 }) }));
mock.module('./s3', () => ({
  s3Cfg: () => ({ bucket: 'test', prefix: 't', endpoint: 'http://127.0.0.1:9', access: 'a', secret: 's', region: 'r' }),
  makeClient: () => ({
    file: (key: string) => ({
      presign: () => `http://127.0.0.1:${server.port}/${key}`,
      text: async () => { throw new Error('no cursor'); },
    }),
    write: async () => {},
    list: async (o: { prefix: string; startAfter?: string }) => {
      if (!o.prefix.includes('chunks-trash/')) {
        // One old orphan in chunks/, so a closed quarantine gate actually stops the chunk pass.
        return chunkPassBlocked
          ? { contents: [{ key: `t/chunks/99/${'9'.repeat(64)}`, size: 1, lastModified: new Date(now - 30 * DAY) }], isTruncated: false }
          : { contents: [], isTruncated: false };
      }
      const overlap = purgeOverlap;
      if (overlap && o.startAfter === 't/chunks-trash/01') await overlap.manifestRequested.reached;
      if (overlap && o.startAfter?.startsWith('t/chunks-trash/01/')) overlap.listingConsumed.release();
      // The fake bucket, like S3, seeks its sorted key index instead of
      // filtering the entire fixture and sleeping for every two-object page.
      const pool = manyPublished ? manyTrash : trash;
      let lo = 0, hi = pool.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const key = pool[mid]!.key;
        if (key < o.prefix || (o.startAfter !== undefined && key <= o.startAfter)) lo = mid + 1;
        else hi = mid;
      }
      const page = pool.slice(lo, lo + 3).filter((t) => t.key.startsWith(o.prefix));
      return { contents: page.slice(0, 2), isTruncated: page.length > 2 };
    },
  }),
}));
const { runCasChunkGc, __setBatchDeleteImpl, trashPurgeable, TRASH_PURGE_MIN_AGE_DAYS, clampTrashMinAgeDays, TRASH_PURGE_MIN_AGE_FLOOR_DAYS } = await import('./casGC');

let deleted: string[] = [];
beforeEach(() => {
  templateQueries = 0; publishDuringPurge = false; chunkPassBlocked = false; manyPublished = false; deleted = [];
  process.env.PT_CAS_TRASH_PURGE = '1';
  __setBatchDeleteImpl(async (_b, keys) => { deleted.push(...keys); return { deleted: keys.length, errors: [] }; });
});
afterAll(() => { server.stop(true); __setBatchDeleteImpl(null); delete process.env.PT_CAS_TRASH_PURGE; });

test('purges only old trash that no live manifest references', async () => {
  const r = await runCasChunkGc({ dryRun: false });
  expect(r.ran).toBe(true);
  expect(deleted.sort()).toEqual([`t/chunks-trash/bb/${DEAD_OLD}`, `t/chunks-trash/dd/${RELIVE}`, `t/chunks-trash/ee/${DEAD_OLD2}`, `t/chunks-trash/ee/${'e'.repeat(63)}f`, `t/chunks-trash/ee/${'e'.repeat(62)}ff`].sort());
  expect(deleted).not.toContain(`t/chunks-trash/aa/${LIVE}`);      // live: the reader's fallback
  expect(deleted).not.toContain(`t/chunks-trash/cc/${DEAD_YOUNG}`); // younger than the floor
  expect(r.trashScanned).toBe(7);
  expect(r.trashPurged).toBe(5);
  expect(r.trashPurgedBytes).toBe(20 + 80 + 160 + 320 + 640);
});

test('A MANIFEST PUBLISHED DURING THE PURGE SPARES ITS CHUNKS', async () => {
  publishDuringPurge = true;
  const r = await runCasChunkGc({ dryRun: false });
  expect(deleted).not.toContain(`t/chunks-trash/dd/${RELIVE}`);
  expect(deleted.sort()).toEqual([`t/chunks-trash/bb/${DEAD_OLD}`, `t/chunks-trash/ee/${DEAD_OLD2}`, `t/chunks-trash/ee/${'e'.repeat(63)}f`, `t/chunks-trash/ee/${'e'.repeat(62)}ff`].sort());
  expect(r.trashPurged).toBe(4);
});

test('a dry run reports the purge and deletes nothing', async () => {
  const r = await runCasChunkGc({ dryRun: true });
  expect(deleted).toEqual([]);
  expect(r.trashPurgeable).toBe(5);
  expect(r.trashPurged).toBe(0);
});

test('OFF means off', async () => {
  process.env.PT_CAS_TRASH_PURGE = '0';
  const r = await runCasChunkGc({ dryRun: false });
  expect(deleted).toEqual([]);
  expect(r.trashScanned).toBeUndefined();
});

test('the rule: unknown age, too young, or live are all kept', () => {
  const t = Date.now();
  const old = t - (TRASH_PURGE_MIN_AGE_DAYS + 1) * DAY;
  expect(trashPurgeable({ sha: 'x', lastModifiedMs: NaN }, () => false, t)).toBe(false);
  expect(trashPurgeable({ sha: 'x', lastModifiedMs: t - DAY }, () => false, t)).toBe(false);
  expect(trashPurgeable({ sha: 'x', lastModifiedMs: old }, () => true, t)).toBe(false);
  expect(trashPurgeable({ sha: 'x', lastModifiedMs: old }, () => false, t)).toBe(true);
});

test('THE PURGE DOES NOT WAIT ON THE CHUNK PASS — a stopped chunk pass still purges trash', async () => {
  // Prod-sized: ~38 M orphans keep the chunk pass busy (or stopped) for whole
  // nights. A purge that ran only after a clean chunk pass would never run.
  chunkPassBlocked = true; // a host lags cas_trash_v: the chunk pass's gate closes
  const r = await runCasChunkGc({ dryRun: false });
  expect(r.freed).toBe(0);
  expect(deleted.sort()).toEqual([`t/chunks-trash/bb/${DEAD_OLD}`, `t/chunks-trash/dd/${RELIVE}`, `t/chunks-trash/ee/${DEAD_OLD2}`, `t/chunks-trash/ee/${'e'.repeat(63)}f`, `t/chunks-trash/ee/${'e'.repeat(62)}ff`].sort());
  expect(r.trashPurged).toBe(5);
});

test('shards are purged concurrently and completely — every shard listed, none twice', async () => {
  const r = await runCasChunkGc({ dryRun: true });
  expect(r.trashScanned).toBe(7); // each key listed exactly once across 256 shard listings
});

test('SEVERAL MANIFESTS PUBLISHED MID-PURGE: concurrent workers never see a half-built live set', async () => {
  // Prod 2026-09-30 13:16: with 16 shard workers, one revalidation awaited
  // between manifests while adding their SHAs, another worker's lookup hit the
  // unsealed set and ShaPrefixSet.has() threw — fail-closed, but the purge
  // stopped. The fix applies a revalidation's SHAs in one synchronous block.
  manyPublished = true;
  const overlap = purgeOverlap = {
    manifestRequested: barrier(),
    listingConsumed: barrier(),
    resumeManifest: barrier(),
  };
  const running = runCasChunkGc({ dryRun: false });
  try {
    // An early fail-closed result also releases the HTTP handler, so a
    // regression fails the consumer assertions rather than stranding work.
    await Promise.race([overlap.listingConsumed.reached, running]);
    overlap.resumeManifest.release();
    const r = await running;
    expect(r.trashStop).toBeUndefined();
    expect(r.trashPurged).toBeGreaterThan(0);
    expect(r.trashScanned).toBe(manyTrash.length);
    const lateRefs = new Set(Array.from({ length: 6 }, (_, i) => manifests[`m/late-${i}.json`]!).flat());
    expect(deleted.sort()).toEqual(manyTrash
      .filter((o) => !lateRefs.has(o.key.slice(o.key.lastIndexOf('/') + 1)))
      .map((o) => o.key).sort());
  } finally {
    overlap.resumeManifest.release();
    overlap.manifestRequested.release();
    purgeOverlap = null;
  }
});

test('the age floor is configurable: a shorter floor purges younger trash, and a live chunk is kept at any floor', () => {
  const t = Date.now();
  const fourDays = t - 4 * DAY;
  // At the default, 4 days old is kept.
  expect(trashPurgeable({ sha: 'x', lastModifiedMs: fourDays }, () => false, t)).toBe(false);
  // At 3 days it may go, and at 3 days a 2-day-old object still stays.
  expect(trashPurgeable({ sha: 'x', lastModifiedMs: fourDays }, () => false, t, 3)).toBe(true);
  expect(trashPurgeable({ sha: 'x', lastModifiedMs: t - 2 * DAY }, () => false, t, 3)).toBe(false);
  // What the live set names is never purged, however short the floor.
  expect(trashPurgeable({ sha: 'x', lastModifiedMs: fourDays }, () => true, t, 3)).toBe(false);
});

test('the floor cannot be configured below its minimum, and an unreadable value keeps the default', () => {
  expect(clampTrashMinAgeDays(1)).toBe(TRASH_PURGE_MIN_AGE_FLOOR_DAYS);
  expect(clampTrashMinAgeDays(0)).toBe(TRASH_PURGE_MIN_AGE_FLOOR_DAYS);
  expect(clampTrashMinAgeDays(3)).toBe(3);
  expect(clampTrashMinAgeDays(99)).toBe(30);
  expect(clampTrashMinAgeDays(NaN)).toBe(TRASH_PURGE_MIN_AGE_DAYS);
});
