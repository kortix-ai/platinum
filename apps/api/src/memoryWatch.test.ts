// The control plane must notice it is heading for an OOM before it gets there.
//
// It was OOM-killed EIGHT times between 2026-08-07 and 2026-08-08 — every one
// at ~15.8 GB of a 16 GB node — and said nothing on the way up. The climb takes
// minutes (work queueing behind a stalled database), so there was time to page
// a human on every single one of them.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decideMemoryLevel, etaText, growthRateMbPerMin, readSmapsRollup, type MemoryLevel } from './memoryWatch';

const GB = 1024 ** 3;
const at = (usedGb: number, prevLevel: MemoryLevel = 'ok') =>
  decideMemoryLevel({ usedBytes: usedGb * GB, limitBytes: 6 * GB, prevLevel });

test('MEASURED steady state is silent — this is the calibration that matters', () => {
  // Prod, healthy DB, ~40 min of serving: 4.2-4.3 GB and flat. The first cut of
  // this file warned at 0.70 (= 4.2 GB of a 6 GB limit) on the belief that the
  // working set was ~283 MB — a freshly-booted reading — and duly paged for
  // normal operation. An alert that fires on healthy steady state trains people
  // to ignore the channel that carries real outages.
  expect(at(4.2)).toEqual({ level: 'ok', announce: false });
  expect(at(4.3)).toEqual({ level: 'ok', announce: false });
  expect(at(0.28)).toEqual({ level: 'ok', announce: false });
});

test('the climb is announced with room to act', () => {
  // 85% of a 6 GB limit = 5.1 GB — clear of the 4.3 GB ceiling of normal, and
  // the 2026-08-08 growth took ~50 min to reach 15.8 GB, so crossing here still
  // leaves real time to intervene.
  expect(at(5.2)).toEqual({ level: 'warn', announce: true });
});

test('critical escalates even though warn already fired', () => {
  // An escalation is news: it says the intervention did not work.
  expect(at(5.7, 'warn')).toEqual({ level: 'critical', announce: true });
});

test('sitting at the same level does NOT page again', () => {
  // A CP parked at 72% for an hour must page once, not 120 times. Alert spam is
  // how a channel gets muted, and this one carries real outages.
  expect(at(5.2, 'warn')).toEqual({ level: 'warn', announce: false });
  expect(at(5.7, 'critical')).toEqual({ level: 'critical', announce: false });
});

test('recovering re-arms it, so a recurrence is news again', () => {
  const back = at(1.0, 'critical');
  expect(back.level).toBe('ok');
  expect(back.announce).toBe(false);
  // ...and the next climb announces from scratch.
  expect(at(5.2, back.level)).toEqual({ level: 'warn', announce: true });
});

test('dropping from critical to warn does not re-announce', () => {
  // Downward moves are not news; only the level itself changes.
  expect(at(5.2, 'critical')).toEqual({ level: 'warn', announce: false });
});

test('NO cgroup limit is not "healthy" — there is no fraction to be at', () => {
  // This is the 2026-08-08 condition. memory.max = "max" reads as Infinity, and
  // silently computing 0% would report a node one allocation from death as fine.
  // Reported once at boot as cp.memory.unbounded instead.
  expect(decideMemoryLevel({ usedBytes: 15.8 * GB, limitBytes: Infinity, prevLevel: 'ok' }))
    .toEqual({ level: 'ok', announce: false });
  expect(decideMemoryLevel({ usedBytes: 15.8 * GB, limitBytes: 0, prevLevel: 'ok' }))
    .toEqual({ level: 'ok', announce: false });
});

test('the thresholds sit BELOW the wall, not at it', () => {
  // A warning that fires at 99% is a post-mortem, not a warning.
  expect(at(5.99).level).toBe('critical');
  expect(at(5.05).level).toBe('ok');   // just under warn
  expect(at(5.15).level).toBe('warn'); // just over
});

test('the incident shape: 15.8 GB against a 16 GB node reads as critical', () => {
  expect(decideMemoryLevel({ usedBytes: 15.8 * GB, limitBytes: 16 * GB, prevLevel: 'ok' }))
    .toEqual({ level: 'critical', announce: true });
});

// ── The alert must describe the recovery that ACTUALLY exists ───────────────
//
// History, because these three tests inverted on 2026-08-14 and the reason has
// to survive.
//
// The message once said "At 'critical' this process drains itself and systemd
// restarts it". That drain was removed in 16c00a26 and never replaced, and the
// promise outlived it for four days. It cost real time: across a day of
// cp.memory.pressure pages every recovery came from an operator restarting the
// CP by hand, while the message said to expect self-healing — a reason to WAIT
// rather than act. So the guard was inverted to assert the OPPOSITE, that the
// text says nothing recovers automatically.
//
// The old guard's own comment named the condition for flipping it back: "If a
// real drain is ever implemented this SHOULD fail: that is the signal to restore
// the promise, and to make it true this time." That has now happened — the
// handover in selfHeal.ts is launched from this file's loop. So the assertions
// flip once more, and the invariant underneath is the one that never changed:
//
//   THE ALERT TEXT AND THE CODE MUST AGREE.
//
// The direction is decided by evidence, not by preference: the text may promise
// automatic recovery exactly when code exists that performs it.
const WATCH_SRC = readFileSync(join(import.meta.dir, 'memoryWatch.ts'), 'utf8');

test('the alert no longer claims nothing recovers this — that is now false', () => {
  // Leaving this in would repeat the original bug with the sign reversed: an
  // alert that tells an operator to intervene while the CP is already handing
  // itself over invites a manual restart ON TOP of a running handover.
  const alertText = WATCH_SRC.slice(WATCH_SRC.indexOf("'cp.memory.pressure'"));
  expect(alertText).not.toContain('NOTHING RECOVERS THIS AUTOMATICALLY');
  expect(alertText).not.toContain('an operator must act');
});

test('the promise of automatic recovery is backed by code that performs it', () => {
  // The exact check the old comment asked for. The text may only say the CP
  // hands over if this file actually launches a handover.
  expect(WATCH_SRC).toContain('WHAT HAPPENS NOW, AUTOMATICALLY');
  expect(WATCH_SRC).toMatch(/launchHandover\(/);
  expect(WATCH_SRC).toMatch(/decideHandover\(/);
});

test('the alert states what is MEASURED and never asserts an unmeasured cause', () => {
  const alertText = WATCH_SRC.slice(
    WATCH_SRC.indexOf("'cp.memory.pressure'"),
    WATCH_SRC.indexOf('heapFractionOfRss'),
  );
  // Every quantity it quotes is one this loop actually reads or derives.
  expect(alertText).toContain('MEASURED:');
  expect(alertText).toMatch(/growth /);
  expect(alertText).toMatch(/projected to the/);
  // The 2026-08-09 "load-driven" reading was contradicted by the 2026-08-14
  // climb (inFlight 0 throughout). The alert must not restate it as settled.
  expect(alertText).toContain('is NOT established');
  expect(alertText).not.toMatch(/the growth is load-driven and stops dead/);
});

test("the handover does NOT hang off 'critical' — that threshold is still alert-only", () => {
  // The recovery is armed at the derived 50% line in selfHeal.ts, not at the
  // 93% alert threshold. Pinning it to 'critical' would arm it with 1 min 44 s
  // of measured lead time, which is not enough to complete a handover.
  const code = WATCH_SRC.split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .filter((l) => !/^\s*`/.test(l))          // drop template-literal message lines
    .join('\n');
  expect(code).not.toMatch(/===\s*'critical'/);
  expect(code).not.toMatch(/level\s*===\s*'critical'|case\s+'critical'/);
});

// ── Growth rate and projection, which the alert now quotes ──────────────────

test('growth rate is null until there are two samples to compare', () => {
  expect(growthRateMbPerMin([])).toBeNull();
  expect(growthRateMbPerMin([{ t: 0, used: 1 * GB }])).toBeNull();
});

test('the measured 2026-08-14 climb reads as ~214 MB/min', () => {
  // 0.80 GB at 04:28:10 -> 5.94 GB at 04:52:10 = 5.14 GB over 24 min.
  const rate = growthRateMbPerMin([
    { t: 0, used: 0.80 * GB },
    { t: 24 * 60_000, used: 5.94 * GB },
  ])!;
  expect(Math.round(rate)).toBe(219); // 5.14 GiB / 24 min
});

test('a flat or falling sawtooth projects no ETA rather than a nonsense one', () => {
  // Healthy operation goes NEGATIVE on the down-stroke (0.88 -> 0.28 GB). An
  // ETA extrapolated from that would be a negative or absurd number presented
  // with the same authority as a real one.
  const falling = growthRateMbPerMin([
    { t: 0, used: 0.88 * GB },
    { t: 5 * 60_000, used: 0.28 * GB },
  ])!;
  expect(falling).toBeLessThan(0);
  expect(etaText({ usedBytes: 0.28 * GB, limitBytes: 6 * GB }, falling))
    .toBe('never at the current rate (flat or falling)');
  expect(etaText({ usedBytes: 1 * GB, limitBytes: 6 * GB }, null))
    .toBe('unknown (not enough samples yet)');
});

test('the projection matches the real climb: 3.0 GB at 214 MB/min is ~14 min from the cap', () => {
  expect(etaText({ usedBytes: 3 * GB, limitBytes: 6 * GB }, 214)).toBe('~14 min');
});

// ── the anon/file split: the measurement that tells the two climbs apart ─────

// Real /proc/self/smaps_rollup output. Every previous look at this leak read
// /proc/<pid>/smaps BY HAND during a climb — which needs a human logged in at
// the moment it happens, and is why only two climbs were ever measured and they
// disagree. The rollup is the pre-summed same thing, cheap enough to sample
// every 30 s forever.
const ROLLUP = `55a4f2e00000-7ffd3b9f1000 ---p 00000000 00:00 0                          [rollup]
Rss:             3145728 kB
Pss:             3140000 kB
Shared_Clean:       2048 kB
Private_Clean:      4096 kB
Private_Dirty:   3139584 kB
Referenced:      3145728 kB
Anonymous:       3080192 kB
LazyFree:              0 kB
`;

test('smaps_rollup gives the anon/file split in bytes', () => {
  const r = readSmapsRollup(ROLLUP)!;
  expect(r.rss).toBe(3145728 * 1024);
  expect(r.anonymous).toBe(3080192 * 1024);
  expect(r.privateDirty).toBe(3139584 * 1024);
  // The signature that matters: at a 3.0 GB rss, essentially all of it is
  // anonymous. Paired with a flat heapUsed that is the native-arena shape, and
  // no amount of JS-side queue bounding will touch it.
  expect(r.anonymous / r.rss).toBeGreaterThan(0.95);
});

test('an unreadable or pre-4.14 rollup is null, never a zero', () => {
  // The kernel predates smaps_rollup, or we are not on Linux at all. A zero here
  // would render as a healthy-looking flat line on the very graph this exists to
  // provide, which is worse than an absent series.
  expect(readSmapsRollup('')).toBeNull();
  expect(readSmapsRollup('Rss:  100 kB\n')).toBeNull();        // no Anonymous
  expect(readSmapsRollup('Anonymous:  100 kB\n')).toBeNull();  // no Rss
  // Private_Dirty is the only optional field; absent it reads 0, not null.
  expect(readSmapsRollup('Rss:  8 kB\nAnonymous:  4 kB\n')).toEqual({
    rss: 8192, anonymous: 4096, privateDirty: 0,
  });
});

test('/metrics omits the CP memory series entirely when there is no sample', () => {
  // Not a zeroed series. A dashboard reading platinum_cp_memory_bytes{kind="rss"}
  // = 0 looks like a control plane using no memory, which is indistinguishable
  // from a healthy one and is exactly the wrong thing to show during a climb.
  const src = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
  const i = src.indexOf("app.get('/metrics'");
  expect(i).toBeGreaterThan(0);
  const body = src.slice(i, i + 40000);
  expect(body).toContain('memorySnapshot()');
  expect(body).toContain('...(cpMem ? [');
  // and the leak's own health metric is exported, since its RISE is the signal
  expect(body).toContain('platinum_cp_handovers_24h');
  expect(body).toContain('platinum_cp_memory_sample_age_s');
});
