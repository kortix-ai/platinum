// LOWERING THE COPY CONCURRENCY SLOWS A RUNNING SWEEP WITHIN ONE BATCH.
//
// Prod 2026-11-05: the knob was read at every flush, a 50,000-key flush lasts
// ~16 min at 50 objects/s, and the script never refreshed config at all, so the
// only brake on a running sweep was to kill it. A batch is 1,000 keys.
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';

const DAY = 24 * 60 * 60 * 1000;
const sha = (i: number) => `aa${i.toString(16).padStart(6, '0')}${'0'.repeat(56)}`;
const chunks = Array.from({ length: 3000 }, (_, i) => ({ key: `t/chunks/aa/${sha(i)}`, size: 1, lastModified: new Date(Date.now() - 10 * DAY) }));
const present = new Set<string>();
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
  const body = Buffer.from(JSON.stringify({ chunks: ['f'.repeat(64)] }));
  return new Response(body, { status: 206, headers: { 'content-length': String(body.length), 'content-range': `bytes 0-${body.length - 1}/${body.length}` } });
} });
const sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
  const q = strings.join('?');
  if (q.includes('SELECT now()::text AS t')) return [{ t: new Date().toISOString() }];
  if (q.includes('SET LOCAL')) return [];
  if (q.includes('INSERT INTO leader_lease')) return [{ holder: values[1] }];
  if (q.includes('DELETE FROM leader_lease')) return [];
  if (q.includes('FROM templates')) return [{ key: 'm/live.json' }];
  if (q.includes('FROM sandboxes')) return [];
  if (q.includes('FROM hosts')) return [{ id: 'h', cas_trash_v: 1 }];
  if (q.includes('region_state')) return [];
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
        return { size: 1, etag: '"e"', lastModified: c.lastModified };
      },
    }),
    write: async () => {},
    list: async (o: { prefix: string; startAfter?: string }) => {
      if (!o.prefix.endsWith('/chunks/')) return { contents: [], isTruncated: false };
      const rest = chunks.filter((c) => present.has(c.key) && (!o.startAfter || c.key > o.startAfter));
      return { contents: rest.slice(0, 1000), isTruncated: rest.length > 1000 };
    },
  }),
}));
const casGC = await import('./casGC');

let knob = 8, inflight = 0;
let batch = 0;
const peakByBatch: number[] = [];
casGC.__setCopyImpl(async () => {
  inflight++;
  peakByBatch[batch] = Math.max(peakByBatch[batch] ?? 0, inflight);
  await new Promise((r) => setTimeout(r, 1));
  inflight--;
  return { etag: 'e' };
});
casGC.__setBatchDeleteImpl(async (_b, keys) => {
  for (const k of keys) present.delete(k);
  batch++;
  knob = 1;   // an operator lowers the knob while the flush is under way
  return { deleted: keys.length, errors: [] };
});

beforeEach(() => {
  present.clear(); for (const c of chunks) present.add(c.key);
  knob = 8; batch = 0; inflight = 0; peakByBatch.length = 0;
  casGC.__setCopyCeilingRead(() => knob);
  casGC.__setSweepShardWorkers(1);
  casGC.__setOrphanFlushAt(null);   // one flush for all 3,000 keys: three batches
  process.env.PT_CAS_TRASH_PURGE = '0';
});
afterAll(() => {
  server.stop(true); casGC.__setCopyImpl(null); casGC.__setBatchDeleteImpl(null);
  casGC.__setCopyCeilingRead(null); casGC.__setSweepShardWorkers(null); delete process.env.PT_CAS_TRASH_PURGE;
});

test('a knob lowered during a flush applies from the next batch of that same flush', async () => {
  const r = await casGC.runCasChunkGc({ dryRun: false });
  expect(r.freed).toBe(3000);
  expect(peakByBatch.length).toBe(3);
  expect(peakByBatch[0]).toBeGreaterThan(1);
  expect(peakByBatch[1]).toBe(1);
  expect(peakByBatch[2]).toBe(1);
}, 30_000); // a real sweep of 256 shards: 2.8 s on an idle laptop, over bun's default 5 s on a busy runner
