// Run in its own process, like the API's test:isolated runner: dependencies
// are fake, but the sweep loop and manifest HTTP transport are real.
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';

const GiB = 1024 ** 3;
let gets = 0, lists = 0, releases = 0, memoryReads = 0, templateQueries = 0;
let pressureAfterGets = 0;
let revalidating = false;
const body = Buffer.from(JSON.stringify({ chunks: ['a'.repeat(64)] }));
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
  gets++;
  return new Response(body, { status: 206, headers: {
    'content-length': String(body.length),
    'content-range': `bytes 0-${body.length - 1}/${body.length}`,
  } });
} });
const sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
  const query = strings.join('?');
  if (query.includes('SELECT now()::text AS t')) return [{ t: new Date().toISOString() }];   // readLiveSet's clock
  if (query.includes('SET LOCAL')) return [];   // readLiveSet's own transaction (casGC.ts)
  if (query.includes('INSERT INTO leader_lease')) return [{ holder: values[1] }];
  if (query.includes('DELETE FROM leader_lease')) { releases++; return []; }
  if (query.includes('FROM templates')) {
    templateQueries++;
    return Array.from({ length: revalidating && templateQueries > 1 ? 3 : 2 }, (_, i) => ({ key: `manifest-${i}` }));
  }
  if (query.includes('FROM sandboxes')) return [];
  if (query.includes('FROM hosts')) return [{ id: 'test-host', cas_trash_v: 1 }];
  throw new Error(`unexpected fixture query: ${query}`);
};
// sql.begin(fn) hands fn the transaction, which takes the same tagged queries.
(sql as any).begin = async (fn: (tx: typeof sql) => unknown) => fn(sql);
mock.module('./db/client', () => ({ sql, db: {} }));
mock.module('./regions', () => ({ myDatacenters: () => null }));
mock.module('./leader', () => ({ isLeader: () => true }));
mock.module('./capabilityLoss', () => ({ capabilityLost: () => {} }));
mock.module('./memoryWatch', () => ({ readOwnMemory: async () => {
  memoryReads++;
  return { usedBytes: (revalidating ? templateQueries > 1 : gets >= pressureAfterGets) ? 6 * GiB : GiB, limitBytes: 7 * GiB };
} }));
mock.module('./s3', () => ({
  s3Cfg: () => ({ bucket: 'test', prefix: 'test' }),
  makeClient: () => ({
    file: (key: string) => ({ presign: () => `http://127.0.0.1:${server.port}/${key}` }),
    list: async () => {
      lists++;
      // A real chunk key: <prefix>/chunks/<sha[:2]>/<sha> (cas/upload.go). The
      // chunk pass lists shard by shard, and only shard bb holds this one.
      return { contents: revalidating ? [{ key: `test/chunks/bb/${'b'.repeat(64)}`, size: 1, lastModified: new Date(0) }] : [] };
    },
  }),
}));
const { runCasChunkGc, sweepInProgress, quarantineStopKind, __setManifestFillConcurrency } = await import('./casGC');
// These pin the admission check PER MANIFEST, so they run the fill one reader
// at a time. With N readers the same check still runs before every read; up to
// N reads can already be in flight when pressure appears (the concurrent case
// below).
__setManifestFillConcurrency(1);

beforeEach(() => {
  gets = lists = releases = memoryReads = templateQueries = 0;
  pressureAfterGets = 0;
  revalidating = false;
});
afterAll(() => server.stop(true));

test('already pressured: no first manifest allocation, no LIST/delete, lease released', async () => {
  const result = await runCasChunkGc({ dryRun: false });
  expect(result.ran).toBe(false);
  expect(result.reason).toStartWith('memory guard:');
  expect(gets).toBe(0);
  expect(lists).toBe(0);
  expect(result.freed).toBe(0);
  expect(releases).toBe(1);
  expect(sweepInProgress()).toBe(false);
});

test('pressure after one manifest stops before the second, not after 100', async () => {
  pressureAfterGets = 1;
  const result = await runCasChunkGc({ dryRun: false });
  expect(result.reason).toStartWith('memory guard:');
  expect(result.reason).toContain('after 1 of 2');
  expect(gets).toBe(1);
  expect(lists).toBe(0);
  expect(memoryReads).toBe(2);
  expect(releases).toBe(1);
});

test('CONCURRENT fill: pressure still stops the sweep before any LIST, with at most N reads in flight', async () => {
  __setManifestFillConcurrency(2);
  try {
    pressureAfterGets = 1;
    const result = await runCasChunkGc({ dryRun: false });
    expect(result.reason).toStartWith('memory guard:');
    expect(gets).toBeLessThanOrEqual(2);
    expect(lists).toBe(0);
    expect(releases).toBe(1);
  } finally {
    __setManifestFillConcurrency(1);
  }
});

test('healthy sweep still reads every manifest and completes classification', async () => {
  pressureAfterGets = Infinity;
  const result = await runCasChunkGc({ dryRun: false });
  expect(result.ran).toBe(true);
  expect(gets).toBe(2);
  // One LIST per two-hex shard: the chunk pass walks all 256, each empty here.
  expect(lists).toBe(256);
  expect(result.liveChunks).toBe(1);
  expect(releases).toBe(1);
});

test('revalidation under pressure refuses the new manifest and moves nothing', async () => {
  revalidating = true;
  const result = await runCasChunkGc({ dryRun: false });
  expect(result.ran).toBe(false);
  expect(result.reason).toStartWith('memory guard:');
  expect(quarantineStopKind(result.reason)).toBe('memory');
  expect(templateQueries).toBe(2);
  expect(gets).toBe(2);
  expect(result.freed).toBe(0);
  expect(releases).toBe(1);
});

test('pressure between quarantine batches preserves progress and stops further moves', async () => {
  const { quarantineInBatches } = await import('./casGC');
  let batches = 0;
  const result = await quarantineInBatches({
    keys: ['test/chunks/a', 'test/chunks/b'], sizes: [1, 1], batchSize: 1,
    gate: async () => ({ ok: true }),
    revalidate: async () => {
      if (++batches === 2) throw new Error('memory guard: synthetic pressure');
      return new Set<string>();
    },
    move: async () => true,
  });
  expect(result.moved).toBe(1);
  expect(result.stoppedBy).toStartWith('memory guard:');
  expect(quarantineStopKind(result.stoppedBy)).toBe('memory');
});
