// The catalog's in-process filter of stored shas (vol/chunkFilter.ts):
// membership, merging, loading from a fake table, catch-up, and its bounds.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { ChunkFilters, PrefixSet, prefixOf, type FilterSource } from './chunkFilter';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** A table of pages, each holding (org, sha) rows of stored chunks. */
function table(pageRows = 4) {
  const rows: Array<{ org: string; sha: string }> = [];
  let gate: Promise<void> | null = null;
  let scans = 0;
  const src: FilterSource = {
    async pages() { return Math.ceil(rows.length / pageRows); },
    async scan(org, from, to) {
      scans++;
      if (gate) await gate;
      return rows.slice(from * pageRows, to * pageRows).filter((r) => r.org === org).map((r) => r.sha.slice(0, 16));
    },
  };
  return {
    src,
    rows,
    insert: (org: string, s: string) => rows.push({ org, sha: s }),
    hold() { let open!: () => void; gate = new Promise((r) => { open = r; }); return () => { gate = null; open(); }; },
    scans: () => scans,
  };
}

describe('PrefixSet', () => {
  test('holds what was added and absorbed, not what was removed, across merges', () => {
    const set = new PrefixSet(4);
    const a = Array.from({ length: 20 }, (_, i) => prefixOf(sha(`a${i}`)));
    set.absorb(BigUint64Array.from(a.slice(0, 10)));
    expect(set.merged).toBe(10);
    for (const p of a.slice(0, 10)) expect(set.has(p)).toBe(true);
    for (const p of a.slice(10)) expect(set.has(p)).toBe(false);
    // Adds sit unmerged until mergeAt, then land in the sorted array.
    for (const p of a.slice(10, 13)) set.add(p);
    expect(set.merged).toBe(10);
    expect(set.has(a[11]!)).toBe(true);
    set.add(a[13]!);
    expect(set.merged).toBe(14);
    for (const p of a.slice(0, 14)) expect(set.has(p)).toBe(true);
    // A removal hides an entry at once and drops it at the next merge.
    set.remove(a[2]!);
    expect(set.has(a[2]!)).toBe(false);
    set.add(a[2]!);
    expect(set.has(a[2]!)).toBe(true);
    set.remove(a[3]!);
    set.remove(a[4]!);
    set.remove(a[5]!);
    set.remove(a[6]!);
    expect(set.merged).toBe(10);
    for (const p of [a[3]!, a[4]!, a[5]!, a[6]!]) expect(set.has(p)).toBe(false);
    expect(set.has(a[2]!)).toBe(true);
  });

  test('a merge keeps the array sorted and unique, whatever order and repeats come in', () => {
    const set = new PrefixSet(1 << 20);
    const ps = Array.from({ length: 5000 }, (_, i) => prefixOf(sha(`m${i}`)));
    set.absorb(BigUint64Array.from([...ps.slice(0, 3000), ...ps.slice(0, 1000)].reverse()));
    for (const p of ps.slice(2000)) set.add(p);
    set.absorb(BigUint64Array.from(ps.slice(4000)));
    expect(set.merged).toBe(5000);
    expect(set.size).toBe(5000);
    for (const p of ps) expect(set.has(p)).toBe(true);
    expect(set.has(prefixOf(sha('absent')))).toBe(false);
    // The extremes of the key space.
    set.absorb(BigUint64Array.from([0n, (1n << 64n) - 1n]));
    expect(set.has(0n)).toBe(true);
    expect(set.has((1n << 64n) - 1n)).toBe(true);
    expect(prefixOf('f'.repeat(64))).toBe((1n << 64n) - 1n);
  });

  test('a million entries take 8 MB of array and answer a 4096-chunk claim in milliseconds', () => {
    const set = new PrefixSet();
    const n = 1_000_000;
    const all = new BigUint64Array(n);
    for (let i = 0; i < n; i++) all[i] = BigInt.asUintN(64, BigInt(i) * 0x9e3779b97f4a7c15n);
    set.absorb(all);
    expect(set.merged).toBe(n);
    const probe = Array.from({ length: 4096 }, (_, i) => sha(`probe${i}`));
    const t0 = performance.now();
    let hit = 0;
    for (const s of probe) if (set.has(prefixOf(s))) hit++;
    expect(hit).toBe(0);
    expect(performance.now() - t0).toBeLessThan(200);
  });
});

describe('ChunkFilters', () => {
  test('nothing is filtered until the org is loaded; then only held shas are probable', async () => {
    const t = table();
    const stored = Array.from({ length: 30 }, (_, i) => sha(`s${i}`));
    for (const s of stored) t.insert('org_a', s);
    t.insert('org_b', sha('other-org'));
    const f = new ChunkFilters(t.src, { scanPages: 2, pauseMs: 0 });
    const ask = [...stored.slice(0, 5), sha('new1'), sha('other-org')];
    expect(f.probable('org_a', ask)).toBeNull();
    expect(f.state('org_a')).toBe('loading');
    await f.settled('org_a');
    expect(f.state('org_a')).toBe('ready');
    expect([...f.probable('org_a', ask)!].sort()).toEqual(stored.slice(0, 5).sort());
    expect(t.scans()).toBe(4); // 31 rows over 8 pages, 2 pages a statement
  });

  test('claims during the load are not filtered, and reports during it are kept', async () => {
    const t = table();
    for (let i = 0; i < 12; i++) t.insert('org_a', sha(`l${i}`));
    const f = new ChunkFilters(t.src, { scanPages: 1, pauseMs: 0 });
    const open = t.hold();
    expect(f.probable('org_a', [sha('l0')])).toBeNull();
    // Concurrent claims while the load is held: all unfiltered, one load.
    const during = await Promise.all(Array.from({ length: 8 }, () => Promise.resolve(f.probable('org_a', [sha('l1')]))));
    expect(during.every((x) => x === null)).toBe(true);
    // Reported stored (and dropped) by this process while it loads.
    f.stored('org_a', [sha('reported'), sha('l5')]);
    f.forgot('org_a', [sha('l7')]);
    open();
    await f.settled('org_a');
    const got = f.probable('org_a', [sha('l0'), sha('l5'), sha('l7'), sha('reported'), sha('nope')])!;
    expect([...got].sort()).toEqual([sha('l0'), sha('l5'), sha('reported')].sort());
    expect(t.scans()).toBe(3); // one load, not one per claim
  });

  test('a stale positive is only probable, a stale negative is only new: the table decides', async () => {
    const t = table();
    t.insert('org_a', sha('kept'));
    t.insert('org_a', sha('dropped-elsewhere'));
    let now = 1_000;
    const f = new ChunkFilters(t.src, { pauseMs: 0, now: () => now });
    f.probable('org_a', []);
    await f.settled('org_a');
    // Another process stores a chunk: this filter does not hold it yet.
    t.insert('org_a', sha('stored-elsewhere'));
    t.rows.splice(1, 1);
    expect([...f.probable('org_a', [sha('kept'), sha('dropped-elsewhere'), sha('stored-elsewhere')])!].sort())
      .toEqual([sha('kept'), sha('dropped-elsewhere')].sort());
    // The catch-up reads the pages the table grew by, not the whole table.
    now += 11 * 60_000;
    const before = t.scans();
    f.probable('org_a', []);
    await f.settled('org_a');
    expect(t.scans() - before).toBe(1);
    expect(f.probable('org_a', [sha('stored-elsewhere')])!.has(sha('stored-elsewhere'))).toBe(true);
  });

  test('a catch-up reads only from the last pages read, and is not repeated before its interval', async () => {
    const t = table(1);
    for (let i = 0; i < 100; i++) t.insert('org_a', sha(`p${i}`));
    let now = 0;
    const f = new ChunkFilters(t.src, { scanPages: 10, pauseMs: 0, now: () => now });
    f.probable('org_a', []);
    await f.settled('org_a');
    expect(t.scans()).toBe(10);
    for (let i = 100; i < 105; i++) t.insert('org_a', sha(`p${i}`));
    now += 60_000;
    f.probable('org_a', []);
    await f.settled('org_a');
    expect(t.scans()).toBe(10); // not due yet
    await f.catchUpNow('org_a');
    expect(t.scans()).toBe(12); // pages 92..105: two statements of 10
    expect(f.probable('org_a', [sha('p104')])!.size).toBe(1);
  });

  test('the entry bound drops the least recently claimed org; an org past it alone is not filtered', async () => {
    const t = table();
    for (let i = 0; i < 6; i++) t.insert('org_a', sha(`a${i}`));
    for (let i = 0; i < 6; i++) t.insert('org_b', sha(`b${i}`));
    for (let i = 0; i < 12; i++) t.insert('org_big', sha(`g${i}`));
    const warn: string[] = [];
    const f = new ChunkFilters(t.src, { maxEntries: 10, pauseMs: 0, log: (m) => warn.push(m) });
    f.probable('org_a', []);
    await f.settled('org_a');
    f.probable('org_b', []);
    await f.settled('org_b');
    expect(f.state('org_a')).toBeNull(); // 12 entries > 10: org_a, least recent, went
    expect(f.state('org_b')).toBe('ready');
    expect(f.entries()).toBe(6);
    f.probable('org_big', []);
    await f.settled('org_big');
    expect(f.state('org_big')).toBe('off');
    expect(f.probable('org_big', [sha('g0')])).toBeNull();
    expect(warn.some((m) => m.includes('org_big'))).toBe(true);
    // Reports that push a held org past the bound turn it off too.
    f.stored('org_b', Array.from({ length: 5 }, (_, i) => sha(`more${i}`)));
    expect(f.state('org_b')).toBe('off');
    expect(f.entries()).toBe(0);
  });

  test('the org bound drops the least recently claimed org', async () => {
    const t = table();
    const f = new ChunkFilters(t.src, { maxOrgs: 2, pauseMs: 0 });
    for (const o of ['o1', 'o2']) { f.probable(o, []); await f.settled(o); }
    f.probable('o1', []); // o1 is now the most recent
    f.probable('o3', []);
    await f.settled('o3');
    expect(f.state('o2')).toBeNull();
    expect(f.state('o1')).toBe('ready');
    expect(f.state('o3')).toBe('ready');
  });

  test('a load that fails leaves claims unfiltered, and is tried again later', async () => {
    let fail = true;
    const t = table();
    t.insert('org_a', sha('x'));
    const src: FilterSource = { pages: t.src.pages, scan: async (...a) => { if (fail) throw new Error('boom'); return t.src.scan(...a); } };
    let now = 0;
    const warn: string[] = [];
    const f = new ChunkFilters(src, { pauseMs: 0, now: () => now, log: (m) => warn.push(m) });
    f.probable('org_a', []);
    await f.settled('org_a');
    expect(f.state('org_a')).toBe('off');
    expect(warn[0]).toContain('boom');
    fail = false;
    expect(f.probable('org_a', [sha('x')])).toBeNull();
    expect(f.state('org_a')).toBe('off');
    now += 11 * 60_000;
    expect(f.probable('org_a', [sha('x')])).toBeNull();
    await f.settled('org_a');
    expect(f.probable('org_a', [sha('x')])!.has(sha('x'))).toBe(true);
  });

  test('loads of several orgs run one at a time', async () => {
    const t = table();
    let inFlight = 0, most = 0;
    const src: FilterSource = {
      pages: async () => 4,
      scan: async () => { inFlight++; most = Math.max(most, inFlight); await new Promise((r) => setTimeout(r, 2)); inFlight--; return []; },
    };
    void t;
    const f = new ChunkFilters(src, { scanPages: 1, pauseMs: 0 });
    for (const o of ['a', 'b', 'c']) f.probable(o, []);
    await Promise.all(['a', 'b', 'c'].map((o) => f.settled(o)));
    expect(most).toBe(1);
    expect(['a', 'b', 'c'].map((o) => f.state(o))).toEqual(['ready', 'ready', 'ready']);
  });
});
