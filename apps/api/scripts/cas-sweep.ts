// The nightly CAS chunk sweep, OUT of the API process.
//
// Run by platinum-cas-gc.service (from platinum-cas-gc.timer) in its own cgroup:
// niced, CPU-quota'd and memory-capped, so the manifest fill — ~80 k manifests,
// ~73 GB of JSON on prod — cannot pin the event loop that serves the API, which
// is exactly what it did in-process on 2026-09-29 (API p50 38 ms -> 3 s).
//
// Same code path as the old in-process tick (runScheduledCasSweepOnce): the
// sweep lease still makes it single-holder across control planes, and every
// abort is reported the same way. The one thing a oneshot loses is memory — the
// "two memory stand-downs in a row pages a human" streak — so it is carried in
// a state file between nights.
//
// PT_CAS_GC_ENABLED=0 remains the kill switch.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { cfgNumber, K, loadConfig } from '../src/config';
import { runScheduledCasSweepOnce } from '../src/casGC';
import { initObservability, flushSentry } from '../src/observability';
import { startEgressReporter } from '../src/db/egressMeter';

const STATE = process.env.PT_CAS_GC_STATE_FILE ?? '/var/lib/platinum-cas-gc/state.json';

if ((process.env.PT_CAS_GC_ENABLED ?? '1') === '0') {
  console.log('[cas-gc-s3] PT_CAS_GC_ENABLED=0 — nightly sweep skipped');
  process.exit(0);
}

let prior = 0;
try { prior = Number(JSON.parse(readFileSync(STATE, 'utf8'))?.memStreak) || 0; } catch { /* first run */ }

// Every capability-lost alert the sweep raises goes through Sentry; without
// this they reach only the journal. Flushed before each exit below.
initObservability({ release: 'cas-sweep' });

try {
  await loadConfig();
  // The sweep logs its own [db.egress] windows (stderr) and holds its own rate
  // to the same app_config budget as the control plane; its exit report's
  // cum= is the whole run's database egress.
  startEgressReporter(() => cfgNumber(K.DB_EGRESS_BUDGET_MBPS));
  const t0 = Date.now();
  const { result, memStreak } = await runScheduledCasSweepOnce(prior);
  try {
    mkdirSync(dirname(STATE), { recursive: true });
    writeFileSync(STATE, JSON.stringify({ memStreak, at: new Date().toISOString() }));
  } catch (e: any) {
    console.warn(`[cas-gc-s3] could not persist sweep state: ${e?.message ?? e}`);
  }
  console.log(`[cas-gc-s3] run finished in ${Math.round((Date.now() - t0) / 60000)} min: ${JSON.stringify(result)}`);
  await flushSentry(5000);
  process.exit(0);
} catch (e: any) {
  console.error(`[cas-gc-s3] run errored: ${e?.stack ?? e}`);
  await flushSentry(5000);
  process.exit(1);
}
