// THE SELF-THROTTLE IS OFF UNTIL ASKED FOR, AND BELOW THE KNOB WHEN IT IS ON.
//
// storage.cas_sweep_shard_workers x storage.cas_quarantine_copy_concurrency is
// every request the sweep sends at a bucket that every host's uploads and restores
// also use. These count real in-flight copies through a real run: off, the width
// is the knob to the request; on, it starts low, climbs, halves for every worker
// at once on one signal, and never passes the knob. The arithmetic is tabled in
// casSweepAutopilot.test.ts; this is that the sweep obeys it.
import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';

const DAY = 24 * 60 * 60 * 1000;
const PFX = 't/chunks/';
const sha = (shard: string, i: number) => `${shard}${i.toString(16).padStart(6, '0')}${'0'.repeat(56)}`;
const LIVE = 'f'.repeat(64);
// Enough orphans for several 1,000-key batches in one flush.
const chunks: Array<{ key: string; size: number; lastModified: Date }> = [];
const lastModified = new Date(Date.now() - 10 * DAY);
const fill = (perShard: number, shards: string[]) => {
  chunks.length = 0;
  for (const shard of shards) {
    for (let i = 0; i < perShard; i++) chunks.push({ key: `${PFX}${shard}/${sha(shard, i)}`, size: 1, lastModified });
  }
};

const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
  const body = Buffer.from(JSON.stringify({ chunks: [LIVE] }));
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
  if (q.includes('region_state')) return [];
  if (q.includes('FROM templates')) return [{ key: 'm/live.json' }];
  if (q.includes('FROM sandboxes')) return [];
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
      stat: async () => ({ size: 1, etag: '"e"', lastModified }),
    }),
    write: async () => {},
    // One page per shard: everything in the shard, then the next shard's first key.
    list: async (o: { prefix: string; startAfter?: string }) => {
      if (!o.prefix.endsWith('/chunks/')) return { contents: [], isTruncated: false };
      const rest = chunks.filter((c) => !o.startAfter || c.key > o.startAfter);
      return { contents: rest, isTruncated: false };
    },
  }),
}));
// Latency is steered, not measured. A real median over Bun.sleep grows with the
// width on a busy runner (which is the rule working, and a flaky test). The real
// medianCopyMs is tabled in casSweepAutopilot.test.ts; here each batch's median is
// scripted, and what the sweep handed over is recorded.
const autopilot = await import('./casSweepAutopilot');
// Captured now: mock.module patches the namespace above in place.
const realNextCopyThrottle = autopilot.nextCopyThrottle;
let medians: Array<number | null> = [];
let sampleCounts: number[] = [];
// Every step the controller takes, in order: one chain means one controller.
type Step = { from: number; to: number; throttled: number; epochAfter: number };
let steps: Step[] = [];
mock.module('./casSweepAutopilot', () => ({
  ...autopilot,
  medianCopyMs: (samples: number[]) => { sampleCounts.push(samples.length); return medians.shift() ?? null; },
  nextCopyThrottle: (...a: Parameters<typeof realNextCopyThrottle>) => {
    const out = realNextCopyThrottle(...a);
    steps.push({ from: a[0].concurrency, to: out.concurrency, throttled: a[1].throttled, epochAfter: out.epoch });
    return out;
  },
}));
const casGC = await import('./casGC');

// Copies in flight right now, and the most seen since each batch's deletes.
let inflight = 0, peak = 0;
let widths: number[] = [];
let copies = 0;
let onCopy: (n: number, key: string) => void = () => {};
casGC.__setCopyImpl(async (_bucket, srcKey) => {
  inflight++; peak = Math.max(peak, inflight);
  try {
    onCopy(++copies, srcKey);
    await Bun.sleep(0);
    return { etag: 'e' };
  } finally {
    inflight--;
  }
});
casGC.__setBatchDeleteImpl(async (_b, keys) => {
  widths.push(peak); peak = 0;
  return { deleted: keys.length, errors: [] };
});

let logs: string[] = [];
const logSpy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });

beforeEach(() => {
  inflight = 0; peak = 0; widths = []; copies = 0; onCopy = () => {}; logs = []; medians = []; sampleCounts = []; steps = [];
  casGC.__setOrphanFlushAt(100_000);
  casGC.__setRevalidateReuseMs(1_000_000);
  casGC.__setSweepShardWorkers(1);
  casGC.__setSweepAutothrottle(null);
  process.env.PT_CAS_TRASH_PURGE = '0';
});
afterAll(() => {
  server.stop(true); logSpy.mockRestore(); casGC.__setCopyImpl(null); casGC.__setBatchDeleteImpl(null);
  casGC.__setOrphanFlushAt(null); casGC.__setRevalidateReuseMs(null); casGC.__setSweepShardWorkers(null);
  casGC.__setSweepAutothrottle(null); delete process.env.PT_CAS_TRASH_PURGE;
});

describe('storage.cas_sweep_autothrottle off (the default)', () => {
  test('every batch runs at exactly the knob: no ramp, no ceiling, what it does today', async () => {
    fill(3200, ['00']);
    const r = await casGC.runCasChunkGc({ dryRun: false });
    expect(r.freed).toBe(3200);
    expect(widths).toEqual([24, 24, 24, 24]); // the 24 default of the knob
  });

  test('the shard line says so', async () => {
    fill(50, ['00']);
    await casGC.runCasChunkGc({ dryRun: false });
    expect(logs.find((l) => l.includes('shard 00 swept'))).toContain('copy=24/24');
  });

  test('a SlowDown changes nothing but the retry that was already there', async () => {
    fill(3200, ['00']);
    onCopy = (n) => { if (n === 1500) throw new Error('CopyObject HTTP 503: <Code>SlowDown</Code>'); };
    await casGC.runCasChunkGc({ dryRun: false });
    expect(widths).toEqual([24, 24, 24, 24]);
  });
});

describe('storage.cas_sweep_autothrottle on', () => {
  beforeEach(() => { casGC.__setSweepAutothrottle(true); });

  test('it starts low and earns a step per clean batch', async () => {
    fill(5000, ['00']);
    const r = await casGC.runCasChunkGc({ dryRun: false });
    expect(r.freed).toBe(5000);
    expect(widths).toEqual([4, 5, 6, 7, 8]);
  });

  test('the width is logged with its ceiling on the shard line', async () => {
    fill(3000, ['00']);
    await casGC.runCasChunkGc({ dryRun: false });
    expect(logs.find((l) => l.includes('shard 00 swept'))).toContain('copy=7/24');
  });

  test('it never passes the ceiling, however long it runs clean', async () => {
    fill(26_000, ['00']);
    await casGC.runCasChunkGc({ dryRun: false });
    expect(Math.max(...widths)).toBe(24);
    expect(widths.at(-1)).toBe(24);
    expect(widths.slice(0, 3)).toEqual([4, 5, 6]);
  }, 30_000);

  test('a SlowDown halves the next batch, then it climbs again', async () => {
    fill(6000, ['00']);
    onCopy = (n) => { if (n === 2500) throw new Error('CopyObject HTTP 503: <Code>SlowDown</Code>'); };
    await casGC.runCasChunkGc({ dryRun: false });
    // 4, 5, then 6 sees the SlowDown: 6 -> 3, then +1 a batch.
    expect(widths).toEqual([4, 5, 6, 3, 4, 5]);
  });

  test('a copy that fails for another reason slows nothing', async () => {
    fill(4000, ['00']);
    onCopy = (n) => { if (n === 1500) throw new Error('CopyObject HTTP 500: InternalError'); };
    await casGC.runCasChunkGc({ dryRun: false });
    expect(widths).toEqual([4, 5, 6, 7]);
  });

  test('a refused delete is the same bucket saying the same thing', async () => {
    fill(4000, ['00']);
    let deletes = 0;
    casGC.__setBatchDeleteImpl(async (_b, keys) => {
      widths.push(peak); peak = 0;
      if (++deletes === 2) return { deleted: keys.length - 1, errors: [`${keys[0]}: SlowDown`] };
      return { deleted: keys.length, errors: [] };
    });
    await casGC.runCasChunkGc({ dryRun: false });
    casGC.__setBatchDeleteImpl(async (_b, keys) => { widths.push(peak); peak = 0; return { deleted: keys.length, errors: [] }; });
    expect(widths).toEqual([4, 5, 2, 3]);
  });

  test('a batch whose median copy passes 4x the run\'s best halves the width', async () => {
    fill(5000, ['00']);
    medians = [10, 10, 100, 10, 10];
    await casGC.runCasChunkGc({ dryRun: false });
    expect(widths).toEqual([4, 5, 6, 3, 4]);
  });

  test('every copy in the batch is what the median is taken over', async () => {
    fill(3000, ['00']);
    await casGC.runCasChunkGc({ dryRun: false });
    expect(sampleCounts).toEqual([1000, 1000, 1000]);
  });

  // Two workers, two batches each. One controller is one chain of four steps,
  // whatever order the batches land in. Private controllers would read 4, 4, 5, 5.
  test('workers share one controller: every batch moves the same width', async () => {
    casGC.__setSweepShardWorkers(2);
    fill(2000, ['00', '01']);
    const r = await casGC.runCasChunkGc({ dryRun: false });
    expect(r.freed).toBe(4000);
    expect(steps.map((x) => x.from)).toEqual([4, 5, 6, 7]);
  });

  // Each worker's first batch hits a SlowDown: one burst, seen twice. The retry's
  // 250 ms keeps both batches open across the first halving, so the second report
  // is of a width that no longer exists. Without the epoch it would be 4 -> 2 -> 1.
  test('one burst seen by every worker slows them all, and only once', async () => {
    casGC.__setSweepShardWorkers(2);
    fill(2000, ['00', '01']);
    const hit = new Set<string>();
    onCopy = (_n, key) => {
      const shard = key.slice(PFX.length, PFX.length + 2);
      if (hit.has(shard)) return;
      hit.add(shard);
      throw new Error('CopyObject HTTP 503: <Code>SlowDown</Code>');
    };
    const r = await casGC.runCasChunkGc({ dryRun: false });
    expect(r.freed).toBe(4000);
    expect(steps.filter((x) => x.throttled > 0)).toHaveLength(2);
    expect(steps.slice(0, 2).map((x) => x.to)).toEqual([2, 2]);
    expect(steps.at(-1)!.epochAfter).toBe(1);
    // Both workers' second batches then run at the width the first one set.
    expect(steps.slice(2).map((x) => x.from)).toEqual([2, 3]);
  });
});
