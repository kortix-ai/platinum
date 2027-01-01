// THE BURST-SPREAD PICK (org setting schedBurstSpread, off by default).
//
// A burst of creates that all arrive before any of their spawn transactions
// commits reads in-flight depth 0 on every host, so the RAM/CPU lottery places it
// alone (Dev 2026-12-04: 19 of 20 creates at once on one of three hosts). The
// pick counts this process's own uncommitted placements in each host's depth. It
// is two phases because the placements must be counted AFTER the read answers:
// every create of a real burst sends its read before any of them has an answer
// (scheduler.ts, THE BURST-SPREAD PICK).
//
// Here the real reserveHost runs against a stand-in for Postgres (FakeFleet) that
// answers each placement statement the way its SQL does over a fleet held in
// memory, and answers statements sent together in a seeded random order, the way
// a pool of connections does. scheduler.inflight.int.test.ts runs the same burst
// against real Postgres.
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  lastSpreadHost, newBurstSpread, pickSpread, reserveHost, reserveHostStatements, settleBurstSpread, uncommittedSpawns,
  SPAWN_NOTE_MAX_MS, type BurstSpread, type SpreadCandidate,
  noteCreateArrival, __resetCreateArrivalsForTest, __createArrivalsSizeForTest, BURST_INFLIGHT_MAX_MS,
} from './scheduler';
import { __setConfigValueForTest, ORG_OVERRIDE_PATCH_FIELDS, schedBurstSpreadEnabled, validateOrgOverrides } from './config';
import { waitForWork } from './commandWake';
import { inOrder } from './db/pipeline';

const dialect = new PgDialect();
const REQ = { cpu: 2, ramMb: 4096, diskGb: 20, gpus: 0, gpuType: null };
const spreadOn = (s: BurstSpread) => ({ burstSpread: s });

/** mulberry32: the same seed, the same draws. */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type FakeHost = { id: string; weight: number; room: number; depth: number; kSnapshot?: number; kApart?: number };

/**
 * Postgres for the three placement statements, over hosts held here:
 *  - spreadRankStatement (it selects k_snapshot): every host with room, its keys,
 *    its committed depth and a lottery draw (weight x random);
 *  - allocationStatement pinned to one host (`AND id = $n`): that host, if it
 *    still has room;
 *  - allocationStatement: its ORDER BY, the shallowest committed depth, then the
 *    highest lottery draw.
 * Statements sent in the same tick are answered together, in a seeded random
 * order, and each answer applies to the fleet in that order.
 */
class FakeFleet {
  readonly sent: string[] = [];
  private queue: Array<{ q: { sql: string; params: unknown[] }; resolve: (rows: any[]) => void }> = [];
  private scheduled = false;
  private readonly rnd: () => number;
  // A reservation's two statements (scheduler.ts Reservation) reach the fake the way
  // they reach Postgres, pipelined on one transaction (db/pipeline.ts inOrder): `pick`
  // chooses and holds the host, `apply` answers what its own `pick` chose. inOrder
  // builds a reservation's statements in one synchronous loop, so an `apply` is
  // linked to the `pick` built just before it.
  private lastPick: Promise<any[]> | null = null;
  readonly dialect = dialect;
  readonly session = {
    client: {
      unsafe: (text: string, params: unknown[]) => ({ execute: () => this.run({ sql: text, params }) }),
    },
  };
  constructor(seed: number, readonly hosts: FakeHost[]) { this.rnd = seeded(seed); }

  execute(q: any): Promise<any[]> { return this.run(dialect.sqlToQuery(q)); }

  private run(q: { sql: string; params: unknown[] }): Promise<any[]> {
    if (q.sql.includes("current_setting('pt.reserve_pick'")) {
      this.sent.push(JSON.stringify([q.sql, q.params]));
      const pick = this.lastPick; this.lastPick = null;
      if (!pick) throw new Error('FakeFleet: an apply without its pick');
      return pick.then((rows) => (rows[0]?.pick ? [{ id: rows[0].pick }] : []));
    }
    const answered = new Promise<any[]>((resolve) => {
      this.queue.push({ q, resolve });
      if (!this.scheduled) { this.scheduled = true; setImmediate(() => this.flush()); }
    });
    if (q.sql.includes("'pt.reserve_pick'")) this.lastPick = answered;
    return answered;
  }

  private flush(): void {
    this.scheduled = false;
    const batch = this.queue.splice(0);
    for (let i = batch.length - 1; i > 0; i--) {
      const j = Math.floor(this.rnd() * (i + 1));
      [batch[i], batch[j]] = [batch[j]!, batch[i]!];
    }
    for (const { q, resolve } of batch) resolve(this.answer(q));
  }

  private answer(q: { sql: string; params: unknown[] }): any[] {
    const { sql, params } = q;
    this.sent.push(JSON.stringify([sql, params]));
    const open = this.hosts.filter((h) => h.room > 0);
    if (sql.includes(' AS k_snapshot,')) {
      return open.map((h) => ({
        id: h.id, k_no_gpu: 1, k_snapshot: h.kSnapshot ?? 0, k_template: 0, k_prefer: 0, k_polling: 0,
        depth: h.depth, score: h.weight * this.rnd(),
        ...(sql.includes(' AS k_apart,') ? { k_apart: h.kApart ?? 0 } : {}),
      }));
    }
    if (!sql.includes('WITH cand AS')) throw new Error(`FakeFleet: not a placement statement: ${sql.slice(0, 80)}`);
    const pinned = sql.match(/ AND id = \$(\d+)\s/);
    let chosen: FakeHost | undefined;
    if (pinned) {
      chosen = open.find((h) => h.id === params[Number(pinned[1]) - 1]);
    } else {
      let bestDepth = Infinity; let bestDraw = -1;
      for (const h of open) {
        const d = h.depth;
        const draw = h.weight * this.rnd();
        if (d < bestDepth || (d === bestDepth && draw > bestDraw)) { chosen = h; bestDepth = d; bestDraw = draw; }
      }
    }
    if (!chosen) return [{ pick: '' }];
    chosen.room--;
    return [{ pick: chosen.id }];
  }
}

/** The three prod hosts of scheduler.inflight.int.test.ts: lottery weights 387,507 / 303,974 / 702,830. */
const prodFleet = (room = 1000): FakeHost[] => [
  { id: 'ams-1', weight: 387_507, room, depth: 0 },
  { id: 'ams-2', weight: 303_974, room, depth: 0 },
  { id: 'ams-3', weight: 702_830, room, depth: 0 },
];

/** n creates at once, each its own request, as n concurrent POST /v1/sandboxes do. */
async function burst(fleet: FakeFleet, n: number, extra: (i: number) => Record<string, unknown>) {
  const picks = await Promise.all(Array.from({ length: n }, (_, i) => reserveHost({ ...REQ, ...extra(i) } as any, fleet)));
  const by: Record<string, number> = {};
  for (const p of picks) if (p) by[p.id] = (by[p.id] ?? 0) + 1;
  return { picks, by, max: Math.max(0, ...Object.values(by)) };
}

// Notes are module state: nothing a test leaves behind may reach the next one.
afterEach(() => { uncommittedSpawns(0, performance.now() + 10 * SPAWN_NOTE_MAX_MS); });

describe('M1: creates sent together spread, though none of their host commands has committed', () => {
  test('100 at once over the prod fleet: no host takes more than its even share (34)', async () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const fleet = new FakeFleet(seed, prodFleet());
      const spreads = Array.from({ length: 100 }, () => newBurstSpread());
      const { picks, by, max } = await burst(fleet, 100, (i) => spreadOn(spreads[i]!));
      expect(picks.every(Boolean)).toBe(true);
      expect(max, `seed ${seed}: ${JSON.stringify(by)}`).toBeLessThanOrEqual(Math.ceil(100 / 3));
      for (const s of spreads) settleBurstSpread(s, null);
    }
  });

  test('the Dev case, 20 at once over three hosts: at most 7 on one', async () => {
    const fleet = new FakeFleet(42, [
      { id: 'dev-251g', weight: 1_000_000, room: 1000, depth: 0 },
      { id: 'dev-a', weight: 60_000, room: 1000, depth: 0 },
      { id: 'dev-b', weight: 40_000, room: 1000, depth: 0 },
    ]);
    const spreads = Array.from({ length: 20 }, () => newBurstSpread());
    const { by, max } = await burst(fleet, 20, (i) => spreadOn(spreads[i]!));
    expect(max, JSON.stringify(by)).toBeLessThanOrEqual(7);
    for (const s of spreads) settleBurstSpread(s, null);
  });

  test('a committed queue still counts: the burst fills the shallow hosts first', async () => {
    // ams-3 already holds 10 committed commands: the first 20 go 10/10/0, and
    // only then is ams-3 as shallow as the others and back in the draw.
    const hosts = prodFleet();
    hosts[2]!.depth = 10;
    const spreads = Array.from({ length: 26 }, () => newBurstSpread());
    const { by } = await burst(new FakeFleet(7, hosts), 26, (i) => spreadOn(spreads[i]!));
    expect(by).toEqual({ 'ams-1': 12, 'ams-2': 12, 'ams-3': 2 });
    for (const s of spreads) settleBurstSpread(s, null);
  });

  test('inside a transaction a pick that lost its race takes no second host, and nothing is counted there', async () => {
    // ams-3 has room for 2. Every read of the burst saw it open; the 3rd pick
    // there loses at the reservation. Inside a transaction (the fake stands in
    // for one) Postgres keeps the lost row's lock, so the create answers no host,
    // as allocationStatement's path does, and its caller's deferred recompute
    // retries it. Outside one it moves on: scheduler.inflight.int.test.ts.
    const hosts = prodFleet();
    hosts[2]!.room = 2;
    const spreads = Array.from({ length: 9 }, () => newBurstSpread());
    const fleet = new FakeFleet(11, hosts);
    const { picks, by } = await burst(fleet, 9, (i) => spreadOn(spreads[i]!));
    expect(by['ams-3']).toBe(2);
    expect(picks.filter((p) => p === null).length).toBe(1);
    expect((by['ams-1'] ?? 0) + (by['ams-2'] ?? 0)).toBe(6);
    expect(uncommittedSpawns(0).get('ams-3')).toBe(2);
    // One rank read and one reservation per create, and no second reservation for the loser.
    expect(fleet.sent.filter((s) => s.includes('WITH cand AS')).length).toBe(9);
    for (const s of spreads) settleBurstSpread(s, null);
  });

  test('locality still ranks first: a warm-snapshot host takes the whole burst', async () => {
    const hosts = prodFleet();
    hosts[0]!.kSnapshot = 1;
    const spreads = Array.from({ length: 12 }, () => newBurstSpread());
    const { by } = await burst(new FakeFleet(3, hosts), 12, (i) => spreadOn(spreads[i]!));
    expect(by).toEqual({ 'ams-1': 12 });
    for (const s of spreads) settleBurstSpread(s, null);
  });
});

// The VMs of one app (KeepApart). apps/apart.int.test.ts deploys such an app, over real Postgres.
describe('creates kept apart from each other', () => {
  const group = (name: string) => newBurstSpread({ group: name, hosts: sql`SELECT host_id FROM sandboxes WHERE id = ${name}` });
  /** The image is on ams-1 alone, as after a build. */
  const built = (room?: number): FakeHost[] => prodFleet(room).map((h) => (h.id === 'ams-1' ? { ...h, kSnapshot: 1 } : h));

  test('sent together they go to different hosts, though the image is on one; every other create still goes there', async () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const of = ['app-1', 'app-1', null, 'app-2', 'app-1', null, 'app-2'];
      const spreads = of.map((g) => (g ? group(g) : newBurstSpread()));
      const { picks } = await burst(new FakeFleet(seed, built()), of.length, (i) => spreadOn(spreads[i]!));
      const where = (g: string | null) => picks.filter((_, i) => of[i] === g).map((p) => p!.id);
      expect(new Set(where('app-1')).size, `seed ${seed}: ${where('app-1')}`).toBe(3);
      expect(new Set(where('app-2')).size, `seed ${seed}: ${where('app-2')}`).toBe(2);
      expect(where(null)).toEqual(['ams-1', 'ams-1']);
      for (const s of spreads) settleBurstSpread(s, null);
    }
  });

  test('those that are there count as those on their way; with as many on each, the image decides', async () => {
    const hosts = built();
    hosts[0]!.kApart = 1; hosts[2]!.kApart = 1;
    const fleet = new FakeFleet(4, hosts);
    const spreads = [group('a'), group('a')];
    expect((await reserveHost({ ...REQ, ...spreadOn(spreads[0]!) }, fleet))!.id).toBe('ams-2');
    expect((await reserveHost({ ...REQ, ...spreadOn(spreads[1]!) }, fleet))!.id).toBe('ams-1');
    for (const s of spreads) settleBurstSpread(s, null);
  });

  test('one is refused only where any other is: what the pick loses in a transaction, the ordinary statement places', async () => {
    // Four apps at once, all to the host with the image, which has room for one.
    const run = async (room: number, spreads: BurstSpread[]) => {
      const hosts = built(room);
      hosts[0]!.room = 1;
      const { picks } = await burst(new FakeFleet(9, hosts), spreads.length, (i) => spreadOn(spreads[i]!));
      for (const s of spreads) settleBurstSpread(s, null);
      return picks.map((p) => p?.id ?? null);
    };
    const placed = await run(1000, ['a', 'b', 'c', 'd'].map(group));
    expect(placed.filter((h) => h === 'ams-1')).toHaveLength(1);
    expect(placed).not.toContain(null);
    expect((await run(1, ['a', 'b', 'c', 'd'].map(group))).filter((h) => h === null)).toHaveLength(1);  // one host each, and no more
    expect((await run(1000, Array.from({ length: 4 }, () => newBurstSpread()))).filter((h) => h === null)).toHaveLength(3);
  });

  test('where no host is a candidate it asks no more than any create that spreads', async () => {
    const asked = async (spread: BurstSpread) => {
      const fleet = new FakeFleet(3, built(0));
      expect(await reserveHost({ ...REQ, pool: 'fast', ...spreadOn(spread) }, fleet)).toBeNull();
      settleBurstSpread(spread, null);
      return fleet.sent.length;
    };
    expect(await asked(group('a'))).toBe(await asked(newBurstSpread()));
  });
});

describe('pickSpread ranks as allocationStatement does', () => {
  const c = (id: string, o: Partial<SpreadCandidate> = {}): SpreadCandidate =>
    ({ id, kNoGpu: 1, kApart: 0, kSnapshot: 0, kTemplate: 0, kPrefer: 0, kPolling: 0, depth: 0, score: 1, ...o });
  const none = new Map<string, number>();

  test('no GPU above every other key: a GPU host is picked only when no host without one is a candidate', () => {
    expect(pickSpread([c('gpu', { kNoGpu: 0, kSnapshot: 1, kTemplate: 1, kPrefer: 1, kPolling: 1 }), c('cpu', { depth: 99, score: 0 })], none)!.id).toBe('cpu');
    expect(pickSpread([c('gpu', { kNoGpu: 0 })], none)!.id).toBe('gpu');
  });

  test('snapshot, then rootfs, then volume affinity, then polling, each above any depth', () => {
    expect(pickSpread([c('a', { depth: 0 }), c('b', { kSnapshot: 1, depth: 99 })], none)!.id).toBe('b');
    expect(pickSpread([c('a', { kTemplate: 1, depth: 50 }), c('b', { kPrefer: 1 })], none)!.id).toBe('a');
    expect(pickSpread([c('a', { kPrefer: 1, depth: 50 }), c('b', { kPolling: 1 })], none)!.id).toBe('a');
    expect(pickSpread([c('a', { kPolling: 1, depth: 50 }), c('b')], none)!.id).toBe('a');
  });

  test('for a create kept apart from others, the fewest of them, above all but a GPU host', () => {
    const near = { kSnapshot: 1, kTemplate: 1, kPrefer: 1, kPolling: 1 };
    expect(pickSpread([c('a', { kApart: 1, ...near }), c('b', { depth: 99, score: 0 })], none, none)!.id).toBe('b');
    expect(pickSpread([c('a', { kApart: 3, ...near }), c('b', { kApart: 2 })], none, none)!.id).toBe('b');
    expect(pickSpread([c('gpu', { kNoGpu: 0 }), c('b', { kApart: 3 })], none, none)!.id).toBe('b');
    expect(pickSpread([c('a', near), c('b')], none, new Map([['a', 1]]))!.id).toBe('b');
    expect(pickSpread([c('a', { kApart: 1, ...near }), c('b')], none, new Map([['b', 1]]))!.id).toBe('a');
  });

  test('depth, committed plus uncommitted, above the lottery; the lottery breaks a tie', () => {
    expect(pickSpread([c('a', { score: 9 }), c('b', { score: 1 })], none)!.id).toBe('a');
    expect(pickSpread([c('a', { score: 9 }), c('b', { score: 1 })], new Map([['a', 1]]))!.id).toBe('b');
    expect(pickSpread([c('a', { score: 9, depth: 1 }), c('b', { score: 1 })], none)!.id).toBe('b');
    expect(pickSpread([c('a', { score: 9, depth: 1 }), c('b', { score: 1 })], new Map([['b', 1]]))!.id).toBe('a');
    expect(pickSpread([], none)).toBeNull();
  });
});

describe('a note lives until its create settles', () => {
  test('a committed create counts only for reads sent before its commit; a refused one not at all; an unsettled one lapses', async () => {
    const fleet = new FakeFleet(5, [{ id: 'h', weight: 1, room: 10, depth: 0 }]);
    const before = performance.now();
    const committed = newBurstSpread();
    expect(await reserveHost({ ...REQ, ...spreadOn(committed) }, fleet)).toEqual({ id: 'h', pool: 'general' });
    expect(uncommittedSpawns(before).get('h')).toBe(1);
    settleBurstSpread(committed, 'h');
    const commitAt = performance.now();
    // A read sent before the commit cannot see the host command yet; one sent after can.
    expect(uncommittedSpawns(before).get('h')).toBe(1);
    expect(uncommittedSpawns(commitAt + 1).get('h')).toBeUndefined();

    const refused = newBurstSpread();
    await reserveHost({ ...REQ, ...spreadOn(refused) }, fleet);
    expect(uncommittedSpawns(commitAt + 1).get('h')).toBe(1);
    settleBurstSpread(refused, null);
    expect(uncommittedSpawns(before).get('h')).toBe(1); // only the committed one, for the early read

    // A transaction that may have committed: settled as committed now.
    const unknown = newBurstSpread();
    const sentBefore = performance.now();
    await reserveHost({ ...REQ, ...spreadOn(unknown) }, fleet);
    expect(lastSpreadHost(unknown)).toBe('h');
    settleBurstSpread(unknown, lastSpreadHost(unknown));
    expect(uncommittedSpawns(sentBefore).get('h')).toBe(1);
    expect(uncommittedSpawns(performance.now() + 1).get('h')).toBeUndefined();

    const crashed = newBurstSpread();
    await reserveHost({ ...REQ, ...spreadOn(crashed) }, fleet);
    expect(uncommittedSpawns(performance.now() + 1).get('h')).toBe(1);
    expect(uncommittedSpawns(performance.now() + 1, performance.now() + SPAWN_NOTE_MAX_MS).get('h')).toBeUndefined();
  });
});

// main's reserveHost (the path every create takes with the setting off), but for its
// name and types: each pool tier's reservation (scheduler.ts Reservation), its two
// statements pipelined on the caller's transaction. reserveHostStatements is main's
// builder.
async function mainReserveHost(req: any, tx?: any): Promise<{ id: string; pool: string } | null> {
  const dbOrTx = tx;
  const tryTiers = async (): Promise<{ id: string; pool: string } | undefined> => {
    for (const { pool, reservation } of reserveHostStatements(req)) {
      const [, rows] = await Promise.all(inOrder(dbOrTx, reservation.statements)) as [unknown, any[]];
      const r = rows[0];
      if (r) return { id: r.id, pool };
    }
    return undefined;
  };
  const row = await tryTiers();
  if (!row) return null;   // main, with `tx`: the recompute is deferred to the caller
  return row;
}

/** Seeded placement requests over every option the placement statement reads. */
function seededRequests(seed: number, n: number): any[] {
  const r = seeded(seed);
  const pick = <T,>(xs: T[]): T => xs[Math.floor(r() * xs.length)]!;
  const maybe = <T,>(v: T): T | undefined => (r() < 0.4 ? v : undefined);
  return Array.from({ length: n }, () => ({
    cpu: pick([1, 2, 4]), ramMb: pick([512, 4096]), diskGb: pick([5, 20]), gpus: maybe(1), gpuType: null,
    region: maybe(pick(['eu-west', 'ams'])), preferTemplateDir: maybe('kortix-computer'), preferTemplateId: maybe('tpl_1'),
    excludeHostIds: maybe(['ams-9']), family: maybe('zen4'), preferSnapshotName: maybe('snap-a'),
    requireS3Configured: maybe(true), minSecretPolicyV: maybe(3), minVolV: maybe(1), volFingerprint: maybe('fp'),
    preferHostIds: maybe(['ams-2']), preferYieldsAtRamLine: maybe(true), guestKernel: maybe('6.1.102'),
    pool: maybe(pick(['fast', 'general'])), poolFallback: maybe(pick(['any', 'none'])),
  }));
}

// What this holds forever: with the setting off, reserveHost takes main's path,
// not the pick: allocationStatement's statements, in main's order, with main's
// picks, whatever notes other creates have left. That those statements render
// byte for byte as gh/main's was measured for this change, not pinned here (a
// golden copy would pin main's SQL for every later scheduler change).
describe('OFF IS MAIN: with the setting off, reserveHost takes main\'s path', () => {
  test('the same seeded inputs send main\'s statements in main\'s order and get main\'s picks, one at a time and at once', async () => {
    // Another org's spread burst leaves uncommitted notes behind: the off path must not see them.
    const other = Array.from({ length: 5 }, () => newBurstSpread());
    await burst(new FakeFleet(999, prodFleet()), 5, (i) => spreadOn(other[i]!));
    for (let seed = 1; seed <= 40; seed++) {
      const reqs = seededRequests(seed, 24);
      for (const off of [{}, { burstSpread: null }, { burstSpread: undefined }]) {
        // One at a time.
        const a = new FakeFleet(seed, prodFleet(6)); const b = new FakeFleet(seed, prodFleet(6));
        const pa: unknown[] = []; const pb: unknown[] = [];
        for (const req of reqs) { pa.push(await reserveHost({ ...req, ...off }, a)); pb.push(await mainReserveHost(req, b)); }
        expect(pa).toEqual(pb);
        expect(a.sent).toEqual(b.sent);
        // At once.
        const c = new FakeFleet(seed, prodFleet(6)); const d = new FakeFleet(seed, prodFleet(6));
        const [pc, pd] = await Promise.all([
          Promise.all(reqs.map((req) => reserveHost({ ...req, ...off }, c))),
          Promise.all(reqs.map((req) => mainReserveHost(req, d))),
        ]);
        expect(pc).toEqual(pd);
        expect(c.sent).toEqual(d.sent);
        expect([...a.sent, ...c.sent].some((s) => s.includes(' AS k_snapshot,'))).toBe(false);
        expect(pa.filter(Boolean).length).toBeGreaterThan(0);
        expect(new Set(pc.filter(Boolean).map((p: any) => p.id)).size).toBeGreaterThan(1);
      }
    }
    for (const s of other) settleBurstSpread(s, null);
  }, 60_000);  // 40 seeds x 3 variants x 24 requests, rendered: seconds, more on a loaded runner
});

// The ranking read carries allocationStatement's ORDER BY keys as columns. Both
// are rendered here and held to the same expressions and parameters, key for
// key, so neither can change without the other.
describe('the ranking read and allocationStatement rank by the same keys', () => {
  /** Split at commas outside parentheses. */
  const topLevel = (s: string): string[] => {
    const out: string[] = []; let depth = 0; let cur = '';
    for (const ch of s) {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
    }
    if (cur.trim()) out.push(cur);
    return out;
  };
  const uncomment = (q: { sql: string; params: unknown[] }) => ({ sql: q.sql.replace(/--[^\n]*/g, ' '), params: q.params });
  const norm = (expr: string, params: unknown[]) => {
    const text = expr.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim();
    const vals = [...text.matchAll(/\$(\d+)/g)].map((m) => params[Number(m[1]) - 1]);
    return { text: text.replace(/\$\d+/g, '$?'), vals };
  };

  test('with every key in play', async () => {
    __setConfigValueForTest('placement.prefer_polling_hosts', true);
    const ac = new AbortController();
    waitForWork('ams-2', 60_000, ac.signal).catch(() => {});
    try {
      const req = {
        ...REQ, preferSnapshotName: 'snap-a', preferSnapshotRestores: true, preferTemplateDir: 'kortix-computer', preferTemplateId: 'tpl_1',
        preferHostIds: ['ams-1'], preferYieldsAtRamLine: true,
      };
      const alloc = uncomment(dialect.sqlToQuery(reserveHostStatements(req)[0]!.reservation.pick));
      const seen: Array<{ sql: string; params: unknown[] }> = [];
      const s = newBurstSpread();
      await reserveHost({ ...req, ...spreadOn(s) }, { execute: async (q: any) => { seen.push(dialect.sqlToQuery(q)); return []; } });
      settleBurstSpread(s, null);
      const rank = uncomment(seen[0]!);
      // One kept apart from others reads one column more, and all else alike.
      await reserveHost({ ...req, burstSpread: newBurstSpread({ group: 'g', hosts: sql`SELECT ${'theirs'}` }) }, { execute: async (q: any) => { seen.push(dialect.sqlToQuery(q)); return []; } }).catch(() => {});
      const kept = uncomment(seen.find((q) => q.sql.includes(' AS k_apart,'))!);
      const col = /cardinality\(array_positions\(ARRAY\(SELECT \$(\d+)\), "hosts"\."id"\)\) AS k_apart,\s*/;
      expect(kept.params[Number(kept.sql.match(col)![1]) - 1]).toBe('theirs');
      expect(norm(kept.sql.replace(col, ''), kept.params)).toEqual(norm(rank.sql, rank.params));
      expect(rank.sql).toContain(' AS k_snapshot,');
      // The template key counts a host holding the snapshot (templateLocalityRank), in both statements alike.
      expect(rank.sql).toMatch(/snapshotTemplates[\s\S]*AS k_snapshot,[\s\S]*snapshotTemplates[\s\S]*AS k_template,/);

      const order = alloc.sql.slice(alloc.sql.indexOf('ORDER BY') + 'ORDER BY'.length, alloc.sql.indexOf('LIMIT 1'));
      const fromOrder = topLevel(order).map((k) => norm(k.replace(/\s(DESC|ASC)\s*$/, ''), alloc.params));
      const select = rank.sql.slice(rank.sql.indexOf('SELECT id,') + 'SELECT id,'.length, rank.sql.indexOf('FROM "hosts"'));
      const fromRank = topLevel(select)
        .map((k) => k.replace(/\sAS \w+\s*$/, '').trim())
        .filter((k) => k !== '0')
        .map((k) => norm(k.replace(/::(int|float8)$/, ''), rank.params));
      expect(fromOrder.length).toBe(7);  // no GPU, snapshot, rootfs, volume affinity, polling, depth, lottery
      expect(fromOrder[0]!.text).toBe('(gpu_total = 0)');
      expect(fromRank).toEqual(fromOrder);
      // ...and the same candidates: the read's WHERE is the statement's.
      const after = (q: { sql: string; params: unknown[] }, from: string, to?: string) => {
        const i = q.sql.indexOf(from) + from.length;
        return norm(q.sql.slice(i, to ? q.sql.indexOf(to, i) : undefined), q.params);
      };
      const rankWhere = after(rank, 'FROM "hosts"');
      // Each host's metadata unpacked once (scheduler.ts placementMetadata), then the candidate WHERE over it.
      expect(rankWhere.text).toMatch(/^CROSS JOIN LATERAL \(SELECT "hosts"\."metadata" - 'templatePresence' AS md, .* OFFSET 0\) u WHERE /);
      expect(rankWhere).toEqual(after(alloc, 'SELECT id FROM "hosts"', 'ORDER BY'));
    } finally {
      ac.abort();
      __setConfigValueForTest('placement.prefer_polling_hosts', undefined);
    }
  });
});

describe('the org setting', () => {
  test('off by default', () => {
    __setConfigValueForTest('limits.org_overrides', {});
    __setConfigValueForTest('flags.sched_burst_spread', undefined);
    expect(schedBurstSpreadEnabled('org_x')).toBe(false);
    expect(schedBurstSpreadEnabled(null)).toBe(false);
    expect(schedBurstSpreadEnabled(undefined)).toBe(false);
  });

  test('the org\'s own true or false wins over the flag', () => {
    __setConfigValueForTest('limits.org_overrides', { on: { schedBurstSpread: true }, off: { schedBurstSpread: false } });
    __setConfigValueForTest('flags.sched_burst_spread', false);
    expect(schedBurstSpreadEnabled('on')).toBe(true);
    expect(schedBurstSpreadEnabled('other')).toBe(false);
    __setConfigValueForTest('flags.sched_burst_spread', true);
    expect(schedBurstSpreadEnabled('off')).toBe(false);
    expect(schedBurstSpreadEnabled('other')).toBe(true);
    expect(schedBurstSpreadEnabled(null)).toBe(false);
    __setConfigValueForTest('flags.sched_burst_spread', undefined);
    __setConfigValueForTest('limits.org_overrides', {});
  });

  test('the adaptive flag spreads only a create that arrived in a burst', () => {
    __setConfigValueForTest('limits.org_overrides', { off: { schedBurstSpread: false } });
    __setConfigValueForTest('flags.sched_burst_spread', undefined);
    __setConfigValueForTest('flags.sched_burst_spread_adaptive', undefined);
    expect(schedBurstSpreadEnabled('org_x', true)).toBe(false);
    __setConfigValueForTest('flags.sched_burst_spread_adaptive', true);
    expect(schedBurstSpreadEnabled('org_x', true)).toBe(true);
    expect(schedBurstSpreadEnabled('org_x', false)).toBe(false);
    expect(schedBurstSpreadEnabled('org_x')).toBe(false);
    expect(schedBurstSpreadEnabled('off', true)).toBe(false);
    expect(schedBurstSpreadEnabled(null, true)).toBe(false);
    // the always-on flag still spreads a lone create
    __setConfigValueForTest('flags.sched_burst_spread', true);
    expect(schedBurstSpreadEnabled('org_x', false)).toBe(true);
    __setConfigValueForTest('flags.sched_burst_spread', undefined);
    __setConfigValueForTest('flags.sched_burst_spread_adaptive', undefined);
    __setConfigValueForTest('limits.org_overrides', {});
  });

  test('a boolean, patchable on one org', () => {
    expect(validateOrgOverrides({ org_x: { schedBurstSpread: true } })).toBeNull();
    expect(validateOrgOverrides({ org_x: { schedBurstSpread: 1 } })).toContain('schedBurstSpread');
    expect(ORG_OVERRIDE_PATCH_FIELDS.has('schedBurstSpread')).toBe(true);
  });
});

// The create path is the only caller that turns the pick on: through the org
// setting, or for a sandbox kept apart from others. A source guard, the way the
// create path's other placement decisions are pinned (scheduler.materialize-locality.test.ts).
test('the create path asks the org setting, passes the spread to both placements, and settles it', () => {
  const src = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');
  expect(src).toContain('const arrival = noteCreateArrival(auth.orgId);\n');
  expect(src).toContain("const apart = c.get('keepApart') ?? null;\n    const burstSpread = apart || schedBurstSpreadEnabled(auth.orgId, arrival.inBurst) ? newBurstSpread(apart) : null;");
  // in flight until the spawn transaction's finally, on every exit after the decision
  const fin = src.slice(src.indexOf('settleBurstSpread(burstSpread, !spawnTxBegan'), src.indexOf('settleBurstSpread(burstSpread, !spawnTxBegan') + 400);
  expect(fin).toContain('arrival.end();');
  const builder = src.slice(src.indexOf('const unpinnedPlacement = ('), src.indexOf('const reserveEarly ='));
  expect(builder).toContain('      burstSpread,\n');
  // The terminal path books its host inside its own transaction, in SQL: an org with the pick takes the ordinary path.
  const terminal = src.slice(src.indexOf('let terminalGates ='), src.indexOf('const terminalPool ='));
  expect(terminal).toContain('&& !burstSpread');
  expect(src).toContain("settleBurstSpread(burstSpread, outcome?.kind === 'cold' ? outcome.placement.hostId : null);");
  expect(src).toContain('settleBurstSpread(burstSpread, !spawnTxBegan || keyOnlyTransaction ? null : lastSpreadHost(burstSpread));');
  const scheduler = readFileSync(join(import.meta.dir, 'scheduler.ts'), 'utf8');
  expect(scheduler).toContain('if (req.burstSpread) return reserveSpread(req, req.burstSpread, dbOrTx, tx !== undefined);');
  // No other caller passes it, and only an app's VM is kept apart from others.
  const naming = (word: string) => [...new Bun.Glob('**/*.ts').scanSync(import.meta.dir)]
    .filter((f) => !/\.test\.ts$|^test\//.test(f))
    .filter((f) => readFileSync(join(import.meta.dir, f), 'utf8').includes(word)).sort();
  expect(naming('burstSpread')).toEqual(['api/sandboxes.ts', 'scheduler.ts']);
  expect(naming('keepApart')).toEqual(['api/sandboxes.ts', 'apps/platform.ts']);
});

describe('burst detection (noteCreateArrival)', () => {
  test('a create is a burst only while another create of its org is in flight', () => {
    __resetCreateArrivalsForTest();
    const a = noteCreateArrival('org_a', 1_000);
    expect(a.inBurst).toBe(false);
    const b = noteCreateArrival('org_a', 1_002);
    expect(b.inBurst).toBe(true);
    // another org's creates are its own
    expect(noteCreateArrival('org_b', 1_004).inBurst).toBe(false);
    a.end(); b.end();
    // both over: the next is not a burst, however soon it comes
    expect(noteCreateArrival('org_a', 1_005).inBurst).toBe(false);
  });

  test('creates one at a time are never a burst, even 1 ms apart', () => {
    __resetCreateArrivalsForTest();
    let t = 5_000;
    for (let i = 0; i < 50; i++) { const c = noteCreateArrival('org_a', t); expect(c.inBurst).toBe(false); c.end(); t += 1; }
    expect(__createArrivalsSizeForTest()).toBe(0);
  });

  test('a 100-create burst: the first keeps the one-statement pick, the other 99 spread', () => {
    __resetCreateArrivalsForTest();
    const arrivals = Array.from({ length: 100 }, (_, i) => noteCreateArrival('org_burst', 10_000 + i * 0.5));
    expect(arrivals.filter((x) => x.inBurst).length).toBe(99);
    expect(arrivals[0]!.inBurst).toBe(false);
    for (const x of arrivals) x.end();
    expect(__createArrivalsSizeForTest()).toBe(0);
  });

  test('end() is idempotent and only ends its own create', () => {
    __resetCreateArrivalsForTest();
    const a = noteCreateArrival('org_a', 1);
    const b = noteCreateArrival('org_a', 2);
    a.end(); a.end();
    expect(noteCreateArrival('org_a', 3).inBurst).toBe(true); // b is still in flight
    b.end();
  });

  test('a create that never ends stops counting after BURST_INFLIGHT_MAX_MS', () => {
    __resetCreateArrivalsForTest();
    noteCreateArrival('org_leak', 100);                       // never ended (a throw before the try)
    expect(noteCreateArrival('org_leak', 100 + BURST_INFLIGHT_MAX_MS - 1).inBurst).toBe(true);
    __resetCreateArrivalsForTest();
    noteCreateArrival('org_leak', 100);
    expect(noteCreateArrival('org_leak', 100 + BURST_INFLIGHT_MAX_MS).inBurst).toBe(false);
  });

  test('no org, no burst, nothing kept', () => {
    __resetCreateArrivalsForTest();
    expect(noteCreateArrival(null).inBurst).toBe(false);
    expect(noteCreateArrival(undefined).inBurst).toBe(false);
    noteCreateArrival(null).end();
    expect(__createArrivalsSizeForTest()).toBe(0);
  });

  test('the map stays bounded: orgs with only expired creates are dropped, one in flight keeps its burst', () => {
    __resetCreateArrivalsForTest();
    for (let i = 0; i < 9_999; i++) noteCreateArrival(`stale_${i}`, 0);   // leaked, never ended
    noteCreateArrival('fresh', 200_000);
    expect(__createArrivalsSizeForTest()).toBe(10_000);
    expect(noteCreateArrival('next', 200_001).inBurst).toBe(false);
    expect(__createArrivalsSizeForTest()).toBe(2);
    expect(noteCreateArrival('fresh', 200_002).inBurst).toBe(true);
  });

  test('the map stays bounded when every org has a create in flight: it is cleared, never grows', () => {
    __resetCreateArrivalsForTest();
    for (let i = 0; i < 10_000; i++) noteCreateArrival(`busy_${i}`, 300_000 + i * 0.001);
    expect(__createArrivalsSizeForTest()).toBe(10_000);
    noteCreateArrival('one_more', 300_011);
    expect(__createArrivalsSizeForTest()).toBe(1);
    __resetCreateArrivalsForTest();
  });
});
