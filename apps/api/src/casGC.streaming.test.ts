// THE SWEEP MUST NOT HOLD THE BUCKET IN MEMORY, AND MUST RESUME WHERE IT STOPPED.
//
// Prod 2026-09-28: at ~138 M chunks the sweep stood down on memory after
// listing 35,359,000 objects, because every orphan key was held until the
// listing ended. Now orphans are quarantined in flushes while the listing
// continues, and a cursor records the last key whose flush completed.
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';

const DAY = 24 * 60 * 60 * 1000;
const sha = (i: number) => i.toString(16).padStart(64, '0');
const chunks = Array.from({ length: 7 }, (_, i) => ({
  key: `t/chunks/00/${sha(i + 1)}`, size: 1, lastModified: new Date(Date.now() - 10 * DAY),
}));
let events: string[] = [];
let listed: string[] = []; // every LIST's startAfter, in order
let cursor: string | null = null;
const touched = new Set<string>(); // keys a writer refreshed after classification
let batchSizes: number[] = [];
let manifestFailures = 0; // the next N manifest GETs answer 403
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
  if (manifestFailures > 0) { manifestFailures--; return new Response('AccessDenied', { status: 403 }); }
  const body = Buffer.from(JSON.stringify({ chunks: ['f'.repeat(64)] }));
  return new Response(body, { status: 206, headers: {
    'content-length': String(body.length), 'content-range': `bytes 0-${body.length - 1}/${body.length}`,
  } });
} });
// Every live-set read of sandboxes, full or delta (casGC.ts liveSnapsSince).
let sandboxReads: Array<'full' | 'delta'> = [];
const sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
  const q = strings.join('?');
  if (q.includes('SELECT now()::text AS t')) return [{ t: new Date().toISOString() }];   // readLiveSet's clock
  if (q.includes('SET LOCAL')) return [];   // readLiveSet's own transaction (casGC.ts)
  if (q.includes('INSERT INTO leader_lease')) return [{ holder: values[1] }];
  if (q.includes('DELETE FROM leader_lease')) return [];
  if (q.includes('FROM templates')) return [{ key: 'm/live.json' }];
  if (q.includes('FROM sandboxes')) { sandboxReads.push(q.includes('OR s.snap_refs_uploaded_at IS NULL') ? 'delta' : 'full'); return []; }
  if (q.includes('FROM hosts')) return [{ id: 'h', cas_trash_v: 1 }];
  throw new Error(`unexpected fixture query: ${q}`);
};
const present = new Set(chunks.map((c) => c.key));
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
      text: async () => { if (cursor === null) throw new Error('absent'); return JSON.stringify({ startAfter: cursor }); },
      stat: async () => {
        const c = chunks.find((x) => x.key === key);
        if (key.includes('chunks-trash/')) return { size: 1, etag: '"e"', lastModified: new Date() };
        if (!c || !present.has(key)) throw new Error('NoSuchKey');
        return { size: 1, etag: '"e"', lastModified: touched.has(key) ? new Date() : c.lastModified };
      },
    }),
    write: async (key: string, body: string) => { if (key.endsWith('cas-sweep-cursor.json')) { cursor = JSON.parse(body).startAfter; events.push(`cursor:${cursor ?? 'null'}`); } },
    delete: async (key: string) => { present.delete(key); events.push(`move:${key.slice(-2)}`); },
    list: async (o: { prefix: string; startAfter?: string }) => {
      if (!o.prefix.endsWith('/chunks/')) return { contents: [], isTruncated: false };
      const rest = chunks.filter((c) => present.has(c.key) && (!o.startAfter || c.key > o.startAfter));
      events.push(`list:${o.startAfter ? o.startAfter.slice(-2) : 'top'}`);
      listed.push(o.startAfter ?? '');
      return { contents: rest.slice(0, 2), isTruncated: rest.length > 2 };
    },
  }),
}));
const casGC = await import('./casGC');
casGC.__setCopyImpl(async () => ({ etag: 'e' }));
// Sources are deleted in DeleteObjects batches now; record them the same way.
casGC.__setBatchDeleteImpl(async (_b, keys) => {
  batchSizes.push(keys.length);
  for (const k of keys) { present.delete(k); events.push(`move:${k.slice(-2)}`); }
  return { deleted: keys.length, errors: [] };
});

beforeEach(() => { casGC.__setRevalidateReuseMs(0); casGC.__setSweepShardWorkers(4); listed = []; sandboxReads = []; events = []; cursor = null; touched.clear(); batchSizes = []; manifestFailures = 0; for (const c of chunks) present.add(c.key); casGC.__setOrphanFlushAt(2); process.env.PT_CAS_TRASH_PURGE = '0'; });
afterAll(() => { casGC.__setRevalidateReuseMs(null); casGC.__setSweepShardWorkers(null); server.stop(true); casGC.__setCopyImpl(null); casGC.__setBatchDeleteImpl(null); casGC.__setOrphanFlushAt(null); delete process.env.PT_CAS_TRASH_PURGE; });

test('orphans are moved WHILE the listing continues, not after it', async () => {
  const r = await casGC.runCasChunkGc({ dryRun: false });
  expect(r.freed).toBe(7);
  // A move lands before shard 00's next page is listed: the flush interleaves.
  // (Other shards' workers list concurrently; only 00 holds these chunks.)
  const firstMove = events.findIndex((e) => e.startsWith('move:'));
  const shard00Pages = events
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => e.startsWith('list:'))
    .map(({ i }, n) => ({ i, after: listed[n]! }))
    .filter(({ after }) => after.startsWith('t/chunks/00/'));
  expect(firstMove).toBeGreaterThan(-1);
  expect(shard00Pages.length).toBeGreaterThan(0);
  expect(firstMove).toBeLessThan(shard00Pages[0]!.i);
});

// Prod 2026-11-05: each revalidation was a full read of sandboxes, 75% of the
// database's disk reads while the sweep ran. It still runs before every batch;
// between full reads it reads only what was published since the previous one.
test('the freeze reads in full; the revalidation before each batch reads only the delta', async () => {
  const r = await casGC.runCasChunkGc({ dryRun: false });
  expect(r.freed).toBe(7);
  expect(sandboxReads[0]).toBe('full');
  expect(sandboxReads.length).toBeGreaterThan(2);
  expect(sandboxReads.slice(1).every((m) => m === 'delta')).toBe(true);
});

test('the cursor advances after each completed flush and clears at the end', async () => {
  await casGC.runCasChunkGc({ dryRun: false });
  const cursors = events.filter((e) => e.startsWith('cursor:'));
  expect(cursors.length).toBeGreaterThan(1);
  expect(cursors.at(-1)).toBe('cursor:null');
});

test('a run resumes AFTER the saved cursor', async () => {
  cursor = chunks[3]!.key;
  await casGC.runCasChunkGc({ dryRun: false });
  expect(events[0]).toBe(`list:${chunks[3]!.key.slice(-2)}`);
  // Keys at or before the cursor were not touched this run.
  for (const c of chunks.slice(0, 4)) expect(present.has(c.key)).toBe(true);
});

test('a dry run holds no orphans and writes no cursor', async () => {
  const r = await casGC.runCasChunkGc({ dryRun: true });
  expect(r.orphans).toBe(7);
  expect(events.some((e) => e.startsWith('move:') || e.startsWith('cursor:'))).toBe(false);
});

test('A SOURCE TOUCHED AFTER CLASSIFICATION IS NEVER DELETED — its trash copy is a harmless duplicate', async () => {
  // A writer's dedup refresh (or a re-encode) moves LastModified. The batched
  // quarantine re-reads it after the copy and must refuse, exactly as the
  // one-at-a-time path did.
  touched.add(chunks[2]!.key);
  const r = await casGC.runCasChunkGc({ dryRun: false });
  expect(present.has(chunks[2]!.key)).toBe(true);
  expect(r.freed).toBe(6);
});

test('sources are deleted in DeleteObjects batches, never more than 1,000 keys each', async () => {
  casGC.__setOrphanFlushAt(null); // one flush for all 7
  await casGC.runCasChunkGc({ dryRun: false });
  expect(batchSizes.length).toBeGreaterThan(0);
  for (const n of batchSizes) expect(n).toBeLessThanOrEqual(1000);
  expect(batchSizes.reduce((a, b) => a + b, 0)).toBe(7);
});

// 2026-09-29: one manifest failing every attempt aborted the whole night. It is
// now deferred and re-read once the fill drains; only a second failure aborts.
test('a manifest that fails in the fill but reads on the deferred retry does not abort', async () => {
  manifestFailures = 1;
  const r = await casGC.runCasChunkGc({ dryRun: true });
  expect(r.ran).toBe(true);
  expect(r.liveChunks).toBe(1);
});

test('a manifest that also fails its deferred retry aborts fail-closed', async () => {
  manifestFailures = 2;
  const r = await casGC.runCasChunkGc({ dryRun: true });
  expect(r.ran).toBe(false);
  expect(r.reason).toContain('failed again on its deferred retry (abort, fail-closed)');
  expect(r.orphans).toBe(0);
});
