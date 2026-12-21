// PER-ORG RAM OVERCOMMIT in the placement statements (scheduler.ts
// ramOvercommitOf / ramOvercommitSql), rendered, not run.
//
// Off by default: a request without a factor, or with 1 or anything out of
// range, must send today's statements byte for byte, so no org that has not
// opted in is placed any differently. With a factor F, the statements differ
// from today's by exactly the factor on the RAM line (1 on a GPU host), in the places a create
// judges room: the candidate WHERE and the atomic re-check of the reservation
// (two in allocationStatement, so they can never disagree), and the WHERE of the
// burst-spread pick's ranking read. Nothing else changes: not the booking
// (ram_allocated_mb + ramMb), not the lottery, not hostHealthGate.
// scheduler.orgRamOvercommit.int.test.ts runs them against Postgres.
import { sql } from 'drizzle-orm';
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import { newBurstSpread, placementExclusions, ramOvercommitOf, reserveHost, reserveHostStatements, settleBurstSpread } from './scheduler';

const dialect = new PgDialect();
type Q = { sql: string; params: unknown[] };
const render = (s: any): Q => { const { sql, params } = dialect.sqlToQuery(s); return { sql, params }; };
// A factor no other parameter of these statements carries.
const F = 1.37;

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

/** Seeded placement requests over every option the placement statement reads. */
function seededRequests(seed: number, n: number): any[] {
  const r = seeded(seed);
  const pick = <T,>(xs: T[]): T => xs[Math.floor(r() * xs.length)]!;
  const maybe = <T,>(v: T): T | undefined => (r() < 0.4 ? v : undefined);
  return Array.from({ length: n }, () => ({
    cpu: pick([1, 2, 4]), ramMb: pick([512, 4096, 16384]), diskGb: pick([5, 20]), gpus: maybe(1), gpuType: null,
    region: maybe(pick(['eu-west', 'ams'])), preferTemplateDir: maybe('kortix-computer'), preferTemplateId: maybe('tpl_1'),
    excludeHostIds: maybe(['ams-9']), family: maybe('zen4'), preferSnapshotName: maybe('snap-a'),
    requireS3Configured: maybe(true), minSecretPolicyV: maybe(3), minVolV: maybe(1), volFingerprint: maybe('fp'),
    preferHostIds: maybe(['ams-2']), preferYieldsAtRamLine: maybe(true), guestKernel: maybe('6.1.102'),
    pool: maybe(pick(['fast', 'general'])), poolFallback: maybe(pick(['any', 'none'])), returnHostFacts: maybe(true),
  }));
}

/** Every statement the plain path builds for a request: each tier, plain and terminal form. */
// A reservation is two statements (scheduler.ts Reservation): rendered together, so
// the candidate WHERE (pick) and the atomic re-check (apply) are held side by side.
const both = (s: { reservation: { pick: any; apply: any } }) => render(sql`${s.reservation.pick} ; ${s.reservation.apply}`);
const statementsOf = (req: any): Q[] => [
  ...reserveHostStatements(req).map(both),
  ...reserveHostStatements(req, undefined, true).map(both),
];

/**
 * `q` with every factor whose parameter is `f` taken out and the parameters
 * renumbered: what the statement would be without the factor. The factor is
 * ` * (CASE WHEN gpu_total > 0 THEN 1::float8 ELSE $k::float8 END)`: a GPU host never
 * takes it (scheduler.ts, NO RAM OVERCOMMIT ON A GPU HOST).
 */
function withoutFactor(q: Q, f: number): { q: Q; dropped: number } {
  const drop = new Set<number>();
  const text = q.sql.replace(/ \* \(CASE WHEN gpu_total > 0 THEN 1::float8 ELSE \$(\d+)::float8 END\)/g, (m, k) => {
    if (q.params[Number(k) - 1] !== f) return m;
    drop.add(Number(k));
    return '';
  });
  const renumber = new Map<number, number>();
  let next = 0;
  q.params.forEach((_, i) => { if (!drop.has(i + 1)) renumber.set(i + 1, ++next); });
  return {
    q: { sql: text.replace(/\$(\d+)/g, (_, k) => `$${renumber.get(Number(k))}`), params: q.params.filter((_, i) => !drop.has(i + 1)) },
    dropped: drop.size,
  };
}

describe('ramOvercommitOf', () => {
  test('a finite number in (1, 2] is the factor; anything else is 1', () => {
    expect(ramOvercommitOf(1.5)).toBe(1.5);
    expect(ramOvercommitOf(2)).toBe(2);
    for (const v of [undefined, null, 1, 0.5, 0, -1, 2.01, NaN, Infinity, '1.5', true, {}]) expect(ramOvercommitOf(v)).toBe(1);
  });
});

describe('OFF IS TODAY: no factor, 1 or junk renders today\'s statements byte for byte', () => {
  test('every seeded request, every tier, plain and terminal form', () => {
    let n = 0;
    for (let seed = 1; seed <= 20; seed++) {
      for (const req of seededRequests(seed, 20)) {
        const today = statementsOf(req);
        for (const off of [{ ramOvercommit: undefined }, { ramOvercommit: null }, { ramOvercommit: 1 }, { ramOvercommit: 0.5 },
          { ramOvercommit: 0 }, { ramOvercommit: 2.5 }, { ramOvercommit: NaN }, { ramOvercommit: Infinity }, { ramOvercommit: '2' }]) {
          const got = statementsOf({ ...req, ...off });
          expect(got).toEqual(today);
          n += got.length;
        }
        expect(today.some((q) => q.sql.includes('ram_allocated_mb  = ram_allocated_mb  + '))).toBe(true);
      }
    }
    expect(n).toBeGreaterThan(5000);
  });
});

describe('with a factor, only the RAM room line changes', () => {
  test('allocationStatement: the candidate WHERE and the atomic re-check, and nothing else', () => {
    for (let seed = 1; seed <= 20; seed++) {
      for (const req of seededRequests(seed, 20)) {
        const today = statementsOf(req);
        const got = statementsOf({ ...req, ramOvercommit: F });
        expect(got.length).toBe(today.length);
        got.forEach((q, i) => {
          expect(q.sql).not.toBe(today[i]!.sql);
          // Two: the cand WHERE and the UPDATE's re-check, the same factor in both.
          const { q: stripped, dropped } = withoutFactor(q, F);
          expect(dropped).toBe(2);
          expect(stripped).toEqual(today[i]!);
          // The booking is the full ram_mb, never scaled.
          expect(q.sql).toMatch(/ram_allocated_mb {2}= ram_allocated_mb {2}\+ \$\d+,/);
        });
      }
    }
  });

  test('the burst-spread pick: its ranking read and its pinned reservation carry the same factor', async () => {
    const seen: Q[] = [];
    const fake = { execute: async (q: any) => { seen.push(render(q)); return seen.length === 1 ? [{ id: 'h1', k_no_gpu: 1, k_snapshot: 0, k_template: 0, k_prefer: 0, k_polling: 0, depth: 0, score: 1 }] : [{ id: 'h1' }]; } };
    const spread = newBurstSpread();
    const r = await reserveHost({ cpu: 2, ramMb: 16384, diskGb: 20, burstSpread: spread, ramOvercommit: F } as any, fake);
    settleBurstSpread(spread, null);
    expect(r?.id).toBe('h1');
    expect(seen.length).toBe(3);
    expect(seen[0]!.sql).toContain(' AS k_snapshot,');
    expect(withoutFactor(seen[0]!, F).dropped).toBe(1);   // the read's WHERE
    expect(withoutFactor(seen[1]!, F).dropped).toBe(1);   // the reservation's pick: its candidate WHERE
    expect(withoutFactor(seen[2]!, F).dropped).toBe(1);   // its apply: the atomic re-check
    // ...and without the factor the pick sends what it sends today.
    const plain: Q[] = [];
    const fake2 = { execute: async (q: any) => { plain.push(render(q)); return plain.length === 1 ? [{ id: 'h1', k_no_gpu: 1, k_snapshot: 0, k_template: 0, k_prefer: 0, k_polling: 0, depth: 0, score: 1 }] : [{ id: 'h1' }]; } };
    const spread2 = newBurstSpread();
    await reserveHost({ cpu: 2, ramMb: 16384, diskGb: 20, burstSpread: spread2 } as any, fake2);
    settleBurstSpread(spread2, null);
    expect(seen.map((q) => withoutFactor(q, F).q)).toEqual(plain);
  });

  test('the refusal diagnosis reports the line the create was judged against; a pinned one keeps the raw line', async () => {
    const seen: Q[] = [];
    const fake = { execute: (q: any) => { seen.push(render(q)); return Promise.resolve([]); } };
    await placementExclusions(null, fake, { cpu: 1, ramMb: 600, diskGb: 2 });
    await placementExclusions(null, fake, { cpu: 1, ramMb: 600, diskGb: 2, ramOvercommit: F });
    await placementExclusions(null, fake, { cpu: 1, ramMb: 600, diskGb: 2, ramOvercommit: 1 });
    await placementExclusions(null, fake, { cpu: 1, ramMb: 600, diskGb: 2, pinnedHostId: 'h1', ramOvercommit: F });
    await placementExclusions(null, fake, { cpu: 1, ramMb: 600, diskGb: 2, pinnedHostId: 'h1' });
    const [plain, over, one, pinnedOver, pinned] = seen;
    expect(one).toEqual(plain!);
    const { q, dropped } = withoutFactor(over!, F);
    expect(dropped).toBe(2);   // ram_limit_mb and the ram_allocation_limit reason
    expect(q).toEqual(plain!);
    expect(pinnedOver).toEqual(pinned!);
  });
});

// The create path is the only caller that passes a factor, and only its org's.
// A source guard, the way the create path's other placement decisions are pinned
// (scheduler.burstSpread.test.ts).
test('the create path decides the factor once from the org setting and passes it to every placement and the diagnosis', () => {
  const src = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');
  expect(src).toContain('const ramOvercommit = orgRamOvercommit(auth.orgId);');
  const builder = src.slice(src.indexOf('const unpinnedPlacement = ('), src.indexOf('const reserveEarly ='));
  expect(builder).toContain('      ramOvercommit,\n');
  // The early reservation, the terminal statement and the in-transaction schedule() all take the builder.
  expect(src).toContain('reserveHost(unpinnedPlacement(undefined, null))');
  expect(src).toContain('reserveHostStatements(unpinnedPlacement(deferral, null), sqlExpr`TRUE`, true)');
  expect(src).toContain('await schedule(unpinnedPlacement(deferral, roomiest), tx)');
  const diag = src.slice(src.indexOf('const excluded = await placementExclusions('), src.indexOf('const shortfall = capacityShortfall(excluded);'));
  expect(diag).toContain('ramOvercommit,');
  // No other placement caller passes it: relocation, start, restore, clone and fork keep factor 1.
  const callers = [...new Bun.Glob('**/*.ts').scanSync(import.meta.dir)]
    .filter((f) => !/\.test\.ts$|^test\//.test(f))
    .filter((f) => /\bramOvercommit\b/.test(readFileSync(join(import.meta.dir, f), 'utf8')));
  expect(callers.sort()).toEqual(['api/sandboxes.ts', 'config.ts', 'scheduler.ts']);
});
