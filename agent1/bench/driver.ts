// Open-loop, coordinated-omission-corrected load generator — the core of the
// whole benchmark. Requests are fired on a SCHEDULED arrival rate, decoupled
// from completions, and latency is measured from when a request SHOULD have
// been sent (its scheduled time), not when it actually went out.
//
// Why this matters: a closed-loop driver ("send the next when the last returns")
// stops issuing requests exactly when the system stalls, omitting the worst
// samples — coordinated omission, which can under-report p99.99 by 4–5 orders of
// magnitude. Here, if the system backs up, `scheduled` keeps advancing on the
// clock, so every op's latency includes the queueing it really suffered.

import { Hist } from "./hdr.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface StageResult {
  rate: number;            // offered ops/sec
  durationSec: number;
  launched: number;
  completed: number;
  errors: number;
  errorKinds: Record<string, number>; // exact failure census: http_525, timeout, network, unknown
  goodput: number;         // successful ops/sec actually achieved
  maxInflight: number;
  lat: ReturnType<Hist["summary"]>;
  hist: Hist;
}

export interface RecoveryAssessment {
  recovered: boolean;
  failures: Array<"p99" | "goodput" | "error_rate">;
  limits: {
    maxP99Ms: number;
    minGoodput: number;
    maxErrorRate: number;
  };
}

export interface RecoveryAttempt {
  elapsedSec: number;
  rate: number;
  goodput: number;
  p50: number;
  p99: number;
  p999: number;
  max: number;
  errors: number;
  errorKinds: Record<string, number>;
  maxInflight: number;
  recovered: boolean;
  failures: RecoveryAssessment["failures"];
}

export interface RecoveryResult {
  recovered: boolean;
  rtoSec: number | null;
  timeoutSec: number;
  toleranceRatio: number;
  baseline: RecoveryAttempt;
  attempts: RecoveryAttempt[];
}

/** Stable, low-cardinality failure taxonomy for raw benchmark evidence.
 * Never retry here: edge and overload failures are part of the measured result. */
export function errorKind(error: unknown): string {
  const e = error as { status?: unknown; name?: unknown; message?: unknown; cause?: { code?: unknown; message?: unknown } } | null;
  const status = Number(e?.status);
  if (Number.isInteger(status) && status >= 100 && status <= 599) return `http_${status}`;

  const detail = [e?.name, e?.message, e?.cause?.code, e?.cause?.message]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  if (/timeout|timed out|aborterror/.test(detail)) return "timeout";
  if (/econnreset|econnrefused|socket|network|tls|handshake|closed unexpectedly/.test(detail)) return "network";
  return "unknown";
}

/** Full H1 recovery means the system sustains the same pre-knee offered load
 * with tail latency, goodput, and error rate all back within a fixed tolerance.
 * Liveness alone is intentionally insufficient: a degraded knee can still serve
 * one request at a time. */
export function assessRecovery(baseline: StageResult, candidate: StageResult, toleranceRatio: number): RecoveryAssessment {
  const baselineErrorRate = baseline.launched ? baseline.errors / baseline.launched : 0;
  const candidateErrorRate = candidate.launched ? candidate.errors / candidate.launched : 1;
  const limits = {
    maxP99Ms: baseline.lat.p99 * (1 + toleranceRatio),
    minGoodput: baseline.goodput * (1 - toleranceRatio),
    maxErrorRate: baselineErrorRate,
  };
  const failures: RecoveryAssessment["failures"] = [];
  if (candidate.lat.p99 > limits.maxP99Ms || candidate.completed === 0) failures.push("p99");
  if (candidate.goodput < limits.minGoodput) failures.push("goodput");
  if (candidateErrorRate > limits.maxErrorRate) failures.push("error_rate");
  return { recovered: failures.length === 0, failures, limits };
}

function recoveryAttempt(stageResult: StageResult, elapsedSec: number, assessment: RecoveryAssessment): RecoveryAttempt {
  return {
    elapsedSec,
    rate: stageResult.rate,
    goodput: stageResult.goodput,
    p50: stageResult.lat.p50,
    p99: stageResult.lat.p99,
    p999: stageResult.lat.p999,
    max: stageResult.lat.max,
    errors: stageResult.errors,
    errorKinds: stageResult.errorKinds,
    maxInflight: stageResult.maxInflight,
    recovered: assessment.recovered,
    failures: assessment.failures,
  };
}

/** Repeatedly sustain the last healthy pre-knee rate after saturation. RTO is
 * the end of the first complete window whose p99, goodput, and error rate have
 * all returned to baseline. Back-to-back windows are deliberate: recovery must
 * hold under customer load, not only after an undocumented idle cooldown. */
export async function probeRecovery(opts: {
  baseline: StageResult;
  windowSec: number;
  timeoutSec: number;
  toleranceRatio: number;
  op: () => Promise<void>;
  onAttemptStart?: (attemptNumber: number) => void;
  onAttempt?: (attempt: RecoveryAttempt) => void;
}): Promise<RecoveryResult> {
  const started = performance.now();
  const baselineAssessment = assessRecovery(opts.baseline, opts.baseline, opts.toleranceRatio);
  const baseline = recoveryAttempt(opts.baseline, 0, baselineAssessment);
  const attempts: RecoveryAttempt[] = [];

  while ((performance.now() - started) / 1000 < opts.timeoutSec) {
    opts.onAttemptStart?.(attempts.length + 1);
    const candidate = await stage(opts.baseline.rate, opts.windowSec, opts.op);
    const elapsedSec = Math.round(((performance.now() - started) / 1000) * 10) / 10;
    const assessment = assessRecovery(opts.baseline, candidate, opts.toleranceRatio);
    const attempt = recoveryAttempt(candidate, elapsedSec, assessment);
    attempts.push(attempt);
    opts.onAttempt?.(attempt);
    if (assessment.recovered) {
      return {
        recovered: true,
        rtoSec: elapsedSec,
        timeoutSec: opts.timeoutSec,
        toleranceRatio: opts.toleranceRatio,
        baseline,
        attempts,
      };
    }
  }

  return {
    recovered: false,
    rtoSec: null,
    timeoutSec: opts.timeoutSec,
    toleranceRatio: opts.toleranceRatio,
    baseline,
    attempts,
  };
}

/** Run one open-loop stage at a fixed offered rate for durationSec. `op` throws on failure. */
export async function stage(rate: number, durationSec: number, op: () => Promise<void>): Promise<StageResult> {
  const hist = new Hist();
  const interval = 1000 / rate;
  const start = performance.now();
  const end = start + durationSec * 1000;
  let scheduled = start;
  let launched = 0, completed = 0, errors = 0, inflight = 0, maxInflight = 0;
  const errorKinds: Record<string, number> = {};
  const inflightPromises = new Set<Promise<void>>();

  while (scheduled < end) {
    const wait = scheduled - performance.now();
    if (wait > 1) await sleep(wait);
    const sched = scheduled;
    launched++;
    inflight++; if (inflight > maxInflight) maxInflight = inflight;
    const p = op().then(
      () => { hist.record(performance.now() - sched); completed++; },
      (error) => {
        hist.recordError(); errors++;
        const kind = errorKind(error);
        errorKinds[kind] = (errorKinds[kind] ?? 0) + 1;
      },
    ).finally(() => { inflight--; inflightPromises.delete(p); });
    inflightPromises.add(p);
    scheduled += interval;
    // Safety valve: past ~8k in-flight the system is in collapse; stop offering
    // more (record what we have) rather than OOM the driver. This is logged as a
    // hard saturation signal, not hidden.
    if (inflight > 8000) { (hist as any)._collapsed = true; break; }
  }
  await Promise.allSettled([...inflightPromises]);
  const actualSec = (performance.now() - start) / 1000;
  return {
    rate, durationSec, launched, completed, errors, errorKinds,
    goodput: Math.round((completed / actualSec) * 100) / 100,
    maxInflight, lat: hist.summary(), hist,
  };
}

/** Ramp offered rate through the knee and PAST it. Returns per-stage results + the detected knee. */
export async function ramp(opts: {
  rates: number[];          // e.g. [1,2,4,8,16,...] ops/sec
  holdSec: number;          // steady-state hold per stage
  op: () => Promise<void>;
  sloP99Ms: number;         // knee = first stage p99 exceeds this ...
  maxErrorRate: number;     // ... OR error rate exceeds this
  onStageStart?: (rate: number) => void;
  onStage?: (s: StageResult) => void;
}): Promise<{ stages: StageResult[]; kneeRate: number | null }> {
  const stages: StageResult[] = [];
  let kneeRate: number | null = null;
  for (const rate of opts.rates) {
    opts.onStageStart?.(rate);
    const s = await stage(rate, opts.holdSec, opts.op);
    stages.push(s);
    opts.onStage?.(s);
    const errRate = s.launched ? (s.errors / s.launched) : 0;
    const broke = s.lat.p99 > opts.sloP99Ms || errRate > opts.maxErrorRate || (s.hist as any)._collapsed;
    if (broke && kneeRate === null) kneeRate = rate;
    // Keep going one or two stages past the knee to characterize degrade-vs-collapse,
    // then stop when it's clearly collapsing (goodput falling AND errors climbing).
    if (kneeRate !== null && (errRate > 0.5 || (s.hist as any)._collapsed)) break;
  }
  return { stages, kneeRate };
}
