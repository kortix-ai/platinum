// Platinum CI: runs this repository's GitHub workflow files on Platinum
// sandboxes, with no GitHub Actions involved.
//
// Polls GitHub for new commits on the CI branches, new tags, and open pull requests,
// picks the workflows each event triggers from their own `on:` blocks, runs
// their jobs with act in fresh sandboxes (run.ts), and reports every job as a
// commit status prefixed "Platinum / ", distinct from GitHub Actions checks.
//
// Commit statuses double as the ledger: a job that already has a status on a
// commit is not run again, so restarts and repeated polls are harmless.
//
// Env:
//   GH_REPO, GH_TOKEN      owner/repo; token with Contents: read + Commit statuses: write
//   PT_API_URL, PT_TOKEN   Platinum API + key for the org that pays for the sandboxes
//   CI_CONFIG_DIR          dotenv files handed to workflows (all optional):
//                            vars.env, secrets.env                  every run
//                            <Environment>.vars.env / .secrets.env  jobs in that GitHub Environment
//                            Release.vars.env / .secrets.env        tag runs (release-sdks: NPM_TOKEN)
//   CI_DATA_DIR (./.ci-data)  logs + state
//   CI_PUBLIC_URL          base URL this controller is reachable at, for log links
//   CI_PORT (8787)         log server + POST /dispatch
//   CI_DISPATCH_TOKEN      bearer token for POST /dispatch (disabled when unset)
//   CI_BRANCHES (main,staging,prod), MAX_CONCURRENT (4), POLL_MS (30000)
//   CI_PULLS               only these PR numbers (comma list), for a canary
//   CI_CPU / CI_RAM_MB / CI_DISK_GB   sandbox size (template defaults otherwise)
//   CI_LANES (2)           executor lanes per guest: lane 0 serializes service-backed
//                          jobs, the rest share the other lanes, longest first
//   CI_GUESTS (1)          guests one run may spread its lane units over (phase 1 of
//                          a deploy, or a check-only run); deployments stay on one guest
//   CI_MAX_GUESTS          guests held at once across runs, the org's cap in guests
//                          (default MAX_CONCURRENT x CI_GUESTS)
import { Platinum } from '../../packages/sdk-ts/src/index.ts';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { GitHub } from './github.ts';
import { workflowTriggered, type CiEvent } from './triggers.ts';
import { evaluate, interpolate } from './expr.ts';
import { matrixLegs, matchesResult, runUnit, suiteProven, unitsFor, type JobResult, type Unit } from './run.ts';
import { SandboxJournal } from './lifecycle.ts';
import { RunLedger, TESTS_RECEIPT_VAR, dispatchCovering, dispatchEnvironment, dispatchInputs, honoursTestsReceipt, joinableRun, pushChanges, runSize, scheduleEnvironment, testsReceiptFor, type RunReceipt } from './runs.ts';
import { ConcurrencyGroups, type GroupRun } from './groups.ts';
import { GuestBudget } from './guests.ts';

const need = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
const REPO = need('GH_REPO');
const gh = new GitHub(REPO, need('GH_TOKEN'));
const CLONE_TOKEN = process.env.CLONE_TOKEN ?? need('GH_TOKEN');
const pt = new Platinum();
const CONFIG_DIR = process.env.CI_CONFIG_DIR;
const DATA_DIR = process.env.CI_DATA_DIR ?? '.ci-data';
const PUBLIC_URL = process.env.CI_PUBLIC_URL?.replace(/\/+$/, '');
const BRANCHES = (process.env.CI_BRANCHES ?? 'main,staging,prod').split(',').map(s => s.trim()).filter(Boolean);
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT ?? 4);
const ONLY_PULLS = process.env.CI_PULLS ? new Set(process.env.CI_PULLS.split(',').map(s => s.trim())) : null;
const POLL_MS = Number(process.env.POLL_MS ?? 30_000);
const opt = (k: string) => (process.env[k] ? Number(process.env[k]) : undefined);
const SIZE = { cpu: opt('CI_CPU'), ramMb: opt('CI_RAM_MB'), diskGb: opt('CI_DISK_GB') };
const LANES = Math.max(1, Math.floor(opt('CI_LANES') ?? 2));
const GUESTS = Math.max(1, Math.floor(opt('CI_GUESTS') ?? 1));
// Admission counts guests, not runs (guests.ts): a run takes one guest to
// start and each additional guest only if the budget has room right then.
const MAX_GUESTS = Math.max(1, Math.floor(opt('CI_MAX_GUESTS') ?? MAX_CONCURRENT * GUESTS));
// A pending status from before this process started belongs to a run a
// restart abandoned: nothing will ever finish it.
const PROCESS_START = Date.now();
// Branch pushes map to GitHub Environments the way the deploy workflows do.
const BRANCH_ENV: Record<string, string> = { main: 'Development', staging: 'Staging', prod: 'Production' };
// A tag publishes a release. Its credentials (the npm token) live in their own
// file, so no branch, PR or deploy run ever receives them.
const TAG_ENV = 'Release';

mkdirSync(join(DATA_DIR, 'logs'), { recursive: true });
const log = (msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra }));
const journal = new SandboxJournal(join(DATA_DIR, 'sandboxes'));
const ledger = new RunLedger(join(DATA_DIR, 'runs'));
// Measured lane-unit durations (lanes.ts unitKey -> seconds), so the next run
// puts its longest jobs on separate lanes. Advisory only: losing it just
// falls back to equal weights.
const SECONDS_FILE = join(DATA_DIR, 'job-seconds.json');
const jobSeconds: Record<string, number> = (() => { try { return JSON.parse(readFileSync(SECONDS_FILE, 'utf8')); } catch { return {}; } })();
function recordSeconds(measured: Record<string, number> | undefined) {
  if (!measured) return;
  for (const [k, v] of Object.entries(measured)) jobSeconds[k] = jobSeconds[k] ? Math.round((jobSeconds[k] + v) / 2) : v;
  try { writeFileSync(SECONDS_FILE + '.tmp', JSON.stringify(jobSeconds)); renameSync(SECONDS_FILE + '.tmp', SECONDS_FILE); } catch { /* advisory */ }
}
const interruptedPulls = new Set(ledger.all().filter(r => r.status !== 'completed' && r.ref.startsWith('refs/pull/')).map(r => `${r.ref}|${r.sha}`));
ledger.abandon();
const shutdown = new AbortController();
const pullRuns = new Map<string, { sha: string; abort: AbortController }>();
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => {
  log('draining', { signal });
  shutdown.abort();
});
// A restart cannot launch replacement jobs before reclaiming its old leases.
log('recovered', { sandboxes: await journal.recover(pt) });

// ─── config handed to workflows ────────────────────────────────────────────

function readEnvFile(name: string): Record<string, string> {
  if (!CONFIG_DIR) return {};
  const p = join(CONFIG_DIR, name);
  if (!existsSync(p)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2];
    if (v.startsWith('"') && v.endsWith('"')) v = JSON.parse(v);
    else if (v.startsWith("'") && v.endsWith("'")) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

function configFor(environment: string | null) {
  const vars = { ...readEnvFile('vars.env'), ...(environment ? readEnvFile(`${environment}.vars.env`) : {}) };
  // Only the ledger may vouch for a SHA's tests (runPlanned). A receipt typed
  // into a config file would skip the suite on every deploy.
  delete vars[TESTS_RECEIPT_VAR];
  return {
    vars,
    secrets: { ...readEnvFile('secrets.env'), ...(environment ? readEnvFile(`${environment}.secrets.env`) : {}) },
  };
}

// ─── workflows at a commit ─────────────────────────────────────────────────

type Workflow = { path: string; doc: { name?: string; on?: unknown; concurrency?: unknown; jobs?: Record<string, Record<string, unknown>> } };
const workflowCache = new Map<string, Workflow[]>();

// Read from the commit under test, so a PR that edits a workflow is tested
// with its own edit, as on GitHub.
async function workflowsAt(sha: string): Promise<Workflow[]> {
  const hit = workflowCache.get(sha);
  if (hit) return hit;
  const dir = await gh.api<Array<{ name: string; path: string }>>('GET', `/repos/${REPO}/contents/.github/workflows?ref=${sha}`);
  const out: Workflow[] = [];
  for (const f of dir.filter(f => /\.ya?ml$/.test(f.name))) {
    const file = await gh.api<{ content: string }>('GET', `/repos/${REPO}/contents/${f.path}?ref=${sha}`);
    const doc = Bun.YAML.parse(Buffer.from(file.content, 'base64').toString('utf8')) as Workflow['doc'];
    out.push({ path: f.path, doc });
  }
  workflowCache.set(sha, out);
  if (workflowCache.size > 200) workflowCache.delete(workflowCache.keys().next().value!);
  return out;
}

// The check names GitHub would give a job: `name:` if set (with ${{ matrix.x }}
// filled in), else the job id with the matrix values in parentheses.
function contextsFor(jobId: string, job: Record<string, unknown>, only?: Record<string, unknown>): Array<{ context: string; matrix: Record<string, unknown> }> {
  const legs = only ? [only] : matrixLegs(job);
  return legs.map(matrix => {
    const name = typeof job.name === 'string'
      ? job.name.replace(/\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}/g, (_, k) => String(matrix[k] ?? ''))
      : Object.keys(matrix).length ? `${jobId} (${Object.values(matrix).join(', ')})` : jobId;
    return { context: name, matrix };
  });
}

// ─── runs ──────────────────────────────────────────────────────────────────

type Planned = { unit: Unit; workflow: Workflow; contexts: Array<{ context: string; job: string; matrix: Record<string, unknown>; workflowName?: string; name?: string }> };

// Pull request checks keep stable names. Everything else is tagged with where it ran: the same commit is
// deployed once per branch it is promoted to, and a manual or scheduled run
// must not overwrite a PR check on the same commit.
function suffixFor(ev: CiEvent): string {
  switch (ev.name) {
    case 'pull_request': return '';
    case 'push': return ` @ ${'tag' in ev ? ev.tag : ev.branch}`;
    default: return ` (${ev.name})`;
  }
}

function plan(wf: Workflow, all: Workflow[], suffix: string): Planned[] {
  const resolve = (path: string) => all.find(w => w.path === path)?.doc;
  return unitsFor(wf.path, wf.doc, resolve).map(unit => {
    const jobs = unit.job ? [[unit.job, wf.doc.jobs![unit.job]] as const] : Object.entries(wf.doc.jobs ?? {});
    const contexts = unit.job
      ? jobs.flatMap(([id, j]) => contextsFor(id, j, unit.matrix).map(c => ({ ...c, job: id, workflowName: wf.doc.name ?? wf.path, name: c.context })))
      // Coupled workflows report as one check: their inner jobs (reusable
      // calls included) have no stable per-job name to require.
      : [{ context: wf.doc.name ?? wf.path, job: '*', matrix: {} }];
    return { unit, workflow: wf, contexts: contexts.map(c => ({ ...c, context: 'Platinum / ' + c.context + suffix })) };
  });
}

const queue: Array<() => Promise<void>> = [];
let running = 0;
const inFlight = new Set<string>(); // sha + workflow + job + leg: no double-scheduling within a process

// A returned guest may let a queued run start.
const guestBudget = new GuestBudget(MAX_GUESTS, () => pump());

function pump() {
  while (running < MAX_CONCURRENT && queue.length && guestBudget.tryAcquire()) {
    running++;
    void queue.shift()!().finally(() => { running--; guestBudget.release(); });
  }
}

// One triggered workflow on one commit. Its units only enter the sandbox
// queue once its concurrency group lets it start (groups.ts).
type Run = GroupRun;

const groups = new ConcurrencyGroups((msg, fields) => log(msg, fields));
const admit = (run: Run) => groups.admit(run);

function exprContext(ev: CiEvent, ref: string, wf: Workflow, payload: Record<string, unknown>) {
  const inputs = (payload.inputs ?? {}) as Record<string, unknown>;
  const refName = ref.replace(/^refs\/(heads|tags)\//, '');
  return { github: { ref, ref_name: refName, workflow: wf.doc.name ?? wf.path, event_name: ev.name, event: payload, repository: REPO }, inputs };
}

async function schedule(ev: CiEvent, sha: string, ref: string, payload: Record<string, unknown>, environment: string | null, onlyWorkflow?: string, cancelled?: AbortSignal): Promise<string | undefined> {
  if (shutdown.signal.aborted || cancelled?.aborted) return;
  const [wfs, existing] = await Promise.all([workflowsAt(sha), gh.statuses(sha)]);
  const latest = new Map<string, { state: string; created_at: string }>();
  for (const s of existing) if (!latest.has(s.context)) latest.set(s.context, s); // newest first
  // All PR checks share one guest and checkout. Keep individual commit statuses
  // while act runs the selected workflow files in isolated lanes. A retried bundle
  // reruns the complete event, so no check is silently inherited from another run.
  let selected = wfs.filter(wf => onlyWorkflow ? wf.path === onlyWorkflow || wf.path.endsWith(`/${onlyWorkflow}`) : workflowTriggered(wf.doc.on, ev));
  if (ev.name === 'push') {
    // A promotion's own dispatch of this SHA already deploys it (runs.ts).
    const runs = ledger.all();
    const covered = selected.flatMap(wf => { const by = dispatchCovering(runs, { sha, ref, workflow: wf.path }); return by ? [{ wf, by }] : []; });
    for (const { wf, by } of covered) log('covered by dispatch', { sha: sha.slice(0, 8), workflow: wf.path, run: by.id });
    selected = selected.filter(wf => !covered.some(c => c.wf === wf));
  }
  const bundle = selected.length ? {
    path: selected.length === 1 ? selected[0].path : 'event-checks',
    doc: { name: 'Platinum run', concurrency: ev.name === 'pull_request'
      ? { group: `checks-${ref}`, 'cancel-in-progress': true }
      : selected.length === 1 && /\/promote-(staging|prod)\.yml$/.test(selected[0].path)
        ? selected[0].doc.concurrency : { group: `pipeline-${ref}`, 'cancel-in-progress': false } },
  } as Workflow : null;
  for (const wf of bundle ? [bundle] : selected) {
    const suffix = suffixFor(ev);
    // The key carries the suffix: the same commit running on main must not
    // hide its promotion to staging.
    const keyOf = (p: Planned) => `${sha}|${suffix}|${wf.path}|${p.unit.job ?? '*'}|${JSON.stringify(p.unit.matrix ?? {})}`;
    const abandoned: Planned[] = [];
    const eventPlans = bundle ? selected.flatMap(w => plan(w, wfs, suffix)) : plan(wf, wfs, suffix);
    const plans: Planned[] = bundle ? [{
      workflow: bundle,
      unit: { workflow: bundle.path, workflows: selected.map(w => w.path), services: eventPlans.flatMap(p => p.unit.services), timeoutMinutes: ev.name === 'pull_request' ? 90 : 240 },
      contexts: eventPlans.flatMap(p => p.contexts),
    }] : eventPlans;
    const planned = plans.filter(p => {
      if (inFlight.has(keyOf(p))) return false;
      const isAbandoned = (s?: { state: string; created_at: string }) =>
        s?.state === 'pending' && Date.parse(s.created_at) < PROCESS_START;
      if (p.contexts.some(c => isAbandoned(latest.get(c.context)))) {
        // Checks are rerun. A deploy is not: it may have got partway, so it
        // is reported and left to an operator to dispatch again.
        if (ev.name === 'pull_request') return true;
        abandoned.push(p);
        return false;
      }
      const done = p.contexts.every(c => latest.has(c.context));
      // pollPulls fences repeated heads. Re-adding ready-for-test deliberately
      // retries that head, even when its previous attempt already has statuses.
      return !done || ev.name === 'pull_request' || ev.name === 'workflow_dispatch' || ev.name === 'schedule';
    });
    for (const p of abandoned) {
      for (const c of p.contexts) await gh.setStatus(sha, c.context, 'error', 'Abandoned: the CI controller restarted mid-run; dispatch to retry');
      log('abandoned', { sha: sha.slice(0, 8), workflow: wf.path, job: p.unit.job ?? '*' });
    }
    if (!planned.length) continue;

    const runId = randomBytes(16).toString('hex');
    const receipt: RunReceipt = { id: runId, sha, ref, event: ev.name, inputs: payload.inputs as Record<string, unknown> ?? {}, workflows: selected.map(w => w.path), status: 'queued', createdAt: new Date().toISOString() };
    ledger.save(receipt);
    const url = PUBLIC_URL ? `${PUBLIC_URL}/logs/${runId}` : undefined;
    const keys = planned.map(keyOf);
    const results: JobResult[] = [];
    keys.forEach(k => inFlight.add(k));
    const settle = (oks: boolean[]) => {
      receipt.status = 'completed'; receipt.completedAt = new Date().toISOString();
      receipt.conclusion = oks.every(Boolean) ? 'success' : run.abort.signal.aborted || cancelled?.aborted || shutdown.signal.aborted ? 'cancelled' : 'failure';
      // A later deploy of this exact SHA may reuse this run's suite only if
      // this run executed every leg of it and all of them passed.
      const tests = wfs.find(w => /(^|\/)tests\.ya?ml$/.test(w.path))?.doc;
      if (receipt.conclusion === 'success' && !receipt.testsReceipt && suiteProven(results, tests)) receipt.testsPassed = true;
      ledger.save(receipt);
    };
    for (const p of planned) for (const c of p.contexts) await gh.setStatus(sha, c.context, 'pending', 'Queued on Platinum', url);

    const conc = wf.doc.concurrency as string | { group?: string; 'cancel-in-progress'?: unknown } | undefined;
    const groupSrc = typeof conc === 'string' ? conc : conc?.group;
    const ctx = exprContext(ev, ref, wf, payload);
    const cancelSrc = typeof conc === 'object' ? conc['cancel-in-progress'] : false;
    let deploying = false; // set once run.ts reports stage `deploy`
    const run: Run = {
      event: ev.name,
      deploying: () => deploying,
      group: groupSrc ? `${REPO}|${interpolate(groupSrc, ctx)}` : null,
      cancelInProgress: typeof cancelSrc === 'string' ? Boolean(evaluate(cancelSrc.replace(/^\$\{\{|\}\}$/g, ''), ctx)) : cancelSrc === true,
      abort: new AbortController(),
      start: () => Promise.all(planned.map(p => new Promise<boolean>(resolve => {
        queue.push(async () => {
          receipt.status = 'running'; ledger.save(receipt);
          const ok = await runPlanned(p, AbortSignal.any([run.abort.signal, shutdown.signal, ...(cancelled ? [cancelled] : [])]), { ev, sha, ref, payload, environment, wf, runId, url, receipt, collect: jobs => results.push(...jobs), onDeploy: () => { deploying = true; } });
          // A one-unit run (every deployment and event bundle) records its
          // verdict before its slot frees, so a promotion of this SHA queued
          // behind it finds the receipt when it starts.
          if (planned.length === 1) settle([ok]);
          resolve(ok);
        });
        pump();
      }))).then(oks => { if (receipt.status !== 'completed') settle(oks); })
        .finally(() => keys.forEach(k => inFlight.delete(k))),
      supersede: async () => {
        keys.forEach(k => inFlight.delete(k));
        for (const p of planned) for (const c of p.contexts) await gh.setStatus(sha, c.context, 'error', 'Cancelled: a newer run replaced it', url).catch(() => {});
        log('superseded', { sha: sha.slice(0, 8), workflow: wf.path });
        ledger.save({ ...receipt, status: 'completed', conclusion: 'cancelled', completedAt: new Date().toISOString() });
      },
    };
    log('queued', { sha: sha.slice(0, 8), workflow: wf.path, units: planned.length, event: ev.name, group: run.group });
    admit(run);
    return runId;
  }
}

async function runPlanned(p: Planned, signal: AbortSignal, r: { ev: CiEvent; sha: string; ref: string; payload: Record<string, unknown>; environment: string | null; wf: Workflow; runId: string; url?: string; receipt: RunReceipt; collect: (jobs: JobResult[]) => void; onDeploy?: () => void }) {
  const { sha, wf, url } = r;
  const label = { sha: sha.slice(0, 8), workflow: wf.path, job: p.unit.job ?? '*', leg: p.unit.matrix };
  try {
    if (signal.aborted) {
      for (const c of p.contexts) await gh.setStatus(sha, c.context, 'error', 'Cancelled: a newer run replaced it', url);
      return false;
    }
    // Looked up when the unit starts, not when it was queued: main's own run
    // of this SHA may have finished while this one waited.
    const reused = honoursTestsReceipt(p.unit.workflows ?? [p.unit.workflow]) ? testsReceiptFor(ledger.all(), sha) : undefined;
    if (reused) {
      r.receipt.testsReceipt = reused.id;
      ledger.save(r.receipt);
      log('tests receipt', { ...label, receipt: reused.id, ref: reused.ref });
    }
    // No receipt: a deploying bundle proves the suite first, in lanes, and
    // then deploys on this run's own receipt (phases.ts).
    const testsFirst = !reused && p.unit.workflows && honoursTestsReceipt(p.unit.workflows) ? { receiptId: r.runId } : undefined;
    const note = reused ? `; tests passed in run ${reused.id.slice(0, 8)}` : '';
    for (const c of p.contexts) await gh.setStatus(sha, c.context, 'pending', `Running on Platinum${note}`, url);
    const t0 = Date.now();
    const { vars, secrets } = configFor(r.environment);
    const res = await runUnit(pt, {
      repo: REPO, sha, ref: r.ref, event: r.ev.name, payload: r.payload, unit: p.unit, cloneToken: CLONE_TOKEN,
      secrets: { GITHUB_TOKEN: CLONE_TOKEN, ...secrets, ...(r.ev.name !== 'pull_request' && PUBLIC_URL && process.env.CI_DISPATCH_TOKEN ? { PLATINUM_CI_TOKEN: process.env.CI_DISPATCH_TOKEN } : {}) },
      vars: { ...vars, ...(PUBLIC_URL ? { PLATINUM_CI_URL: PUBLIC_URL } : {}), ...(reused ? { [TESTS_RECEIPT_VAR]: reused.id } : {}) },
      size: runSize(p.unit.workflows, SIZE), signal, journal, lanes: LANES, jobSeconds, testsFirst,
      guests: GUESTS, guestBudget,
      onProgress: progress => {
        // From here the run deploys: a newer push no longer replaces it (groups.ts).
        if (progress.stage === 'deploy') r.onDeploy?.();
        log('progress', { ...label, ...progress });
      },
    });
    const secs = Math.round((Date.now() - t0) / 1000);
    // Which guest ran which units, when phase 1 used more than one.
    if (res.guests?.length) { r.receipt.guests = res.guests; ledger.save(r.receipt); }
    r.collect(res.jobs);
    recordSeconds(res.seconds);
    const legName = p.unit.matrix ? ` ${JSON.stringify(p.unit.matrix)}` : '';
    writeFileSync(join(DATA_DIR, 'logs', `${r.runId}-${p.unit.job ?? 'all'}${p.unit.matrix ? '-' + Object.values(p.unit.matrix).join('-').replace(/[^\w.-]/g, '_') : ''}.txt`),
      `${wf.path} ${p.unit.job ?? '(all jobs)'}${legName} @ ${sha}\n${res.error ?? ''}\n\n${res.log}`);
    for (const c of p.contexts) {
      // A per-job unit is one job (one matrix leg); a coupled unit reports
      // the workflow as a whole.
      const mine = res.jobs.filter(j => matchesResult(j, c.job, c.workflowName ?? '', c.name ?? '', c.matrix));
      const result = c.job === '*' ? (res.ok ? 'success' : 'failure')
        : mine.some(j => j.result === 'failure') ? 'failure'
        : mine.some(j => j.result === 'success') ? 'success'
        : mine.length ? mine[0].result : null;
      const state = res.cleanupError || res.cancelled ? 'error' : result === 'success' || result === 'skipped' ? 'success' : result ? 'failure' : 'error';
      const desc = res.cleanupError ? 'Cleanup failed; sandbox retained in retry ledger'
        : res.cancelled ? 'Cancelled: superseded, closed, or controller shutting down'
        : state === 'error' ? `Did not run: ${res.error ?? 'no result'}` : `${result} in ${secs}s on Platinum${note}`;
      await gh.setStatus(sha, c.context, state, desc, url);
    }
    log('finished', { ...label, ok: res.ok, secs, error: res.error });
    return res.ok;
  } catch (e) {
    log('run failed', { ...label, err: String(e).slice(0, 300) });
    for (const c of p.contexts) await gh.setStatus(sha, c.context, 'error', 'CI controller error', url).catch(() => {});
    return false;
  }
}

// ─── event sources ─────────────────────────────────────────────────────────

const STATE_FILE = join(DATA_DIR, 'state.json');
const state: { branches: Record<string, string>; before: Record<string, string>; pulls: Record<string, string>; tags?: Record<string, string>; lastCron?: string } =
  { branches: {}, before: {}, pulls: {}, ...(existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : {}) };
// Branch recovery uses commit statuses. PR recovery uses the durable run
// ledger, so restarting doesn't enqueue every historical open PR again.
let firstBranchPass = true;
let firstPullPass = true;
const saveState = () => { writeFileSync(STATE_FILE + '.tmp', JSON.stringify(state, null, 2)); renameSync(STATE_FILE + '.tmp', STATE_FILE); };

async function pollBranches() {
  for (const branch of BRANCHES) {
    const sha = await gh.branchHead(branch);
    if (!sha) continue;
    const seen = state.branches[branch];
    // First sight of a branch records its head without running anything, so
    // starting the controller never redeploys what is already deployed.
    if (!seen) { state.branches[branch] = sha; saveState(); continue; }
    if (seen === sha && !(firstBranchPass && state.before[branch])) continue;
    const before = seen === sha ? state.before[branch] : seen;
    // Workflows come from the changes since the last pipeline that RAN on this
    // branch, not since the previous head: a cancelled or superseded push must
    // not drop the workflows only its commit triggered (runs.ts pushChanges).
    // `before` in the payload stays the previous head, as GitHub sends it.
    const { base, changed } = await pushChanges(ledger.all(), `refs/heads/${branch}`, sha, (b, h) => gh.changedFiles(b, h));
    if (base !== before) log('push base', { branch, sha: sha.slice(0, 8), before: before?.slice(0, 8) ?? null, base: base?.slice(0, 8) ?? null, changed: changed?.length ?? 'unknown' });
    await schedule({ name: 'push', branch, changed }, sha, `refs/heads/${branch}`,
      { ref: `refs/heads/${branch}`, before, after: sha, repository: { full_name: REPO } },
      BRANCH_ENV[branch] ?? null);
    state.branches[branch] = sha;
    state.before[branch] = before;
    saveState();
  }
  firstBranchPass = false;
}

// GitHub creates no push event when more than three tags are pushed at once;
// polling sees every one. First sight records the existing tags without
// running anything, as for branches, so starting the controller never
// republishes a release.
async function pollTags() {
  const tags = await gh.tags();
  if (!state.tags) { state.tags = Object.fromEntries(tags.map(t => [t.name, t.sha])); saveState(); return; }
  for (const { name, sha } of tags) {
    if (state.tags[name] === sha) continue;
    const ev: CiEvent = { name: 'push', tag: name };
    if ((await workflowsAt(sha)).some(wf => workflowTriggered(wf.doc.on, ev))) {
      await schedule(ev, sha, `refs/tags/${name}`, { ref: `refs/tags/${name}`, before: state.tags[name] ?? '0'.repeat(40), after: sha, repository: { full_name: REPO } }, TAG_ENV);
    }
    state.tags[name] = sha;
    saveState();
  }
  // A deleted tag is forgotten: pushing it again is a new release attempt.
  const live = new Set(tags.map(t => t.name));
  let dropped = false;
  for (const k of Object.keys(state.tags)) if (!live.has(k)) { delete state.tags[k]; dropped = true; }
  if (dropped) saveState();
}

async function pollPulls() {
  const pulls = await gh.openPulls();
  const open = new Set<string>();
  for (const pr of pulls) {
    const key = String(pr.number);
    open.add(key);
    if (ONLY_PULLS && !ONLY_PULLS.has(key)) continue;
    // Only this repository's branches: a fork's code never gets the secrets.
    if (pr.head.repo?.full_name !== REPO) continue;
    if (pr.draft || !pr.labels?.some(label => label.name.toLowerCase() === 'ready-for-test')) {
      pullRuns.get(key)?.abort.abort();
      pullRuns.delete(key);
      // Forget admission, not its run receipt: a later label can retry the
      // same SHA. Unlabelled pushes never queue work or allocate a guest.
      if (state.pulls[key]) { delete state.pulls[key]; saveState(); }
      continue;
    }
    if (state.pulls[key] === pr.head.sha && !(firstPullPass && interruptedPulls.has(`refs/pull/${pr.number}/head|${pr.head.sha}`))) continue;
    pullRuns.get(key)?.abort.abort();
    const abort = new AbortController();
    pullRuns.set(key, { sha: pr.head.sha, abort });
    const action = state.pulls[key] ? 'synchronize' : 'opened';
    const changed = await gh.changedFiles(pr.base.ref, pr.head.sha).catch(() => null);
    await schedule({ name: 'pull_request', action, base: pr.base.ref, changed }, pr.head.sha, `refs/pull/${pr.number}/head`, {
      action, number: pr.number,
      pull_request: { number: pr.number, head: { sha: pr.head.sha, ref: pr.head.ref }, base: { sha: pr.base.sha, ref: pr.base.ref }, title: pr.title, user: pr.user, draft: pr.draft, labels: pr.labels },
      repository: { full_name: REPO },
    }, null, undefined, abort.signal);
    state.pulls[key] = pr.head.sha;
    saveState();
  }
  for (const k of Object.keys(state.pulls)) if (!open.has(k)) delete state.pulls[k];
  for (const [key, run] of pullRuns) if (!open.has(key)) {
    run.abort.abort();
    pullRuns.delete(key);
  }
  firstPullPass = false;
}

async function pollSchedule() {
  const now = new Date();
  now.setUTCSeconds(0, 0);
  const minute = now.toISOString();
  if (state.lastCron === minute) return;
  state.lastCron = minute;
  saveState();
  const branch = BRANCHES[0];
  if (!branch) return;
  const sha = await gh.branchHead(branch);
  if (!sha) return;
  const wfs = await workflowsAt(sha);
  for (const wf of wfs) {
    if (!workflowTriggered(wf.doc.on, { name: 'schedule', at: now })) continue;
    await schedule({ name: 'schedule', at: now }, sha, `refs/heads/${branch}`, { schedule: minute, repository: { full_name: REPO } }, scheduleEnvironment(branch, wf.doc.jobs), wf.path);
  }
}

// ─── HTTP: logs + manual dispatch ──────────────────────────────────────────

const server = Bun.serve({
  hostname: process.env.CI_BIND_HOST ?? '127.0.0.1',
  port: Number(process.env.CI_PORT ?? 8787),
  async fetch(req) {
    const url = new URL(req.url);
    const runMatch = url.pathname.match(/^\/runs\/([0-9a-f]{32})$/);
    if (runMatch) {
      const run = ledger.get(runMatch[1]);
      return run ? Response.json(run) : new Response('unknown run\n', { status: 404 });
    }
    // A run's link shows every finished job of that run; the unguessable run
    // id is the only key to it.
    const m = url.pathname.match(/^\/logs\/([0-9a-f]{32})$/);
    if (m) {
      const dir = join(DATA_DIR, 'logs');
      const files = readdirSync(dir).filter(f => f.startsWith(`${m[1]}-`)).sort();
      if (!files.length) return new Response('No job of this run has finished yet. Refresh when its status turns green or red.\n', { status: 404 });
      const body = files.map(f => readFileSync(join(dir, f), 'utf8')).join(`\n${'='.repeat(80)}\n\n`);
      return new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    if (url.pathname === '/dispatch' && req.method === 'POST') {
      if (shutdown.signal.aborted) return new Response('draining\n', { status: 503 });
      const token = process.env.CI_DISPATCH_TOKEN;
      if (!token || req.headers.get('authorization') !== `Bearer ${token}`) return new Response('unauthorized\n', { status: 401 });
      const body = await req.json() as { workflow: string; ref?: string; sha?: string; inputs?: Record<string, unknown> };
      const ref = body.ref ?? BRANCHES[0] ?? 'main';
      if (!/^(main|staging|prod)$/.test(ref) || !BRANCHES.includes(ref)) return new Response('dispatch requires a configured release branch\n', { status: 400 });
      const sha = await gh.branchHead(ref);
      if (!sha) return new Response('unknown ref\n', { status: 404 });
      if (body.sha && body.sha !== sha) return new Response('branch no longer names the requested SHA\n', { status: 409 });
      const wf = (await workflowsAt(sha)).find(w => w.path === body.workflow || w.path === `.github/workflows/${body.workflow}`);
      if (!wf) return new Response('unknown workflow\n', { status: 404 });
      let inputs: Record<string, unknown>, environment: string;
      try {
        inputs = dispatchInputs(wf.doc.on, body.inputs ?? {});
        environment = dispatchEnvironment(ref, inputs.environment);
      } catch (e) { return new Response(String(e) + '\n', { status: 400 }); }
      let defaults: Record<string, unknown> | undefined;
      try { defaults = dispatchInputs(wf.doc.on, {}); } catch { /* required inputs: a push never means the same */ }
      const active = joinableRun(ledger.all(), { sha, ref: `refs/heads/${ref}`, workflow: wf.path, inputs, defaults });
      if (active) log('dispatch joined', { sha: sha.slice(0, 8), workflow: wf.path, run: active.id, event: active.event });
      const id = active?.id ?? await schedule({ name: 'workflow_dispatch' }, sha, `refs/heads/${ref}`, { inputs, ref: `refs/heads/${ref}`, repository: { full_name: REPO } }, environment, wf.path);
      return id ? Response.json({ queued: true, sha, id }) : new Response('run was not queued\n', { status: 409 });
    }
    if (url.pathname === '/health') return Response.json({ running, queued: queue.length, guests: guestBudget.inUse });
    return new Response('not found\n', { status: 404 });
  },
});

log('platinum-ci up', { repo: REPO, branches: BRANCHES, maxConcurrent: MAX_CONCURRENT, guests: GUESTS, maxGuests: MAX_GUESTS, api: pt.apiUrl });
while (!shutdown.signal.aborted) {
  try { await journal.recover(pt); }
  catch (e) {
    // Cleanup takes priority over allocating replacement capacity.
    log('cleanup retry failed', { err: String(e) });
    await Bun.sleep(POLL_MS);
    continue;
  }
  for (const [name, poll] of [['branches', pollBranches], ['tags', pollTags], ['pulls', pollPulls], ['schedule', pollSchedule]] as const) {
    try { await poll(); } catch (e) { log(`poll ${name} failed`, { err: String(e).slice(0, 300) }); }
  }
  if (!shutdown.signal.aborted) await Bun.sleep(POLL_MS);
}
while (running || queue.length) await Bun.sleep(100);
await journal.recover(pt);
server.stop(true);
