// The nightly CAS chunk sweep, OUT of the API process.
//
// Run by platinum-cas-gc.service in its own cgroup, started by the hourly tick
// (scripts/cas-sweep-tick.ts decides when) or by hand. Niced, CPU-quota'd and
// memory-capped, so the manifest fill — ~80 k manifests,
// ~73 GB of JSON on prod — cannot pin the event loop that serves the API, which
// is exactly what it did in-process on 2026-09-29 (API p50 38 ms -> 3 s).
//
// Same code path as the old in-process tick (runScheduledCasSweepOnce): the
// sweep lease still makes it single-holder across control planes, and every
// abort is reported the same way. The one thing a oneshot loses is memory — the
// "two memory stand-downs in a row pages a human" streak, and what the tick needs
// to back off a failing run — so both are carried in a state file between runs.
// Written at the start too: a run the kernel kills cannot record its own end, and
// a start with no end is how the next tick learns that it died.
//
// PT_CAS_GC_ENABLED=0 remains the kill switch.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { cfgNumber, K, loadConfig, startConfigRefresh } from '../src/config';
import { runScheduledCasSweepOnce, sweepRunOutcome } from '../src/casGC';
import { encodeSweepRunState, endSweepRun, parseSweepRunState, startSweepRun, type SweepRunState } from '../src/casSweepAutopilot';
import { initObservability, flushSentry } from '../src/observability';
import { startEgressReporter } from '../src/db/egressMeter';

const STATE = process.env.PT_CAS_GC_STATE_FILE ?? '/var/lib/platinum-cas-gc/state.json';

if ((process.env.PT_CAS_GC_ENABLED ?? '1') === '0') {
  console.log('[cas-gc-s3] PT_CAS_GC_ENABLED=0 — nightly sweep skipped');
  process.exit(0);
}

let state: SweepRunState;
try { state = parseSweepRunState(readFileSync(STATE, 'utf8')); } catch { state = parseSweepRunState(null); /* first run */ }

const saveState = (s: SweepRunState) => {
  try {
    mkdirSync(dirname(STATE), { recursive: true });
    writeFileSync(STATE, encodeSweepRunState(s, Date.now()));
  } catch (e: any) {
    console.warn(`[cas-gc-s3] could not persist sweep state: ${e?.message ?? e}`);
  }
};

// Every capability-lost alert the sweep raises goes through Sentry; without
// this they reach only the journal. Flushed before each exit below.
initObservability({ release: 'cas-sweep' });

try {
  await loadConfig();
  // Kept fresh for the run's 12 h, like vol-sweep.ts: without this a config change
  // reached only the next run. Prod 2026-11-05: 6 -> 12 copies at 19:36 never
  // reached the running sweep, which held 4 x 6 until it was stopped at 23:49, and
  // the only way to slow it under load was to kill it.
  startConfigRefresh();
  // The sweep logs its own [db.egress] windows (stderr) and holds its own rate
  // to the same app_config budget as the control plane; its exit report's
  // cum= is the whole run's database egress.
  startEgressReporter(() => cfgNumber(K.DB_EGRESS_BUDGET_MBPS));
  const t0 = Date.now();
  state = startSweepRun(state, t0);
  saveState(state);
  const { result, memStreak } = await runScheduledCasSweepOnce(state.memStreak);
  saveState(endSweepRun(state, { outcome: sweepRunOutcome(result), memStreak, nowMs: Date.now() }));
  console.log(`[cas-gc-s3] run finished in ${Math.round((Date.now() - t0) / 60000)} min: ${JSON.stringify(result)}`);
  await flushSentry(5000);
  process.exit(0);
} catch (e: any) {
  console.error(`[cas-gc-s3] run errored: ${e?.stack ?? e}`);
  saveState(endSweepRun(state, { outcome: sweepRunOutcome(null), memStreak: state.memStreak, nowMs: Date.now() }));
  await flushSentry(5000);
  process.exit(1);
}
