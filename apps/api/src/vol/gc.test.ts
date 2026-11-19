// Volume GC decisions, table-driven. A retention or candidate bug deletes a
// customer's data; a billing-attribution bug charges them for someone else's.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { attributeUniqueBytes, computeRetained, loopDue, sweepCandidates, sweepRetryMs, trashAction, type Listed, type RetentionCommit } from './gc';

const H = 3_600_000;
const NOW = Date.UTC(2026, 8, 24, 12, 0, 0);
const opts = { keepLast: 3, days: 7 };
const c = (id: string, seq: number | null, ageMs: number, kind = 'fast'): RetentionCommit =>
  ({ id, seq, onHead: seq !== null, kind: seq === null ? 'side' : kind, createdAt: NOW - ageMs });

describe('computeRetained', () => {
  const cases: Array<{ name: string; commits: RetentionCommit[]; pinned?: string[]; keep: string[] }> = [
    { name: 'the last N head commits are always kept, however old',
      commits: [c('a', 1, 30 * 24 * H), c('b', 2, 29 * 24 * H), c('c', 3, 28 * 24 * H), c('d', 4, 27 * 24 * H)],
      keep: ['b', 'c', 'd'] },
    { name: 'everything younger than an hour is kept',
      commits: [c('o1', 1, 60 * 24 * H), c('o2', 2, 60 * 24 * H), c('o3', 3, 60 * 24 * H), c('o4', 4, 60 * 24 * H),
        c('y1', 5, 10 * 60_000), c('y2', 6, 5 * 60_000)],
      keep: ['o4', 'y1', 'y2'] },
    { name: 'older than an hour: one per 10-minute bucket, the newest',
      commits: [c('p1', 1, 3 * H + 9 * 60_000), c('p2', 2, 3 * H + 8 * 60_000), c('p3', 3, 3 * H + 7 * 60_000),
        c('n1', 4, 60 * 24 * H), c('n2', 5, 60 * 24 * H), c('n3', 6, 60 * 24 * H)].map((x, i) => ({ ...x, seq: [1, 2, 3, 10, 11, 12][i]! })),
      keep: ['p3', 'n1', 'n2', 'n3'] },
    { name: 'api, restore and fork commits are never thinned',
      commits: [c('x1', 1, 2 * H + 60_000, 'api'), c('x2', 2, 2 * H + 30_000, 'restore'), c('x3', 3, 2 * H, 'fast'),
        c('z1', 10, 90 * 24 * H), c('z2', 11, 90 * 24 * H), c('z3', 12, 90 * 24 * H)],
      keep: ['x1', 'x2', 'x3', 'z1', 'z2', 'z3'] },
    { name: 'past 7 days only the last N and pins survive',
      commits: [c('old', 1, 8 * 24 * H), c('h1', 2, 30 * 24 * H), c('h2', 3, 30 * 24 * H), c('h3', 4, 30 * 24 * H)].map((x, i) => ({ ...x, seq: i + 1 })),
      pinned: ['old'], keep: ['old', 'h1', 'h2', 'h3'] },
    { name: 'side commits live 7 days, then only while pinned',
      commits: [c('s-new', null, 6 * 24 * H), c('s-old', null, 8 * 24 * H), c('s-pinned', null, 30 * 24 * H), c('h', 1, H)],
      pinned: ['s-pinned'], keep: ['s-new', 's-pinned', 'h'] },
  ];
  for (const t of cases) {
    test(t.name, () => {
      const got = computeRetained(t.commits, new Set(t.pinned ?? []), NOW, opts);
      expect([...got].sort()).toEqual([...t.keep].sort());
    });
  }
});

describe('sweepCandidates', () => {
  const o = (sha: string, ageH: number): Listed => ({ key: `p/vol/org/blocks/${sha.slice(0, 2)}/${sha}`, sha, kind: 'blocks', size: 1, mtimeMs: NOW - ageH * H });
  const trashMs = 48 * H;
  const cases: Array<{ name: string; listed: Listed[]; live: string[]; oldestIntentMs: number | null; want: string[] }> = [
    { name: 'unreferenced and old: candidate', listed: [o('aa01', 50)], live: [], oldestIntentMs: null, want: ['aa01'] },
    { name: 'referenced: never', listed: [o('aa02', 500)], live: ['aa02'], oldestIntentMs: null, want: [] },
    { name: 'inside the trash window: never', listed: [o('aa03', 47)], live: [], oldestIntentMs: null, want: [] },
    { name: 'newer than the oldest active intent: never', listed: [o('aa04', 60), o('aa05', 100)], live: [], oldestIntentMs: NOW - 80 * H, want: ['aa05'] },
    { name: 'unknown mtime: never', listed: [{ ...o('aa06', 100), mtimeMs: NaN }], live: [], oldestIntentMs: null, want: [] },
  ];
  for (const t of cases) {
    test(t.name, () => {
      const got = sweepCandidates(t.listed, new Set(t.live), NOW, { trashMs, oldestIntentMs: t.oldestIntentMs });
      expect(got.map((x) => x.sha)).toEqual(t.want);
    });
  }
});

describe('trashAction', () => {
  // A restore, fork or tag of an expired commit makes its quarantined blocks
  // live again; emptying the trash must bring them back, never delete them.
  const trashMs = 48 * H;
  const cases: Array<{ name: string; ageH: number; live: boolean; want: ReturnType<typeof trashAction> }> = [
    { name: 'live again and old: restored, not deleted', ageH: 500, live: true, want: 'restore' },
    { name: 'live again and fresh: restored', ageH: 1, live: true, want: 'restore' },
    { name: 'dead and past the window: deleted', ageH: 49, live: false, want: 'delete' },
    { name: 'dead inside the window: kept', ageH: 47, live: false, want: 'keep' },
  ];
  for (const t of cases) {
    test(t.name, () => {
      expect(trashAction({ sha: 'ab', mtimeMs: NOW - t.ageH * H }, new Set(t.live ? ['ab'] : []), NOW, trashMs)).toBe(t.want);
    });
  }
  test('unknown mtime is never deleted', () => expect(trashAction({ sha: 'ab', mtimeMs: NaN }, new Set(), NOW, trashMs)).toBe('keep'));
});

describe('loopDue', () => {
  // The daily sweep writes the bill and reclaims storage. Its schedule is the
  // wall clock in region_state, never process uptime.
  const DAY = 24 * H;
  const cases: Array<{ name: string; st: Parameters<typeof loopDue>[0]; want: boolean }> = [
    { name: 'never ran: due', st: {}, want: true },
    { name: 'succeeded 23 h ago: not due', st: { lastRunAt: NOW - 23 * H, lastSuccessAt: NOW - 23 * H }, want: false },
    { name: 'succeeded 25 h ago: due', st: { lastRunAt: NOW - 25 * H, lastSuccessAt: NOW - 25 * H }, want: true },
    { name: 'a run started 10 min ago and has not finished: not retried yet', st: { lastRunAt: NOW - 10 * 60_000, lastSuccessAt: NOW - 30 * H }, want: false },
    { name: 'a run started 2 h ago never finished: retried', st: { lastRunAt: NOW - 2 * H, lastSuccessAt: NOW - 30 * H }, want: true },
  ];
  for (const t of cases) test(t.name, () => expect(loopDue(t.st, NOW, DAY, H)).toBe(t.want));
});

describe('sweepRetryMs', () => {
  // A run a deploy stopped saved its shards and let its lease go: resumed at once.
  test('stopped by a shutdown: no wait', () => {
    const st = { lastRunAt: NOW - 5 * 60_000, interruptedAt: NOW - 60_000, lastSuccessAt: NOW - 30 * H };
    expect(sweepRetryMs(st)).toBe(0);
    expect(loopDue(st, NOW, 24 * H, sweepRetryMs(st))).toBe(true);
  });
  test('a later run that did not finish (crash, lost lease): the hour', () => {
    expect(sweepRetryMs({ lastRunAt: NOW - 5 * 60_000, interruptedAt: NOW - 2 * H })).toBe(H);
    expect(sweepRetryMs({ lastRunAt: NOW - 5 * 60_000 })).toBe(H);
  });
});

describe('attributeUniqueBytes', () => {
  test('a shared object bills to the oldest volume that reaches it', () => {
    const sizes = new Map([['s1', 100], ['s2', 50], ['s3', 7]]);
    const got = attributeUniqueBytes([
      { id: 'vol_old', shas: new Set(['s1', 's2']) },
      { id: 'vol_fork', shas: new Set(['s1', 's2', 's3']) },
      { id: 'vol_empty', shas: new Set() },
    ], sizes);
    expect(Object.fromEntries(got)).toEqual({ vol_old: 150, vol_fork: 7, vol_empty: 0 });
  });
  test('an object with no listed size (platform-owned) bills nothing', () => {
    const got = attributeUniqueBytes([{ id: 'v', shas: new Set(['platform']) }], new Map());
    expect(got.get('v')).toBe(0);
  });
});

describe('the template CAS sweep cannot reach volume objects', () => {
  test('runCasChunkGc only ever lists <prefix>/chunks/ and <prefix>/chunks-trash/', () => {
    // Every S3 LIST in casGC.ts names its prefix through one of these two
    // variables; neither can contain /vol/, which is where every volume key lives.
    const src = readFileSync(join(import.meta.dir, '..', 'casGC.ts'), 'utf8');
    const lists = [...src.matchAll(/\.list\(\{\s*prefix:\s*([A-Za-z_]+)/g)].map((m) => m[1]);
    expect(lists.length).toBeGreaterThan(0);
    for (const p of lists) expect(['chunkPrefix', 'trashPrefix']).toContain(p);
    expect(src).toContain("`${cfg.prefix}/chunks/`");
    expect(src).not.toMatch(/\/vol\//);
  });
});
