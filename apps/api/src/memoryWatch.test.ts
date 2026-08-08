// The control plane must notice it is heading for an OOM before it gets there.
//
// It was OOM-killed EIGHT times between 2026-08-07 and 2026-08-08 — every one
// at ~15.8 GB of a 16 GB node — and said nothing on the way up. The climb takes
// minutes (work queueing behind a stalled database), so there was time to page
// a human on every single one of them.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { test, expect } from 'bun:test';
import { decideMemoryLevel, type MemoryLevel } from './memoryWatch';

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
