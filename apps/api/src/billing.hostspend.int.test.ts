// Real-Postgres fence for the fleet cost meter (billing.sampleHostSpend).
//
// The arithmetic lives entirely in SQL against an INTEGER column, so it can only
// be proven in SQL: `lifetime_cost_cents + price_per_hour_cents * 60 / 3600` is
// integer division, which returned 0 every minute for any host under $0.60/h
// (its lifetime cost sat at $0.00 for ever) and threw away the sub-cent
// remainder on every sample for every dearer host. A JS re-implementation of
// the formula would have agreed with itself and proven nothing.
//
// Every assertion is a tight before/after DELTA around one sampler call, never
// an ambient total: the local dev CP shares this database and runs its own
// host-spend cycle against these same rows every 60 seconds.
//
// Time is injected, so an hour of accrual costs milliseconds. The base instant
// is aligned to a whole hour (price × BASE / 3600 is an exact integer for any
// integer price), which makes the expected value floor(price × elapsed / 3600)
// exactly, with no dependence on where the implementation's grid falls.
import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { sampleHostSpend, MAX_SAMPLE_SECS, type HostSpendClock } from './billing';

let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];

/** Unix seconds, on an exact hour boundary. */
const BASE = Math.floor(1_700_000_000 / 3600) * 3600;
/** Same, but at today's clock — for the cases that must exercise real magnitudes. */
const NOW_BASE = Math.floor(Date.now() / 1000 / 3600) * 3600;

/** A host at `cents` per hour, meter zeroed. */
async function priced(cents: number, state = 'ready'): Promise<string> {
  const id = await makeHost(pg!, { state });
  hostIds.push(id);
  await pg!`UPDATE hosts SET price_per_hour_cents = ${cents}, lifetime_cost_cents = 0 WHERE id = ${id}`;
  return id;
}

const centsOf = async (ids: string[]): Promise<Record<string, number>> => {
  const rows = await pg!`SELECT id, lifetime_cost_cents AS c FROM hosts WHERE id = ANY(${ids})`;
  return Object.fromEntries(rows.map((r: any) => [r.id as string, Number(r.c)]));
};

/** One sampler cycle at `atMs`; returns cents accrued per id BY THIS CYCLE. */
async function tickMs(clock: HostSpendClock, atMs: number, ids: string[]): Promise<number[]> {
  const before = await centsOf(ids);
  await sampleHostSpend(atMs, clock);
  const after = await centsOf(ids);
  return ids.map((id) => (after[id] ?? 0) - (before[id] ?? 0));
}

const tick = (clock: HostSpendClock, atSec: number, ids: string[]) => tickMs(clock, atSec * 1000, ids);

/** `minutes` consecutive 60-second cycles from `startSec`; returns the totals. */
async function driveMinutes(clock: HostSpendClock, startSec: number, minutes: number, ids: string[]): Promise<number[]> {
  const total = ids.map(() => 0);
  for (let m = 1; m <= minutes; m++) {
    const d = await tick(clock, startSec + m * 60, ids);
    for (let i = 0; i < ids.length; i++) total[i]! += d[i]!;
  }
  return total;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
});
afterAll(async () => {
  if (!pg) return;
  for (const h of hostIds) await pg`DELETE FROM hosts WHERE id = ${h}`;
  await pg.end();
});

describe('the sub-cent remainder survives the sample', () => {
  dbTest('a $0.10/h host bills a real dime an hour instead of $0 for ever', async () => {
    // 10¢/h over a 60s sample is 0.1667¢. Truncating that per sample is not a
    // rounding nit: it is the whole bill, every minute, for the life of the host.
    const h = await priced(10);
    const clock: HostSpendClock = { lastSec: BASE };
    const [afterSix] = await driveMinutes(clock, BASE, 6, [h]);
    expect(afterSix).toBe(1);              // 6 min × 10¢/h = exactly 1¢
    const [afterAnother54] = await driveMinutes(clock, BASE + 6 * 60, 54, [h]);
    expect(afterSix! + afterAnother54!).toBe(10);   // the full hour
  });

  dbTest('sixty one-minute samples of a $1/h host add up to $1, not 60¢', async () => {
    // 100¢/h ÷ 60 = 1.67¢ a minute. Flooring each sample kept the 1 and dropped
    // the .67 — a 40% under-count that looked plausible enough to go unnoticed.
    const h = await priced(100);
    const clock: HostSpendClock = { lastSec: BASE };
    const [hour] = await driveMinutes(clock, BASE, 60, [h]);
    expect(hour).toBe(100);
  });

  dbTest('the meter tracks the exact cost to within a cent at every sample', async () => {
    // The remainder must be CARRIED, not merely rounded: a rounding fix drifts
    // by up to half a cent per sample and by half an hour of samples is wrong by
    // more than the hour is worth. Checked after every single cycle.
    const h = await priced(37);            // 37¢/h — nothing divides evenly
    const clock: HostSpendClock = { lastSec: BASE };
    let acc = 0;
    for (let m = 1; m <= 90; m++) {
      acc += (await tick(clock, BASE + m * 60, [h]))[0]!;
      const exact = 37 * (m * 60) / 3600;
      expect(Math.abs(acc - exact)).toBeLessThan(1);
    }
  });
});

describe('what is on the meter and what is not', () => {
  dbTest('a $0/hour on-prem host stays at exactly zero', async () => {
    const free = await priced(0);
    const paid = await priced(10);
    const clock: HostSpendClock = { lastSec: BASE };
    const [dFree, dPaid] = await driveMinutes(clock, BASE, 30, [free, paid]);
    expect(dFree).toBe(0);
    expect(dPaid).toBeGreaterThan(0);      // the cycle ran; `free` was skipped on price
    expect((await centsOf([free]))[free]).toBe(0);
  });

  dbTest('lost and gone hosts stop accruing; draining ones keep paying rent', async () => {
    // The rate roll-up in /v1/admin/spend excludes exactly lost+gone from the
    // fleet's $/h, so the meter has to agree. A draining host is still rented
    // from the provider until it is actually released, so it still costs money.
    const lost = await priced(600, 'lost');
    const gone = await priced(600, 'gone');
    const draining = await priced(600, 'draining');
    const clock: HostSpendClock = { lastSec: BASE };
    const [dLost, dGone, dDraining] = await tick(clock, BASE + 60, [lost, gone, draining]);
    expect(dLost).toBe(0);
    expect(dGone).toBe(0);
    expect(dDraining).toBe(10);            // 600¢/h × 60s
  });
});

describe('missed cycles', () => {
  dbTest('a five-minute gap bills five minutes, not one sample', async () => {
    const h = await priced(120);
    const gapped: HostSpendClock = { lastSec: BASE };
    const [five] = await tick(gapped, BASE + 300, [h]);
    expect(five).toBe(10);                 // 120¢/h × 300s
    const steady: HostSpendClock = { lastSec: BASE };
    const [one] = await tick(steady, BASE + 60, [h]);
    expect(one).toBe(2);
  });

  dbTest('a gap longer than the cap is clamped to MAX_SAMPLE_SECS', async () => {
    // Deliberate under-billing: a two-hour control-plane outage must not
    // retro-charge the fleet for hours nobody was watching.
    const h = await priced(400);
    const clock: HostSpendClock = { lastSec: BASE };
    const [d] = await tick(clock, BASE + 2 * 3600, [h]);
    expect(d).toBe(400 * MAX_SAMPLE_SECS / 3600);   // 100¢, i.e. 15 minutes
  });

  dbTest('the first cycle after boot bills one nominal minute, not since the epoch', async () => {
    // The watermark is process-local, so it is 0 on a fresh process. The grid
    // the two floors sit on is anchored to the Unix epoch, and reading that as
    // an absolute basis would bill 1.7 billion seconds in one go.
    const h = await priced(3600);          // 1¢ per second, so the blast radius is legible
    const cold: HostSpendClock = { lastSec: 0 };
    const [d] = await tick(cold, NOW_BASE, [h]);
    expect(d).toBe(60);
  });
});

describe('arithmetic edges', () => {
  dbTest('the dearest host the API allows does not overflow the accrual', async () => {
    // $100/h is the cap in PATCH /hosts/:id/pricing. price × epoch-seconds is
    // ~1.8e13 today and the quotient alone (~5e9) already exceeds int4, so
    // anything that casts a term rather than the difference blows up here.
    const h = await priced(10_000);
    const clock: HostSpendClock = { lastSec: NOW_BASE };
    const [d] = await tick(clock, NOW_BASE + MAX_SAMPLE_SECS, [h]);
    expect(d).toBe(2500);                  // 10000¢/h × 900s
  });

  dbTest('a clock that steps backwards never decreases the meter', async () => {
    const h = await priced(600);
    const clock: HostSpendClock = { lastSec: BASE };
    expect((await tick(clock, BASE + 600, [h]))[0]).toBe(100);
    // NTP correction: the next cycle's "now" is earlier than the watermark.
    expect((await tick(clock, BASE + 300, [h]))[0]).toBe(0);
    // ...and the time is not re-billed on the way back up.
    expect((await tick(clock, BASE + 360, [h]))[0]).toBe(10);
  });

  dbTest('a zero-length window bills nothing', async () => {
    const h = await priced(600);
    const clock: HostSpendClock = { lastSec: BASE };
    await tick(clock, BASE + 60, [h]);
    expect((await tick(clock, BASE + 60, [h]))[0]).toBe(0);
  });

  dbTest('sub-second cycles cannot bill a whole second each', async () => {
    // Two cycles 400ms apart are 0.4s of rent between them, not 2 seconds:
    // the window is measured on the grid, so the truncation of the second
    // endpoint cannot become an extra second of accrual.
    const h = await priced(3600);          // 1¢ per second
    const clock: HostSpendClock = { lastSec: BASE };
    let acc = 0;
    for (let i = 1; i <= 5; i++) acc += (await tickMs(clock, BASE * 1000 + i * 400, [h]))[0]!;
    expect(acc).toBe(2);                   // 5 × 400ms = 2s
  });
});

describe('the meter stays an increment', () => {
  dbTest('resetting the lifetime is not undone by the next cycle', async () => {
    // PATCH /hosts/:id/pricing resetLifetime = "start the meter fresh from this
    // point". Recomputing the total from created_at instead of accruing would
    // put the old figure straight back on the next tick.
    const h = await priced(3600);
    const clock: HostSpendClock = { lastSec: BASE };
    await tick(clock, BASE + 900, [h]);
    expect((await centsOf([h]))[h]).toBeGreaterThanOrEqual(900);
    await pg!`UPDATE hosts SET lifetime_cost_cents = 0 WHERE id = ${h}`;
    const [d] = await tick(clock, BASE + 960, [h]);
    expect(d).toBe(60);
    expect((await centsOf([h]))[h]).toBeLessThan(900);
  });

  dbTest('a price correction applies forward, never retroactively', async () => {
    const h = await priced(10);
    const clock: HostSpendClock = { lastSec: BASE };
    const [hour] = await driveMinutes(clock, BASE, 60, [h]);
    expect(hour).toBe(10);
    await pg!`UPDATE hosts SET price_per_hour_cents = 6000 WHERE id = ${h}`;
    // Both floors are evaluated at the NEW price, so the change can neither
    // re-price the hour already billed nor hand back a negative accrual.
    const [after] = await tick(clock, BASE + 3660, [h]);
    expect(after).toBe(100);               // 6000¢/h × 60s, and nothing clawed back
  });
});
