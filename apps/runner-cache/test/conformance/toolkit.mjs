// Runs the REAL @actions/cache (as actions/cache, setup-node etc. bundle it)
// against whatever ACTIONS_RESULTS_URL points at. One operation per process,
// exactly like a workflow step. Prints one JSON line on stdout and exits 0
// unless the toolkit itself threw: a cache problem must never fail the "job".
//
//   node toolkit.mjs save    <key> <path...>
//   node toolkit.mjs restore <key> <restoreKeysCsv|-> <path...>
//
// Env read by the toolkit: ACTIONS_RESULTS_URL, ACTIONS_RUNTIME_TOKEN,
// ACTIONS_CACHE_SERVICE_V2, GITHUB_SERVER_URL, RUNNER_TEMP, GITHUB_REF ...
import * as cache from '@actions/cache';

const [op, key, ...rest] = process.argv.slice(2);
const t0 = performance.now();
let out;
try {
  if (op === 'save') {
    const id = await cache.saveCache(rest, key);
    out = { op, key, cacheId: id, saved: id > 0 };
  } else if (op === 'restore') {
    const [rk, ...paths] = rest;
    const restoreKeys = rk && rk !== '-' ? rk.split(',') : [];
    const matched = await cache.restoreCache(paths, key, restoreKeys);
    out = { op, key, matchedKey: matched ?? null, hit: matched === key };
  } else if (op === 'available') {
    out = { op, available: cache.isFeatureAvailable() };
  } else {
    throw new Error(`unknown op ${op}`);
  }
} catch (e) {
  console.log(JSON.stringify({ op, key, threw: String(e?.message ?? e), ms: performance.now() - t0 }));
  process.exit(1);
}
out.ms = Math.round(performance.now() - t0);
console.log(JSON.stringify(out));
console.log('JOB CONTINUES');
