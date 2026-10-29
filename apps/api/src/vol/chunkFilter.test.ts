// The catalog's in-process filter of the table's shas (vol/chunkFilter.ts):
// membership, merging, bounded storage, full-table passes, catch-up, rebuild
// and reports committed while a large pass is still in progress.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { ChunkFilters, FILTER_EARLY_PASSES, FILTER_REBUILD_MS, PrefixSet, type FilterOptions, type FilterSource } from './chunkFilter';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const key = (s: string) => s.slice(0, 10);

// Scan fixtures receive opaque 40-bit prefixes, not file bytes to hash. Keep
// every large-case row unique and spread over all 256 buckets without 2M hashes.
const largePrefix = (i: number) => (i & 255).toString(16).padStart(2, '0')
  + ((Math.imul(i, 1664525) + 1013904223) >>> 0).toString(16).padStart(8, '0');

/** A table of pages, each holding pageRows (org, sha) rows; a dropped row leaves a hole a later insert reuses. */
function table(pageRows = 4) {
  const rows: Array<{ org: string; sha: string } | null> = [];
  let gate: Promise<void> | null = null;
  const scans: Array<{ orgs: string[]; from: number; to: number }> = [];
  const src: FilterSource = {
    async pages() { return Math.ceil(rows.length / pageRows); },
    async scan(orgs, from, to) {
      scans.push({ orgs: [...orgs], from, to });
      if (gate) await gate;
      return rows.slice(from * pageRows, to * pageRows).filter((r) => r && orgs.includes(r.org)).map((r) => ({ o: r!.org, p: key(r!.sha) }));
    },
  };
  return {
    src,
    rows,
    scans,
    insert: (org: string, s: string) => rows.push({ org, sha: s }),
    /** Into the first hole, as Postgres reuses free space. */
    reuse: (org: string, s: string) => { const i = rows.indexOf(null); if (i < 0) rows.push({ org, sha: s }); else rows[i] = { org, sha: s }; },
    drop: (s: string) => { const i = rows.findIndex((r) => r?.sha === s); if (i >= 0) rows[i] = null; },
    hold() { let open!: () => void; gate = new Promise((r) => { open = r; }); return () => { gate = null; open(); }; },
  };
}

describe('PrefixSet', () => {
  test('holds what was added, not what was removed, across merges, and counts exactly', () => {
    const set = new PrefixSet(4);
    const a = Array.from({ length: 2000 }, (_, i) => sha(`a${i}`));
    for (const s of a.slice(0, 1000)) set.add(s);
    expect(set.size).toBe(1000);
    for (const s of a.slice(0, 1000)) expect(set.has(s)).toBe(true);
    for (const s of a.slice(1000)) expect(set.has(s)).toBe(false);
    // Adding twice is one entry; removing what is not there is nothing.
    set.add(a[0]!);
    set.remove(a[1500]!);
    expect(set.size).toBe(1000);
    for (const s of a.slice(0, 500)) set.remove(s);
    expect(set.size).toBe(500);
    for (const s of a.slice(0, 500)) expect(set.has(s)).toBe(false);
    for (const s of a.slice(500, 1000)) expect(set.has(s)).toBe(true);
    // Back again after a removal.
    set.add(a[3]!);
    expect(set.has(a[3]!)).toBe(true);
    expect(set.size).toBe(501);
    // Changes stay bounded per bucket: at most mergeAt - 1 in each of 256.
    expect(set.unmerged).toBeLessThan(256 * 4);
  });

  test('matches a plain Set over random adds and removes, at the edges of the key space too', () => {
    const set = new PrefixSet(8);
    const model = new Set<string>();
    const pool = [...Array.from({ length: 3000 }, (_, i) => sha(`r${i}`)), '0'.repeat(64), 'f'.repeat(64), `00${'f'.repeat(62)}`, `ff${'0'.repeat(62)}`];
    let seed = 7;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x80000000; };
    for (let i = 0; i < 40_000; i++) {
      const s = pool[Math.floor(rnd() * pool.length)]!;
      if (rnd() < 0.6) { set.add(s); model.add(key(s)); } else { set.remove(s); model.delete(key(s)); }
    }
    expect(set.size).toBe(model.size);
    for (const s of pool) expect(set.has(s)).toBe(model.has(key(s)));
  });

  test('the 16M-entry base stays within 64 MB and keeps exact membership across 140k changes', () => {
    const n = 16_000_000;
    const buckets: Uint32Array[] = [];
    let seed = 1;
    for (let b = 0; b < 256; b++) {
      const a = new Uint32Array(n / 256);
      for (let i = 0; i < a.length; i++) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; a[i] = seed; }
      a.sort();
      let k = 0;
      for (let i = 0; i < a.length; i++) if (k === 0 || a[k - 1] !== a[i]) a[k++] = a[i]!;
      buckets.push(a.slice(0, k));
    }
    const set = PrefixSet.of(buckets);
    expect(set.size).toBeGreaterThan(n - 20_000);
    expect(buckets.reduce((x, a) => x + a.byteLength, 0)).toBeLessThanOrEqual(64_000_000);
    // 140k changes: every bucket merges (at 256 changes) a few hundred times.
    const shas = Array.from({ length: 70_000 }, (_, i) => sha(`big${i}`));
    const initialSize = set.size;
    const touched = new Set(shas.map(key));
    const alreadyPresent = new Set(shas.filter((s) => set.has(s)).map(key));
    for (const s of shas) set.add(s);
    expect(set.size).toBe(initialSize + touched.size - alreadyPresent.size);
    expect(shas.every((s) => set.has(s))).toBe(true);
    for (const s of shas) set.remove(s);
    expect(set.size).toBe(initialSize - alreadyPresent.size);
    expect(shas.every((s) => !set.has(s))).toBe(true);
    // A 4096-chunk claim's lookups.
    let hit = 0;
    for (let i = 0; i < 4096; i++) if (set.has(sha(`probe${i}`))) hit++;
    expect(hit).toBeLessThan(5); // 40 bits: ~1 in 70k of absent shas collide at 16M
  });
});

describe('ChunkFilters', () => {
  test('nothing is filtered until a pass reads the org; then only shas it holds are probable', async () => {
    const t = table();
    const stored = Array.from({ length: 30 }, (_, i) => sha(`s${i}`));
    for (const s of stored) t.insert('org_a', s);
    t.insert('org_b', sha('other-org'));
    const f = new ChunkFilters(t.src, { scanPages: 2, pauseMs: 0 });
    const ask = [...stored.slice(0, 5), sha('new1'), sha('other-org')];
    expect(f.probable('org_a', ask)).toBeNull();
    expect(f.state('org_a')).toBe('loading');
    await f.settled();
    expect(f.state('org_a')).toBe('ready');
    expect([...f.probable('org_a', ask)!].sort()).toEqual(stored.slice(0, 5).sort());
    expect(t.scans.length).toBe(4); // 31 rows over 8 pages, 2 pages a statement
  });

  test('claims during the pass are not filtered, one pass serves them all, and reports and drops during it are kept', async () => {
    const t = table();
    for (let i = 0; i < 12; i++) t.insert('org_a', sha(`l${i}`));
    const f = new ChunkFilters(t.src, { scanPages: 1, pauseMs: 0 });
    const open = t.hold();
    expect(f.probable('org_a', [sha('l0')])).toBeNull();
    const during = await Promise.all(Array.from({ length: 8 }, () => Promise.resolve(f.probable('org_a', [sha('l1')]))));
    expect(during.every((x) => x === null)).toBe(true);
    // Recorded (and dropped) by this process while the pass reads: l7's row
    // is read after its drop, as a statement that began before it would.
    f.stored('org_a', [sha('reported'), sha('l5')]);
    f.forgot('org_a', [sha('l7')]);
    open();
    await f.settled();
    const got = f.probable('org_a', [sha('l0'), sha('l5'), sha('l7'), sha('reported'), sha('nope')])!;
    expect([...got].sort()).toEqual([sha('l0'), sha('l5'), sha('reported')].sort());
    expect(t.scans.length).toBe(3);
  });

  test('one pass reads the heap once for every org waiting; an org first claimed after it waits for the next, at most one per interval', async () => {
    const t = table(1);
    for (const o of ['o1', 'o2', 'o3', 'o4']) for (let i = 0; i < 5; i++) t.insert(o, sha(`${o}-${i}`));
    let now = 0;
    const f = new ChunkFilters(t.src, { scanPages: 100, pauseMs: 0, passMinMs: 600_000, now: () => now });
    const open = t.hold();
    for (const o of ['o1', 'o2', 'o3']) f.probable(o, []);
    open();
    await f.settled();
    expect(t.scans.length).toBe(1);
    expect(t.scans[0]!.orgs.sort()).toEqual(['o1', 'o2', 'o3']);
    expect(f.passes).toBe(1);
    // o4 comes later: no pass of its own before the interval.
    now += 60_000;
    expect(f.probable('o4', [sha('o4-0')])).toBeNull();
    await f.settled();
    expect(f.passes).toBe(1);
    expect(f.state('o4')).toBe('loading');
    now += 600_000;
    f.probable('o4', []);
    await f.settled();
    expect(f.passes).toBe(2);
    expect(t.scans[1]!.orgs.sort()).toEqual(['o1', 'o2', 'o3', 'o4']);
    expect(f.probable('o4', [sha('o4-0')])!.size).toBe(1);
  });

  test('pending rows are read too: a claim looks them up', async () => {
    const t = table();
    t.insert('org_a', sha('pending-elsewhere'));
    const f = new ChunkFilters(t.src, { pauseMs: 0 });
    f.probable('org_a', []);
    await f.settled();
    expect(f.probable('org_a', [sha('pending-elsewhere')])!.size).toBe(1);
  });

  test('a catch-up reads the pages the table grew by; a rebuild also finds rows in reused space and drops rows gone elsewhere', async () => {
    const t = table(1);
    for (let i = 0; i < 100; i++) t.insert('org_a', sha(`p${i}`));
    let now = 0;
    const f = new ChunkFilters(t.src, { scanPages: 10, pauseMs: 0, now: () => now });
    f.probable('org_a', []);
    await f.settled();
    expect(t.scans.length).toBe(10);
    // Another process: drops p3 (a hole on page 3), stores p100 into it and p101 at the end.
    t.drop(sha('p3'));
    t.reuse('org_a', sha('p100'));
    t.insert('org_a', sha('p101'));
    expect(f.probable('org_a', [sha('p3'), sha('p100'), sha('p101')])).toEqual(new Set([sha('p3')]));
    now += 60_000;
    f.probable('org_a', []);
    await f.settled();
    expect(t.scans.length).toBe(10); // nothing due yet
    now += 10 * 60_000;
    f.probable('org_a', []);
    await f.settled();
    expect(t.scans.length).toBe(11); // pages 92..101: one statement
    expect(t.scans[10]!.from).toBe(92);
    expect(f.probable('org_a', [sha('p3'), sha('p100'), sha('p101')])).toEqual(new Set([sha('p3'), sha('p101')]));
    now += FILTER_REBUILD_MS;
    f.probable('org_a', []);
    await f.settled();
    expect(f.passes).toBe(2);
    expect(f.probable('org_a', [sha('p3'), sha('p100'), sha('p101')])).toEqual(new Set([sha('p100'), sha('p101')]));
  });

  test('the entry bound drops the least recently claimed org to a marker; an org past it alone stays unfiltered and is not read again', async () => {
    const t = table();
    for (let i = 0; i < 6; i++) t.insert('org_a', sha(`a${i}`));
    for (let i = 0; i < 6; i++) t.insert('org_b', sha(`b${i}`));
    for (let i = 0; i < 12; i++) t.insert('org_big', sha(`g${i}`));
    const warn: string[] = [];
    const f = new ChunkFilters(t.src, { maxEntries: 10, pauseMs: 0, passMinMs: 0, log: (m) => warn.push(m) });
    f.probable('org_a', []);
    await f.settled();
    f.probable('org_b', []);
    await f.settled();
    // The second pass read both (12 > 10): org_a, least recent, went off.
    expect(f.state('org_a')).toBe('off');
    expect(f.state('org_b')).toBe('ready');
    expect(f.entries()).toBe(6);
    f.probable('org_big', []);
    await f.settled();
    expect(f.state('org_big')).toBe('off');
    expect(f.probable('org_big', [sha('g0')])).toBeNull();
    expect(warn.some((m) => m.includes('org_big'))).toBe(true);
    // Passes after it leave it out, and later fits and evictions keep its marker.
    f.stored('org_b', Array.from({ length: 5 }, (_, i) => sha(`more${i}`)));
    expect(f.state('org_b')).toBe('off'); // pushed past the bound alone
    expect(f.state('org_big')).toBe('off');
    const seen = t.scans.length, passes = f.passes;
    f.probable('org_c', []);
    await f.settled();
    expect(f.passes).toBe(passes + 1);
    expect(f.state('org_c')).toBe('ready');
    for (const s of t.scans.slice(seen)) expect(s.orgs).toEqual(['org_c']);
    expect(f.probable('org_big', [sha('g0')])).toBeNull();
    expect(f.state('org_big')).toBe('off');
  });

  test('a pass keeps what it gathers within the entry bound, dropping the least recently claimed orgs from it', async () => {
    const t = table(100);
    for (let i = 0; i < 8; i++) t.insert('old', sha(`old${i}`));
    for (let i = 0; i < 8; i++) t.insert('new', sha(`new${i}`));
    const f = new ChunkFilters(t.src, { maxEntries: 10, pauseMs: 0 });
    const open = t.hold();
    f.probable('old', []);
    f.probable('new', []);
    open();
    await f.settled();
    expect(f.state('old')).toBe('off');
    expect(f.state('new')).toBe('ready');
    expect(f.entries()).toBe(8);
  });

  test('an org a bound dropped is not read again until the next rebuild is due, so orgs that do not fit together do not make every claim a pass', async () => {
    const t = table();
    for (let i = 0; i < 6; i++) t.insert('org_a', sha(`a${i}`));
    for (let i = 0; i < 6; i++) t.insert('org_b', sha(`b${i}`));
    let now = 0;
    const f = new ChunkFilters(t.src, { maxEntries: 10, pauseMs: 0, passMinMs: 0, rebuildMs: 1_000, catchupMs: 1e9, now: () => now });
    f.probable('org_a', []);
    await f.settled();
    f.probable('org_b', []);
    await f.settled();
    expect(f.state('org_a')).toBe('off');
    const passes = f.passes;
    for (let i = 0; i < 3; i++) {
      expect(f.probable('org_a', [sha('a0')])).toBeNull();
      await f.settled();
    }
    expect(f.passes).toBe(passes);
    expect(f.state('org_a')).toBe('off');
    expect(f.state('org_b')).toBe('ready');
    now = 1_000;
    f.probable('org_a', []);
    await f.settled();
    expect(f.passes).toBe(passes + 1);
    expect(f.state('org_a')).toBe('ready');
    expect(f.state('org_b')).toBe('off');
  });

  test('the org bound drops the least recently claimed org', async () => {
    const t = table();
    const f = new ChunkFilters(t.src, { maxOrgs: 2, pauseMs: 0, passMinMs: 0 });
    for (const o of ['o1', 'o2']) { f.probable(o, []); await f.settled(); }
    f.probable('o1', []); // o1 is now the most recent
    f.probable('o3', []);
    await f.settled();
    expect(f.state('o2')).toBe('off');
    expect(f.state('o1')).toBe('ready');
    expect(f.state('o3')).toBe('ready');
  });

  test('more orgs than the bound holds, claiming in rotation for a day, cost a pass per rebuild plus a few for new orgs, not a pass per claim', async () => {
    const src: FilterSource = { pages: async () => 100, scan: async () => [] };
    const needle = sha('x');
    const day = async (n: number, opts: FilterOptions) => {
      let now = 0;
      const f = new ChunkFilters(src, { pauseMs: 0, scanPages: 1000, now: () => now, log: () => {}, ...opts });
      let claims = 0, filtered = 0;
      for (let m = 0; m < 24 * 60; m++) {
        now = m * 60_000;
        // Each org claims once an hour, spread over the hour.
        for (let o = 0; o < n; o++) {
          if (((o * 60) / n | 0) !== m % 60) continue;
          claims++;
          if (f.probable(`org${o}`, [needle]) !== null) filtered++;
          await f.settled();
        }
        await f.settled();
      }
      return { passes: f.passes, share: filtered / claims };
    };
    // 4 rebuilds a day, and at most FILTER_EARLY_PASSES more per rebuild interval.
    const most = 4 * (1 + FILTER_EARLY_PASSES) + 1;
    const over = await day(200, { maxOrgs: 64 });
    expect(over.passes).toBeLessThanOrEqual(most);
    const many = await day(1100, {});
    expect(many.passes).toBeLessThanOrEqual(most);
    expect(many.share).toBeGreaterThan(0.8);
  });

  test('a pass that fails leaves waiting orgs unfiltered and ready ones as they were, and is tried again after the interval', async () => {
    let fail = false;
    const t = table();
    t.insert('org_a', sha('x'));
    t.insert('org_b', sha('y'));
    const src: FilterSource = { pages: t.src.pages, scan: async (...a) => { if (fail) throw new Error('boom'); return t.src.scan(...a); } };
    let now = 0;
    const warn: string[] = [];
    const f = new ChunkFilters(src, { pauseMs: 0, now: () => now, log: (m) => warn.push(m) });
    f.probable('org_a', []);
    await f.settled();
    fail = true;
    now += 11 * 60_000;
    f.probable('org_b', []);
    await f.settled();
    expect(warn.some((m) => m.includes('boom'))).toBe(true);
    expect(f.state('org_b')).toBe('loading');
    expect(f.probable('org_a', [sha('x')])!.has(sha('x'))).toBe(true);
    fail = false;
    expect(f.probable('org_b', [sha('y')])).toBeNull();
    await f.settled();
    expect(f.state('org_b')).toBe('loading'); // not before the interval
    now += 11 * 60_000;
    f.probable('org_b', []);
    await f.settled();
    expect(f.probable('org_b', [sha('y')])!.has(sha('y'))).toBe(true);
  });

  test('passes and catch-ups run one at a time', async () => {
    let inFlight = 0, most = 0;
    const src: FilterSource = {
      pages: async () => 4,
      scan: async () => { inFlight++; most = Math.max(most, inFlight); await new Promise((r) => setTimeout(r, 2)); inFlight--; return []; },
    };
    const f = new ChunkFilters(src, { scanPages: 1, pauseMs: 0, passMinMs: 0 });
    for (const o of ['a', 'b', 'c']) f.probable(o, []);
    await f.settled();
    f.probable('d', []);
    await Promise.all([f.catchUpNow(), f.settled()]);
    expect(most).toBe(1);
    expect(['a', 'b', 'c', 'd'].map((o) => f.state(o))).toEqual(['ready', 'ready', 'ready', 'ready']);
  });

  test('reports into empty buckets and a drop survive a refresh yielding after real bucket work', async () => {
    const stored = `80${'0'.repeat(62)}`;
    const early = `00${'2'.repeat(62)}`, late = `ff${'3'.repeat(62)}`;
    let observed!: () => void;
    const during = new Promise<void>((resolve) => { observed = resolve; });
    let pending: Set<string> | null | undefined;
    const f: ChunkFilters = new ChunkFilters({
      pages: async () => 1,
      scan: async () => {
        setImmediate(() => {
          f.stored('org', [early, late]);
          f.forgot('org', [stored]);
          pending = f.probable('org', [early, late]);
          observed();
        });
        return [{ o: 'org', p: key(stored) }];
      },
    }, { pauseMs: 0 });
    expect(f.probable('org', [stored])).toBeNull();
    await during;
    await f.settled();
    expect(pending).toBeNull();
    expect([...f.probable('org', [stored, early, late])!]).toEqual([early, late]);
  });

  test('a 2M-row pass preserves reports committed while its final page is pending', async () => {
    const n = 2_000_000;
    const per = 30_000;
    // One statement's rows at a time, as the database hands them over.
    let lastPageReached!: () => void, releaseLastPage!: () => void;
    const lastPage = new Promise<void>((resolve) => { lastPageReached = resolve; });
    const released = new Promise<void>((resolve) => { releaseLastPage = resolve; });
    const src: FilterSource = {
      pages: async () => Math.ceil(n / per),
      scan: async (_o, from) => {
        const rows = Array.from({ length: Math.min(per, n - from * per) }, (_, i) => ({ o: 'big', p: largePrefix(from * per + i) }));
        if (from + 1 === Math.ceil(n / per)) { lastPageReached(); await released; }
        return rows;
      },
    };
    const f = new ChunkFilters(src, { scanPages: 1, pauseMs: 0 });
    const late = Array.from({ length: 200 }, (_, i) => sha(`late${i}`));
    f.probable('big', []);
    await lastPage;
    try {
      for (const s of late) f.stored('big', [s]);
      // An unfinished refresh must still fall back to the authoritative catalog.
      expect(f.probable('big', late)).toBeNull();
    } finally {
      releaseLastPage();
      await f.settled();
    }
    expect(f.state('big')).toBe('ready');
    expect(f.entries()).toBeGreaterThan(n + late.length - 10); // Allow valid 40-bit aliases, never missing reports.
    for (const s of late) expect(f.probable('big', [s])!.size).toBe(1);
    const scanned = [0, per - 1, per, Math.floor(n / 2), n - 1].map((i) => largePrefix(i).padEnd(64, '0'));
    expect([...f.probable('big', scanned)!]).toEqual(scanned);
  });
});
