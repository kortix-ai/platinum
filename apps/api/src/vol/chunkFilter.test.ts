// The catalog's in-process filter of the table's shas (vol/chunkFilter.ts):
// membership, merging, what a merge and a pass cost the event loop, passes
// over a fake table, catch-up, rebuild, and its bounds.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { ChunkFilters, FILTER_EARLY_PASSES, FILTER_REBUILD_MS, PrefixSet, type FilterOptions, type FilterSnapshot, type FilterSource, type SnapshotStore } from './chunkFilter';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const key = (s: string) => s.slice(0, 10);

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

/** Longest stretch the event loop went without a turn while `run` ran. */
async function longestBlock(run: () => Promise<void>): Promise<number> {
  let last = performance.now(), worst = 0, on = true;
  const tick = () => { const t = performance.now(); worst = Math.max(worst, t - last); last = t; if (on) setImmediate(tick); };
  setImmediate(tick);
  await run();
  on = false;
  return worst;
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

  test('at the entry bound (16M) a set takes 64 MB of arrays, and no add or remove holds the event loop for more than a few ms', () => {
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
    let worst = 0;
    for (const s of shas) { const t = performance.now(); set.add(s); worst = Math.max(worst, performance.now() - t); }
    for (const s of shas) { const t = performance.now(); set.remove(s); worst = Math.max(worst, performance.now() - t); }
    // One bucket's merge: a few ms on a workstation; a shared CI runner adds
    // GC pauses. A merge of the whole set would take seconds.
    expect(worst).toBeLessThan(100);
    // A 4096-chunk claim's lookups.
    const t0 = performance.now();
    let hit = 0;
    for (let i = 0; i < 4096; i++) if (set.has(sha(`probe${i}`))) hit++;
    expect(performance.now() - t0).toBeLessThan(250);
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
          if (f.probable(`org${o}`, [sha('x')]) !== null) filtered++;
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
  }, 60_000); // a simulated day of claims: CPU-bound, slow on a shared CI runner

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

  test('a pass of 2M rows never holds the event loop long, and reports during its sort are kept', async () => {
    const n = 2_000_000;
    const per = 30_000;
    // One statement's rows at a time, as the database hands them over.
    const src: FilterSource = {
      pages: async () => Math.ceil(n / per),
      scan: async (_o, from) => Array.from({ length: Math.min(per, n - from * per) }, (_, i) => ({ o: 'big', p: sha(`b${from * per + i}`).slice(0, 10) })),
    };
    const f = new ChunkFilters(src, { scanPages: 1, pauseMs: 0 });
    const late = Array.from({ length: 200 }, (_, i) => sha(`late${i}`));
    let k = 0;
    const worst = await longestBlock(async () => {
      f.probable('big', []);
      // Reports keep arriving through the pass, its sort included.
      const feed = () => { if (k < late.length) { f.stored('big', [late[k++]!]); setImmediate(feed); } };
      setImmediate(feed);
      await f.settled();
    });
    expect(f.state('big')).toBe('ready');
    expect(f.entries()).toBeGreaterThan(n + late.length - 10); // 40 bits: a 2M set holds ~2 colliding pairs
    for (const s of late) expect(f.probable('big', [s])!.size).toBe(1);
    // One statement's 30k rows, or one bucket's sort: about 50-100 ms on a workstation,
    // up to ~170 ms on a shared CI runner. A pass that held the loop for its
    // whole 2M rows would take seconds.
    expect(worst).toBeLessThan(500);
  }, 60_000); // sorts 2M rows: CPU-bound, slow on a shared CI runner
});

describe('ChunkFilters snapshots', () => {
  /** A store in memory: what the last save left is what the next process loads. */
  function memStore() {
    const m = { snap: null as FilterSnapshot | null, saves: 0, failLoad: false, failSave: false };
    const store: SnapshotStore = {
      async load() { if (m.failLoad) throw new Error('disk gone'); return m.snap; },
      async save(s) { if (m.failSave) throw new Error('disk full'); m.snap = s; m.saves++; },
    };
    return { m, store };
  }
  const MIN = 60_000;

  test('a restart starts from the last snapshot: no pass, only the pages the table grew by, every saved org filtered at once', async () => {
    const t = table(1);
    for (let i = 0; i < 10; i++) { t.insert('org_a', sha(`a${i}`)); t.insert('org_b', sha(`b${i}`)); }
    let now = 0;
    const { m, store } = memStore();
    const opts: FilterOptions = { scanPages: 100, pauseMs: 0, now: () => now, store, log: () => {} };
    const f1 = new ChunkFilters(t.src, opts);
    f1.probable('org_a', []);
    f1.probable('org_b', []);
    await f1.settled();
    expect(f1.passes).toBe(1);
    expect(m.saves).toBe(1);
    // The table grows while the next process starts (the other colour).
    for (let i = 0; i < 3; i++) t.insert('org_a', sha(`new${i}`));
    now += 30 * MIN;
    const scansBefore = t.scans.length;
    const f2 = new ChunkFilters(t.src, opts);
    expect(f2.probable('org_a', [sha('a1')])).toBeNull(); // the first claim loads the snapshot
    await f2.settled();
    expect(f2.passes).toBe(0);
    expect(f2.state('org_a')).toBe('ready');
    expect([...f2.probable('org_a', [sha('a1'), sha('new2'), sha('nope')])!].sort()).toEqual([sha('a1'), sha('new2')].sort());
    // org_b was not claimed by this process yet, and is filtered from its first claim.
    expect([...f2.probable('org_b', [sha('b3'), sha('a3')])!]).toEqual([sha('b3')]);
    // Only the catch-up read the table: from 8 pages before where the pass ended.
    const reads = t.scans.slice(scansBefore);
    expect(reads.length).toBe(1);
    expect(reads[0]!.from).toBe(20 - 8);
  });

  test('the rebuild stays due rebuildMs after the snapshot\'s pass, not after the restart', async () => {
    const t = table(1);
    for (let i = 0; i < 4; i++) t.insert('org_a', sha(`r${i}`));
    let now = 0;
    const { store } = memStore();
    const opts: FilterOptions = { scanPages: 100, pauseMs: 0, now: () => now, store, log: () => {} };
    const f1 = new ChunkFilters(t.src, opts);
    f1.probable('org_a', []);
    await f1.settled();
    now = 5 * 60 * MIN;
    const f2 = new ChunkFilters(t.src, opts);
    f2.probable('org_a', []);
    await f2.settled();
    expect(f2.passes).toBe(0);
    now = FILTER_REBUILD_MS - MIN;
    f2.probable('org_a', []);
    await f2.settled();
    expect(f2.passes).toBe(0);
    now = FILTER_REBUILD_MS;
    f2.probable('org_a', []);
    await f2.settled();
    expect(f2.passes).toBe(1);
  });

  test('a snapshot past the rebuild interval, from a larger table, or malformed is not used: the first claim\'s pass reads the table', async () => {
    const t = table(1);
    for (let i = 0; i < 4; i++) t.insert('org_a', sha(`u${i}`));
    let now = 0;
    const { m, store } = memStore();
    const warn: string[] = [];
    const opts: FilterOptions = { scanPages: 100, pauseMs: 0, now: () => now, store, log: (x) => warn.push(x) };
    const f1 = new ChunkFilters(t.src, opts);
    f1.probable('org_a', []);
    await f1.settled();
    const good = m.snap!;
    const restart = async (snap: FilterSnapshot) => {
      m.snap = snap;
      const f = new ChunkFilters(t.src, opts);
      f.probable('org_a', []);
      await f.settled();
      return f;
    };
    now = FILTER_REBUILD_MS;
    expect((await restart(good)).passes).toBe(1);
    expect(warn.pop()).toContain('past the rebuild interval');
    now = MIN;
    expect((await restart({ ...good, pages: 999 })).passes).toBe(1);
    expect(warn.pop()).toContain('the table has 4');
    const unsorted = good.orgs[0]!.buckets.map((b) => b.slice());
    const b = unsorted.findIndex((x) => x.length >= 1);
    unsorted[b] = Uint32Array.of(unsorted[b]![0]!, unsorted[b]![0]!);
    expect((await restart({ ...good, orgs: [{ id: 'org_a', buckets: unsorted }] })).passes).toBe(1);
    expect(warn.pop()).toContain('not sorted and unique');
    expect((await restart({ ...good, orgs: [{ id: 'org_a', buckets: unsorted.slice(1) }] })).passes).toBe(1);
    expect(warn.pop()).toContain('no full bucket list');
    // And the good one still is.
    expect((await restart(good)).passes).toBe(0);
  });

  test('an org too large for a filter stays unfiltered after a restart, without a pass of its own', async () => {
    const t = table(1);
    for (let i = 0; i < 10; i++) t.insert('org_big', sha(`g${i}`));
    t.insert('org_a', sha('small'));
    let now = 0;
    const { m, store } = memStore();
    const opts: FilterOptions = { scanPages: 100, pauseMs: 0, maxEntries: 5, now: () => now, store, log: () => {} };
    const f1 = new ChunkFilters(t.src, opts);
    // org_big first: the pass's trim drops the least recently claimed first.
    f1.probable('org_big', []);
    f1.probable('org_a', []);
    await f1.settled();
    expect(f1.state('org_big')).toBe('off');
    expect(f1.state('org_a')).toBe('ready');
    expect(m.snap!.large).toEqual(['org_big']);
    now += 20 * MIN;
    const f2 = new ChunkFilters(t.src, opts);
    expect(f2.probable('org_big', [sha('g1')])).toBeNull();
    await f2.settled();
    expect(f2.state('org_big')).toBe('off');
    expect(f2.probable('org_a', [sha('small')])!.size).toBe(1);
    expect(f2.passes).toBe(0);
  });

  test('a store that fails costs only the snapshot', async () => {
    const t = table(1);
    for (let i = 0; i < 4; i++) t.insert('org_a', sha(`f${i}`));
    let now = 0;
    const { m, store } = memStore();
    const warn: string[] = [];
    const opts: FilterOptions = { scanPages: 100, pauseMs: 0, now: () => now, store, log: (x) => warn.push(x) };
    m.failSave = true;
    const f1 = new ChunkFilters(t.src, opts);
    f1.probable('org_a', []);
    await f1.settled();
    expect(f1.state('org_a')).toBe('ready');
    expect(warn.some((x) => x.includes('not saved (disk full)'))).toBe(true);
    m.failLoad = true;
    const f2 = new ChunkFilters(t.src, opts);
    f2.probable('org_a', []);
    await f2.settled();
    expect(warn.some((x) => x.includes('not read (disk gone)'))).toBe(true);
    expect(f2.passes).toBe(1);
    expect(f2.probable('org_a', [sha('f2')])!.size).toBe(1);
  });

  test('catch-ups save at most once per saveEveryMs; every pass saves', async () => {
    const t = table(1);
    t.insert('org_a', sha('c0'));
    let now = 0;
    const { m, store } = memStore();
    const f = new ChunkFilters(t.src, { scanPages: 100, pauseMs: 0, catchupMs: 10 * MIN, saveEveryMs: 60 * MIN, now: () => now, store, log: () => {} });
    f.probable('org_a', []);
    await f.settled();
    expect(m.saves).toBe(1);
    for (let k = 1; k <= 12; k++) {
      now = k * 10 * MIN;
      t.insert('org_a', sha(`c${k}`));
      await f.catchUpNow();
    }
    // 120 minutes of catch-ups: the saves at 60 and 120.
    expect(m.saves).toBe(3);
    expect(f.probable('org_a', [sha('c12')])!.size).toBe(1);
    // What was saved holds what the catch-ups read.
    const g = new ChunkFilters(t.src, { scanPages: 100, pauseMs: 0, now: () => now, store, log: () => {} });
    g.probable('org_a', []);
    await g.settled();
    expect(g.passes).toBe(0);
    expect(g.probable('org_a', [sha('c11')])!.size).toBe(1);
  });
});
