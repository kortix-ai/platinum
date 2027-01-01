// The catalog's in-process filter of the table's shas (vol/chunkFilter.ts):
// no false negatives and its false positive rate, what a pass costs the event
// loop, passes over a fake table, catch-up, rebuild, and its bounds.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { ChunkFilters, FILTER_BITS_PER_ENTRY, FILTER_EARLY_PASSES, FILTER_MAX_BYTES, FILTER_MIN_CAP, FILTER_REBUILD_MS, FILTER_SCAN_PAGES, FILTER_SCAN_PAUSE_MAX_MS, FILTER_SCAN_PAUSE_MS, FILTER_STALE_SNAPSHOT_REBUILDS, scanPause, ShaBloom, type FilterOptions, type FilterSnapshot, type FilterSource, type SnapshotStore } from './chunkFilter';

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

describe('ShaBloom', () => {
  test('never answers no for a sha it was given, answers yes for ~0.8% of others at 10 bits, and takes 1.25 bytes an entry', () => {
    const n = 1_000_000;
    const f = ShaBloom.sized(n);
    const held = Array.from({ length: n }, (_, i) => sha(`h${i}`));
    for (const s of held) f.add(s);
    expect(f.size).toBeGreaterThan(n * 0.995); // an add a filter already said yes to is not counted
    for (const s of held) if (!f.has(s)) throw new Error(`false negative: ${s}`);
    let yes = 0;
    const probes = 200_000;
    for (let i = 0; i < probes; i++) if (f.has(sha(`absent${i}`))) yes++;
    expect(yes / probes).toBeGreaterThan(0.004);
    expect(yes / probes).toBeLessThan(0.012);
    expect(f.bytes / n).toBe(1.25);
    // Prod 2026-11-06: 44 M rows across orgs fit FILTER_MAX_BYTES at full precision, with room for ~80 M.
    expect(Math.floor((FILTER_MAX_BYTES * 8) / FILTER_BITS_PER_ENTRY)).toBeGreaterThan(80_000_000);
  }, 60_000); // 1.2 M sha256s: 6.3 s on a loaded CI runner (Dev host roll 42467554656) against bun's 5 s default

  test('grown a layer at a time from its smallest size, or filled past its size, it still never answers no for a sha it was given', () => {
    const grown = ShaBloom.sized(FILTER_MIN_CAP);
    const over = ShaBloom.sized(1_000);
    const held = Array.from({ length: 50_000 }, (_, i) => sha(`g${i}`));
    for (const s of held) {
      if (grown.add(s) && grown.filled) grown.grow(grown.cap);
      over.add(s);
    }
    expect(grown.state.length).toBe(7); // 1k, 1k, 2k, ..., 32k
    expect(grown.bytes / grown.size).toBeLessThan(2 * 1.25 + 0.1);
    for (const s of held) if (!grown.has(s) || !over.has(s)) throw new Error(`false negative: ${s}`);
    // 50x past its size the overfilled one says yes to almost everything: a lookup each, never a miss.
    let yes = 0;
    for (let i = 0; i < 1000; i++) if (over.has(sha(`n${i}`))) yes++;
    expect(yes).toBeGreaterThan(900);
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
    // Recorded by this process while the pass reads. A drop is not taken out
    // (a Bloom filter cannot): l7 is a lookup that finds nothing until the
    // next rebuild.
    f.stored('org_a', [sha('reported'), sha('l5')]);
    f.forgot('org_a', [sha('l7')]);
    open();
    await f.settled();
    const got = f.probable('org_a', [sha('l0'), sha('l5'), sha('l7'), sha('reported'), sha('nope')])!;
    expect([...got].sort()).toEqual([sha('l0'), sha('l5'), sha('l7'), sha('reported')].sort());
    expect(t.scans.length).toBe(3);
  });

  test('a chunk recorded while a pass still reads the table\'s size is kept: the next claim finds it, for a new org and on a rebuild', async () => {
    const t = table();
    let open: () => void = () => {};
    let held: Promise<void> | null = null;
    // The size is read before the row lands; the pass then waits, as on a
    // round trip, before it builds its filters.
    const src: FilterSource = { ...t.src, async pages() { const n = await t.src.pages(); if (held) await held; return n; } };
    const hold = () => { held = new Promise((r) => { open = () => { held = null; r(); }; }); };
    let now = 0;
    const f = new ChunkFilters(src, { scanPages: 1, pauseMs: 0, now: () => now });
    hold();
    expect(f.probable('org_a', [sha('x')])).toBeNull();
    t.insert('org_a', sha('x'));
    f.stored('org_a', [sha('x')]);
    open();
    await f.settled();
    expect([...f.probable('org_a', [sha('x')])!]).toEqual([sha('x')]);
    // A rebuild replaces a ready org's filter: a row recorded while it sizes
    // must not go with the old one.
    now += FILTER_REBUILD_MS;
    hold();
    f.probable('org_a', [sha('y')]);
    t.insert('org_a', sha('y'));
    f.stored('org_a', [sha('y')]);
    open();
    await f.settled();
    expect([...f.probable('org_a', [sha('x'), sha('y')])!].sort()).toEqual([sha('x'), sha('y')].sort());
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

  test('past the byte bound a pass sizes every org at fewer bits and drops none; a filter that cannot grow fills past its size and still misses nothing', async () => {
    const t = table(100);
    const a = Array.from({ length: 3000 }, (_, i) => sha(`a${i}`));
    const b = Array.from({ length: 3000 }, (_, i) => sha(`b${i}`));
    for (const s of a) t.insert('org_a', s);
    for (const s of b) t.insert('org_b', s);
    let now = 0;
    // 4 KB: 2 x 3000 entries at 10 bits would take 7.5 KB.
    const f = new ChunkFilters(t.src, { maxBytes: 4096, pauseMs: 0, passMinMs: 0, now: () => now, log: () => {} });
    f.probable('org_a', []);
    f.probable('org_b', []);
    await f.settled();
    expect([f.state('org_a'), f.state('org_b')]).toEqual(['ready', 'ready']);
    expect(f.probable('org_a', a)!.size).toBe(a.length);
    expect(f.probable('org_b', b)!.size).toBe(b.length);
    // The rebuild knows both sizes: each gets its share of the bound at once.
    now += FILTER_REBUILD_MS;
    f.probable('org_a', []);
    await f.settled();
    expect(f.bytes()).toBeLessThanOrEqual(4096 + 16);
    const more = Array.from({ length: 5000 }, (_, i) => sha(`more${i}`));
    f.stored('org_a', more);
    expect(f.bytes()).toBeLessThanOrEqual(4096 + 16);
    expect(f.probable('org_a', [...a, ...more])!.size).toBe(a.length + more.length);
    expect(f.probable('org_b', b)!.size).toBe(b.length);
    let yes = 0;
    for (let i = 0; i < 1000; i++) if (f.probable('org_b', [sha(`absent${i}`)])!.size) yes++;
    expect(yes).toBeLessThan(1000); // fewer bits: more lookups, still not all
  });

  test('a pass sizes an org it has no filter for from the table\'s statistics: one layer, not one per doubling', async () => {
    const t = table(1000);
    const big = Array.from({ length: 40_000 }, (_, i) => sha(`big${i}`));
    for (const s of big) t.insert('org_big', s);
    const src: FilterSource = { ...t.src, sizes: async () => new Map([['org_big', 39_000]]) };
    const f = new ChunkFilters(src, { pauseMs: 0, log: () => {} });
    f.probable('org_big', []);
    await f.settled();
    expect(f.probable('org_big', big)!.size).toBe(big.length);
    // ~1.25 x 39k entries at 10 bits; doubling from 1k would hold 64k.
    expect(f.bytes()).toBeLessThan(39_000 * 1.25 * 1.25 + 64);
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

  test('a pass of 2M rows never holds the event loop long, and reports during it are kept', async () => {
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
    const t0 = performance.now();
    const worst = await longestBlock(async () => {
      f.probable('big', []);
      // Reports keep arriving through the pass, its sort included.
      const feed = () => { if (k < late.length) { f.stored('big', [late[k++]!]); setImmediate(feed); } };
      setImmediate(feed);
      await f.settled();
    });
    const pass = performance.now() - t0;
    expect(f.state('big')).toBe('ready');
    // An add the filter already said yes to is not counted. Grown from its
    // smallest size (no statistics here) through 12 layers, it says yes to ~8%.
    expect(f.entries()).toBeGreaterThan((n + late.length) * 0.9);
    for (const s of late) expect(f.probable('big', [s])!.size).toBe(1);
    for (let i = 0; i < n; i += 997) expect(f.probable('big', [sha(`b${i}`)])!.size).toBe(1);
    // One statement's 30k rows: tens of ms on a workstation, more on a shared
    // CI runner. A pass that held the loop would block for nearly the whole
    // pass, so the bound is a share of the pass's own time (67 statements, at
    // most 8 of them in one block) and never under 500 ms. A fixed 500 ms read
    // 524 and 526 ms on shared runners for a pass of ~10 s (2026-11-07, #3059).
    expect(worst).toBeLessThan(Math.max(500, pass / 8));
  }, 60_000); // hashes 2M rows: CPU-bound, slow on a shared CI runner
});

describe('ChunkFilters gives way to a slow database', () => {
  // Prod 2026-11-16 17:50-18:10: a pass at a fixed 400 ms pause kept reading through a stretch where the disk reads
  // were saturated (customer requests over 3 s 0-4 -> 19-26 per 10 min). Its pause now follows its own statements.
  test('the pause is the base when a statement is quick, twice the statement when it is slow, capped', () => {
    expect(scanPause(FILTER_SCAN_PAUSE_MS, 150)).toBe(FILTER_SCAN_PAUSE_MS);            // a quiet prod statement
    expect(scanPause(FILTER_SCAN_PAUSE_MS, 1500)).toBe(3000);
    expect(scanPause(FILTER_SCAN_PAUSE_MS, 60_000)).toBe(FILTER_SCAN_PAUSE_MAX_MS);
    expect(scanPause(0, 0)).toBe(0);                                                      // tests: no wait at all
    expect(scanPause(20_000, 0)).toBe(20_000);                                            // a base above the cap stays
  });

  test('a pass and a catch-up pause after each statement as long as the database made it take', async () => {
    const t = table(1);
    for (let i = 0; i < 4; i++) t.insert('org_a', sha(`a-${i}`));
    let now = 0;
    const took = [100, 1500, 8000, 100];        // ms each statement takes, in order
    const src: FilterSource = { ...t.src, async scan(orgs, from, to) { now += took.shift() ?? 100; return t.src.scan(orgs, from, to); } };
    const slept: number[] = [];
    const lines: string[] = [];
    const log = console.log;
    console.log = (m: string) => { lines.push(String(m)); };
    try {
      const f = new ChunkFilters(src, { scanPages: 1, now: () => now, sleep: async (ms) => { slept.push(ms); }, log: () => {} });
      f.probable('org_a', [sha('a-0')]);
      await f.settled();
      expect([...f.probable('org_a', [sha('a-3')])!]).toEqual([sha('a-3')]);             // the pass still reads every page
      expect(slept).toEqual([FILTER_SCAN_PAUSE_MS, 3000, FILTER_SCAN_PAUSE_MAX_MS]);
      expect(lines.some((l) => l.includes('paused longer after 2 slow statement(s)'))).toBe(true);
    } finally {
      console.log = log;
    }
  });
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

  test('a snapshot just past the rebuild interval is still used: its orgs are filtered at once and the rebuild that starts reads every one of them', async () => {
    // Prod 2026-11-14 15:38: the snapshot held 6 orgs, was 367 min old, and the first claim after the
    // start came from another org. Discarded, the rebuild read that one org and the others asked the
    // database for every chunk until a later pass.
    const t = table(1);
    for (let i = 0; i < 6; i++) { t.insert('org_a', sha(`sa${i}`)); t.insert('org_b', sha(`sb${i}`)); t.insert('org_c', sha(`sc${i}`)); }
    let now = 0;
    const { store } = memStore();
    const warn: string[] = [];
    const opts: FilterOptions = { scanPages: 100, pauseMs: 0, now: () => now, store, log: (x) => warn.push(x) };
    const f1 = new ChunkFilters(t.src, opts);
    f1.probable('org_a', []);
    f1.probable('org_b', []);
    await f1.settled();
    expect(f1.passes).toBe(1);
    now = FILTER_REBUILD_MS + 7 * MIN;
    const f2 = new ChunkFilters(t.src, opts);
    f2.probable('org_c', []); // the first claim after the start is not one of the snapshot's orgs
    await f2.settled();
    for (const org of ['org_a', 'org_b', 'org_c']) expect(f2.state(org), `${org} filtered after the start`).toBe('ready');
    expect([...f2.probable('org_a', [sha('sa2'), sha('sb2'), sha('none')])!]).toEqual([sha('sa2')]);
    expect([...f2.probable('org_b', [sha('sb4'), sha('sa4')])!]).toEqual([sha('sb4')]);
    expect([...f2.probable('org_c', [sha('sc1'), sha('sa1')])!]).toEqual([sha('sc1')]);
    expect(f2.passes, 'one rebuild, at once').toBe(1);
    expect(warn.some((w) => w.includes('past the rebuild interval') && w.includes('rebuild, which starts now'))).toBe(true);
  });

  test(`a snapshot ${FILTER_STALE_SNAPSHOT_REBUILDS} rebuild intervals old, from a larger table, or malformed is not used: the first claim's pass reads the table`, async () => {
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
    now = FILTER_STALE_SNAPSHOT_REBUILDS * FILTER_REBUILD_MS;
    expect((await restart(good)).passes).toBe(1);
    expect(warn.pop()).toContain(`past ${FILTER_STALE_SNAPSHOT_REBUILDS} rebuild intervals`);
    now = MIN;
    expect((await restart({ ...good, pages: 999 })).passes).toBe(1);
    expect(warn.pop()).toContain('the table has 4');
    const layer = good.orgs[0]!.layers[0]!;
    expect((await restart({ ...good, orgs: [{ id: 'org_a', layers: [{ ...layer, k: 0 }] }] })).passes).toBe(1);
    expect(warn.pop()).toContain('layer out of range');
    expect((await restart({ ...good, orgs: [{ id: 'org_a', layers: [] }] })).passes).toBe(1);
    expect(warn.pop()).toContain('no layers');
    // And the good one still is.
    expect((await restart(good)).passes).toBe(0);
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

// A pass reads the whole volume_chunks heap through shared buffers. Prod 2026-11-13: at a 50 ms pause it read
// 5.35 M pages (41 GB) in 17.7 min, ~79% of the database's disk reads, and the evicted working set moved user
// latency (create p50 87 → 473-2,638 ms, start p50 240 → 2,773 ms during 21:55-22:12). The pace is the guard.
describe('chunk filter pass pacing', () => {
  const PROD_PAGES = 5_350_903;   // volume_chunks heap pages on prod, 2026-11-13
  const statements = Math.ceil(PROD_PAGES / FILTER_SCAN_PAGES);
  const pausedMs = (statements - 1) * FILTER_SCAN_PAUSE_MS;
  test('a pass of prod\'s table spreads over at least 30 minutes of pauses', () => {
    expect(pausedMs).toBeGreaterThanOrEqual(30 * 60_000);
  });
  test('and still ends well inside the rebuild interval', () => {
    expect(pausedMs).toBeLessThanOrEqual(FILTER_REBUILD_MS / 3);
  });
});
