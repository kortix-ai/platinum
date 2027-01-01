// Nobody was told the disk was filling. A human had to ask.
//
// On 2026-08-17 the fleet sat at 63% / 62% / 52% used and was filling at a
// measured 1281 GiB/day (10-min window) / 1408 GiB/day (2-hour cross-check) —
// about four days of headroom to the 85% reclaim valve. Every disk check we had
// was GREEN, because every one of them is a LEVEL: fullHosts at a percentage,
// diskCritical at 92%. A level tells you on the day it is already too late.
//
// This measures the DERIVATIVE against an anchor sample in region_state. There is
// no disk time series anywhere — host_events holds discrete events only — and a
// fixed-size anchor row is chosen over a samples table on purpose, so the fix
// for a capacity problem cannot become its own retention problem (billing_events
// reached 999 MB exactly that way).
//
// THE TWO PROPERTIES THAT MAKE IT SAFE TO SHIP:
//
//  - it is INVERTED, like fleetSlots. No anchor, a too-young anchor, a shrinking
//    fleet, or a malformed row all yield Infinity — "no trend known". The
//    failure mode of a capacity alert has to be silence, never a false page.
//  - 0 is NOT a legitimate value. An all-zero Metrics object is this file's own
//    sentinel for "nothing was measured" (the db_unreachable alert says so in
//    those words), so a metric whose zero means "no days left" would page
//    catastrophically on the one run that measured nothing. Caught by the unit
//    suite before this shipped.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { test, expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import {
  gather, evaluate, readConfig, rollDiskAnchor,
  DISK_ANCHOR_MIN_H, DISK_DAYS_WARN,
} from '../scripts/alert-cron';

let pg: ReturnType<typeof postgres> | null = null;
const HOSTS: string[] = [];
const TiB = 1024 ** 4;

beforeAll(async () => { if (DB_READY) pg = intPg(); });

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM region_state WHERE key = 'alert.disk_anchor'`;
  if (HOSTS.length) await pg`DELETE FROM hosts WHERE id = ANY(${HOSTS})`;
  await pg.end();
});

/** One ready host reporting a given disk usage, with every other host hidden. */
async function fleet(usedTiB: number, totalTiB = 6.78): Promise<void> {
  // Other hosts in the shared dev DB would pollute the SUM, so park them.
  await pg!`UPDATE hosts SET state = 'lost' WHERE state = 'ready' AND id <> ALL(${HOSTS.length ? HOSTS : ['']})`;
  if (!HOSTS.length) HOSTS.push(await makeHost(pg!, { state: 'ready' }));
  await pg!`UPDATE hosts
               SET state = 'ready',
                   metadata = jsonb_build_object('diskUsage', jsonb_build_object(
                     'fsTotalBytes', ${Math.round(totalTiB * TiB)}::bigint,
                     'fsAvailBytes', ${Math.round((totalTiB - usedTiB) * TiB)}::bigint))
             WHERE id = ${HOSTS[0]}`;
}

/** Plant an anchor of a given age and usage, bypassing the roll's age guard. */
async function anchor(usedTiB: number, ageHours: number): Promise<void> {
  await pg!`INSERT INTO region_state (key, value, updated_by)
            VALUES ('alert.disk_anchor',
                    jsonb_build_object('ts', (now() - (${ageHours}::float * interval '1 hour')),
                                       'used', ${Math.round(usedTiB * TiB)}::bigint),
                    'test')
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
}

const days = async () => (await gather(pg!, readConfig({}))).metrics.diskDaysToValve;

dbTest('with no anchor at all the trend is UNKNOWN, not zero', async () => {
  // The first tick a CP ever runs. Infinity, never a page.
  await pg!`DELETE FROM region_state WHERE key = 'alert.disk_anchor'`;
  await fleet(4.0);
  expect(await days()).toBe(Number.POSITIVE_INFINITY);
});

dbTest('a too-young anchor is UNKNOWN — a 2-minute delta is one backup landing', async () => {
  // alert-cron ticks every ~2 min. Computing a slope from that would page on
  // any single large write.
  await fleet(4.0);
  await anchor(3.9, DISK_ANCHOR_MIN_H / 2);
  expect(await days()).toBe(Number.POSITIVE_INFINITY);
});

dbTest('a SHRINKING fleet is UNKNOWN, never a negative deadline', async () => {
  // This is the normal state right after the nightly cas-gc sweep, and right
  // after the orphaned-replica reap. A negative rate must not project a
  // negative — or worse, a tiny positive — number of days.
  await fleet(3.5);
  await anchor(4.2, DISK_ANCHOR_MIN_H * 2);
  expect(await days()).toBe(Number.POSITIVE_INFINITY);
});

dbTest('a real climb produces a real deadline, and it pages', async () => {
  // The 2026-08-17 shape: 6.78 TiB total, 85% valve at 5.763 TiB. From 4.0 TiB
  // there is 1.763 TiB of headroom; growing 1 TiB per 24 h gives ~1.76 days.
  //
  // The anchor is 24 h, not the 12 h this was written with: after the
  // 2026-08-18 false alarm the window must span a full daily cycle before it
  // projects anything. The CLAIM is unchanged — real sustained growth pages —
  // only the window it is measured over.
  await fleet(4.0);
  await anchor(3.0, 24);
  const d = await days();
  expect(d).toBeGreaterThan(1.5);
  expect(d).toBeLessThan(2.1);

  const g = await gather(pg!, readConfig({}));
  expect(g.failed, 'the query must type-check against the real schema').toEqual([]);
  const a = evaluate(g.metrics, readConfig({}), undefined, '', '', '', g.diskTrendDetail)
    .find((x) => x.key === 'disk_equilibrium');
  expect(a, 'a fleet four days from the valve must page').toBeTruthy();
  expect(a!.severity, 'nothing is broken yet and there is time to act').toBe('warning');
  expect(a!.message, 'the page must name the per-host headroom').toMatch(/GiB to the valve/);
  expect(a!.message, 'and say it is a slope, not a level').toMatch(/SLOPE/);
});

dbTest('a slow climb with plenty of runway does NOT page', async () => {
  // The other side. 1.763 TiB of headroom growing 0.01 TiB/day is ~176 days;
  // paging on that is paging on normal operation.
  await fleet(4.0);
  await anchor(3.99, 24);
  const d = await days();
  expect(d).toBeGreaterThan(DISK_DAYS_WARN);
  expect(evaluate({ ...(await gather(pg!, readConfig({}))).metrics }, readConfig({}))
    .find((x) => x.key === 'disk_equilibrium')).toBeUndefined();
});

dbTest('already PAST the valve stands down — the level checks own that regime', async () => {
  // diskCritical and fullHosts already page there, and this check is about lead
  // time. Standing down also keeps 0 from ever being a legitimate value, which
  // is what stops the all-zero "nothing was measured" sentinel paging.
  await fleet(6.5);
  await anchor(6.0, 12);
  expect(await days()).toBe(Number.POSITIVE_INFINITY);
});

dbTest('an all-zero metrics object never pages — 0 is the "nothing measured" sentinel', async () => {
  // db_unreachable says it in those words: "this run's all-zero metrics mean
  // NOTHING was measured, not that nothing is wrong". A disk check that read 0
  // as "no days left" would page catastrophically on exactly that run.
  const zeroed = { ...(await gather(pg!, readConfig({}))).metrics, diskDaysToValve: 0 };
  expect(evaluate(zeroed, readConfig({})).find((x) => x.key === 'disk_equilibrium')).toBeUndefined();
});

dbTest('the anchor rolls only once it is old enough, and writes one when absent', async () => {
  // It has to be written on the very first tick or no slope is ever computable,
  // and it must NOT be rewritten every 2 minutes or the window never opens.
  await pg!`DELETE FROM region_state WHERE key = 'alert.disk_anchor'`;
  await fleet(4.0);
  expect(await rollDiskAnchor(pg!), 'absent anchor must be created').toBe(true);

  expect(await rollDiskAnchor(pg!), 'a fresh anchor must NOT be re-based').toBe(false);

  await anchor(4.0, DISK_ANCHOR_MIN_H + 1);
  expect(await rollDiskAnchor(pg!), 'an aged anchor must roll forward').toBe(true);
});

// ── 2026-08-18 23:24Z: the first real reading was a FALSE ALARM ──────────────
//
// It paged "host disk reaches the 85% reclaim valve in ~2.5 days" off a
// 17:22→23:22 window — the evening create ramp, and nothing else.
//
// Host disk is not monotonic. It has a strong 24-hour cycle, and a 6 h window
// can sit entirely inside the growth half of it:
//
//   04:15Z    the cas-gc sweep reclaims (357.55 GiB on the 2026-08-16 run)
//   all day   sandboxes stop, each pinning a full guest RAM image on disk
//   all day   the 7-day retention archives whole cohorts off-host
//
// The window that fired saw the middle one and neither of the others, so it
// over-projected by roughly the sweep's own 357 GiB/day — about 40% of the
// measured slope — systematically, and always toward alarm.
//
// AND THE GROWTH WAS BOUNDED ANYWAY. Measured the same night: 865 stopped
// sandboxes, EVERY ONE under 7 days old, exactly 1 in the 7-30 d window, none
// overdue. Stops/day flat to declining (336, 428, 325, 307, 182, 241, 201) and
// 1.8 TiB of cohort due to age out within 48 h. A retention-bounded population
// at steady state does not reach the valve.
//
// This is the same defect this file was written to catch, one level up: a
// measurement ADJACENT to the decision it drives. The zero-sentinel guard and
// the shrinking guard were both right; the WINDOW was wrong.

test('the anchor window spans a full daily cycle, not a fraction of one', () => {
  // 6 h can sit entirely inside the evening ramp and miss the 04:15Z sweep and
  // the retention releases. 24 h necessarily contains one of each, so the slope
  // is the NET the operator cares about.
  expect(DISK_ANCHOR_MIN_H, 'a window shorter than a day cannot see the sweep that runs once a day')
    .toBeGreaterThanOrEqual(24);
});

dbTest('a 6-hour-old anchor is now UNKNOWN — the exact window that false-alarmed', async () => {
  // Reproduces 2026-08-18: 6 h of evening growth, projected to ~2.5 days. That
  // window must no longer produce a number at all.
  await fleet(4.0);
  await anchor(3.5, 6);
  expect(await days(), 'a 6 h window is back to projecting the evening ramp as a deadline')
    .toBe(Number.POSITIVE_INFINITY);
});

dbTest('a full-day anchor still produces a real deadline when growth is real', async () => {
  // The other side: raising the window must not disable the check. Sustained
  // growth across a whole cycle — sweep and retention included — still pages.
  await fleet(4.0);
  await anchor(3.0, 25);
  const d = await days();
  expect(Number.isFinite(d), 'a 25 h window must still compute').toBe(true);
  expect(d).toBeGreaterThan(0);
  expect(d).toBeLessThan(DISK_DAYS_WARN);
});

// ── 2026-11-29: the fleet's growth charged to its smallest host ──────────────
//
// A 1.7 TiB host at 65% beside 6.8 TiB hosts paged "~0.1 days": the smallest
// host's headroom divided by the growth of the whole fleet. Each host now gets
// its share of the growth by capacity.

dbTest('the fleet slope is shared by capacity, not charged to the smallest host', async () => {
  await fleet(4.0); // 6.78 TiB at 59%: 0.256 of its disk to the valve
  const small = await makeHost(pg!, { state: 'ready' });
  HOSTS.push(small);
  await pg!`UPDATE hosts
               SET metadata = jsonb_build_object('diskUsage', jsonb_build_object(
                     'fsTotalBytes', ${Math.round(1.7 * TiB)}::bigint,
                     'fsAvailBytes', ${Math.round(0.6 * TiB)}::bigint))
             WHERE id = ${small}`;
  try {
    // 5.1 TiB used of 8.48; +1 TiB over 24 h. The small host has 0.6 - 0.255 =
    // 0.345 TiB to its valve (0.203 of its disk) and takes 1.7/8.48 of the
    // growth: 0.345 / 0.2 = ~1.72 days. Charged all of it, it read 0.345 days.
    await anchor(4.1, 24);
    const d = await days();
    expect(d).toBeGreaterThan(1.6);
    expect(d).toBeLessThan(1.85);
  } finally {
    await pg!`UPDATE hosts SET state = 'lost' WHERE id = ${small}`;
  }
});

// A fleet expansion is capacity arriving, not bytes written by existing hosts.
dbTest('membership-safe trend rejects an unchanged added host', async () => {
  await fleet(4, 10);
  await pg!`INSERT INTO app_config (key, value, updated_by)
    VALUES ('flags.disk_anchor_same_fleet', 'true'::jsonb, 'test')
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  try {
    await pg!`DELETE FROM region_state WHERE key = 'alert.disk_anchor'`;
    await rollDiskAnchor(pg!);
    await pg!`UPDATE region_state SET value = jsonb_set(value, '{ts}', to_jsonb(now() - interval '25 hours'))
      WHERE key = 'alert.disk_anchor'`;
    // Same population and capacity: sustained writes still produce a deadline.
    await pg!`UPDATE hosts SET metadata = jsonb_set(metadata, '{diskUsage,fsAvailBytes}', to_jsonb(${5 * TiB}::bigint))
      WHERE id = ${HOSTS[0]}`;
    expect(await days()).toBeGreaterThan(0);
    expect(await days()).toBeLessThan(DISK_DAYS_WARN);
    await pg!`UPDATE hosts SET metadata = jsonb_set(metadata, '{diskUsage,fsAvailBytes}', to_jsonb(${6 * TiB}::bigint))
      WHERE id = ${HOSTS[0]}`;
    const added = await makeHost(pg!, { state: 'ready' });
    HOSTS.push(added);
    await pg!`UPDATE hosts SET metadata = jsonb_build_object('diskUsage',
      jsonb_build_object('fsTotalBytes', ${10 * TiB}::bigint, 'fsAvailBytes', ${6 * TiB}::bigint))
      WHERE id = ${added}`;
    expect(await days()).toBe(Number.POSITIVE_INFINITY);
    await pg!`UPDATE hosts SET state = 'lost' WHERE id = ${added}`;
    // Same host IDs, different disk size is also a different population of bytes.
    await pg!`UPDATE hosts SET metadata = jsonb_build_object('diskUsage',
      jsonb_build_object('fsTotalBytes', ${20 * TiB}::bigint, 'fsAvailBytes', ${12 * TiB}::bigint))
      WHERE id = ${HOSTS[0]}`;
    expect(await days()).toBe(Number.POSITIVE_INFINITY);
    // Old aggregate-only rows are not silently accepted after enablement.
    await pg!`UPDATE region_state SET value = value - 'fleet' WHERE key = 'alert.disk_anchor'`;
    expect(await days()).toBe(Number.POSITIVE_INFINITY);
    await pg!`UPDATE app_config SET value = 'false'::jsonb WHERE key = 'flags.disk_anchor_same_fleet'`;
    expect(Number.isFinite(await days())).toBe(true);
  } finally {
    await pg!`DELETE FROM app_config WHERE key = 'flags.disk_anchor_same_fleet'`;
  }
});
