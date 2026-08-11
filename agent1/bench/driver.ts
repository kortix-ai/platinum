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
  goodput: number;         // successful ops/sec actually achieved
  maxInflight: number;
  lat: ReturnType<Hist["summary"]>;
  hist: Hist;
}

/** Run one open-loop stage at a fixed offered rate for durationSec. `op` throws on failure. */
export async function stage(rate: number, durationSec: number, op: () => Promise<void>): Promise<StageResult> {
  const hist = new Hist();
  const interval = 1000 / rate;
  const start = performance.now();
  const end = start + durationSec * 1000;
  let scheduled = start;
  let launched = 0, completed = 0, errors = 0, inflight = 0, maxInflight = 0;
  const inflightPromises = new Set<Promise<void>>();

  while (scheduled < end) {
    const wait = scheduled - performance.now();
    if (wait > 1) await sleep(wait);
    const sched = scheduled;
    launched++;
    inflight++; if (inflight > maxInflight) maxInflight = inflight;
    const p = op().then(
      () => { hist.record(performance.now() - sched); completed++; },
      () => { hist.recordError(); errors++; },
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
    rate, durationSec, launched, completed, errors,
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
  onStage?: (s: StageResult) => void;
}): Promise<{ stages: StageResult[]; kneeRate: number | null }> {
  const stages: StageResult[] = [];
  let kneeRate: number | null = null;
  for (const rate of opts.rates) {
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
