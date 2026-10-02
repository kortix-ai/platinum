// Runs workflow jobs from .github/workflows in a Platinum sandbox with act.
//
// A controller run bundles the event's workflows in one disposable sandbox.
// act preserves needs/reusable-workflow semantics. Independent PR checks use
// two isolated executor lanes; coupled deployment workflows remain sequential.
import { Platinum, type Sandbox } from '../../packages/sdk-ts/src/index.ts';
import { TEMPLATE_NAME } from './template.ts';
import { SandboxJournal, type Lease } from './lifecycle.ts';
import { checkLanes, laneCommand, planLanes, unitKey } from './lanes.ts';
import { deploysAny, planPhases, type WorkflowDoc } from './phases.ts';
import { TESTS_RECEIPT_VAR } from './runs.ts';

export interface Unit {
  workflow: string; // path in the repo, e.g. .github/workflows/tests.yml
  workflows?: string[]; // one event's checks, executed in ONE guest
  job?: string; // job id; omitted = the whole workflow
  matrix?: Record<string, unknown>; // one leg of the job's matrix
  services: Service[];
  timeoutMinutes: number; // the job's timeout-minutes (act does not enforce it)
}

export interface Service { image: string; env: Record<string, string>; options?: string }

export interface RunInput {
  repo: string; // owner/name
  sha: string;
  ref: string; // refs/heads/main, refs/pull/12/head
  event: string; // push | pull_request | schedule | workflow_dispatch
  payload: Record<string, unknown>;
  unit: Unit;
  cloneToken: string; // read access to the repo, used for the clone only
  secrets: Record<string, string>;
  vars: Record<string, string>;
  size?: { cpu?: number; ramMb?: number; diskGb?: number };
  timeoutMs?: number;
  signal?: AbortSignal; // cancel: stop the job and delete its sandbox
  journal?: SandboxJournal; // controller-owned persistent create/delete ledger
  requireNoBackups?: boolean; // defaults true; explicit bootstrap of the API opt-out only
  lanes?: number; // executor lanes per guest (CI_LANES); 2 when unset
  jobSeconds?: Record<string, number>; // measured unit durations (unitKey), to balance lanes
  // A bundle that deploys runs its suite first and deploys on THIS receipt id
  // (the controller's run id) once every leg passed. Omitted: one executor, as before.
  testsFirst?: { receiptId: string };
  onProgress?: (event: { stage: string; sandboxId?: string; elapsedMs: number }) => void;
}

export interface JobResult { job: string; name: string; matrix: Record<string, unknown>; result: 'success' | 'failure' | 'skipped' | 'cancelled' }

export interface RunOutput { ok: boolean; jobs: JobResult[]; log: string; error?: string; cancelled?: boolean; cleanupError?: string; sandboxId?: string;
  /** Wall seconds of each lane unit that ran, by unitKey: the next run balances its lanes on these. */
  seconds?: Record<string, number> }

export function matchesResult(result: JobResult, job: string, workflowName: string, name: string, matrix: Record<string, unknown>): boolean {
  if (result.job !== job) return false;
  return result.name === `${workflowName}/${name}` || (
    result.name.startsWith(`${workflowName}/`) && Object.keys(matrix).length === Object.keys(result.matrix).length
    && Object.entries(matrix).every(([key, value]) => result.matrix[key] === value)
  );
}

const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const dotenv = (m: Record<string, string>) =>
  Object.entries(m).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join('\n') + '\n';

// Matrix legs a job expands to, from plain list axes (the only kind used here).
export function matrixLegs(job: Record<string, unknown>): Array<Record<string, unknown>> {
  const m = ((job.strategy as { matrix?: Record<string, unknown> } | undefined)?.matrix ?? {}) as Record<string, unknown>;
  let legs: Array<Record<string, unknown>> = [{}];
  for (const [k, vals] of Object.entries(m)) {
    if (k === 'include' || k === 'exclude' || !Array.isArray(vals)) continue;
    legs = legs.flatMap(c => vals.map(v => ({ ...c, [k]: v })));
  }
  return legs;
}

/**
 * Whether these act results prove the test workflow `tests` passed in full:
 * every job and every matrix leg it defines reported success, and none of its
 * jobs reported anything else. A job its `if:` skipped reports nothing, so a
 * partial run (a PR gate, a disabled job) never counts.
 *
 * act names a called workflow's jobs `<caller job>/<workflow name>/<job name>`
 * (deploy-cp's `tests/Tests/api-int`) and a standalone run's
 * `<workflow name>/<job name>`; `job` is the job id and `matrix` the leg in both.
 */
export function suiteProven(results: readonly JobResult[], tests: { name?: string; jobs?: Record<string, Record<string, unknown>> } | undefined): boolean {
  const workflowName = tests?.name;
  const defs = Object.entries(tests?.jobs ?? {});
  if (!workflowName || !defs.length) return false;
  const ids = new Set(defs.map(([id]) => id));
  const mine = results.filter(r => ids.has(r.job) && (r.name.startsWith(`${workflowName}/`) || r.name.includes(`/${workflowName}/`)));
  if (mine.some(r => r.result !== 'success')) return false;
  const sameLeg = (got: Record<string, unknown>, want: Record<string, unknown>) =>
    Object.keys(got).length === Object.keys(want).length && Object.entries(want).every(([k, v]) => String(got[k]) === String(v));
  return defs.every(([id, job]) => matrixLegs(job).every(leg => mine.some(r => r.job === id && sameLeg(r.matrix, leg))));
}

// Expand independent jobs for status reporting. The controller bundles these
// plans into one allocation. Coupled workflows retain their dependency graph.
//
// A unit's services include those of the local workflows its jobs call
// (`uses: ./…`); `resolve` looks those up by repo path.
export function unitsFor(
  path: string,
  wf: { jobs?: Record<string, Record<string, unknown>> },
  resolve: (path: string) => { jobs?: Record<string, Record<string, unknown>> } | undefined = () => undefined,
): Unit[] {
  const jobs = Object.entries(wf.jobs ?? {});
  const services = (j: Record<string, unknown>, seen = new Set<string>()): Service[] => {
    if (typeof j.uses === 'string' && j.uses.startsWith('./')) {
      const target = j.uses.slice(2).replace(/@.*$/, '');
      if (seen.has(target)) return [];
      seen.add(target);
      return Object.values(resolve(target)?.jobs ?? {}).flatMap(inner => services(inner, seen));
    }
    return Object.values((j.services ?? {}) as Record<string, { image: string; env?: Record<string, unknown>; options?: string }>)
      .map(s => ({ image: s.image, env: Object.fromEntries(Object.entries(s.env ?? {}).map(([k, v]) => [k, String(v)])), options: s.options }));
  };
  // GitHub's default is 360; a whole-workflow unit gets the sum, since its
  // jobs run one after another.
  const minutes = (j: Record<string, unknown>) => (typeof j['timeout-minutes'] === 'number' ? j['timeout-minutes'] : 360);
  const coupled = jobs.some(([, j]) => j.needs || typeof j.uses === 'string');
  if (coupled) {
    return [{ workflow: path, services: jobs.flatMap(([, j]) => services(j)), timeoutMinutes: jobs.reduce((n, [, j]) => n + minutes(j), 0) }];
  }
  return jobs.flatMap(([id, j]) => matrixLegs(j).map(leg => ({
    workflow: path, job: id, ...(Object.keys(leg).length ? { matrix: leg } : {}), services: services(j), timeoutMinutes: minutes(j),
  })));
}

async function startDocker(sbx: Sandbox, services: Service[], signal: AbortSignal): Promise<void> {
  // A managed process, not exec: exec kills its process group when the call
  // returns, which would take dockerd down with it.
  await sbx.process.start({ cmd: ['bash', '-c', 'exec dockerd >/var/log/dockerd.log 2>&1'] });
  signal.throwIfAborted();
  const up = await sbx.sh('for _ in $(seq 120); do docker info >/dev/null 2>&1 && exit 0; sleep 0.5; done; tail -n 30 /var/log/dockerd.log; exit 1', { timeoutMs: 90_000, signal });
  if (up.exit_code !== 0) throw new Error(`dockerd did not start: ${up.stdout.slice(-500)}`);
  // `services:` containers, on the host network: a job reaches them on
  // localhost at the ports its workflow maps, same as on a hosted runner.
  const seen = new Set<string>();
  for (const [i, s] of services.entries()) {
    signal.throwIfAborted();
    // Workflows commonly declare the same Postgres with different health or
    // tmpfs options. On one guest they share its port; starting it twice hangs
    // the second health check. Image + environment identify the service.
    const key = JSON.stringify([s.image, Object.entries(s.env).sort(([a], [b]) => a.localeCompare(b))]);
    if (seen.has(key)) continue;
    seen.add(key);
    const envArgs = Object.entries(s.env).map(([k, v]) => `-e ${sh(`${k}=${v}`)}`).join(' ');
    const opts = (s.options ?? '').replace(/\s+/g, ' ').trim();
    const r = await sbx.sh(`${pullWithRetry(s.image)}
docker run -d --name svc${i} --network host ${envArgs} ${opts} ${sh(s.image)} >/dev/null && \
for _ in $(seq 180); do h=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' svc${i}); \
[ "$h" = healthy ] || [ "$h" = none ] && exit 0; sleep 1; done; docker logs svc${i} 2>&1 | tail -20; exit 1`, { timeoutMs: 280_000, signal });
    if (r.exit_code !== 0) throw new Error(`service ${s.image} did not become healthy: ${(r.stdout + r.stderr).slice(-500)}`);
  }
}

// Pull a service image with retries before `docker run` needs it. Each CI guest
// starts empty, so every job pulls from the registry, and one transient error
// failed a whole run before any test executed (2026-09-30, staging api-int:
// "failed to copy: httpReadSeeker: failed open: unexpected status" pulling
// postgres:16). An image already present is never pulled again.
export function pullWithRetry(image: string, attempts = 5, backoffSecs = 5): string {
  const img = sh(image);
  return `pulled=0
for a in $(seq ${attempts}); do
  if docker image inspect ${img} >/dev/null 2>&1 || docker pull -q ${img} >/dev/null; then pulled=1; break; fi
  echo "pull ${image} failed (attempt $a of ${attempts}), retrying" >&2; sleep $((a * ${backoffSecs}))
done
[ "$pulled" = 1 ] || { echo "could not pull ${image} after ${attempts} attempts" >&2; exit 1; }`;
}

// act --json prints one object per line; the job results are the lines that
// carry jobResult.
export function parseResults(log: string): JobResult[] {
  const out: JobResult[] = [];
  for (const line of log.split('\n')) {
    if (!line.includes('"jobResult"')) continue;
    try {
      const o = JSON.parse(line);
      if (typeof o.jobID !== 'string' || typeof o.job !== 'string' || !['success', 'failure', 'skipped', 'cancelled'].includes(o.jobResult)) continue;
      out.push({ job: o.jobID, name: o.job.trim(), matrix: o.matrix ?? {}, result: o.jobResult });
    } catch { /* a job's own output that happens to contain the word */ }
  }
  return out;
}

/**
 * Wall seconds each unit took, from the timestamps act --json puts on every
 * line (first to last line of that job and leg). Units are matched like
 * statuses are: job id, workflow name prefix and matrix leg.
 */
export function jobSeconds(log: string, units: Array<{ unit: Unit; workflowName: string }>): Record<string, number> {
  const lines: Array<{ jobID: string; job: string; matrix: Record<string, unknown>; t: number }> = [];
  for (const line of log.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const o = JSON.parse(line);
      const t = Date.parse(o.time);
      if (typeof o.jobID === 'string' && typeof o.job === 'string' && Number.isFinite(t)) lines.push({ jobID: o.jobID, job: o.job.trim(), matrix: o.matrix ?? {}, t });
    } catch { /* not an act line */ }
  }
  const out: Record<string, number> = {};
  for (const { unit, workflowName } of units) {
    if (!unit.job) continue;
    const ts = lines.filter(l => matchesResult({ job: l.jobID, name: l.job, matrix: l.matrix, result: 'success' }, unit.job!, workflowName, '', unit.matrix ?? {})).map(l => l.t);
    if (ts.length) out[unitKey(workflowName, unit.job, unit.matrix)] = Math.max(1, Math.round((Math.max(...ts) - Math.min(...ts)) / 1000));
  }
  return out;
}

export function serialWorkflow(doc: any, parallelLanes = false): string {
  for (const job of Object.values(doc.jobs ?? {}) as any[]) {
    if (typeof job.uses === 'string' && job.uses.startsWith('./')) {
      if (!/^\.\/\.github\/workflows\/[\w.-]+\.ya?ml$/.test(job.uses)) throw new Error('Invalid reusable workflow path');
      // act resolves local calls relative to Config.Workdir. Keep execution
      // copies outside the checkout so build-version stamps remain clean.
      job.uses = `./../ci/calls/${job.uses.split('/').at(-1)}`;
    }
    // --concurrent-jobs only limits independent jobs, NOT a job's matrix.
    if (job.strategy?.matrix) job.strategy['max-parallel'] = 1;
    if (Array.isArray(job.steps) && (!parallelLanes || Object.keys(job.services ?? {}).length > 0)) {
      // One VM does not mean one test database. Hosted runners discard each
      // job's services; reproduce that isolation without allocating more VMs.
      const reset = 'ids=$(docker ps -aq --filter label=platinum.ci.service=1)\n[ -z "$ids" ] || docker rm -f $ids >/dev/null';
      const start = Object.values(job.services ?? {}).map((raw, i) => {
        const s = raw as { image: string; env?: Record<string, unknown>; options?: string };
        const env = Object.entries(s.env ?? {}).map(([k, v]) => `-e ${sh(`${k}=${v}`)}`).join(' ');
        return `${pullWithRetry(s.image)}
docker run -d --label platinum.ci.service=1 --name ci-svc${i} --network host ${env} ${s.options ?? ''} ${sh(s.image)} >/dev/null
ready=0
for _ in $(seq 180); do
  h=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' ci-svc${i})
  if [ "$h" = healthy ] || [ "$h" = none ]; then ready=1; break; fi
  sleep 1
done
[ "$ready" = 1 ] || { docker logs ci-svc${i}; exit 1; }`;
      }).join('\n');
      job.steps.unshift({ name: 'Platinum: isolated job services', 'working-directory': '/work/ci', shell: 'bash', run: `set -e\n${reset}\n${start}` });
      job.steps.push({ name: 'Platinum: remove job services', if: 'always()', 'working-directory': '/work/ci', shell: 'bash', run: reset });
    }
  }
  return JSON.stringify(doc); // JSON is valid YAML; no lossy YAML rewriting.
}

// act --json log lines, rendered back to the readable form for people.
function renderLog(log: string): string {
  return log.split('\n').map(line => {
    try { const o = JSON.parse(line); return `[${o.job ?? '-'}] ${o.msg ?? ''}`.trimEnd(); } catch { return line; }
  }).join('\n');
}

export async function runUnit(pt: Platinum, input: RunInput): Promise<RunOutput> {
  // The job's own budget plus room for boot, clone and services.
  const deadline = Date.now() + (input.timeoutMs ?? (input.unit.timeoutMinutes + 10) * 60_000);
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new Error('CI deadline exceeded')), Math.max(0, deadline - Date.now()));
  const signal = AbortSignal.any([timeout.signal, ...(input.signal ? [input.signal] : [])]);
  const journal = input.journal ?? new SandboxJournal(`${process.env.CI_DATA_DIR ?? '.ci-data'}/sandboxes`);
  let sbx: Sandbox | undefined;
  let lease: Lease | undefined;
  let result: RunOutput = { ok: false, jobs: [], log: '' };
  const started = Date.now();
  let stage = 'allocate';
  let lanes: Unit[][] | null = null;
  let logPaths = ['/work/ci/act.log']; // what a failure mid-checks can still read
  let done: JobResult[] = []; // a finished phase 1, kept when phase 2 fails
  let doneLog = '';
  const progress = (next: string) => { stage = next; input.onProgress?.({ stage, sandboxId: sbx?.id, elapsedMs: Date.now() - started }); };
  try {
    signal.throwIfAborted();
    lease = journal.begin(pt, {
      template: TEMPLATE_NAME,
      cpu: input.size?.cpu, ram_mb: input.size?.ramMb, disk_gb: input.size?.diskGb,
      metadata: { ci: 'platinum-ci', repo: input.repo, sha: input.sha, workflow: input.unit.workflow, job: input.unit.job ?? '*' },
      // Fallback caps idle compute if the controller's machine disappears.
      // Normal completion goes straight to DELETE, never stop/snapshot/archive.
      auto_stop_minutes: 15, auto_archive_days: 0, auto_delete_days: 0,
      backup_interval_min: 0,
    });
    // A full fleet is a queue, not a failure: wait for room like a hosted
    // runner queue would.
    for (let wait = 5_000; ; wait = Math.min(wait * 2, 60_000)) {
      try {
        signal.throwIfAborted();
        sbx = await journal.acquire(pt, lease);
        break;
      } catch (e) {
        // Also retried: a dropped connection or a 5xx from a busy control plane.
        if (!/no capacity|connection|socket|ServerError/i.test(String(e)) || Date.now() + wait > deadline) throw e;
        await pause(wait, signal);
      }
    }

    signal.throwIfAborted();
    // The create response may say starting. Keep its durable ID while waiting.
    progress('boot');
    const bootDeadline = Math.min(deadline, Date.now() + 180_000);
    for (;;) {
      signal.throwIfAborted();
      if (Date.now() >= bootDeadline) throw new Error('CI sandbox boot timed out');
      const state = await sbx.refresh();
      if (input.requireNoBackups !== false && state.backupIntervalMin !== 0) throw new Error('CI requires a control plane supporting backup_interval_min=0');
      if (state.state === 'running') break;
      if (['failed', 'failed-start', 'failed-provision', 'lost', 'stopped', 'deleted'].includes(state.state)) throw new Error(`CI sandbox ${state.state}`);
      await pause(500, signal);
    }
    const auth = Buffer.from(`x-access-token:${input.cloneToken}`).toString('base64');
    progress('clone');
    // Credentials enter through file I/O, never exec argv or .git/config.
    await sbx.files.write('/work/ci/clone-header', `Authorization: Basic ${auth}\n`, { signal });
    const clone = await sbx.sh(`set -e
mkdir -p /work/repo && cd /work/repo && git init -q
git remote add origin https://github.com/${input.repo}.git
trap 'rm -f /work/ci/clone-header' EXIT
chmod 600 /work/ci/clone-header
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader
export GIT_CONFIG_VALUE_0="$(cat /work/ci/clone-header)"
git fetch -q origin ${sh(input.sha)} '+refs/heads/*:refs/remotes/origin/*'
unset GIT_CONFIG_VALUE_0 GIT_CONFIG_KEY_0 GIT_CONFIG_COUNT
git checkout -q --detach ${sh(input.sha)}
git log -1 --format='%h %s'`, { timeoutMs: 280_000, signal });
    if (clone.exit_code !== 0) throw new Error(`clone failed: ${(clone.stdout + clone.stderr).slice(-500)}`);

    signal.throwIfAborted();
    progress('services');
    await startDocker(sbx, input.unit.workflows ? [] : input.unit.services, signal);
    progress('workflows');
    let workflowPath = input.unit.workflow;
    const laneCount = input.lanes ?? 2;
    const nameOf = new Map<string, string>(); // workflow path -> its `name:` (act prefixes job names with it)
    const secondsOf = (u: Unit) => input.jobSeconds?.[unitKey(nameOf.get(u.workflow) ?? u.workflow, u.job ?? '*', u.matrix)];
    let phases: ReturnType<typeof planPhases> = null;
    let deploying = false; // the bundle contains a deployment (a job with a GitHub Environment)
    let phaseOne: Unit[][] | null = null;
    let testsDoc: any;
    if (input.unit.workflows) {
      if (!input.unit.workflows.length || input.unit.workflows.some(path => !/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(path))) throw new Error('Invalid CI workflow bundle');
      const guest = sbx;
      const prepared = new Map<string, string>();
      const read = async (path: string) => Bun.YAML.parse(new TextDecoder().decode(await guest.files.read(`/work/repo/${path}`, { signal }))) as any;
      const docs: WorkflowDoc[] = await Promise.all(input.unit.workflows.map(async path => ({ path, doc: await read(path) })));
      for (const d of docs) nameOf.set(d.path, d.doc.name ?? d.path);
      // Independent PR checks use lanes. A bundle that deploys runs its suite
      // and checks first (lanes), then its deployments with their dependency
      // graph, secrets, SSH home and single executor (phases.ts). Anything else
      // keeps the single executor.
      // A bundle that deploys nothing (PR checks, a push of quality and
      // secret-scan only) is checks: lanes, exactly as for a pull request.
      deploying = deploysAny(docs);
      if (!input.unit.job && (input.event === 'pull_request' || !deploying)) lanes = checkLanes(docs, laneCount, secondsOf);
      else if (input.testsFirst && !input.vars[TESTS_RECEIPT_VAR]) phases = planPhases(docs);
      const prepare = async (path: string, selected: boolean) => {
        if (!/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(path)) throw new Error('Invalid reusable workflow path');
        const existing = prepared.get(path);
        if (existing) {
          if (selected) await guest.files.write(`/work/ci/workflows/${path.split('/').at(-1)}`, existing, { signal });
          return;
        }
        const doc = await read(path);
        const dependencies = Object.values(doc.jobs ?? {}).flatMap(raw => {
          const job = raw as { uses?: string };
          return job.uses?.startsWith('./') ? [job.uses.slice(2)] : [];
        });
        const serialized = serialWorkflow(doc, !!lanes);
        prepared.set(path, serialized);
        if (selected) await guest.files.write(`/work/ci/workflows/${path.split('/').at(-1)}`, serialized, { signal });
        await guest.files.write(`/work/ci/calls/${path.split('/').at(-1)}`, serialized, { signal });
        for (const dependency of dependencies) await prepare(dependency, false);
      };
      if (phases) {
        // Phase 1 runs the suite and the checks as lane units from their own
        // directory, serialized for lanes (only service jobs reset services).
        const checks: WorkflowDoc[] = await Promise.all(phases.checks.map(async path => ({ path, doc: await read(path) })));
        for (const d of checks) nameOf.set(d.path, d.doc.name ?? d.path);
        testsDoc = checks.find(d => d.path === phases!.tests)!.doc;
        phaseOne = planLanes(checks.flatMap(d => unitsFor(d.path, d.doc)), laneCount, secondsOf);
        for (const d of checks) await guest.files.write(`/work/ci/p1/${d.path.split('/').at(-1)}`, serialWorkflow(structuredClone(d.doc), true), { signal });
        for (const path of phases.deploys) await prepare(path, true);
      } else {
        for (const path of input.unit.workflows) await prepare(path, true);
      }
      workflowPath = '/work/ci/workflows';
    }

    await sbx.files.write('/work/ci/secrets.env', dotenv(input.secrets), { signal });
    await sbx.files.write('/work/ci/vars.env', dotenv(input.vars), { signal });
    await sbx.files.write('/work/ci/event.json', JSON.stringify(input.payload), { signal });
    // ACT_HOST_NO_PTY: steps get an empty stdin, as on hosted runners (see
    // template.ts).
    // The guest exec environment defaults HOME to /. OpenSSH resolves its
    // config through passwd instead, so tools must agree on the account home.
    const home = 'HOME="$(getent passwd "$(id -u)" | cut -d: -f6)"';
    const act = (target: string, args: string, log: string) => `act ${sh(input.event)} -W ${sh(target)} ${args} -e /work/ci/event.json \
  --secret-file /work/ci/secrets.env --var-file /work/ci/vars.env \
  --env PT_BUILD_DOCKER_NETWORK=host \
  -P ubuntu-latest=-self-hosted --artifact-server-path /work/artifacts --json </dev/null > ${log} 2>&1`;
    const guest = sbx;
    const readLog = async (path: string) => new TextDecoder().decode(await guest.files.read(path));
    const green = (exit: number | null | undefined, jobs: JobResult[]) => exit === 0 && jobs.length > 0 && jobs.every(j => j.result === 'success' || j.result === 'skipped');
    let checksStarted = false;
    // Start one coordinator process and wait for it. A poll that fails (a slow
    // control plane, a network blip) says nothing about the job; only a streak
    // of them does.
    const execute = async (cmd: string) => {
      signal.throwIfAborted();
      const proc = await guest.process.start({ cmd: ['bash', '-c', cmd] });
      if (!checksStarted) { checksStarted = true; if (stage !== 'deploy') progress('checks'); }
      let info = await proc.info();
      for (let misses = 0; info.running && !signal.aborted;) {
        try {
          info = await proc.info({ waitMs: 10_000 });
          misses = 0;
        } catch (e) {
          if (++misses >= 10) throw e;
          await pause(5_000, signal);
        }
      }
      if (info.running) await proc.kill().catch(() => {});
      signal.throwIfAborted();
      return info;
    };

    if (phases && phaseOne) {
      logPaths = phaseOne.map((_, i) => `/work/ci/p1-lane-${i}.log`);
      const one = await execute(laneCommand(phaseOne, input.event, { dir: '/work/ci/p1', logs: '/work/ci/p1-lane', combined: '/work/ci/p1.log' }));
      const raw1 = await readLog('/work/ci/p1.log');
      done = parseResults(raw1);
      doneLog = renderLog(raw1);
      const seconds = jobSeconds(raw1, phaseOne.flat().map(unit => ({ unit, workflowName: nameOf.get(unit.workflow) ?? unit.workflow })));
      const checksGreen = green(one.exit_code, done);
      if (!checksGreen || !suiteProven(done, testsDoc)) {
        // Red tests = no deploy. A green phase that did not run every leg of
        // the suite (a skipped job) proves nothing either.
        result = { ok: false, jobs: done, log: doneLog, seconds,
          error: checksGreen ? 'blocking suite not proven in full: nothing deployed' : `suite or checks failed (act exited ${one.exit_code}): nothing deployed` };
      } else if (!phases.deploys.length) {
        result = { ok: true, jobs: done, log: doneLog, seconds };
      } else {
        // Phase 2: the deployments, in order, each on THIS run's receipt. The
        // first one that fails stops the rest (deploy-hosts verifies the
        // control plane deploy-cp just rolled).
        // Reported BEFORE phase 2 touches anything: from here a newer push no
        // longer replaces this run (groups.ts), and a replacement that was
        // decided earlier has already aborted `signal`.
        progress('deploy');
        signal.throwIfAborted();
        await sbx.files.write('/work/ci/vars.env', dotenv({ ...input.vars, [TESTS_RECEIPT_VAR]: input.testsFirst!.receiptId }), { signal });
        logPaths = phases.deploys.map((_, i) => `/work/ci/p2-${i}.log`);
        const two = await execute(`cd /work/repo || exit 1
chmod 600 /work/ci/*.env || exit 1
export ${home} ACT_HOST_NO_PTY=1
result=0
${phases.deploys.map((path, i) => `if [ "$result" = 0 ]; then ${act(`/work/ci/workflows/${path.split('/').at(-1)}`, '--concurrent-jobs 1', `/work/ci/p2-${i}.log`)} || result=1; fi`).join('\n')}
cat /work/ci/p2-*.log >/work/ci/p2.log 2>/dev/null
exit "$result"`);
        const raw2 = await readLog('/work/ci/p2.log');
        const deployed = parseResults(raw2);
        const ok = green(two.exit_code, deployed);
        result = { ok, jobs: [...done, ...deployed], log: `${doneLog}\n${renderLog(raw2)}`, seconds,
          error: ok ? undefined : `deploy phase: act exited ${two.exit_code}` };
      }
    } else {
      const jobArg = [
        // A whole-workflow unit runs its jobs one at a time: on a hosted runner
        // each job has its own services and tool cache, and here they share one
        // sandbox.
        input.unit.job ? `-j ${sh(input.unit.job)}` : '--concurrent-jobs 1',
        ...Object.entries(input.unit.matrix ?? {}).map(([k, v]) => `--matrix ${sh(`${k}:${v}`)}`),
      ].join(' ');
      if (lanes) logPaths = lanes.map((_, i) => `/work/ci/lane-${i}.log`);
      // A deploying bundle run by one executor (a promotion on its receipt)
      // may deploy from its first job: it is never replaced once started.
      if (deploying && !lanes) { progress('deploy'); signal.throwIfAborted(); }
      const info = await execute(lanes ? laneCommand(lanes, input.event) : `cd /work/repo && chmod 600 /work/ci/*.env && \
${home} \
ACT_HOST_NO_PTY=1 exec ${act(workflowPath, jobArg, '/work/ci/act.log')}`);
      const raw = await readLog('/work/ci/act.log');
      const jobs = parseResults(raw);
      const ok = green(info.exit_code, jobs);
      result = { ok, jobs, log: renderLog(raw), error: ok ? undefined : `act exited ${info.exit_code}`,
        ...(lanes ? { seconds: jobSeconds(raw, lanes.flat().map(unit => ({ unit, workflowName: nameOf.get(unit.workflow) ?? unit.workflow }))) } : {}) };
    }
  } catch (e) {
    result.error = input.signal?.aborted ? 'cancelled' : timeout.signal.aborted || Date.now() >= deadline ? 'CI deadline exceeded' : `${stage}: ${String(e).slice(0, 1000)}`;
    result.cancelled = !!input.signal?.aborted;
    if (sbx && (stage === 'checks' || stage === 'deploy')) {
      try {
        const raw = (await Promise.all(logPaths.map(async path => {
          try { return new TextDecoder().decode(await sbx!.files.read(path, { timeoutMs: 10_000 })); }
          catch { return ''; }
        }))).join('\n');
        // A finished phase 1 stays on the record when phase 2 is interrupted.
        result.jobs = [...done, ...parseResults(raw)];
        result.log = [doneLog, renderLog(raw)].filter(Boolean).join('\n');
      } catch { /* the original error remains authoritative */ }
    }
  } finally {
    clearTimeout(timer);
    result.sandboxId = sbx?.id;
    progress('cleanup');
    if (lease) {
      try { await journal.release(pt, lease); }
      catch (e) {
        result.ok = false;
        result.cleanupError = String(e);
        result.error = [result.error, result.cleanupError].filter(Boolean).join('; ');
      }
    }
  }
  return result;
}

async function pause(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const finish = () => { signal.removeEventListener('abort', abort); resolve(); };
    const timer = setTimeout(finish, ms);
    const abort = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
  });
}
