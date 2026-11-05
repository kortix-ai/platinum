// A REVALIDATION READS ITS NEW MANIFESTS CONCURRENTLY, AND STILL FAILS CLOSED.
//
// Prod 2026-11-05: every chunk-pass batch, from every shard worker, waits on
// one shared revalidation, and that revalidation read the manifests published
// since the previous one (4-27 memory manifests, ~0.8 MB each) one at a time.
// The pass held at ~40 objects/s per worker whatever the copy concurrency. The
// reads now run REVALIDATE_READ_CONCURRENCY at a time; what they protect is
// unchanged: nothing moves until every new manifest is in the live-again set,
// and one that cannot be read stops the run.
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';

const DAY = 24 * 60 * 60 * 1000;
const shaOf = (i: number) => `aa${i.toString(16).padStart(2, '0')}${'0'.repeat(60)}`;
// Four orphans in shard aa; none is referenced by any manifest.
const chunks = [1, 2, 3, 4].map((i) => ({ key: `t/chunks/aa/${shaOf(i)}`, size: 10, lastModified: new Date(Date.now() - 10 * DAY) }));
const present = new Set<string>();
const NEW_SNAPS = 6;
let inflight = 0, maxInflight = 0, failKey: string | null = null;
let deltaReads = 0;

const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
  const path = new URL(req.url).pathname;
  inflight++; maxInflight = Math.max(maxInflight, inflight);
  await new Promise((r) => setTimeout(r, 20));
  inflight--;
  if (failKey && path.endsWith(failKey)) return new Response('AccessDenied', { status: 403 });
  // Live manifests name an unrelated chunk only, so every orphan stays one.
  const body = Buffer.from(JSON.stringify({ chunks: ['f'.repeat(64)] }));
  return new Response(body, { status: 206, headers: {
    'content-length': String(body.length), 'content-range': `bytes 0-${body.length - 1}/${body.length}`,
  } });
} });
const sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
  const q = strings.join('?');
  if (q.includes('SELECT now()::text AS t')) return [{ t: new Date().toISOString() }];
  if (q.includes('SET LOCAL')) return [];
  if (q.includes('INSERT INTO leader_lease')) return [{ holder: values[1] }];
  if (q.includes('DELETE FROM leader_lease')) return [];
  if (q.includes('FROM templates')) return [{ key: 'm/live.json' }];
  if (q.includes('FROM sandboxes')) {
    if (!q.includes('OR s.snap_refs_uploaded_at IS NULL')) return []; // the freeze: nothing yet
    deltaReads++;
    // Published since the freeze: NEW_SNAPS sandboxes, each a rootfs manifest.
    return Array.from({ length: NEW_SNAPS }, (_, i) => ({
      id: `sbx_${i}`, host_id: null, state: 'stopped', snap_version: '1', bucket: null,
      rootfs: `m/new-${i}.json`, mem: null, idle_in_s3: false, published_at: new Date(),
    }));
  }
  if (q.includes('FROM hosts')) return [{ id: 'h', cas_trash_v: 1 }];
  throw new Error(`unexpected fixture query: ${q}`);
};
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
      text: async () => { throw new Error('absent'); },
      stat: async () => {
        const c = chunks.find((x) => x.key === key);
        if (!c || !present.has(key)) throw new Error('NoSuchKey');
        return { size: c.size, etag: '"e"', lastModified: c.lastModified };
      },
    }),
    write: async () => {},
    list: async (o: { prefix: string; startAfter?: string }) => {
      if (!o.prefix.endsWith('/chunks/')) return { contents: [], isTruncated: false };
      const rest = chunks.filter((c) => present.has(c.key) && (!o.startAfter || c.key > o.startAfter));
      return { contents: rest.slice(0, 1000), isTruncated: false };
    },
  }),
}));
const casGC = await import('./casGC');
const moved: string[] = [];
casGC.__setCopyImpl(async () => ({ etag: 'e' }));
casGC.__setBatchDeleteImpl(async (_b, keys) => { for (const k of keys) { present.delete(k); moved.push(k); } return { deleted: keys.length, errors: [] }; });

beforeEach(() => {
  present.clear(); for (const c of chunks) present.add(c.key);
  moved.length = 0; inflight = 0; maxInflight = 0; failKey = null; deltaReads = 0;
  casGC.__setSweepShardWorkers(1);
  casGC.__setRevalidateReadConcurrency(null);
  process.env.PT_CAS_TRASH_PURGE = '0';
});
afterAll(() => {
  server.stop(true); casGC.__setCopyImpl(null); casGC.__setBatchDeleteImpl(null);
  casGC.__setSweepShardWorkers(null); casGC.__setRevalidateReadConcurrency(null); delete process.env.PT_CAS_TRASH_PURGE;
});

// Fails on the serial loop: exactly one manifest GET was ever in flight.
test('the new manifests of one revalidation are fetched concurrently, and the batch still moves after them', async () => {
  const r = await casGC.runCasChunkGc({ dryRun: false });
  expect(deltaReads).toBeGreaterThan(0);
  expect(maxInflight).toBeGreaterThan(1);
  expect(maxInflight).toBeLessThanOrEqual(casGC.REVALIDATE_READ_CONCURRENCY);
  expect(r.freed).toBe(4);
});

test('one new manifest that cannot be read stops the run fail-closed, and nothing moves', async () => {
  failKey = 'm/new-3.json';
  const r = await casGC.runCasChunkGc({ dryRun: false });
  expect(moved.length).toBe(0);
  expect(r.freed).toBe(0);
  expect(String(r.reason)).toContain('revalidation failed');
});

test('a concurrency of 1 is the serial behaviour', async () => {
  casGC.__setRevalidateReadConcurrency(1);
  const r = await casGC.runCasChunkGc({ dryRun: false });
  expect(maxInflight).toBe(1);
  expect(r.freed).toBe(4);
});
