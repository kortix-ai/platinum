// What keeps the CAS chunk sweep running without anyone watching it: when it
// runs, how hard it leans on the bucket, and when someone has to be told it is
// losing.
//
// Prod 2026-11-05: for weeks the sweep moved ~35 chunks/s, one run a day, against
// ~170 chunks/s of new garbage. 308 M orphans (~86 TB of a 145 TB chunk store)
// piled up behind a cursor that took weeks to go 00 -> b7, and nothing compared
// the two rates or said how long a full pass took. What it did say, that morning,
// was "2194297 of 2214307 moved": 99%, of the 0.7% of the keyspace that run reached.
//
// No imports, and every function here is pure: the hourly tick
// (scripts/cas-sweep-tick.ts) loads this on each firing, and the decisions below
// are the part that has to be right.

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// ── When a firing runs ───────────────────────────────────────────────────────

/** The UTC hour of the daily run. platinum-cas-gc.timer fires it at :00 + up to 15 min. */
export const SWEEP_DAILY_HOUR_UTC = 4;
/** config.ts K.CAS_SWEEP_CATCHUP, here so the tick need not load config.ts. */
export const SWEEP_CATCHUP_KNOB = 'storage.cas_sweep_catchup';

export function inSweepDailyHour(nowMs: number): boolean {
  return new Date(nowMs).getUTCHours() === SWEEP_DAILY_HOUR_UTC;
}

/** What the state file carries between oneshot runs. memStreak is memAbortPolicy's. */
export type SweepRunState = {
  memStreak: number;
  failStreak: number;
  startedAtMs: number | null;
  endedAtMs: number | null;
};

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
const instant = (v: unknown): number | null => {
  const ms = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? ms : null;
};

/**
 * Unreadable means a fresh state, which only ever means "no backoff". `at` is
 * what every state file before this one holds, and it was written at a run's end.
 */
export function parseSweepRunState(text: string | null): SweepRunState {
  let j: any = null;
  try { j = text ? JSON.parse(text) : null; } catch { /* first run, or a torn write */ }
  const o = j && typeof j === 'object' ? j : {};
  // Only a file with no endedAt at all falls back to `at`. A null endedAt is a
  // first run still going or killed, and `at` then holds its start.
  return {
    memStreak: count(o.memStreak), failStreak: count(o.failStreak),
    startedAtMs: instant(o.startedAt), endedAtMs: instant(o.endedAt === undefined ? o.at : o.endedAt),
  };
}

/** Keeps `memStreak` and `at`, which is all a rolled-back binary reads. */
export function encodeSweepRunState(s: SweepRunState, nowMs: number): string {
  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  return JSON.stringify({
    memStreak: s.memStreak, failStreak: s.failStreak,
    startedAt: iso(s.startedAtMs), endedAt: iso(s.endedAtMs), at: new Date(nowMs).toISOString(),
  });
}

/**
 * A run that was started and never recorded its end was killed: the cgroup at
 * MemoryMax, TimeoutStartSec, a reboot. Those are the runs that cannot report
 * themselves, and the likeliest to repeat: an OOM in the fill costs ~25 min each
 * try. Only meaningful while the unit is not running, which the tick checks first.
 */
export function sweepRunDied(s: SweepRunState): boolean {
  return s.startedAtMs !== null && (s.endedAtMs === null || s.startedAtMs > s.endedAtMs);
}

/** A run is starting: a predecessor that died counts as one failure. */
export function startSweepRun(s: SweepRunState, nowMs: number): SweepRunState {
  return { ...s, failStreak: s.failStreak + (sweepRunDied(s) ? 1 : 0), startedAtMs: nowMs };
}

/**
 * clean   reached the end of the pass, or stopped at the 12 h cap with work done:
 *         the cap is how a multi-run pass hands over, so the next run may go.
 * benign  another run holds the lease, or the namespace is empty. Says nothing
 *         about the sweep's health either way.
 * failed  everything else, including a run that moved chunks and then stopped on
 *         memory, its lease or the gate. A closed quarantine gate is the costly
 *         one: an hourly retry would spend ~65 min of fill and purge to learn it
 *         is still closed.
 */
export type SweepRunOutcome = 'clean' | 'benign' | 'failed';

/** A run ended. memStreak passes through untouched: "two in a row" keeps its meaning. */
export function endSweepRun(
  s: SweepRunState, end: { outcome: SweepRunOutcome; memStreak: number; nowMs: number },
): SweepRunState {
  const failStreak = end.outcome === 'clean' ? 0 : end.outcome === 'benign' ? s.failStreak : s.failStreak + 1;
  return { ...s, memStreak: end.memStreak, failStreak, endedAtMs: end.nowMs };
}

/**
 * How long catch-up waits after a run that failed: 2 h, 4 h, 8 h, 16 h, then a
 * day. Never longer than a day, because the 04:00 run ignores this anyway: that
 * firing retries exactly as it did before catch-up existed.
 */
export function catchupBackoffMs(failStreak: number): number {
  if (failStreak <= 0) return 0;
  return Math.min(DAY_MS, HOUR_MS * 2 ** Math.min(failStreak, 5));
}

/**
 * Should this hourly firing start a run?
 *
 * The daily hour always does, knob or no knob, and without consulting anything:
 * a broken database or bucket must not be able to cost the night's sweep at the
 * tick, because the sweep itself fails closed and reports why. Outside that hour
 * a firing runs only while storage.cas_sweep_catchup is on, a pass is part way
 * and no backoff is in force. A finished pass waits for 04:00: at ~170 new
 * chunks/s there is nothing to gain from restarting at the top straight away.
 */
export function sweepFiringDecision(i: {
  nowMs: number; catchup: boolean; passIncomplete: boolean; state: SweepRunState;
}): { run: boolean; why: string } {
  if (inSweepDailyHour(i.nowMs)) return { run: true, why: 'the daily run' };
  if (!i.catchup) return { run: false, why: `outside the daily hour and ${SWEEP_CATCHUP_KNOB} is off` };
  if (!i.passIncomplete) return { run: false, why: 'no pass in progress; the next one starts at the daily hour' };
  const died = sweepRunDied(i.state);
  const streak = i.state.failStreak + (died ? 1 : 0);
  const wait = catchupBackoffMs(streak);
  const from = died ? i.state.startedAtMs : i.state.endedAtMs;
  if (wait && from !== null && i.nowMs - from < wait) {
    return { run: false, why: `backing off: ${streak} failed run(s), next try after ${new Date(from + wait).toISOString()}` };
  }
  return { run: true, why: 'catch-up: the pass is incomplete' };
}

// ── The report ───────────────────────────────────────────────────────────────

/** region_state key of the latest report. Regional: each region sweeps its own bucket. */
export const SWEEP_REPORT_KEY = 'cas.gc.sweep_report';

/** How far one run got through the pass. Null when it never reached the chunk pass. */
export type SweepPassProgress = {
  /** The cursor already held progress when this run began. */
  resumed: boolean;
  shardsDone: number;
  complete: boolean;
  /** 0..1, the share of the chunk keyspace this run listed. */
  keyspaceSwept: number;
  /** Wall time of the chunk pass alone: no fill, no trash purge. */
  moveMs: number;
};

export type SweepRun = {
  startedAtMs: number;
  finishedAtMs: number;
  ran: boolean;
  /** Null only when the run reached the end of the pass. */
  stopReason: string | null;
  scanned: number;
  orphans: number;
  skippedFresh: number;
  freed: number;
  bytesOrphan: number;
  bytesFreed: number;
  trashPurged: number;
  trashPurgedBytes: number;
  liveChunks: number;
  pass: SweepPassProgress | null;
};

export type SweepReport = {
  v: 1;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  ran: boolean;
  stopReason: string | null;
  shardsDone: number;
  passComplete: boolean;
  passStartedAt: string | null;
  passCompletedAt: string | null;
  scanned: number;
  orphans: number;
  freed: number;
  bytesOrphan: number;
  bytesFreed: number;
  trashPurged: number;
  trashPurgedBytes: number;
  liveChunks: number;
  /** freed over the chunk pass's own wall time: what the sweep can do while it runs. */
  chunksPerSec: number | null;
  /** freed over the whole cycle since the previous run ended: what it actually does. */
  effectiveChunksPerSec: number | null;
  /** New garbage, whole keyspace: see garbageArrivalPerSec. */
  arrivalChunksPerSec: number | null;
  /** orphans / scanned, this run. */
  garbageFraction: number | null;
  behindAlertAt: string | null;
};

/** Where a chunk key sits inside its shard, 0..1: SHA hex is uniform, so position is share of keys. */
export function shardPosition(key: string): number {
  const sha = key.slice(key.lastIndexOf('/') + 1);
  const v = parseInt(sha.slice(2, 8), 16);
  return Number.isFinite(v) ? v / 0x1000000 : 0;
}

/** Share of the whole keyspace between a shard's resume point and where a run stopped in it. */
export function keyspaceSpan(from: string | true | undefined, to: string | true | undefined): number {
  if (to === undefined || from === true) return 0;
  const a = typeof from === 'string' ? shardPosition(from) : 0;
  const b = to === true ? 1 : shardPosition(to);
  return Math.max(0, b - a) / 256;
}

/**
 * The rate new garbage arrives, whole keyspace, in chunks/s.
 *
 * The sweep already counts it: skippedFresh is every unreferenced chunk younger
 * than the safety window in what it listed. SHAs are uniform, so that count over
 * the share of the keyspace listed is the store's, and it took `windowMs` to
 * accumulate. That window is wider than the 48 h: the cutoff is fixed when the
 * listing starts, so a key listed t later is judged against 48 h + t, 48 h + half
 * the chunk pass on average.
 *
 * Checked against prod's run of 2026-11-05: 228,697 skippedFresh of 3,512,000
 * scanned is 6.5%; of a ~530 M object store that is ~34 M in 53.5 h, ~179/s,
 * against the ~170/s the bucket's growth measured. It reads ~5% high, because the
 * live set is frozen at the fill and a manifest published since counts as garbage.
 */
export function garbageArrivalPerSec(skippedFresh: number, keyspaceSwept: number, windowMs: number): number | null {
  if (!(keyspaceSwept > 0) || !(windowMs > 0)) return null;
  return skippedFresh / keyspaceSwept / (windowMs / 1000);
}

const perSec = (n: number, ms: number): number | null => (ms > 0 ? n / (ms / 1000) : null);

/**
 * This run's report, built on the last one. The cursor knows a pass is part way
 * but not when it began, so the start is carried here: a pass spanning twenty
 * runs keeps the start of the first. The first report on a box with a pass
 * already part way can only start the clock at this run, which makes the age
 * alarm late rather than false.
 */
export function nextSweepReport(prev: SweepReport | null, run: SweepRun, windowMs: number): SweepReport {
  const iso = (ms: number) => new Date(ms).toISOString();
  const pass = run.pass;
  const newPass = pass !== null && !pass.resumed;
  const cycleMs = run.finishedAtMs - (prev ? Date.parse(prev.finishedAt) : run.startedAtMs);
  return {
    v: 1,
    startedAt: iso(run.startedAtMs),
    finishedAt: iso(run.finishedAtMs),
    durationMs: run.finishedAtMs - run.startedAtMs,
    ran: run.ran,
    stopReason: run.stopReason,
    shardsDone: pass?.shardsDone ?? prev?.shardsDone ?? 0,
    passComplete: pass ? pass.complete : prev?.passComplete ?? false,
    passStartedAt: newPass ? iso(run.startedAtMs) : prev?.passStartedAt ?? iso(run.startedAtMs),
    passCompletedAt: pass?.complete ? iso(run.finishedAtMs) : prev?.passCompletedAt ?? null,
    scanned: run.scanned,
    orphans: run.orphans,
    freed: run.freed,
    bytesOrphan: run.bytesOrphan,
    bytesFreed: run.bytesFreed,
    trashPurged: run.trashPurged,
    trashPurgedBytes: run.trashPurgedBytes,
    liveChunks: run.liveChunks,
    chunksPerSec: pass ? perSec(run.freed, pass.moveMs) : null,
    effectiveChunksPerSec: pass ? perSec(run.freed, cycleMs) : null,
    arrivalChunksPerSec: pass ? garbageArrivalPerSec(run.skippedFresh, pass.keyspaceSwept, windowMs + pass.moveMs / 2) : null,
    garbageFraction: run.scanned > 0 ? run.orphans / run.scanned : null,
    behindAlertAt: prev?.behindAlertAt ?? null,
  };
}

/**
 * Moved has to fall this far under arriving to count. The arrival estimate reads
 * ~5% high, and a sweep that has nearly caught up moves about what arrives, so
 * without a margin the alert would be a coin flip on a healthy sweep.
 */
export const SWEEP_RATE_MARGIN = 0.9;

/**
 * Why the sweep is behind, or nothing.
 *
 * Not "a run hit its 12 h cap": cas.gc.duration says that, of one run, and a run
 * can hit the cap while comfortably outrunning the garbage. These two look at the
 * whole store.
 *
 * The age is measured from the last COMPLETED pass, so it also covers a sweep
 * that stopped being able to start one.
 *
 * The rate is the cycle's, not the run's. Chunks arrive around the clock and a
 * run is capped at 12 h, so 200/s for one run a day is 100/s against ~170/s: what
 * prod does today, and exactly the comparison the run's own rate would get wrong.
 * It only applies while a pass is open. A sweep that finishes its pass has by
 * definition kept up, and all it could have moved is what arrived, so the two
 * rates are equal to within noise. A run that moved nothing (ran=false) already
 * has its own alert.
 */
export function sweepBehindReasons(r: SweepReport, maxPassDays: number): string[] {
  const reasons: string[] = [];
  const since = r.passCompletedAt ?? r.passStartedAt;
  const ageDays = since ? (Date.parse(r.finishedAt) - Date.parse(since)) / DAY_MS : 0;
  if (ageDays > maxPassDays) {
    reasons.push(`no full pass has completed in ${ageDays.toFixed(1)} days (limit ${maxPassDays}, `
      + `${r.passCompletedAt ? `last completed ${r.passCompletedAt}` : `none recorded since ${r.passStartedAt}`})`);
  }
  const moved = r.effectiveChunksPerSec, arriving = r.arrivalChunksPerSec;
  if (r.ran && !r.passComplete && moved !== null && arriving !== null && moved < arriving * SWEEP_RATE_MARGIN) {
    reasons.push(`it moved ${Math.round(moved)} chunks/s over the last cycle (${
      Math.round(r.chunksPerSec ?? 0)}/s while running) against ~${Math.round(arriving)} chunks/s of new garbage`);
  }
  return reasons;
}

/** At most once a UTC day, on purpose not "24 h ago": a run ending at 16:09 then 16:08 must not skip a day. */
export function sweepBehindAlertDue(r: SweepReport): boolean {
  return r.behindAlertAt?.slice(0, 10) !== r.finishedAt.slice(0, 10);
}

/** The alert's body, written for someone who has never seen this sweep. */
export function sweepBehindMessage(r: SweepReport, reasons: string[]): string {
  const gb = (b: number) => `${(b / 1e9).toFixed(0)} GB`;
  const garbage = r.garbageFraction === null ? 'unknown' : `${(r.garbageFraction * 100).toFixed(0)}%`;
  return `the S3 chunk sweep is behind, so dead chunks are accumulating: ${reasons.join('; ')}. `
    + `Pass ${r.shardsDone}/256 shards, started ${r.passStartedAt}; the last run moved ${r.freed} chunks (${gb(r.bytesFreed)}) `
    + `of ${r.scanned} listed, ${garbage} of them garbage, and stopped: ${r.stopReason ?? 'reached the end of the pass'}. `
    + 'No data is at risk; the cost is object storage. One run a day cannot sweep around the clock (a run is capped at '
    + '12 h), so enable storage.cas_sweep_catchup if it is off, then raise storage.cas_sweep_shard_workers and '
    + 'storage.cas_quarantine_copy_concurrency in steps while watching for SlowDown. '
    + 'Full report: GET /internal/gc/cas-sweep/report.';
}

// ── The self-throttle ────────────────────────────────────────────────────────

/** Where a throttled run starts, per shard worker. Well under prod's 12: it has to earn the rest. */
export const COPY_THROTTLE_START = 4;
/**
 * A batch this many times slower than the run's best is the bucket pushing back
 * before it says so. 4x: prod's 4 workers x 12 copies at ~200 chunks/s is ~240 ms
 * per copy-and-check, so a healthy spread stays inside it and a stall does not.
 */
export const COPY_THROTTLE_SLOW_MULTIPLE = 4;
/**
 * Fewer copies than this say nothing about latency. Without the floor a handful
 * of tiny chunks at the end of a flush could set the baseline, and since the
 * baseline only falls, every later batch would then read as slow for the rest of
 * the run and hold the sweep at concurrency 1.
 */
export const COPY_THROTTLE_MIN_SAMPLES = 32;

/**
 * `epoch` counts decreases. A batch started before the latest one ran at a width
 * that no longer exists, so what it saw is already answered: without this a
 * single SlowDown burst seen by four workers in the same seconds would halve four
 * times, 16 -> 1, for one event.
 */
export type CopyThrottle = { concurrency: number; baselineMs: number | null; epoch: number };

export function newCopyThrottle(ceiling: number): CopyThrottle {
  return { concurrency: Math.max(1, Math.min(COPY_THROTTLE_START, ceiling)), baselineMs: null, epoch: 0 };
}

export type CopyBatch = {
  epoch: number;
  copies: number;
  throttled: number;
  /** Null when there were too few copies to say. */
  medianCopyMs: number | null;
};

/**
 * AIMD, one step per batch. Halve on any throttle signal or a slow batch, floor
 * 1; otherwise add 1. A slow batch at the floor (no signal) re-baselines instead,
 * so the width can climb again from what one copy at a time now takes. The ceiling is storage.cas_quarantine_copy_concurrency as
 * the process has it, and nothing here can return more: it is re-applied first,
 * so a lower ceiling bites on the next batch. Halving rounds down so a width of 1
 * stays at the floor. A batch that copied nothing is no evidence of anything.
 */
export function nextCopyThrottle(s: CopyThrottle, b: CopyBatch, ceiling: number): CopyThrottle {
  const concurrency = Math.max(1, Math.min(s.concurrency, ceiling));
  const baselineMs = b.medianCopyMs === null ? s.baselineMs
    : s.baselineMs === null ? b.medianCopyMs : Math.min(s.baselineMs, b.medianCopyMs);
  if (b.epoch !== s.epoch || (b.copies === 0 && b.throttled === 0)) return { ...s, concurrency, baselineMs };
  const slow = b.medianCopyMs !== null && s.baselineMs !== null
    && b.medianCopyMs > s.baselineMs * COPY_THROTTLE_SLOW_MULTIPLE;
  // At the floor, a slow batch without a throttle signal ran one copy at a time:
  // our width cannot be what slowed it, and halving cannot go lower. Its latency
  // becomes the baseline. Otherwise the run's best, set on an idle bucket in the
  // early hours, keeps every daytime batch "slow" and pins the width at 1 until
  // the run ends. Prod 2026-11-14: 20 shards in 21 min at width 6 up to 10:18,
  // then no shard finished in the 8.7 h left of the 12 h run (~50 chunks/s
  // against ~1,000).
  if (slow && b.throttled === 0 && concurrency === 1) {
    return { concurrency, baselineMs: b.medianCopyMs, epoch: s.epoch + 1 };
  }
  if (b.throttled > 0 || slow) {
    return { concurrency: Math.max(1, Math.floor(concurrency / 2)), baselineMs, epoch: s.epoch + 1 };
  }
  return { ...s, concurrency: Math.min(ceiling, concurrency + 1), baselineMs };
}

export function medianCopyMs(samples: number[]): number | null {
  if (samples.length < COPY_THROTTLE_MIN_SAMPLES) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

/**
 * What counts as the bucket pushing back. Narrower than transientS3Err, which
 * retries a 500 or a reset: those are retried, not slowed for. "HTTP 503" and not
 * "503", because an error body carries a request id that can contain those digits.
 * "rate limit" is Scaleway's own words: "You're being rate limited!".
 */
export function s3ThrottleSignal(msg: string): boolean {
  return /slow ?down|rate.?limit|throttl|HTTP 503|timed? ?out/i.test(msg);
}
