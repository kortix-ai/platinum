// THE CHUNK PASS WALKS THE 256 SHARDS IN PARALLEL, AND RESUMES EACH ONE.
//
// Prod 2026-11-05: one sequential listing with one 24-wide quarantine moved ~35
// objects/s. Its cursor crossed 1/256 of the keyspace in 8.5 h while
// stop-snapshots added ~170 orphans/s, and 308 M orphans (~86 TB of a 145 TB
// chunk store) piled up. The pass now lists and quarantines
// storage.cas_sweep_shard_workers shards at once. Every per-chunk decision is
// the same; these tests pin what the sharding itself must get right: every
// shard is reached, a live chunk is never moved, shards really run
// concurrently, and a stopped night resumes per shard, including from a cursor
// an older binary wrote.
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';

const DAY = 24 * 60 * 60 * 1000;
const PFX = 't/chunks/';
// Three chunks in each of shards 00, 5a and ff; the second one in 5a is live.
// The index sits right after the shard: the live set keys on a SHA's first 16
// hex chars, so SHAs that share them would all read as live (the safe collision).
const shaIn = (shard: string, i: number) => `${shard}${i.toString(16).padStart(2, '0')}${'0'.repeat(60)}`;
const LIVE = shaIn('5a', 2);
const chunks = ['00', '5a', 'ff'].flatMap((shard) => [1, 2, 3].map((i) => ({
  key: `${PFX}${shard}/${shaIn(shard, i)}`, size: 10, lastModified: new Date(Date.now() - 10 * DAY),
}))).sort((a, b) => (a.key < b.key ? -1 : 1));

const present = new Set<string>();
let storedCursor: string | null = null;
let cursorWrites: any[] = [];
let listedAfter: string[] = [];
let inflight = 0, maxInflight = 0;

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
      text: async () => { if (storedCursor === null) throw new Error('absent'); return storedCursor; },
      stat: async () => {
        const c = chunks.find((x) => x.key === key);
        if (!c || !present.has(key)) throw new Error('NoSuchKey');
        return { size: c.size, etag: '"e"', lastModified: c.lastModified };
      },
    }),
    write: async (key: string, body: string) => {
      if (key.endsWith('cas-sweep-cursor.json')) { storedCursor = body; cursorWrites.push(JSON.parse(body)); }
    },
    // A real S3 LIST: lexicographic, prefix-filtered, strictly after startAfter,
    // two keys a page. It yields a tick so concurrent listings can overlap.
    list: async (o: { prefix: string; startAfter?: string; maxKeys?: number }) => {
      if (!o.prefix.endsWith('/chunks/')) return { contents: [], isTruncated: false };
      inflight++; maxInflight = Math.max(maxInflight, inflight);
      listedAfter.push(o.startAfter ?? '');
      await new Promise((r) => setTimeout(r, 1));
      inflight--;
      const rest = chunks.filter((c) => present.has(c.key) && c.key.startsWith(o.prefix) && (!o.startAfter || c.key > o.startAfter));
      return { contents: rest.slice(0, 2), isTruncated: rest.length > 2 };
    },
  }),
}));
const casGC = await import('./casGC');
const moved: string[] = [];
casGC.__setCopyImpl(async () => ({ etag: 'e' }));
casGC.__setBatchDeleteImpl(async (_b, keys) => {
  for (const k of keys) { present.delete(k); moved.push(k); }
  return { deleted: keys.length, errors: [] };
});

beforeEach(() => {
  present.clear(); for (const c of chunks) present.add(c.key);
  storedCursor = null; cursorWrites = []; listedAfter = []; moved.length = 0;
  inflight = 0; maxInflight = 0;
  casGC.__setOrphanFlushAt(1);
  casGC.__setRevalidateReuseMs(0);
  casGC.__setSweepShardWorkers(4);
  process.env.PT_CAS_TRASH_PURGE = '0';
});
afterAll(() => {
  server.stop(true); casGC.__setCopyImpl(null); casGC.__setBatchDeleteImpl(null);
  casGC.__setOrphanFlushAt(null); casGC.__setRevalidateReuseMs(null); casGC.__setSweepShardWorkers(null); delete process.env.PT_CAS_TRASH_PURGE;
});

const keyOf = (shard: string, i: number) => `${PFX}${shard}/${shaIn(shard, i)}`;

describe('the sharded chunk pass', () => {
  test('every shard is reached, every orphan moved, the live chunk kept, and a clean end clears the cursor', async () => {
    const r = await casGC.runCasChunkGc({ dryRun: false });
    expect(r.ran).toBe(true);
    expect(r.freed).toBe(8);
    expect(present.has(keyOf('5a', 2))).toBe(true);
    expect(moved).not.toContain(keyOf('5a', 2));
    // Every one of the 256 shards started its own listing just before its first key.
    for (const s of casGC.CHUNK_SHARDS) expect(listedAfter).toContain(`${PFX}${s}`);
    expect(cursorWrites.at(-1)).toEqual({ startAfter: null, at: expect.any(String) });
  });

  // Fails on the sequential pass: it had exactly one LIST in flight at any time.
  test('shards are listed CONCURRENTLY, not one after another', async () => {
    await casGC.runCasChunkGc({ dryRun: false });
    expect(maxInflight).toBeGreaterThan(1);
  });

  test('ONE worker (the shipped default) lists one shard at a time and still sweeps them all', async () => {
    casGC.__setSweepShardWorkers(1);
    const r = await casGC.runCasChunkGc({ dryRun: false });
    expect(maxInflight).toBe(1);
    expect(r.freed).toBe(8);
    expect(present.has(keyOf('5a', 2))).toBe(true);
  });

  test('a v2 cursor: finished shards are not listed again, a partial shard resumes after its key', async () => {
    const shards: Record<string, string | true> = {};
    for (const s of casGC.CHUNK_SHARDS) if (s < '5a') shards[s] = true;
    shards['5a'] = keyOf('5a', 1);
    storedCursor = JSON.stringify({ v: 2, shards, startAfter: keyOf('5a', 1) });
    const r = await casGC.runCasChunkGc({ dryRun: false });
    expect(listedAfter).not.toContain(`${PFX}00`);
    expect(listedAfter).toContain(keyOf('5a', 1));
    // Shard 00 was finished, and 5a's first key is at or before the resume point.
    expect(present.has(keyOf('00', 1))).toBe(true);
    expect(present.has(keyOf('5a', 1))).toBe(true);
    // 5a's third key and all of ff were swept: 1 + 3.
    expect(r.freed).toBe(4);
  });

  test("an OLDER binary's cursor ({startAfter}) resumes no earlier and no later than it would have", async () => {
    storedCursor = JSON.stringify({ startAfter: keyOf('5a', 1) });
    const r = await casGC.runCasChunkGc({ dryRun: false });
    expect(present.has(keyOf('00', 1))).toBe(true);
    expect(present.has(keyOf('5a', 1))).toBe(true);
    expect(r.freed).toBe(4);
  });

  test('a dry run counts every orphan in every shard and writes no cursor', async () => {
    const r = await casGC.runCasChunkGc({ dryRun: true });
    expect(r.orphans).toBe(8);
    expect(moved.length).toBe(0);
    expect(cursorWrites.length).toBe(0);
  });

  test('progress is saved per shard while the pass runs', async () => {
    await casGC.runCasChunkGc({ dryRun: false });
    const mid = cursorWrites.find((c) => c.v === 2 && c.shards?.['00'] === true);
    expect(mid).toBeDefined();
  });
});

describe('the cursor format', () => {
  test('v1 → per-shard state', () => {
    const st = casGC.parseSweepCursor(JSON.stringify({ startAfter: keyOf('5a', 1) }), PFX);
    expect(st.get('00')).toBe(true);
    expect(st.get('59')).toBe(true);
    expect(st.get('5a')).toBe(keyOf('5a', 1));
    expect(st.has('5b')).toBe(false);
  });

  test('unreadable, foreign or empty input is the top of the keyspace', () => {
    for (const t of [null, '', 'not json', '{"startAfter":"other/prefix/aa/x"}', '{"v":2,"shards":{"zz":true,"00":"wrong/key"}}']) {
      expect(casGC.parseSweepCursor(t, PFX).size).toBe(0);
    }
  });

  test('v2 round-trips, and its legacy startAfter is never past an unfinished position', () => {
    const st: Map<string, string | true> = new Map();
    for (const s of casGC.CHUNK_SHARDS) if (s < '30') st.set(s, true);
    st.set('31', keyOf('31', 9));   // 30 not started, 31 part way
    st.set('40', true);
    const enc = casGC.encodeSweepCursor(st, PFX);
    const back = casGC.parseSweepCursor(enc, PFX);
    expect([...back.entries()].sort()).toEqual([...st.entries()].sort());
    // The first unfinished shard is 30, not started: an older binary resumes at its start.
    expect(JSON.parse(enc).startAfter).toBe(`${PFX}30`);
    expect(casGC.legacyStartAfter(new Map(), PFX)).toBeNull();
    expect(casGC.encodeSweepCursor(null, PFX)).toContain('"startAfter":null');
  });
});
