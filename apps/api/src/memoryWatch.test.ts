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
import {
  decideMemoryLevel, etaText, growthRateMbPerMin, type MemoryLevel,
  shouldForceCollection, FORCE_GC_EXTERNAL_BYTES, FORCE_GC_MIN_INTERVAL_MS,
} from './memoryWatch';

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

// ── forced collection: the reset on demand, prod 2026-09-15 ──────────────────

const GIB = 1024 ** 3;
const T = 1_800_000_000_000;

test('external under the line is left to the collector', () => {
  const r = shouldForceCollection({ externalBytes: 0.9 * GIB, now: T, lastAt: 0 });
  expect(r.force).toBe(false);
  expect(r.reason).toContain('under');
});

test('external at the line forces a collection — this is the 18:17 climb, caught at 1 GB instead of 3.74', () => {
  expect(shouldForceCollection({ externalBytes: FORCE_GC_EXTERNAL_BYTES, now: T, lastAt: 0 }).force).toBe(true);
  expect(shouldForceCollection({ externalBytes: 4.25 * GIB, now: T, lastAt: 0 }).force).toBe(true);
});

test('at most one forced collection a minute — a sample loop at 1 s must not become a GC loop', () => {
  const just = shouldForceCollection({ externalBytes: 2 * GIB, now: T, lastAt: T - FORCE_GC_MIN_INTERVAL_MS + 1 });
  expect(just.force).toBe(false);
  expect(just.reason).toContain('ago');
  expect(shouldForceCollection({ externalBytes: 2 * GIB, now: T, lastAt: T - FORCE_GC_MIN_INTERVAL_MS }).force).toBe(true);
});

test('sweep-sized external allocations still trigger collection', () => {
  const r = shouldForceCollection({ externalBytes: 3 * GIB, now: T, lastAt: 0 });
  expect(r.force).toBe(true);
  expect(r.reason).toContain('external');
});

test('the line sits well under the handover line, or it could never pre-empt it', () => {
  // 3.0 GB handover line (selfHeal HANDOVER_FRACTION of the 6 GB cgroup). The
  // healthy peak is ~1.8 GB. 1 GiB is under both, above the ~0.3 GB idle floor.
  expect(FORCE_GC_EXTERNAL_BYTES).toBe(GIB);
  expect(FORCE_GC_EXTERNAL_BYTES).toBeLessThan(3 * 1e9);
});

// ── heap snapshot on a held climb ────────────────────────────────────────────

import { shouldSnapshotHeap, HEAP_SNAPSHOT_AT_BYTES, HEAP_SNAPSHOT_MIN_INTERVAL_MS,
         HEAP_SNAPSHOT_AT_HANDOVER_FRACTION, writeHeapSnapshot } from './memoryWatch';
import { handoverTrigger } from './selfHeal';
import { readdirSync, rmSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

test('a snapshot is taken at the line, at most once an hour', () => {
  const T = 1_800_000_000_000;
  expect(shouldSnapshotHeap({ externalBytes: HEAP_SNAPSHOT_AT_BYTES - 1, now: T, lastAt: 0 })).toBe(false);
  expect(shouldSnapshotHeap({ externalBytes: HEAP_SNAPSHOT_AT_BYTES, now: T, lastAt: 0 })).toBe(true);
  expect(shouldSnapshotHeap({ externalBytes: 5e9, now: T, lastAt: T - HEAP_SNAPSHOT_MIN_INTERVAL_MS + 1 })).toBe(false);
  expect(shouldSnapshotHeap({ externalBytes: 5e9, now: T, lastAt: T - HEAP_SNAPSHOT_MIN_INTERVAL_MS })).toBe(true);
  expect(shouldSnapshotHeap({ externalBytes: 5e9, now: T, lastAt: 0, enabled: false })).toBe(false);
});

// THE LEAK THE EXTERNAL GATE CANNOT SEE.
//
// Measured on prod 2026-09-23: the CP walks 0.28 -> 3.50 GB in ~23 minutes and
// hands itself over, ~62 times that day. external held at ~48% of RSS the whole
// way up, so at the 3.50 GB handover line external is ~1.68 GB — under the
// 2.5 GB gate, every cycle. The snapshot never fired and heapHolders.ts, which
// exists to name the holder, was never given an input.
const CGROUP_7G = 7 * 1024 ** 3;
const TRIG_7G = handoverTrigger(CGROUP_7G).triggerBytes;   // 0.50 x 7 GB = 3.5 GB
const EXTERNAL_AT = (rss: number) => rss * 0.48;           // the measured ratio

test('the prod climb fires the snapshot on RSS, which external alone never would', () => {
  const T = 1_800_000_000_000;
  const rss = TRIG_7G;                       // 3.50 GB — the handover line itself
  expect(EXTERNAL_AT(rss)).toBeLessThan(HEAP_SNAPSHOT_AT_BYTES);   // the gate that never opened
  expect(shouldSnapshotHeap({ externalBytes: EXTERNAL_AT(rss), now: T, lastAt: 0 })).toBe(false);
  expect(shouldSnapshotHeap({
    externalBytes: EXTERNAL_AT(rss), now: T, lastAt: 0,
    rssBytes: rss, handoverTriggerBytes: TRIG_7G,
  })).toBe(true);
});

test('the RSS arm opens at the fraction and not one byte before', () => {
  const T = 1_800_000_000_000;
  const at = TRIG_7G * HEAP_SNAPSHOT_AT_HANDOVER_FRACTION;   // 3.15 GB
  const call = (rssBytes: number) => shouldSnapshotHeap({
    externalBytes: EXTERNAL_AT(rssBytes), now: T, lastAt: 0,
    rssBytes, handoverTriggerBytes: TRIG_7G,
  });
  expect(call(at - 1)).toBe(false);
  expect(call(at)).toBe(true);
  // Healthy operation (p99 1.83 GB) must stay silent.
  expect(call(1.83 * 1024 ** 3)).toBe(false);
});

test('the hourly interval and the kill switch govern the RSS arm too', () => {
  const T = 1_800_000_000_000;
  const hot = { externalBytes: EXTERNAL_AT(TRIG_7G), rssBytes: TRIG_7G, handoverTriggerBytes: TRIG_7G };
  expect(shouldSnapshotHeap({ ...hot, now: T, lastAt: T - HEAP_SNAPSHOT_MIN_INTERVAL_MS + 1 })).toBe(false);
  expect(shouldSnapshotHeap({ ...hot, now: T, lastAt: T - HEAP_SNAPSHOT_MIN_INTERVAL_MS })).toBe(true);
  expect(shouldSnapshotHeap({ ...hot, now: T, lastAt: 0, enabled: false })).toBe(false);
});

test('an unarmed handover cannot trigger a snapshot', () => {
  const T = 1_800_000_000_000;
  // No cgroup limit: handoverTrigger returns Infinity and disarms. A snapshot
  // taken against an infinite line is a snapshot taken at random.
  const t0 = handoverTrigger(0);
  expect(t0.armed).toBe(false);
  expect(shouldSnapshotHeap({
    externalBytes: 1, now: T, lastAt: 0, rssBytes: 9e12, handoverTriggerBytes: t0.triggerBytes,
  })).toBe(false);
  // And a caller that predates the RSS arm keeps the old external-only behaviour.
  expect(shouldSnapshotHeap({ externalBytes: HEAP_SNAPSHOT_AT_BYTES - 1, now: T, lastAt: 0 })).toBe(false);
  expect(shouldSnapshotHeap({ externalBytes: HEAP_SNAPSHOT_AT_BYTES, now: T, lastAt: 0 })).toBe(true);
});

test('the snapshot lands on disk as parseable JSON and old ones are pruned', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'heap-'));
  try {
    // Only the new publication needs a real heap walk; retention reads historical names and mtimes.
    const historicalSnapshot = JSON.stringify({
      version: 3, nodes: [0, 0, 0, 0], nodeClassNames: ['Root'],
      edges: [], edgeTypes: [], edgeNames: [],
    });
    // Neither creation order nor filename order matches the retention order.
    const historical = [
      { name: 'heap-a-newest.json', ageSeconds: 60 },
      { name: 'heap-z-oldest.json', ageSeconds: 180 },
      { name: 'heap-m-middle.json', ageSeconds: 120 },
    ];
    const now = Date.now() / 1000;
    for (const { name, ageSeconds } of historical) {
      const path = join(dir, name);
      writeFileSync(path, historicalSnapshot);
      utimesSync(path, now - ageSeconds, now - ageSeconds);
    }
    const path = await writeHeapSnapshot(dir);
    expect(path).toBeTruthy();
    const files = readdirSync(dir).filter((f) => f.startsWith('heap-'));
    expect(files.length).toBe(3);
    expect(files.map((f) => join(dir, f)).sort()).toEqual([
      join(dir, 'heap-a-newest.json'), join(dir, 'heap-m-middle.json'), path!,
    ].sort());
    const snap = JSON.parse(await Bun.file(path!).text());
    expect(snap.version).toBe(3);
    expect(Array.isArray(snap.nodes)).toBe(true);
    expect(snap.nodes.length).toBeGreaterThan(0);
    expect(snap.nodes.length % 4).toBe(0);
    expect(Array.isArray(snap.nodeClassNames)).toBe(true);
    expect(snap.nodeClassNames.length).toBeGreaterThan(0);
    expect(Array.isArray(snap.edges)).toBe(true);
    expect(snap.edges.length % 4).toBe(0);
    expect(Array.isArray(snap.edgeTypes)).toBe(true);
    expect(Array.isArray(snap.edgeNames)).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
