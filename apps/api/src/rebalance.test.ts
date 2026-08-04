// The rebalance control law, tested against explicit fleet shapes.
//
// This decides whether PRODUCTION SANDBOXES MOVE BETWEEN HOSTS, so every branch
// is pinned here: when it starts, when it stops, which host it pulls from, which
// it pushes to, and every case where it must refuse. Kept pure (no DB, no
// ambient rows) so a fleet shape in a test is exactly the fleet the planner
// sees.
//
// The shapes are not invented. The headline case is the real prod fleet on
// 2026-08-04, after draining node-2's dying CPU left node-4 at 61% and node-1 at
// 48% with nothing in the system able to level them again.

import { test, expect, describe } from 'bun:test';
import {
  planRebalance,
  REBALANCE_TRIGGER_SPREAD_PCT,
  REBALANCE_SETTLED_SPREAD_PCT,
  REBALANCE_MIN_SOURCE_PCT,
  type RebalanceHost,
} from './rebalance';

// Same family everywhere unless a test is specifically about compatibility —
// the prod fleet is one family (amd-siena-eu-west) and that is the normal case.
const h = (id: string, diskPct: number, over: Partial<RebalanceHost> = {}): RebalanceHost => ({
  id, publicIp: id, family: 'amd-siena-eu-west', region: 'eu-west', diskPct, ...over,
});

describe('when it declines', () => {
  test('a single host cannot be rebalanced', () => {
    // Not an error state — a one-host fleet is the common early case, and it
    // must say so rather than throwing or picking itself as both ends.
    const p = planRebalance([h('a', 90)]);
    expect(p.move).toBe(false);
    expect(p.move === false && p.reason).toContain('need 2+');
  });

  test('an empty fleet cannot be rebalanced', () => {
    expect(planRebalance([]).move).toBe(false);
  });

  test('a fleet that is not filling up is left alone even with a wide spread', () => {
    // 20% vs 45% is a 25pp spread — well past the trigger — but no host is
    // anywhere near the 90% cordon, so moving bytes buys nothing and would burn
    // S3 bandwidth on every quiet fleet, forever.
    const p = planRebalance([h('a', 45), h('b', 20)]);
    expect(p.move).toBe(false);
    expect(p.move === false && p.reason).toContain('not filling up');
  });

  test('a level fleet is left alone', () => {
    const p = planRebalance([h('a', 70), h('b', 68)]);
    expect(p.move).toBe(false);
    expect(p.move === false && p.reason).toContain('balanced');
  });

  test('incompatible families are never migrated between', () => {
    // A CH snapshot restores only on a compatible CPU feature set. Moving across
    // an incompatible pair yields a sandbox that cannot resume — silent data
    // loss from the user's point of view.
    const p = planRebalance([h('a', 85), h('b', 40, { family: 'intel-icelake-eu-west' })]);
    expect(p.move).toBe(false);
    expect(p.move === false && p.reason).toContain('incompatible');
  });

  test('incompatible families are refused even under force', () => {
    // force is an operator skipping the optimisation's PATIENCE, never its SAFETY.
    const p = planRebalance([h('a', 85), h('b', 40, { family: 'intel-icelake-eu-west' })], { force: true });
    expect(p.move).toBe(false);
    expect(p.move === false && p.reason).toContain('incompatible');
  });
});

describe('the trigger threshold', () => {
  test(`fires above ${REBALANCE_TRIGGER_SPREAD_PCT}pp`, () => {
    const p = planRebalance([h('full', 75), h('empty', 75 - REBALANCE_TRIGGER_SPREAD_PCT - 1)]);
    expect(p.move).toBe(true);
  });

  test(`holds at exactly ${REBALANCE_TRIGGER_SPREAD_PCT}pp — the boundary is inclusive`, () => {
    // Pinned deliberately: `spread < TRIGGER` declines, so equality MOVES. If
    // someone flips this to `<=` the test says so.
    const p = planRebalance([h('full', 75), h('empty', 75 - REBALANCE_TRIGGER_SPREAD_PCT)]);
    expect(p.move).toBe(true);
  });

  test(`declines just below ${REBALANCE_TRIGGER_SPREAD_PCT}pp`, () => {
    const p = planRebalance([h('full', 75), h('empty', 75 - REBALANCE_TRIGGER_SPREAD_PCT + 1)]);
    expect(p.move).toBe(false);
  });

  test(`the min-source floor is ${REBALANCE_MIN_SOURCE_PCT}% and is checked before the spread`, () => {
    const justUnder = planRebalance([h('a', REBALANCE_MIN_SOURCE_PCT - 1), h('b', 10)]);
    expect(justUnder.move).toBe(false);
    expect(justUnder.move === false && justUnder.reason).toContain('not filling up');
    const atFloor = planRebalance([h('a', REBALANCE_MIN_SOURCE_PCT), h('b', 10)]);
    expect(atFloor.move).toBe(true);
  });
});

describe('hysteresis', () => {
  test('the settled threshold is strictly below the trigger', () => {
    // This gap IS the hysteresis. Were they equal, a fleet would stop the instant
    // it dropped under the trigger and re-trigger on the next wobble, moving
    // sandboxes back and forth forever.
    expect(REBALANCE_SETTLED_SPREAD_PCT).toBeLessThan(REBALANCE_TRIGGER_SPREAD_PCT);
  });

  test('a fleet between settled and trigger is NOT re-triggered', () => {
    // The band where an automatic pass must stay asleep.
    const mid = (REBALANCE_TRIGGER_SPREAD_PCT + REBALANCE_SETTLED_SPREAD_PCT) / 2;
    const p = planRebalance([h('a', 70), h('b', 70 - mid)]);
    expect(p.move).toBe(false);
  });

  test('a forced rebalance still refuses inside the settled band', () => {
    // The anti-thrash floor that force must not cross: moving onto a host that
    // is barely emptier is not a rebalance, it is just IO, and repeated it would
    // invert the gradient and bounce sandboxes between two hosts.
    const p = planRebalance([h('a', 70), h('b', 70 - REBALANCE_SETTLED_SPREAD_PCT + 1)], { force: true });
    expect(p.move).toBe(false);
    expect(p.move === false && p.reason).toContain('already level');
  });
});

describe('force', () => {
  test('populates a NEW EMPTY HOST that the automatic pass would ignore', () => {
    // The operator flow this exists for: you just added node-5 because the fleet
    // was filling up. At 50% vs 2% the automatic pass declines (below the
    // min-source floor) and the new host would sit empty until the existing
    // population died off. force says "populate it now".
    const fleet = [h('old', 50), h('new', 2)];
    expect(planRebalance(fleet).move).toBe(false);
    const forced = planRebalance(fleet, { force: true });
    expect(forced.move).toBe(true);
    expect(forced.move === true && forced.target.id).toBe('new');
  });

  test('force overrides the trigger but the source is still the fullest host', () => {
    const p = planRebalance([h('a', 40), h('b', 30), h('c', 10)], { force: true });
    expect(p.move === true && p.source.id).toBe('a');
    expect(p.move === true && p.target.id).toBe('c');
  });
});

describe('source and target selection', () => {
  test('always pulls from the fullest and pushes to the emptiest', () => {
    const p = planRebalance([h('mid', 70), h('fullest', 88), h('emptiest', 30), h('mid2', 61)]);
    expect(p.move).toBe(true);
    expect(p.move === true && p.source.id).toBe('fullest');
    expect(p.move === true && p.target.id).toBe('emptiest');
  });

  test('does not depend on the order rows come back from the database', () => {
    // The planner sorts rather than trusting caller order. If it ever leaned on
    // the query's ORDER BY, a future edit to that SQL could silently invert the
    // gradient and move sandboxes from the emptiest host to the fullest.
    const fleet = [h('fullest', 88), h('mid', 70), h('emptiest', 30)];
    const forward = planRebalance(fleet);
    const reversed = planRebalance([...fleet].reverse());
    const shuffled = planRebalance([fleet[1], fleet[2], fleet[0]]);
    for (const p of [forward, reversed, shuffled]) {
      expect(p.move === true && p.source.id).toBe('fullest');
      expect(p.move === true && p.target.id).toBe('emptiest');
    }
  });

  test('reports the spread it acted on', () => {
    const p = planRebalance([h('a', 88), h('b', 30)]);
    expect(p.spreadPct).toBe(58);
  });

  test('the description names both hosts and both percentages', () => {
    // An operator reading a log line or an audit row should not have to look up
    // host IDs to understand which way the bytes went.
    const p = planRebalance([h('51.158.248.124', 61), h('51.158.248.121', 48)], { force: true });
    expect(p.move === true && p.describe).toBe('51.158.248.124 61% → 51.158.248.121 48%');
  });
});

describe('the real prod fleet', () => {
  // 2026-08-04, after node-2's dying CPU was drained: its stopped sandboxes all
  // landed on whichever host had the lowest CPU at that moment, and nothing in
  // the system could level them again.
  const prod = () => [h('node-4', 61), h('node-1', 48)];

  test('the post-drain imbalance is detected and corrected', () => {
    const p = planRebalance(prod());
    expect(p.move).toBe(true);
    expect(p.move === true && p.source.id).toBe('node-4');
    expect(p.move === true && p.target.id).toBe('node-1');
  });

  test('it converges — the corrected fleet no longer triggers', () => {
    // The property that matters most: this must reach a fixed point rather than
    // moving sandboxes forever. Model the move as bytes leaving one host and
    // arriving on the other and check it stops.
    let fleet = prod();
    let passes = 0;
    while (planRebalance(fleet).move && passes < 100) {
      const [a, b] = fleet[0].diskPct >= fleet[1].diskPct ? [0, 1] : [1, 0];
      fleet[a] = { ...fleet[a], diskPct: fleet[a].diskPct - 2 };
      fleet[b] = { ...fleet[b], diskPct: fleet[b].diskPct + 2 };
      passes++;
    }
    expect(passes).toBeLessThan(100);                       // converged, did not oscillate
    expect(Math.abs(fleet[0].diskPct - fleet[1].diskPct)).toBeLessThan(REBALANCE_TRIGGER_SPREAD_PCT);
  });

  test('a cordoned host is the caller\'s job to exclude, and excluding it still works', () => {
    // node-2 is cordoned (host_reset, sticky until an RMA). The caller filters it
    // out; the planner must behave normally on what is left rather than needing
    // to know about cordons itself.
    const p = planRebalance(prod());   // node-2 already absent
    expect(p.move).toBe(true);
    expect(p.move === true && [p.source.id, p.target.id]).not.toContain('node-2');
  });
});

describe('degenerate inputs', () => {
  test('identical disk on every host does not move anything', () => {
    expect(planRebalance([h('a', 70), h('b', 70), h('c', 70)]).move).toBe(false);
  });

  test('a host reporting 0% (not yet heartbeated disk) is still a valid target', () => {
    // The SQL COALESCEs a missing reading to 0, which reads as "empty". That is
    // the correct bias for a target — a host with no reading is almost always a
    // freshly installed one — and the settled floor stops it being absurd.
    const p = planRebalance([h('full', 80), h('fresh', 0)]);
    expect(p.move === true && p.target.id).toBe('fresh');
  });

  test('a 100% full host is a source, never a target', () => {
    const p = planRebalance([h('critical', 100), h('ok', 50)]);
    expect(p.move === true && p.source.id).toBe('critical');
    expect(p.move === true && p.target.id).toBe('ok');
  });
});
