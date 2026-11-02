// The bench runner: runs suites one after another against Development, reads
// each harness's `RESULT {...}`, normalizes it into one record, evaluates the
// gates (gates.ts), sweeps up anything the harness left behind, and stores the
// record locally and in a Platinum volume.
//
//   PT_TOKEN=... bun verify/bench/run.ts --suite node-share [--env dev] [--profile quick|nightly]
//     --suite <name>[,<name>...] | ci | all   ci = every suite but node-share-chaos
//     --set <suite>.<KEY>=<value>             override one harness parameter (repeatable)
//     --no-volume                             local results only (same as BENCH_VOLUME=off)
//     --set-baseline                          store this run's baseline metrics in baselines.json
//     --timeout-min <n>                       per-suite time limit instead of the suite's own
//     --budget-min <n>                        total time for all suites: a suite gets at most what is left,
//                                             and suites that no longer fit are skipped (and fail the run)
//     --dry-run                               print what would run
//
// Exit status: 0 when every gate of every suite passed, 1 when one failed,
// 2 when the gates passed but a record could not be stored in the volume.
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Api, ENVS, LocalStore, RESULTS_DIR, VolumeStore, benchToken, flatten, gitSha, parseResult, sleep, type BenchRecord, type Store } from './lib.ts';
import { BASELINE_METRICS, BASELINE_MIN_RUNS, BASELINE_RUNS, GATES, runnerGates } from './gates.ts';
import { selectSuites, type Profile, type Suite } from './suites.ts';
import { sweep } from './cleanup.ts';

const BASELINES = join(import.meta.dir, 'baselines.json');

function args(argv: string[]) {
  const a = { suite: '', env: 'dev', profile: 'quick' as Profile, set: [] as string[], volume: true, setBaseline: false, dryRun: false, timeoutMin: 0, budgetMin: 0 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], next = () => { const x = argv[++i]; if (x === undefined) throw new Error(`${k} needs a value`); return x; };
    if (k === '--suite' || k === '--suites') a.suite = next();
    else if (k === '--env') a.env = next();
    else if (k === '--profile') a.profile = next() as Profile;
    else if (k === '--set') a.set.push(next());
    else if (k === '--no-volume') a.volume = false;
    else if (k === '--set-baseline') a.setBaseline = true;
    else if (k === '--dry-run') a.dryRun = true;
    else if (k === '--timeout-min') a.timeoutMin = Number(next());
    else if (k === '--budget-min') a.budgetMin = Number(next());
    else throw new Error(`unknown argument ${k}`);
  }
  if (!a.suite) throw new Error('--suite <name|ci|all> is required');
  if (!(a.env in ENVS)) throw new Error(`--env must be one of ${Object.keys(ENVS).join(', ')}: the bench runs only against Development`);
  if (a.profile !== 'quick' && a.profile !== 'nightly') throw new Error('--profile must be quick or nightly');
  return a;
}

/** A step's parameters: the profile's, then the caller's env for the same keys, then --set. */
function stepParams(s: Suite, base: Record<string, string>, sets: string[]): Record<string, string> {
  const p = { ...base };
  for (const k of Object.keys(p)) if (process.env[k] !== undefined && process.env[k] !== '') p[k] = process.env[k]!;
  for (const kv of sets) {
    const m = kv.match(/^([\w-]+)\.([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (!m) throw new Error(`--set ${kv}: expected <suite>.<KEY>=<value>`);
    if (m[1] === s.name) p[m[2]] = m[3];
  }
  return p;
}

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };
const readBaselines = (): Record<string, Record<string, Record<string, number>>> => existsSync(BASELINES) ? JSON.parse(readFileSync(BASELINES, 'utf8')) : {};

// ─── running a harness ───────────────────────────────────────────────────────

type StepOut = { result: any | null; exit: number | null; timedOut: boolean; logPath: string };

function runHarness(harness: string, env: Record<string, string>, logPath: string, timeoutMs: number): Promise<StepOut> {
  return new Promise((resolve) => {
    const log = createWriteStream(logPath, { flags: 'a' });
    let stdout = '';
    const child = spawn(process.execPath, [harness], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      log.write(`\n[bench] timed out after ${Math.round(timeoutMs / 60000)} min: SIGTERM\n`);
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 30_000).unref();
    }, timeoutMs);
    const tee = (chunk: Buffer, to: NodeJS.WriteStream, keep: boolean) => { to.write(chunk); log.write(chunk); if (keep) stdout += chunk.toString(); };
    child.stdout.on('data', (c) => tee(c, process.stdout, true));
    child.stderr.on('data', (c) => tee(c, process.stderr, false));
    child.on('close', (code) => {
      clearTimeout(timer);
      log.end(() => resolve({ result: parseResult(stdout), exit: code, timedOut, logPath }));
    });
  });
}

// ─── one suite ──────────────────────────────────────────────────────────────

async function runSuite(s: Suite, o: ReturnType<typeof args>, api: Api, token: string, history: (suite: string) => Promise<BenchRecord[]>, capMin = Infinity): Promise<{ rec: BenchRecord; artifacts: Array<{ name: string; path: string }>; tmp: string }> {
  const started = Date.now();
  const tmp = join(RESULTS_DIR, s.name, `.work-${started.toString(36)}`);
  mkdirSync(tmp, { recursive: true });
  const logPath = join(tmp, 'harness.log');
  const results: any[] = [];
  const params: Record<string, string> = { profile: o.profile };
  let exit: number | null = 0, timedOut = false, prev: any = null;
  const limitMin = Math.min(o.timeoutMin || s.timeoutMin[o.profile], capMin);
  const deadline = started + limitMin * 60_000;
  for (const step of s.steps[o.profile]) {
    const p = { ...stepParams(s, step.params, o.set), ...(step.from ? step.from(prev) : {}) };
    for (const [k, val] of Object.entries(p)) if (k !== 'VOLUMES') params[k] = val;
    const env: Record<string, string> = { ...(process.env as Record<string, string>), ...p, PT_API_URL: api.base, PT_TOKEN: token };
    delete env.PT_BENCH_TOKEN; delete env.KEEP; // a harness must always clean up
    if (s.name === 'swarm-city') { env.OUT_DIR = tmp; env.RESULTS = join(tmp, 'city.jsonl'); }
    console.log(`\n[bench] ${s.name}: ${step.harness.replace(/^.*\/verify\//, 'verify/')} ${Object.entries(p).map(([k, x]) => `${k}=${k === 'VOLUMES' ? `(${x.split(',').filter(Boolean).length})` : x}`).join(' ')}`);
    const left = deadline - Date.now();
    if (left <= 0) { timedOut = true; break; }
    const r = await runHarness(step.harness, env, logPath, left);
    exit = r.exit; timedOut ||= r.timedOut; prev = r.result;
    results.push(r.result);
    if (!r.result || r.result.fatal || timedOut) break;
  }
  const parsed = results.length === s.steps[o.profile].length && results.every(Boolean);
  const raw = Object.assign({}, ...results.filter(Boolean));
  const runIds = [...new Set(results.filter(Boolean).map((r) => r.run).filter(Boolean))] as string[];
  const run = runIds[0] ?? `${s.prefix}-${started.toString(36)}-norun`;
  const leftovers = results.filter(Boolean).flatMap((r) => s.leftovers?.(r) ?? []);
  const cleanup = await sweep(api, s, runIds, [started, Date.now()], leftovers);
  // A harness killed mid-create can have a create the API accepts after the
  // first sweep listed: sweep once more a little later.
  if (timedOut || !parsed) {
    await sleep(20_000);
    const again = await sweep(api, s, runIds, [started, Date.now()], leftovers);
    cleanup.sandboxes += again.sandboxes; cleanup.volumes += again.volumes; cleanup.errors = again.errors;
  }
  if (cleanup.sandboxes || cleanup.volumes) console.log(`[bench] ${s.name}: swept ${cleanup.sandboxes} sandboxes, ${cleanup.volumes} volumes`);
  for (const e of cleanup.errors) console.error(`[bench] ${s.name}: cleanup: ${e}`);

  const fatal: string | null = raw.fatal ? String(raw.fatal) : timedOut ? `timed out after ${limitMin} min` : !parsed ? `harness exited ${exit} without a RESULT` : null;
  const metrics = flatten(s.shape ? s.shape(raw) : raw);
  const key = s.baselineKey?.(params) ?? 'default';
  const committed = readBaselines()[s.name]?.[key] ?? {};
  const past = (await history(s.name).catch(() => [])).filter((r) => r.ok && (s.baselineKey?.(r.params) ?? 'default') === key).slice(-BASELINE_RUNS);
  const baseline = (metric: string) => {
    if (committed[metric] !== undefined) return committed[metric];
    const xs = past.map((r) => r.metrics[metric]).filter((x) => typeof x === 'number');
    return xs.length >= BASELINE_MIN_RUNS ? median(xs) : null;
  };
  const gates = { ...runnerGates({ parsed, fatal, cleanupErrors: cleanup.errors.length }), ...(parsed ? GATES[s.name]?.(metrics, { params, raw, baseline }) ?? {} : {}) };

  const artifacts: Array<{ name: string; path: string }> = [{ name: 'harness.log', path: logPath }];
  writeFileSync(join(tmp, 'result.json'), JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
  artifacts.push({ name: 'result.json', path: join(tmp, 'result.json') });
  if (raw.render && existsSync(raw.render)) artifacts.push({ name: 'city.html', path: raw.render });
  const rec: BenchRecord = {
    suite: s.name, run, at: new Date(started).toISOString(), git_sha: gitSha(), env: o.env, params, metrics, gates,
    ok: Object.values(gates).every((g) => g.pass), artifacts: [],
    duration_s: Math.round((Date.now() - started) / 1000), exit_code: exit, fatal, cleanup,
  };
  return { rec, artifacts, tmp };
}

// ─── main ───────────────────────────────────────────────────────────────────

const o = args(process.argv.slice(2));
const suites = selectSuites(o.suite);
if (o.dryRun) {
  for (const s of suites) for (const st of s.steps[o.profile]) console.log(`${s.name}\t${st.harness.replace(/^.*\/verify\//, 'verify/')}\t${JSON.stringify(stepParams(s, st.params, o.set))}\ttimeout ${s.timeoutMin[o.profile]} min`);
  process.exit(0);
}
const token = benchToken();
const api = new Api(ENVS[o.env], token);
const local = new LocalStore();
const volName = process.env.BENCH_VOLUME ?? 'platinum-bench';
const remote: VolumeStore | null = o.volume && volName && volName !== 'off' ? new VolumeStore(api, volName) : null;
if (remote) await remote.open().catch((e) => { console.error(`[bench] cannot open volume ${volName}: ${e.message}`); });
// Baselines from the volume's history when it is there (it outlives runners), else local.
const history = async (suite: string) => {
  if (remote) { const h = await remote.history(suite).catch(() => null); if (h && h.length) return h; }
  return local.history(suite);
};

const done: BenchRecord[] = [];
const skipped: string[] = [];
const t0 = Date.now();
let storeFailed = false;
for (const s of suites) {
  // The run's budget: leave a few minutes for the sweep, storing and the report.
  const leftMin = o.budgetMin ? o.budgetMin - (Date.now() - t0) / 60_000 - 3 : Infinity;
  if (leftMin < 5) { skipped.push(s.name); console.error(`[bench] ${s.name}: skipped, the --budget-min ${o.budgetMin} is spent`); continue; }
  const { rec, artifacts, tmp } = await runSuite(s, o, api, token, history, leftMin);
  rec.artifacts = await local.save(rec, artifacts);
  const kept = rec.artifacts.map((a) => ({ name: a.split('/').pop()!, path: join(RESULTS_DIR, a) }));
  rmSync(tmp, { recursive: true, force: true });
  if (remote) {
    try { const paths = await remote.save(rec, kept); console.log(`[bench] ${s.name}: stored in ${remote.where}: ${paths.length} artifacts`); }
    catch (e: any) { storeFailed = true; console.error(`[bench] ${s.name}: could not store in ${remote.where}: ${e.message}`); }
  }
  if (o.setBaseline && rec.ok && BASELINE_METRICS[s.name]) {
    const b = readBaselines(); const key = s.baselineKey?.(rec.params) ?? 'default';
    b[s.name] ??= {}; b[s.name][key] = { ...(b[s.name][key] ?? {}) };
    for (const m of BASELINE_METRICS[s.name]) if (typeof rec.metrics[m] === 'number') b[s.name][key][m] = rec.metrics[m];
    writeFileSync(BASELINES, JSON.stringify(b, null, 2) + '\n');
    console.log(`[bench] ${s.name}: baseline ${key} = ${JSON.stringify(b[s.name][key])}`);
  }
  done.push(rec);
  const failed = Object.entries(rec.gates).filter(([, g]) => !g.pass);
  console.log(`[bench] ${s.name} ${rec.run}: ${rec.ok ? 'PASS' : 'FAIL'} in ${rec.duration_s}s${failed.length ? ' — ' + failed.map(([k, g]) => `${k}=${g.value} (want ${g.op} ${g.limit})`).join(', ') : ''}`);
}

console.log('\n[bench] summary');
for (const r of done) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.suite.padEnd(20)} ${r.run.padEnd(22)} ${String(r.duration_s).padStart(5)}s  ${Object.values(r.gates).filter((g) => g.pass).length}/${Object.keys(r.gates).length} gates`);
if (process.env.GITHUB_STEP_SUMMARY) {
  const rows = done.map((r) => `| ${r.ok ? 'PASS' : 'FAIL'} | ${r.suite} | ${r.run} | ${r.duration_s}s | ${Object.entries(r.gates).filter(([, g]) => !g.pass).map(([k]) => k).join(', ') || '—'} |`);
  writeFileSync(process.env.GITHUB_STEP_SUMMARY, ['| | suite | run | time | failed gates |', '|---|---|---|---|---|', ...rows].join('\n') + '\n', { flag: 'a' });
}
if (skipped.length) console.log(`  SKIP  ${skipped.join(', ')} (budget)`);
process.exit(done.some((r) => !r.ok) || skipped.length ? 1 : storeFailed ? 2 : 0);
