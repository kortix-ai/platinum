// The self-heal must fire on the real climb, and on NOTHING else.
//
// Two failure modes, and the second one has already happened here. Not firing
// leaves us where we were on 2026-08-14: SIGKILLed at the cap with in-flight
// requests dropped and the leader lease stranded for its 30 s TTL. Firing too
// eagerly is worse — 16c00a26 deleted the previous self-recycler precisely
// because it armed at 3.6 GB while normal operation was believed to reach
// 4.2 GB, making it a restart every ten minutes.
//
// So the numbers in this file are checked against MEASURED prod values, not
// against themselves. The corpus is 3731 [mem] samples from 2026-08-11..14
// (p50 0.26, p90 0.80, p99 1.83 GB) and the single terminal climb of 2026-08-14
// (0.80 -> 5.94 GB in 24 min). See the docblock in selfHeal.ts.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  decideHandover,
  handoverTrigger,
  recordAttempt,
  attemptsInWindow,
  BUDGET_WINDOW_MS,
  EMPTY_STATE,
  HANDOVER_FRACTION,
  HEALTHY_CEILING_BYTES,
  MAX_PER_DAY,
  MIN_INTERVAL_MS,
  MIN_UPTIME_MS,
  SUSTAIN_SAMPLES,
  type HandoverState,
  classifyHandoverExit,
  HANDOVER_CLIENT_TERMINATED_EXIT, OOM_IMMINENT_FRACTION, BUDGET_SUSTAINED_INTERVAL_MS } from './selfHeal';

const GB = 1024 ** 3;
const LIMIT = 6 * GB;
const HOUR = 3_600_000;
/** A moment well clear of a UTC midnight, so day-rollover is never accidental. */
const T0 = Date.parse('2026-08-14T12:00:00Z');

const ask = (over: Partial<Parameters<typeof decideHandover>[0]> = {}) =>
  decideHandover({
    usedBytes: 3.5 * GB,
    limitBytes: LIMIT,
    now: T0,
    uptimeMs: 5 * HOUR,
    consecutiveOver: SUSTAIN_SAMPLES,
    state: { ...EMPTY_STATE },
    inProgress: false,
    ...over,
  });

// ── The trigger, checked against the measured corpus ────────────────────────

test('the trigger sits at 3.0 GB — above every healthy sample, far below the cap', () => {
  const t = handoverTrigger(LIMIT);
  expect(t.armed).toBe(true);
  expect(t.triggerBytes).toBe(3 * GB);
  // 64% above the p99 of healthy operation (1.83 GB), and above the largest
  // repeated healthy value ever recorded (1.82 GB).
  expect(t.triggerBytes).toBeGreaterThan(1.83 * GB * 1.5);
  // Leaves 3.0 GB of headroom. At the fastest 5-minute stretch of the real
  // climb (266 MB/min) that is 11.5 min, against a handover budget of ~120 s.
  const headroomMb = (LIMIT - t.triggerBytes) / 1024 ** 2;
  expect(headroomMb / 266).toBeGreaterThan(10);
});

test('healthy operation NEVER trips it — the whole measured band stays silent', () => {
  // p50, p90, p99 and the largest repeated value from the 3731-sample corpus.
  for (const gb of [0.12, 0.26, 0.80, 0.88, 1.41, 1.83, 1.82]) {
    expect(ask({ usedBytes: gb * GB }).handover).toBe(false);
  }
});

test('the line is inclusive — rss exactly ON it hands over', () => {
  // Surfaced by mutation testing: flipping `usedBytes < trigger` to `<=` left
  // every other test passing, because nothing sampled the boundary itself. The
  // reason string says "at or above", so AT the line must act; a sample landing
  // exactly on 3.0 GB is not a reason to wait another 30 s at 214 MB/min.
  expect(ask({ usedBytes: 3 * GB }).handover).toBe(true);
  expect(ask({ usedBytes: 3 * GB - 1 }).handover).toBe(false);
  expect(ask({ usedBytes: 3 * GB - 1 }).reason).toBe('below the handover line');
});

test('the real climb trips it 12 minutes before the kill', () => {
  // Samples from 2026-08-14, wall-clock exact. It crosses 3.0 GB at 04:40:10
  // and the OOM kill was 04:52:24.
  expect(ask({ usedBytes: 2.88 * GB }).handover).toBe(false); // 04:40:10
  expect(ask({ usedBytes: 3.05 * GB }).handover).toBe(true);  // 04:40:40
});

test('a trigger that would land inside normal operation DISARMS instead of looping', () => {
  // THE 16c00a26 REGRESSION, made structural. If MemoryMax is ever lowered to
  // 4 GB, 50% of it is 2.0 GB — inside the measured working set. The old
  // recycler's failure was exactly this shape and it restart-looped; this
  // refuses to arm and says why.
  const t = handoverTrigger(4 * GB);
  expect(t.armed).toBe(false);
  expect(t.why).toContain('restart loop');
  expect(ask({ usedBytes: 3.9 * GB, limitBytes: 4 * GB }).handover).toBe(false);
});

test('no cgroup limit means no fraction to arm against', () => {
  // The 2026-08-08 condition. Guessing at an absolute wall would be inventing a
  // number; cp.memory.unbounded already reports the real problem at boot.
  for (const limit of [Infinity, 0, -1, NaN]) {
    expect(handoverTrigger(limit).armed).toBe(false);
    expect(ask({ usedBytes: 15.8 * GB, limitBytes: limit }).handover).toBe(false);
  }
});

// ── Anti-flap: each bound proved on its own ─────────────────────────────────

test('BOUND 1 — a single spike does not hand over; sustained pressure does', () => {
  expect(ask({ consecutiveOver: 1 }).handover).toBe(false);
  expect(ask({ consecutiveOver: 1 }).reason).toContain('1 of 2 required samples');
  expect(ask({ consecutiveOver: SUSTAIN_SAMPLES }).handover).toBe(true);
});

test('BOUND 2 — a second handover inside 15 minutes is refused', () => {
  const justHandedOver: HandoverState = { attempts: [T0 - 60_000] };
  const r = ask({ state: justHandedOver });
  expect(r.handover).toBe(false);
  expect(r.reason).toContain('minimum interval');
  // ...and allowed once the interval has genuinely elapsed. A fresh process
  // needs 10.8 min at the fastest observed climb to get back to 3.0 GB, so this
  // bound can never delay a legitimate handover.
  expect(ask({ state: justHandedOver, now: T0 - 60_000 + MIN_INTERVAL_MS }).handover).toBe(true);
});

// n attempts inside the rolling window, the most recent `endingHoursAgo` back.
//
// Spacing SCALES with n rather than being a fixed hour. At MAX_PER_DAY = 6 an
// hour apart fit comfortably; at 96 it would spread the attempts over four days
// and all but the newest would age out of the 24 h window before the assertion
// ran — the helper would quietly stop building the state its callers name.
const spentState = (n: number, endingHoursAgo = 1): HandoverState => {
  const newest = T0 - endingHoursAgo * HOUR;
  // 11 h, not 23: the rolling-window test asserts the whole set is STILL in
  // window half a day later, so the band has to fit inside 24 h counted from
  // there too. It must also age out completely at T0 + BUDGET_WINDOW_MS.
  const oldest = T0 - 11 * HOUR;
  const gap = n > 1 ? (newest - oldest) / (n - 1) : 0;
  return { attempts: Array.from({ length: n }, (_, i) => Math.round(oldest + i * gap)) };
};

test('BOUND 3 — the 24h budget stops the self-heal rather than masking a worse leak', () => {
  const r = ask({ state: spentState(MAX_PER_DAY) });
  expect(r.handover).toBe(false);
  expect(r.reason).toContain(`cap of ${MAX_PER_DAY}`);
  // The last one inside the budget is still allowed.
  expect(ask({ state: spentState(MAX_PER_DAY - 1) }).handover).toBe(true);
});

test('BOUND 3 — the budget is a ROLLING window, with no midnight to straddle', () => {
  // The bug this replaced: counting per UTC calendar day let six handovers land
  // just before midnight and six just after — twelve inside two and a half
  // hours, all "within budget". Attempts aged out of the window free capacity;
  // attempts inside it never do, wherever the calendar boundary falls.
  const spent = spentState(MAX_PER_DAY);
  expect(ask({ state: spent }).handover).toBe(false);
  // Crossing midnight changes nothing while the attempts are still in window.
  const justAfterMidnight = Date.parse('2026-08-15T00:05:00Z');
  expect(ask({ state: spent, now: justAfterMidnight }).handover).toBe(false);
  // Only genuine ageing-out re-arms it.
  expect(ask({ state: spent, now: T0 + BUDGET_WINDOW_MS }).handover).toBe(true);
});

test('recording an attempt prunes everything older than the window', () => {
  const old: HandoverState = { attempts: [T0 - 2 * BUDGET_WINDOW_MS, T0 - HOUR] };
  expect(recordAttempt(old, T0)).toEqual({ attempts: [T0 - HOUR, T0] });
  expect(attemptsInWindow(old, T0)).toEqual([T0 - HOUR]);
});

test('BOUND 4 — a handover already running is never launched twice', () => {
  // The drain alone can take 30 s and the whole swap up to ~120 s, which is four
  // sampling ticks. Without this latch every one of them would fire again.
  expect(ask({ inProgress: true }).handover).toBe(false);
  expect(ask({ inProgress: true }).reason).toContain('already running');
});

test('THE ABORT PATH RE-ARMS — a failed gate must not commit us to the OOM kill', () => {
  // The abort case is the one that matters. If the peer fails its health gate,
  // cp-swap.sh stops the PEER and leaves this instance serving — still
  // climbing. An in-progress latch held for the process lifetime would then
  // forbid every later attempt, so one transient gate failure (the peer's
  // /health runs `select 1`, so a DB blip suffices) would silently guarantee
  // the kill. memoryWatch therefore unlatches after the launch returns and
  // leans on the minimum interval, which is what actually bounds retries.
  const attempted: HandoverState = { attempts: [T0] };
  // Still refused during the swap window itself...
  expect(ask({ state: attempted, now: T0 + 120_000 }).handover).toBe(false);
  expect(ask({ state: attempted, now: T0 + 120_000 }).reason).toContain('minimum interval');
  // ...and allowed again afterwards, so a retry is possible at all.
  expect(ask({ state: attempted, now: T0 + MIN_INTERVAL_MS }).handover).toBe(true);
  // ...but still only MAX_PER_DAY times, so a permanently broken peer cannot
  // turn the abort path into an unbounded retry loop.
  expect(ask({ state: spentState(MAX_PER_DAY), now: T0 + MIN_INTERVAL_MS }).handover).toBe(false);
});

test('BOUND 5 — a process that boots ALREADY over the line does not immediately recycle', () => {
  // The boot-loop guard. This is what turned the old recycler into a restart
  // every ten minutes once its trigger sat below normal.
  expect(ask({ uptimeMs: 60_000 }).handover).toBe(false);
  expect(ask({ uptimeMs: 60_000 }).reason).toContain('boot-loop floor');
  expect(ask({ uptimeMs: MIN_UPTIME_MS + 1 }).handover).toBe(true);
});

test('BOUND 5b — the boot-loop floor yields once the cgroup kill is imminent (prod 2026-09-16 05:49)', () => {
  // The state prod was in between its two OOM kills: 182-302 s of uptime, rss
  // racing from 3 GB to the 6 GB cap at 1.5 GB/min. The floor said no five
  // times; the cgroup said yes. Below 80% of the limit the floor still holds.
  expect(ask({ uptimeMs: 242_000, usedBytes: 0.79 * LIMIT }).handover).toBe(false);
  expect(ask({ uptimeMs: 242_000, usedBytes: 0.79 * LIMIT }).reason).toContain('boot-loop floor');
  expect(ask({ uptimeMs: 242_000, usedBytes: OOM_IMMINENT_FRACTION * LIMIT }).handover).toBe(true);
  expect(ask({ uptimeMs: 242_000, usedBytes: 0.93 * LIMIT }).handover).toBe(true);
  // The other bounds still apply to a young, near-cap process: a spent budget
  // and a running handover both refuse regardless of how close the kill is.
  expect(ask({ uptimeMs: 242_000, usedBytes: 0.93 * LIMIT, state: spentState(MAX_PER_DAY) }).handover).toBe(false);
  expect(ask({ uptimeMs: 242_000, usedBytes: 0.93 * LIMIT, inProgress: true }).handover).toBe(false);
});

test('BOUND 5d — one sample over the line is enough when the cap is projected within the lead time (prod 2026-09-16 11:55)', () => {
  // 3.2 GB used, cap 6 GB. At 1.8 GB/min the cap is ~93 s away: hand over now.
  // At 0.5 GB/min it is ~5.6 min away: wait for the confirming sample as before.
  const fast = 1.8 * GB, slow = 0.5 * GB;
  expect(ask({ usedBytes: 3.2 * GB, consecutiveOver: 1, growthBytesPerMin: fast }).handover).toBe(true);
  expect(ask({ usedBytes: 3.2 * GB, consecutiveOver: 1, growthBytesPerMin: slow }).handover).toBe(false);
  expect(ask({ usedBytes: 3.2 * GB, consecutiveOver: 1, growthBytesPerMin: slow }).reason).toContain('required samples');
  expect(ask({ usedBytes: 3.2 * GB, consecutiveOver: 1, growthBytesPerMin: null }).handover).toBe(false);
  // Below the line the projection changes nothing.
  expect(ask({ usedBytes: 2.0 * GB, consecutiveOver: 0, growthBytesPerMin: fast }).handover).toBe(false);
  // The other bounds still hold for a fast climber.
  expect(ask({ usedBytes: 3.2 * GB, consecutiveOver: 1, growthBytesPerMin: fast, inProgress: true }).handover).toBe(false);
  expect(ask({ usedBytes: 3.2 * GB, consecutiveOver: 1, growthBytesPerMin: fast, state: spentState(MAX_PER_DAY) }).handover).toBe(false);
});

test('BOUND 5e — the floor and the interval also yield to a short projection, not only to 80% (prod 2026-09-16 11:58)', () => {
  // 4.65 GB of 6 GB (77%), 182 s old, climbing 1.78 GB/min: the cap is ~45 s
  // away. The floor must yield. Same for the interval. A slow climber at the
  // same level still honours both.
  const fast = 1.78 * GB, slow = 0.2 * GB;
  expect(ask({ uptimeMs: 182_000, usedBytes: 4.65 * GB, growthBytesPerMin: fast }).handover).toBe(true);
  expect(ask({ uptimeMs: 182_000, usedBytes: 4.65 * GB, growthBytesPerMin: slow }).handover).toBe(false);
  expect(ask({ uptimeMs: 182_000, usedBytes: 4.65 * GB, growthBytesPerMin: slow }).reason).toContain('boot-loop floor');
  const recent: HandoverState = { attempts: [T0 - 32_000] };
  expect(ask({ state: recent, usedBytes: 4.65 * GB, growthBytesPerMin: fast }).handover).toBe(true);
  expect(ask({ state: recent, usedBytes: 4.65 * GB, growthBytesPerMin: slow }).handover).toBe(false);
  expect(ask({ state: recent, usedBytes: 4.65 * GB, growthBytesPerMin: slow }).reason).toContain('minimum interval');
});

test('BOUND 5c — the minimum interval yields once the cgroup kill is imminent (prod 2026-09-16 08:00)', () => {
  // A swap 182 s ago, rss at 5.5 of 6 GB and climbing 1.7 GB/min. Below 80% the
  // interval still paces; at or above it the swap goes ahead. A spent budget
  // still refuses — the hard bound is the budget, not the interval.
  const recent: HandoverState = { attempts: [T0 - 182_000] };
  expect(ask({ state: recent, usedBytes: 0.79 * LIMIT }).handover).toBe(false);
  expect(ask({ state: recent, usedBytes: 0.79 * LIMIT }).reason).toContain('minimum interval');
  expect(ask({ state: recent, usedBytes: 0.92 * LIMIT }).handover).toBe(true);
  expect(ask({ state: { attempts: [...spentState(MAX_PER_DAY - 1).attempts, T0 - 182_000] }, usedBytes: 0.92 * LIMIT }).handover).toBe(false);
});

/**
 * Drive the decision at the real 30 s sample cadence with memory pinned above
 * the line, and count how often it fires. This is the anti-flap property that
 * actually matters: not "each guard works in isolation" but "with the worst
 * possible input, for as long as you like, the total is bounded".
 */
function simulate(hours: number): number {
  let state: HandoverState = { ...EMPTY_STATE };
  let fired = 0;
  for (let i = 0; i < (hours * HOUR) / 30_000; i++) {
    const now = T0 + i * 30_000;
    const d = decideHandover({
      usedBytes: 5.9 * GB,          // pinned just under the cap, never recovering
      limitBytes: LIMIT,
      now,
      uptimeMs: HOUR,               // never restarts, so the uptime floor never re-arms
      consecutiveOver: i + 1,
      state,
      inProgress: false,
    });
    if (d.handover) { fired++; state = recordAttempt(state, now); }
  }
  return fired;
}

test('THE BOUNDS COMPOSE — worst case is bounded, not merely rate-limited', () => {
  expect(simulate(24)).toBe(MAX_PER_DAY);
});

test('THE BOUNDS HOLD ACROSS MIDNIGHT — this is what the calendar budget got wrong', () => {
  // T0 is midday, so a 24 h run straddles a UTC midnight. The first cut of this
  // code counted per calendar day and scored TWELVE here: six before the
  // boundary and six after, each "within budget". The test above was written
  // first and caught it. A rolling window has no boundary to exploit.
  expect(simulate(24)).toBe(MAX_PER_DAY);
  // Over two days the budget refills exactly once, by ageing rather than by the
  // calendar: 12, not 18 and not 24.
  expect(simulate(48)).toBe(2 * MAX_PER_DAY);
});

test('exhausting the budget degrades to the OLD behaviour — never to something worse', () => {
  // Nothing in the refusal path touches the process. When the self-heal gives
  // up, the cgroup OOM kill is what happens, which is exactly 2026-08-14.
  const r = ask({ usedBytes: 5.99 * GB, state: spentState(MAX_PER_DAY) });
  expect(r.handover).toBe(false);
  expect(r.reason).toContain('backstop');
});

// ── Ordering: the reason must name the BINDING constraint ───────────────────

test('the refusal names the constraint that actually bound, not the first one checked', () => {
  // These reasons are read during an incident. "below the handover line" when
  // the truth is "budget exhausted" would send an operator to the wrong file.
  expect(ask({ usedBytes: 1 * GB }).reason).toBe('below the handover line');
  expect(ask({ usedBytes: 1 * GB, inProgress: true }).reason).toContain('already running');
  expect(ask({ state: spentState(MAX_PER_DAY), uptimeMs: 60_000 }).reason).toContain('boot-loop floor');
});

test('an exhausted budget outranks the minimum interval — the prod 2026-09-07 page', () => {
  // The state prod was actually in. Handovers had collapsed to a ~30 minute
  // cadence, so the budget was spent AND the last attempt was seconds old: both
  // refusals were true at once and only one of them was worth waking someone
  // for. memoryWatch gates cp.memory.selfheal_exhausted on the budget but takes
  // its headline from THIS string, so naming the interval here published
  // "last handover was 30s ago, under the 900s minimum interval" on a page whose
  // whole subject is that the mitigation has stopped for hours.
  const spentAndRecent: HandoverState = {
    attempts: [...spentState(MAX_PER_DAY - 1).attempts, T0 - 30_000],
  };
  const r = ask({ state: spentAndRecent });
  expect(r.handover).toBe(false);
  expect(r.reason).toContain(`cap of ${MAX_PER_DAY}`);
  expect(r.reason).toContain('escalated');
  // The interval is still true; it is simply not the constraint worth naming.
  expect(r.reason).not.toContain('minimum interval');
  // And with a slot free, the recent attempt is once again the binding reason —
  // the interval bound itself is untouched by the reordering.
  const oneSlotFree: HandoverState = {
    attempts: [...spentState(MAX_PER_DAY - 2).attempts, T0 - 30_000],
  };
  expect(ask({ state: oneSlotFree }).reason).toContain('minimum interval');
});

// ── The source-level guarantees ─────────────────────────────────────────────

const SRC = readFileSync(join(import.meta.dir, 'selfHeal.ts'), 'utf8');
const HANDOVER_SH = readFileSync(join(import.meta.dir, '../../../infra/cp-handover.sh'), 'utf8');
const SWAP_SH = readFileSync(join(import.meta.dir, '../../../infra/cp-swap.sh'), 'utf8');

/**
 * Executable lines only — block comments, line comments and the template
 * literals that carry alert prose all stripped.
 *
 * Needed because this file DISCUSSES SIGKILL and systemctl stop at length: its
 * whole subject is what a SIGKILL costs and who is allowed to issue a stop. A
 * naive substring scan would fail on the documentation and pass on a file that
 * said nothing while doing the wrong thing — a guard measuring something
 * adjacent to what it names.
 */
const codeOf = (src: string) =>
  src
    .replace(/\/\*[\s\S]*?\*\//g, '')            // block comments
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))   // line comments
    .filter((l) => !/^\s*`/.test(l))             // continuation lines of alert prose
    .join('\n');

test('FAIL SAFE — this process never signals or stops ITSELF', () => {
  // The single most important property, and the clearest difference from the
  // deleted recycler: that one SIGTERMed itself, leaving nothing serving until
  // systemd restarted it. Here only cp-swap.sh stops this instance, and only
  // after the peer has PASSED its health gate. There is no code path in which
  // this file takes the last instance down.
  const code = codeOf(SRC);
  expect(code).not.toMatch(/process\.kill/);
  expect(code).not.toMatch(/SIGTERM|SIGKILL/);
  expect(code).not.toMatch(/process\.exit/);
  expect(code).not.toMatch(/systemctl/);
  // ...and the stripping itself must be working, or this test proves nothing.
  expect(code).toContain('export function decideHandover');
  expect(SRC).toMatch(/SIGKILL/);               // present in the prose
});

test('FAIL SAFE — the handover runs OUTSIDE this process\'s cgroup', () => {
  // A forked child is in this unit's cgroup, and the swap ends by stopping this
  // unit with OOMPolicy=kill — so the child would be killed by the very stop it
  // is orchestrating, mid-bookkeeping. A transient unit is a sibling.
  expect(SRC).toContain('systemd-run');
  expect(SRC).toContain('--unit=platinum-cp-handover');
  expect(SRC).toContain('--collect');
});

test('FAIL SAFE — the peer is health-gated BEFORE the incumbent is touched', () => {
  // The abort path. cp-swap.sh starts the incoming colour, polls its PRIVATE
  // port, and on failure stops the INCOMING colour and exits non-zero — the
  // incumbent is never signalled. This is what guarantees a failed handover
  // leaves one instance serving rather than zero.
  const gateIdx = SWAP_SH.indexOf('✗ GATE FAIL');
  const drainIdx = SWAP_SH.indexOf('Drain the previous colored instance');
  expect(gateIdx).toBeGreaterThan(0);
  expect(drainIdx).toBeGreaterThan(gateIdx);      // the drain is AFTER the gate
  // On gate failure the colour that gets stopped is the INCOMING one ($next),
  // and the script exits before ever reaching the stop of $cur.
  const onFailure = SWAP_SH.slice(gateIdx, drainIdx);
  expect(onFailure).toContain('systemctl stop "${UNIT}@${next}"');
  expect(onFailure).not.toContain('systemctl stop "${UNIT}@${cur}"');
  expect(onFailure).toContain('exit 1');
  expect(HANDOVER_SH).toContain('keeps serving');
});

test('two swaps cannot interleave — a deploy and a self-heal are serialized', () => {
  // Both would otherwise read /etc/platinum/cp-active before either wrote it,
  // pick the same "inactive" colour, and one would stop what the other started.
  expect(SWAP_SH).toContain('flock');
  expect(SWAP_SH).toContain('/run/platinum-cp-swap.lock');
});

test('the handover wrapper delegates to the deploy path instead of reimplementing it', () => {
  // A second implementation of the swap would drift from the one every deploy
  // exercises, and the self-heal path is the one that runs unattended at 04:00.
  expect(HANDOVER_SH).toContain('/opt/platinum/infra/cp-swap.sh');
});

test('the derivation is recorded with its evidence, not asserted', () => {
  // Every previous calibration of this threshold was a plausible-looking number
  // from a snapshot (283 MB, then 4.2 GB), and each cost an incident. The
  // corpus that produced this one has to stay attached to it.
  expect(SRC).toContain('p99 1.83 GB');
  expect(SRC).toContain('3731');
  expect(SRC).toContain('214 MB/min');
  expect(SRC).toContain('16c00a26');
});

test('the constants are the ones the derivation argues for', () => {
  // Guards against a later edit that changes a number without revisiting the
  // measurement above it.
  expect(HANDOVER_FRACTION).toBe(0.50);
  expect(HEALTHY_CEILING_BYTES).toBe(2 * GB);
  expect(SUSTAIN_SAMPLES).toBe(2);
  expect(MIN_INTERVAL_MS).toBe(15 * 60_000);
  expect(BUDGET_SUSTAINED_INTERVAL_MS).toBe(5 * 60_000);
  expect(MAX_PER_DAY).toBe(288);
});

test('the budget is the ceiling the minimum interval already imposes, not a policy limit', () => {
  // 2026-09-07. At 6 the cap was a POLICY limit derived from a leak that reached
  // the line once per 10 h. The leak now reaches it every ~30 min, so the budget
  // was spent by 09:29 and prod spent the rest of the day being OOM-killed
  // hourly — severed in-flight requests, WebSockets reset instead of closed
  // 1012, and the leader lease left to expire on its 30 s TTL fleet-wide, all in
  // exchange for a diagnostic the handover alerts already carried.
  //
  // So the cap is pinned to the rate the mechanism can physically reach. That
  // used to be one handover per MIN_INTERVAL_MS (96/day). Since 2026-09-16 the
  // interval yields when the cgroup kill is imminent, so the physical rate is
  // set by the swap itself (~40 s) and the cap sits at one per
  // BUDGET_SUSTAINED_INTERVAL_MS — above the old bound, never below it. Past
  // that the refusal means the budget arithmetic itself is wrong.
  expect(MAX_PER_DAY).toBe(Math.floor(24 * 3_600_000 / BUDGET_SUSTAINED_INTERVAL_MS));
  expect(MAX_PER_DAY).toBeGreaterThan(Math.floor(24 * 3_600_000 / MIN_INTERVAL_MS));

  // The bounds that actually prevent a flap are untouched, and none of them was
  // ever this number. Proved rather than asserted: at the new cap, a CP that is
  // permanently over the line still cannot hand over more often than the
  // interval allows.
  const t0 = Date.UTC(2026, 8, 7, 12, 0, 0);
  let state: HandoverState = { attempts: [] };
  let handovers = 0;
  for (let minute = 0; minute <= 24 * 60; minute++) {
    const now = t0 + minute * 60_000;
    const d = decideHandover({
      usedBytes: 5 * GB, limitBytes: 6 * GB, now,
      uptimeMs: 60 * 60_000, consecutiveOver: SUSTAIN_SAMPLES, state, inProgress: false,
    });
    if (d.handover) { handovers++; state = recordAttempt(state, now); }
  }
  // 24 h at one per 15 min, inclusive of the first — never a tighter loop.
  expect(handovers).toBe(MAX_PER_DAY + 1);
  // Pinned at 98% of the cap, every sample is "imminent" (OOM_IMMINENT_FRACTION),
  // so the interval yields on purpose and the budget is what bounds the run —
  // MAX_PER_DAY, plus the one attempt that spends it.
  expect(handovers).toBeLessThanOrEqual(MAX_PER_DAY + 1);
});

// ── the sweep/handover deadlock, prod 2026-09-07 ────────────────────────────

test('a running CAS sweep yields the handover AND SPENDS NO BUDGET', () => {
  // What actually happened. A CAS sweep took the cas-sweep lease at 04:07. The
  // CP crossed 3.0 GB — expected during a sweep, whose live set alone is
  // 1.60 GiB — launched a handover, and cp-swap.sh REFUSED it ("this swap would
  // kill it") because cp-handover.sh does not pass PT_ALLOW_SWEEP_INTERRUPT.
  // launchHandover only saw systemd-run's exit code, so the refusal looked like
  // success; the attempt was counted; and six repeats spent the whole 24h
  // budget on handovers that never swapped a colour. leader_lease proves it:
  // one process held 'global' from 04:07 to 13:33 without restarting once.
  const r = ask({ sweepRunning: true });
  expect(r.handover).toBe(false);
  expect(r.reason).toContain('CAS sweep');
  expect(r.reason).toContain('Not counted against the budget');

  // The budget is the point. Sixty samples over the line during a sweep must
  // leave every slot intact, because none of them could have swapped anything.
  let state: HandoverState = { attempts: [] };
  for (let i = 0; i < 60; i++) {
    const d = decideHandover({
      usedBytes: 3.5 * GB, limitBytes: LIMIT, now: T0 + i * 30_000,
      uptimeMs: 5 * HOUR, consecutiveOver: SUSTAIN_SAMPLES, state,
      inProgress: false, sweepRunning: true,
    });
    if (d.handover) { state = recordAttempt(state, T0 + i * 30_000); }
  }
  expect(state.attempts.length).toBe(0);

  // ...and the moment the sweep ends, a real climb hands over as before. The
  // yield must not become a way to disable the self-heal.
  expect(ask({ sweepRunning: false }).handover).toBe(true);
  expect(ask({}).handover).toBe(true);
});

test('launchHandover waits for the SWAP, not just for systemd-run to fork', () => {
  // systemd-run without --wait returns 0 as soon as the transient unit starts,
  // so cp-swap.sh exiting 1 was indistinguishable from a completed handover.
  // Every refusal — a live sweep, a peer that failed its health gate — reported
  // success while consuming a budget slot.
  const src = readFileSync(join(import.meta.dir, 'selfHeal.ts'), 'utf8');
  const i = src.indexOf('export async function launchHandover');
  expect(i).toBeGreaterThan(0);
  const body = src.slice(i, i + 2500);
  expect(body).toContain("'--wait'");
  expect(body).toContain("'--unit=platinum-cp-handover'");
});

// ── the swap that worked was paged as a launch failure, prod 2026-09-15 ──────

test('the swap stopping THIS unit is success, not "systemd-run failed"', () => {
  // 16:19:09 green launched the handover; 16:19:11 blue passed its gate and
  // cp-swap.sh ran `systemctl stop platinum-control-plane@green`. That stop
  // SIGTERMs every process in green's cgroup — including the `systemd-run
  // --wait` client — so the client died 143 while green itself was still
  // draining, the await resolved, and green paged cp.memory.handover_failed
  // ("no peer was started, so there is no outage") four seconds before
  // cp-handover.sh logged SWAP OK. The peer HAD started. Nothing had failed.
  expect(classifyHandoverExit(143)).toBe('took-us-down');
  expect(HANDOVER_CLIENT_TERMINATED_EXIT).toBe(128 + 15);
});

test('a refused or failed swap is still a failure — the abort path must keep paging', () => {
  // cp-swap.sh exits 1 when a CAS sweep holds the lease or the peer fails its
  // health gate; systemd-run --wait hands that code back. That is the case
  // memoryWatch has to report, and the 2026-09-07 page existed because it was
  // once read as success.
  expect(classifyHandoverExit(1)).toBe('failed');
  expect(classifyHandoverExit(2)).toBe('failed');
  // 137 (128 + 9) is the OOM killer, never the swap; an unknown exit is not success.
  expect(classifyHandoverExit(137)).toBe('failed');
  expect(classifyHandoverExit(null)).toBe('failed');
});

test('exit 0 from the wrapper is success', () => {
  expect(classifyHandoverExit(0)).toBe('completed');
});
