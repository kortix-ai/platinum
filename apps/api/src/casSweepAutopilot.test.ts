// THE DECISIONS THAT KEEP THE SWEEP RUNNING UNATTENDED.
//
// Prod 2026-11-05: ~35 chunks/s, one run a day, against ~170 chunks/s of new
// garbage, and 308 M orphans (~86 TB) piled up before anyone noticed. Each rule
// here is a table so that a change to one says which row it moved.
import { describe, expect, test } from 'bun:test';
import {
  COPY_THROTTLE_MIN_SAMPLES, COPY_THROTTLE_SLOW_MULTIPLE, COPY_THROTTLE_START, SWEEP_CATCHUP_KNOB, SWEEP_DAILY_HOUR_UTC,
  SWEEP_RATE_MARGIN, catchupBackoffMs, encodeSweepRunState, endSweepRun, garbageArrivalPerSec, keyspaceSpan, medianCopyMs, newCopyThrottle,
  nextCopyThrottle, nextSweepReport, parseSweepRunState, s3ThrottleSignal, shardPosition, startSweepRun,
  sweepBehindAlertDue, sweepBehindMessage, sweepBehindReasons, sweepFiringDecision, sweepRunDied,
  type CopyThrottle, type SweepPassProgress, type SweepReport, type SweepRun, type SweepRunState,
} from './casSweepAutopilot';
import { K } from './config';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const WINDOW = 48 * HOUR;
const at = (iso: string) => Date.parse(iso);
const clean: SweepRunState = { memStreak: 0, failStreak: 0, startedAtMs: null, endedAtMs: null };

describe('whether a firing runs', () => {
  const noon = at('2026-11-05T12:07:00Z');
  const cases: Array<[string, Parameters<typeof sweepFiringDecision>[0], boolean]> = [
    // Off: exactly one run a day, whatever the cursor says.
    ['knob off, 04:07: the daily run', { nowMs: at('2026-11-05T04:07:00Z'), catchup: false, passIncomplete: false, state: clean }, true],
    ['knob off, 04:14: still the daily run', { nowMs: at('2026-11-05T04:14:59Z'), catchup: false, passIncomplete: true, state: clean }, true],
    ['knob off, 03:59: not yet', { nowMs: at('2026-11-05T03:59:59Z'), catchup: false, passIncomplete: true, state: clean }, false],
    ['knob off, 05:00: gone', { nowMs: at('2026-11-05T05:00:00Z'), catchup: false, passIncomplete: true, state: clean }, false],
    ['knob off, noon, pass incomplete', { nowMs: noon, catchup: false, passIncomplete: true, state: clean }, false],
    // On: an incomplete pass runs on, a complete one waits for 04:00.
    ['knob on, noon, pass incomplete', { nowMs: noon, catchup: true, passIncomplete: true, state: clean }, true],
    ['knob on, noon, pass complete', { nowMs: noon, catchup: true, passIncomplete: false, state: clean }, false],
    ['knob on, 04:07, pass complete: the daily run', { nowMs: at('2026-11-05T04:07:00Z'), catchup: true, passIncomplete: false, state: clean }, true],
    // Backoff: 2 h after one failure, measured from the end of the failed run.
    ['one failure 1 h ago', { nowMs: noon, catchup: true, passIncomplete: true, state: { ...clean, failStreak: 1, endedAtMs: noon - HOUR } }, false],
    ['one failure 2 h ago', { nowMs: noon, catchup: true, passIncomplete: true, state: { ...clean, failStreak: 1, endedAtMs: noon - 2 * HOUR } }, true],
    ['three failures 7 h ago', { nowMs: noon, catchup: true, passIncomplete: true, state: { ...clean, failStreak: 3, endedAtMs: noon - 7 * HOUR } }, false],
    ['three failures 8 h ago', { nowMs: noon, catchup: true, passIncomplete: true, state: { ...clean, failStreak: 3, endedAtMs: noon - 8 * HOUR } }, true],
    // A run killed by the kernel never wrote its end: that is a failure too.
    ['killed 1 h ago', { nowMs: noon, catchup: true, passIncomplete: true, state: { ...clean, startedAtMs: noon - HOUR, endedAtMs: noon - 5 * HOUR } }, false],
    ['killed 3 h ago', { nowMs: noon, catchup: true, passIncomplete: true, state: { ...clean, startedAtMs: noon - 3 * HOUR, endedAtMs: noon - 5 * HOUR } }, true],
    ['killed on its very first run', { nowMs: noon, catchup: true, passIncomplete: true, state: { ...clean, startedAtMs: noon - HOUR } }, false],
    // The daily run ignores all of it, exactly as it did before catch-up.
    ['04:07 during a backoff', { nowMs: at('2026-11-05T04:07:00Z'), catchup: true, passIncomplete: true, state: { ...clean, failStreak: 5, endedAtMs: at('2026-11-05T03:50:00Z') } }, true],
    ['04:07, knob off, last run killed', { nowMs: at('2026-11-05T04:07:00Z'), catchup: false, passIncomplete: false, state: { ...clean, startedAtMs: at('2026-11-05T03:50:00Z') } }, true],
  ];
  for (const [name, input, run] of cases) {
    test(`${name} -> ${run ? 'run' : 'skip'}`, () => expect(sweepFiringDecision(input).run).toBe(run));
  }

  test('off, exactly one hour of the 24 runs, whatever the cursor and the state say', () => {
    const hours = Array.from({ length: 24 }, (_, h) => h)
      .filter((h) => sweepFiringDecision({
        nowMs: Date.UTC(2026, 10, 5, h, 7), catchup: false, passIncomplete: true,
        state: { ...clean, failStreak: 9, startedAtMs: Date.UTC(2026, 10, 1) },
      }).run);
    expect(hours).toEqual([4]);
  });

  test('a backoff names when the next try is', () => {
    const { why } = sweepFiringDecision({ nowMs: noon, catchup: true, passIncomplete: true, state: { ...clean, failStreak: 1, endedAtMs: noon - HOUR } });
    expect(why).toContain('next try after 2026-11-05T13:07:00.000Z');
  });

  test('the backoff doubles and stops at a day, so it can never outlast the daily run', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 40].map((n) => catchupBackoffMs(n) / HOUR)).toEqual([0, 2, 4, 8, 16, 24, 24, 24]);
  });

  test('the tick and the registry read the same knob, and the daily hour is the one the timer has always had', () => {
    expect(SWEEP_CATCHUP_KNOB).toBe(K.CAS_SWEEP_CATCHUP);
    expect(SWEEP_DAILY_HOUR_UTC).toBe(4);
  });
});

describe('the run state', () => {
  test('a state file from before this change reads, and its `at` is the last run\'s end', () => {
    const s = parseSweepRunState('{"memStreak":1,"at":"2026-11-05T16:09:25.048Z"}');
    expect(s).toEqual({ memStreak: 1, failStreak: 0, startedAtMs: null, endedAtMs: at('2026-11-05T16:09:25.048Z') });
    expect(sweepRunDied(s)).toBe(false);
  });

  test('unreadable input is a fresh state', () => {
    for (const t of [null, '', 'not json', '[]', '{"memStreak":"x","failStreak":-3,"startedAt":7}']) {
      expect(parseSweepRunState(t)).toEqual(clean);
    }
  });

  test('round-trips, and keeps the two fields a rolled-back binary reads', () => {
    const s: SweepRunState = { memStreak: 2, failStreak: 3, startedAtMs: 1_000_000, endedAtMs: 2_000_000 };
    const text = encodeSweepRunState(s, 3_000_000);
    expect(parseSweepRunState(text)).toEqual(s);
    expect(JSON.parse(text)).toMatchObject({ memStreak: 2, at: new Date(3_000_000).toISOString() });
  });

  // The state written as a first run starts has no end, and its `at` holds the
  // start. Reading that `at` as the end hid the death of exactly that run.
  test('a first run killed before it ended reads as dead, through the file it really wrote', () => {
    const written = encodeSweepRunState(startSweepRun(clean, 1000), 1000);
    expect(sweepRunDied(parseSweepRunState(written))).toBe(true);
  });

  for (const t of ['7', '"x"', 'null', 'true']) {
    test(`a state file holding ${t} is a fresh state`, () => expect(parseSweepRunState(t)).toEqual(clean));
  }

  test('a run that started and never ended died; one that ended did not', () => {
    const started = startSweepRun(clean, 1000);
    expect(sweepRunDied(started)).toBe(true);
    expect(sweepRunDied(endSweepRun(started, { outcome: 'clean', memStreak: 0, nowMs: 2000 }))).toBe(false);
  });

  test('a dead predecessor is counted once, when the next run starts', () => {
    expect(startSweepRun({ ...clean, startedAtMs: 1000 }, 2000).failStreak).toBe(1);
    expect(startSweepRun({ ...clean, startedAtMs: 1000, endedAtMs: 1500 }, 2000).failStreak).toBe(0);
  });

  test('the streak follows the outcome', () => {
    const s = { ...clean, failStreak: 2, startedAtMs: 1000 };
    expect(endSweepRun(s, { outcome: 'clean', memStreak: 0, nowMs: 2000 }).failStreak).toBe(0);
    expect(endSweepRun(s, { outcome: 'failed', memStreak: 0, nowMs: 2000 }).failStreak).toBe(3);
    expect(endSweepRun(s, { outcome: 'benign', memStreak: 0, nowMs: 2000 }).failStreak).toBe(2);
  });

  test('memStreak passes through: "two in a row" still means what memAbortPolicy says', () => {
    expect(endSweepRun({ ...clean, memStreak: 1 }, { outcome: 'failed', memStreak: 2, nowMs: 1 }).memStreak).toBe(2);
    expect(endSweepRun({ ...clean, memStreak: 3 }, { outcome: 'clean', memStreak: 0, nowMs: 1 }).memStreak).toBe(0);
  });
});

const pass = (p: Partial<SweepPassProgress> = {}): SweepPassProgress => ({
  resumed: true, shardsDone: 100, complete: false, keyspaceSwept: 0.01, moveMs: 10 * HOUR, ...p,
});
const run = (r: Partial<SweepRun> = {}): SweepRun => ({
  startedAtMs: at('2026-11-05T04:00:00Z'), finishedAtMs: at('2026-11-05T16:00:00Z'), ran: true,
  stopReason: 'maximum safe sweep duration exceeded: 720m >= 720m', scanned: 1000, orphans: 600, skippedFresh: 0,
  freed: 500, bytesOrphan: 6000, bytesFreed: 5000, trashPurged: 3, trashPurgedBytes: 30, liveChunks: 189_204_666,
  pass: pass(), ...r,
});
const report = (r: Partial<SweepRun> = {}, prev: SweepReport | null = null) => nextSweepReport(prev, run(r), WINDOW);

describe('the report', () => {
  test('carries the run', () => {
    const r = report({ pass: pass({ resumed: false, shardsDone: 7 }) });
    expect(r).toMatchObject({
      v: 1, startedAt: '2026-11-05T04:00:00.000Z', finishedAt: '2026-11-05T16:00:00.000Z', durationMs: 12 * HOUR, ran: true,
      shardsDone: 7, passComplete: false, passStartedAt: '2026-11-05T04:00:00.000Z', passCompletedAt: null,
      scanned: 1000, orphans: 600, freed: 500, bytesOrphan: 6000, bytesFreed: 5000, trashPurged: 3, trashPurgedBytes: 30,
      liveChunks: 189_204_666, garbageFraction: 0.6, behindAlertAt: null,
    });
    expect(r.stopReason).toContain('720m');
  });

  test('a pass spanning several runs keeps the start of the first', () => {
    const first = report({ pass: pass({ resumed: false, shardsDone: 40 }) });
    const later = run({ startedAtMs: at('2026-11-06T04:00:00Z'), finishedAtMs: at('2026-11-06T16:00:00Z'), pass: pass({ shardsDone: 80 }) });
    const second = nextSweepReport(first, later, WINDOW);
    expect(second.passStartedAt).toBe('2026-11-05T04:00:00.000Z');
    expect(second.shardsDone).toBe(80);
    expect(second.passCompletedAt).toBeNull();
  });

  test('a run that never reached the chunk pass keeps what the last report knew', () => {
    const first = report({ pass: pass({ resumed: false, shardsDone: 40 }) });
    const aborted = nextSweepReport(first, run({ ran: false, stopReason: 'bucket LIST failed', scanned: 0, orphans: 0, freed: 0, pass: null }), WINDOW);
    expect(aborted).toMatchObject({ shardsDone: 40, passStartedAt: first.passStartedAt, passComplete: false, stopReason: 'bucket LIST failed' });
    expect(aborted.chunksPerSec).toBeNull();
    expect(aborted.arrivalChunksPerSec).toBeNull();
    expect(aborted.garbageFraction).toBeNull();
  });

  test('completing a pass stamps it, and the next pass starts its own clock', () => {
    const done = report({ stopReason: null, pass: pass({ complete: true, shardsDone: 256 }) });
    expect(done).toMatchObject({ passComplete: true, passCompletedAt: '2026-11-05T16:00:00.000Z', stopReason: null });
    const next = nextSweepReport(done, run({
      startedAtMs: at('2026-11-06T04:00:00Z'), finishedAtMs: at('2026-11-06T16:00:00Z'), pass: pass({ resumed: false, shardsDone: 5 }),
    }), WINDOW);
    expect(next).toMatchObject({ passStartedAt: '2026-11-06T04:00:00.000Z', passCompletedAt: done.passCompletedAt, passComplete: false });
  });

  test('the first report on a pass already part way starts the clock at this run: late, never false', () => {
    expect(report().passStartedAt).toBe('2026-11-05T04:00:00.000Z');
  });

  test('the run\'s rate and the cycle\'s are different numbers: chunks arrive around the clock', () => {
    const first = report({ freed: 8_640_000, pass: pass({ moveMs: 12 * HOUR }) });
    expect(first.chunksPerSec).toBe(200);
    expect(first.effectiveChunksPerSec).toBe(200); // no previous run: the run itself
    const next = nextSweepReport(first, run({
      startedAtMs: at('2026-11-06T04:00:00Z'), finishedAtMs: at('2026-11-06T16:00:00Z'), freed: 8_640_000, pass: pass({ moveMs: 12 * HOUR }),
    }), WINDOW);
    expect(next.chunksPerSec).toBe(200);
    expect(next.effectiveChunksPerSec).toBe(100); // 12 h of work in a 24 h cycle
  });
});

describe('the rate new garbage arrives', () => {
  test('prod 2026-11-05: the sweep\'s own counts land next to the ~170/s the bucket measured', () => {
    // 3,512,000 listed of a ~530 M store, 228,697 of them fresh and unreferenced,
    // over 48 h plus half of a ~655 min chunk pass.
    const rate = garbageArrivalPerSec(228_697, 3_512_000 / 530_000_000, WINDOW + 5.46 * HOUR)!;
    expect(Math.round(rate)).toBe(179);
  });

  // The cutoff is fixed when the listing starts, so 48 h alone reads 200/s here.
  test('the report widens the window by half the chunk pass', () => {
    const r = report({ skippedFresh: 3456, pass: pass({ keyspaceSwept: 0.01, moveMs: 24 * HOUR }) });
    expect(r.arrivalChunksPerSec).toBe(3456 / 0.01 / (60 * 3600));
  });

  test('nothing listed is no estimate, not a rate of zero', () => {
    expect(garbageArrivalPerSec(5, 0, WINDOW)).toBeNull();
    expect(garbageArrivalPerSec(0, 0.5, WINDOW)).toBe(0);
  });

  test('the share of the keyspace comes from where the keys are', () => {
    const key = (hex: string) => `p/chunks/5a/5a${hex}${'0'.repeat(58)}`;
    expect(shardPosition(key('000000'))).toBe(0);
    expect(shardPosition(key('800000'))).toBe(0.5);
    expect(shardPosition('p/chunks/5a/not-hex')).toBe(0);
    const cases: Array<[string | true | undefined, string | true | undefined, number]> = [
      [undefined, true, 1 / 256],                    // a whole shard
      [undefined, key('800000'), 0.5 / 256],         // the first half
      [key('800000'), true, 0.5 / 256],              // the second half, resumed
      [key('400000'), key('800000'), 0.25 / 256],    // the middle
      [true, undefined, 0],                          // done before this run
      [undefined, undefined, 0],                     // never reached
    ];
    for (const [from, to, want] of cases) expect(keyspaceSpan(from, to)).toBe(want);
  });
});

describe('whether the sweep is behind', () => {
  const finished = run().finishedAtMs;
  const r = (over: Partial<SweepReport>): SweepReport => ({ ...report(), ...over });
  const iso = (ms: number) => new Date(ms).toISOString();

  test('a pass inside the limit, with the rate ahead, is not behind', () => {
    expect(sweepBehindReasons(r({ passStartedAt: iso(finished - 6 * DAY), effectiveChunksPerSec: 200, arrivalChunksPerSec: 170 }), 7)).toEqual([]);
  });

  test('no pass completed past the limit is, measured from the last completion', () => {
    const [why] = sweepBehindReasons(r({ passCompletedAt: iso(finished - 9 * DAY), passStartedAt: iso(finished - DAY) }), 7);
    expect(why).toContain('no full pass has completed in 9.0 days');
    expect(why).toContain('limit 7');
  });

  test('with no completion on record it counts from the oldest start it knows', () => {
    const [why] = sweepBehindReasons(r({ passCompletedAt: null, passStartedAt: iso(finished - 8 * DAY) }), 7);
    expect(why).toContain('none recorded since');
  });

  test('the limit is the knob', () => {
    const late = r({ passCompletedAt: iso(finished - 9 * DAY) });
    expect(sweepBehindReasons(late, 8)).toHaveLength(1);
    expect(sweepBehindReasons(late, 10)).toEqual([]);
  });

  test('moving less than arrives, with a pass open, is', () => {
    const [why] = sweepBehindReasons(r({ effectiveChunksPerSec: 100, chunksPerSec: 200, arrivalChunksPerSec: 170 }), 7);
    expect(why).toContain('moved 100 chunks/s over the last cycle (200/s while running) against ~170 chunks/s');
  });

  test('equal within the estimate\'s error is not behind: a sweep that has nearly caught up moves about what arrives', () => {
    const at = (moved: number) => sweepBehindReasons(r({ effectiveChunksPerSec: moved, chunksPerSec: moved, arrivalChunksPerSec: 170 }), 7);
    expect(SWEEP_RATE_MARGIN).toBe(0.9);
    expect(at(170)).toEqual([]);
    expect(at(154)).toEqual([]);
    expect(at(152)).toHaveLength(1);
  });

  // The trap: a caught-up sweep can only move what arrived, so its two rates are
  // equal within noise, and half its days would read as behind.
  test('a finished pass is never behind on rate: it could only move what arrived', () => {
    expect(sweepBehindReasons(r({ passComplete: true, effectiveChunksPerSec: 100, arrivalChunksPerSec: 170 }), 7)).toEqual([]);
  });

  test('a run that moved nothing has its own alert and is not double-counted here', () => {
    expect(sweepBehindReasons(r({ ran: false, effectiveChunksPerSec: 0, arrivalChunksPerSec: 170 }), 7)).toEqual([]);
  });

  test('no estimate of the arrival rate is not a reason', () => {
    expect(sweepBehindReasons(r({ effectiveChunksPerSec: 1, arrivalChunksPerSec: null }), 7)).toEqual([]);
  });

  test('both reasons are reported together', () => {
    expect(sweepBehindReasons(r({ passCompletedAt: iso(finished - 9 * DAY), effectiveChunksPerSec: 1, arrivalChunksPerSec: 170 }), 7)).toHaveLength(2);
  });

  test('at most once a UTC day, and a run ending a few minutes earlier tomorrow still alerts', () => {
    const f = '2026-11-06T16:08:00.000Z';
    expect(sweepBehindAlertDue(r({ finishedAt: f, behindAlertAt: null }))).toBe(true);
    expect(sweepBehindAlertDue(r({ finishedAt: f, behindAlertAt: '2026-11-05T16:09:00.000Z' }))).toBe(true);
    expect(sweepBehindAlertDue(r({ finishedAt: f, behindAlertAt: '2026-11-06T01:00:00.000Z' }))).toBe(false);
  });

  test('the message says what is wrong, how far along it is, and what to do', () => {
    const m = sweepBehindMessage(r({ shardsDone: 184, garbageFraction: 0.63 }), ['it moved 100 chunks/s']);
    expect(m).toContain('it moved 100 chunks/s');
    expect(m).toContain('Pass 184/256');
    expect(m).toContain('63%');
    expect(m).toContain('storage.cas_sweep_catchup');
    expect(m).toContain('/internal/gc/cas-sweep/report');
  });
});

describe('the self-throttle', () => {
  const s = (concurrency: number, baselineMs: number | null = 100, epoch = 3): CopyThrottle => ({ concurrency, baselineMs, epoch });
  const clean100 = { epoch: 3, copies: 1000, throttled: 0, medianCopyMs: 100 };
  const cases: Array<[string, CopyThrottle, typeof clean100 | { epoch: number; copies: number; throttled: number; medianCopyMs: number | null }, number, Partial<CopyThrottle>]> = [
    ['a clean batch adds one', s(4), clean100, 24, { concurrency: 5, epoch: 3 }],
    ['a clean batch stops at the ceiling', s(24), clean100, 24, { concurrency: 24 }],
    ['a throttle signal halves', s(12), { ...clean100, throttled: 1 }, 24, { concurrency: 6, epoch: 4 }],
    ['many signals are still one halving', s(12), { ...clean100, throttled: 900 }, 24, { concurrency: 6, epoch: 4 }],
    ['an odd width rounds down', s(7), { ...clean100, throttled: 1 }, 24, { concurrency: 3 }],
    ['the floor is 1', s(1), { ...clean100, throttled: 1 }, 24, { concurrency: 1, epoch: 4 }],
    ['a throttle signal at the floor keeps the baseline', s(1), { ...clean100, throttled: 1, medianCopyMs: 900 }, 24, { concurrency: 1, baselineMs: 100, epoch: 4 }],
    ['a slow batch at the floor, no signal, becomes the baseline', s(1), { ...clean100, medianCopyMs: 900 }, 24, { concurrency: 1, baselineMs: 900, epoch: 4 }],
    ['above the floor a slow batch still halves and keeps the best', s(2), { ...clean100, medianCopyMs: 900 }, 24, { concurrency: 1, baselineMs: 100, epoch: 4 }],
    ['a batch just past the multiple halves', s(12), { ...clean100, medianCopyMs: 100 * COPY_THROTTLE_SLOW_MULTIPLE + 1 }, 24, { concurrency: 6, epoch: 4 }],
    ['a batch exactly at the multiple does not', s(12), { ...clean100, medianCopyMs: 100 * COPY_THROTTLE_SLOW_MULTIPLE }, 24, { concurrency: 13, epoch: 3 }],
    ['the first median sets the baseline and cannot be slow', s(4, null), { ...clean100, medianCopyMs: 9000 }, 24, { concurrency: 5, baselineMs: 9000 }],
    ['a faster batch lowers the baseline', s(4), { ...clean100, medianCopyMs: 40 }, 24, { concurrency: 5, baselineMs: 40 }],
    ['a slow batch does not raise it', s(12), { ...clean100, medianCopyMs: 900 }, 24, { baselineMs: 100 }],
    ['too few copies to judge latency, still clean', s(4), { ...clean100, copies: 5, medianCopyMs: null }, 24, { concurrency: 5, baselineMs: 100 }],
    ['a batch that copied nothing moves nothing', s(4), { ...clean100, copies: 0, medianCopyMs: null }, 24, { concurrency: 4, epoch: 3 }],
    ['a signal with no finished copy still halves', s(12), { ...clean100, copies: 0, throttled: 3, medianCopyMs: null }, 24, { concurrency: 6 }],
    // Four workers see one burst: only the first halving counts.
    ['a batch from before the last halving is already answered', s(6, 100, 4), { ...clean100, throttled: 1 }, 24, { concurrency: 6, epoch: 4 }],
    ['and cannot add either', s(6, 100, 4), clean100, 24, { concurrency: 6, epoch: 4 }],
    ['but its latency still counts toward the baseline', s(6, 100, 4), { ...clean100, medianCopyMs: 40 }, 24, { baselineMs: 40 }],
    // The ceiling is re-applied first, so lowering the knob bites at once.
    ['a lowered ceiling pulls the width down', s(20), clean100, 8, { concurrency: 8 }],
    ['a lowered ceiling then halves from there', s(20), { ...clean100, throttled: 1 }, 8, { concurrency: 4 }],
  ];
  for (const [name, state, batch, ceiling, want] of cases) {
    test(name, () => expect(nextCopyThrottle(state, batch, ceiling)).toMatchObject(want));
  }

  test('it starts low, and never above a ceiling lower than the start', () => {
    expect(newCopyThrottle(24)).toEqual({ concurrency: COPY_THROTTLE_START, baselineMs: null, epoch: 0 });
    expect(newCopyThrottle(2).concurrency).toBe(2);
    expect(newCopyThrottle(1).concurrency).toBe(1);
  });

  test('whatever arrives, the width stays between 1 and the ceiling', () => {
    let seed = 42;
    const next = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    let t = newCopyThrottle(12);
    for (let i = 0; i < 20_000; i++) {
      const ceiling = 1 + next(32);
      t = nextCopyThrottle(t, {
        epoch: next(5) === 0 ? t.epoch - 1 : t.epoch, copies: next(1001), throttled: next(4) === 0 ? 1 + next(50) : 0,
        medianCopyMs: next(3) === 0 ? null : 1 + next(5000),
      }, ceiling);
      expect(t.concurrency).toBeGreaterThanOrEqual(1);
      expect(t.concurrency).toBeLessThanOrEqual(ceiling);
    }
  });

  test('a run recovers: one SlowDown costs half, and clean batches earn it back', () => {
    let t = newCopyThrottle(12);
    const batch = (throttled: number) => { t = nextCopyThrottle(t, { epoch: t.epoch, copies: 1000, throttled, medianCopyMs: 100 }, 12); return t.concurrency; };
    expect(Array.from({ length: 8 }, () => batch(0))).toEqual([5, 6, 7, 8, 9, 10, 11, 12]);
    expect(batch(1)).toBe(6);
    expect(Array.from({ length: 6 }, () => batch(0)).at(-1)).toBe(12);
  });

  // Prod 2026-11-14: the run's first hours on an idle bucket set a ~30 ms best;
  // from mid-morning every copy took ~200 ms whatever the width, so every batch
  // read "slow" against that best. The width sat at 1 for the last 8.7 h of the
  // run. It has to climb back to the ceiling once one copy at a time is the norm.
  test('a bucket that gets slower for good does not pin the width at 1', () => {
    let t = newCopyThrottle(6);
    const batch = (ms: number) => { t = nextCopyThrottle(t, { epoch: t.epoch, copies: 1000, throttled: 0, medianCopyMs: ms }, 6); return t.concurrency; };
    for (let i = 0; i < 10; i++) batch(30);
    expect(t.concurrency).toBe(6);
    const later = Array.from({ length: 40 }, () => batch(200));
    expect(later.slice(0, 3)).toEqual([3, 1, 1]);
    expect(later.at(-1)).toBe(6);
    expect(later.slice(-30).every((w) => w === 6)).toBe(true);
  });

  test('the median needs enough samples to mean anything', () => {
    expect(medianCopyMs(new Array(COPY_THROTTLE_MIN_SAMPLES - 1).fill(10))).toBeNull();
    expect(medianCopyMs(new Array(COPY_THROTTLE_MIN_SAMPLES).fill(10))).toBe(10);
    const skewed = [...new Array(40).fill(10), ...new Array(9).fill(9000)];
    expect(medianCopyMs(skewed)).toBe(10);
  });

  const signals: Array<[string, boolean]> = [
    ['CopyObject HTTP 503: <Error><Code>SlowDown</Code></Error>', true],
    ['CopyObject 200 with no CopyObjectResult (error inside a 200): <Error><Code>SlowDown</Code>', true],
    ["CopyObject HTTP 429: You're being rate limited!", true],
    ['CopyObject HTTP 503: ', true],
    ['The operation timed out.', true],
    ['request timeout after 30000ms', true],
    ['Throttling: too many requests', true],
    ['CopyObject HTTP 404: <Code>NoSuchKey</Code>', false],
    ['CopyObject HTTP 403: AccessDenied', false],
    ['CopyObject HTTP 500: InternalError', false],
    ['ECONNRESET', false],
    // transientS3Err matches a bare 503, and an id can carry those digits.
    ['CopyObject HTTP 404: <RequestId>tx503abc</RequestId>', false],
  ];
  for (const [msg, want] of signals) {
    test(`"${msg}" ${want ? 'slows the sweep' : 'does not'}`, () => expect(s3ThrottleSignal(msg)).toBe(want));
  }
});
