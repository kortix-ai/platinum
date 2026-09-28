// Platinum CI: runs this repository's GitHub workflow files on Platinum
// sandboxes, with no GitHub Actions involved.
//
// Polls GitHub for new commits on the CI branches and on open pull requests,
// picks the workflows each event triggers from their own `on:` blocks, runs
// their jobs with act in fresh sandboxes (run.ts), and reports every job as a
// commit status named the way GitHub names the job's check ("api-unit",
// "go (hosts/host-agent)"), so required-check rules keep their names.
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
//   CI_DATA_DIR (./.ci-data)  logs + state
//   CI_PUBLIC_URL          base URL this controller is reachable at, for log links
//   CI_PORT (8787)         log server + POST /dispatch
//   CI_DISPATCH_TOKEN      bearer token for POST /dispatch (disabled when unset)
//   CI_BRANCHES (main,staging,prod), MAX_CONCURRENT (4), POLL_MS (30000)
//   CI_PULLS               only these PR numbers (comma list), for a canary
//   CI_PR_BACKFILL_HOURS (24)  a pull request seen for the first time is run only
//                          if it was updated this recently; older ones run on
//                          their next push
//   CI_CPU / CI_RAM_MB / CI_DISK_GB   sandbox size (template defaults otherwise)
//   CI_BATCH_SANDBOXES (3)  a pull request commit's jobs share at most this many
//                          sandboxes, run one after another in each; 0 = one
//                          sandbox per job. Sized by CI_BATCH_CPU (4),
//                          CI_BATCH_RAM_MB (16384), CI_BATCH_DISK_GB (40).
import { Platinum } from '../../packages/sdk-ts/src/index.ts';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { GitHub } from './github.ts';
import { workflowTriggered, type CiEvent } from './triggers.ts';
import { evaluate, interpolate } from './expr.ts';
import { matrixLegs, runBatch, runUnit, unitsFor, type RunOutput, type Unit } from './run.ts';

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
const PR_BACKFILL_MS = Number(process.env.CI_PR_BACKFILL_HOURS ?? 24) * 3_600_000;
const ONLY_PULLS = process.env.CI_PULLS ? new Set(process.env.CI_PULLS.split(',').map(s => s.trim())) : null;
const POLL_MS = Number(process.env.POLL_MS ?? 30_000);
const opt = (k: string) => (process.env[k] ? Number(process.env[k]) : undefined);
const SIZE = { cpu: opt('CI_CPU'), ramMb: opt('CI_RAM_MB'), diskGb: opt('CI_DISK_GB') };
const BATCH = Number(process.env.CI_BATCH_SANDBOXES ?? 3);
const BATCH_SIZE = { cpu: opt('CI_BATCH_CPU') ?? 4, ramMb: opt('CI_BATCH_RAM_MB') ?? 16384, diskGb: opt('CI_BATCH_DISK_GB') ?? 40 };
// A pending status from before this process started belongs to a run a
// restart abandoned: nothing will ever finish it.
const PROCESS_START = Date.now();
// Branch pushes map to GitHub Environments the way the deploy workflows do.
const BRANCH_ENV: Record<string, string> = { main: 'Development', staging: 'Staging', prod: 'Production' };

mkdirSync(join(DATA_DIR, 'logs'), { recursive: true });
const log = (msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra }));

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
  return {
    vars: { ...readEnvFile('vars.env'), ...(environment ? readEnvFile(`${environment}.vars.env`) : {}) },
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

type Planned = { unit: Unit; workflow: Workflow; contexts: Array<{ context: string; job: string; matrix: Record<string, unknown> }> };

// Pull request checks keep GitHub's bare job names, which the branch rules
// require. Everything else is tagged with where it ran: the same commit is
// deployed once per branch it is promoted to, and a manual or scheduled run
// must not overwrite a PR check on the same commit.
function suffixFor(ev: CiEvent): string {
  switch (ev.name) {
    case 'pull_request': return '';
    case 'push': return ` @ ${ev.branch}`;
    default: return ` (${ev.name})`;
  }
}

function plan(wf: Workflow, all: Workflow[], suffix: string): Planned[] {
  const resolve = (path: string) => all.find(w => w.path === path)?.doc;
  return unitsFor(wf.path, wf.doc, resolve).map(unit => {
    const jobs = unit.job ? [[unit.job, wf.doc.jobs![unit.job]] as const] : Object.entries(wf.doc.jobs ?? {});
    const contexts = unit.job
      ? jobs.flatMap(([id, j]) => contextsFor(id, j, unit.matrix).map(c => ({ ...c, job: id })))
      // Coupled workflows report as one check: their inner jobs (reusable
      // calls included) have no stable per-job name to require.
      : [{ context: wf.doc.name ?? wf.path, job: '*', matrix: {} }];
    return { unit, workflow: wf, contexts: contexts.map(c => ({ ...c, context: c.context + suffix })) };
  });
}

const queue: Array<() => Promise<void>> = [];
let running = 0;
const inFlight = new Set<string>(); // sha + workflow + job + leg: no double-scheduling within a process

function pump() {
  while (running < MAX_CONCURRENT && queue.length) {
    running++;
    void queue.shift()!().finally(() => { running--; pump(); });
  }
}

// One triggered workflow on one commit. Its units only enter the sandbox
// queue once its concurrency group lets it start.
type Run = {
  group: string | null;
  cancelInProgress: boolean;
  abort: AbortController;
  start: () => Promise<void>; // resolves when every unit has finished
  supersede: () => Promise<void>; // report never-started units as cancelled
};

// GitHub's concurrency rules: one run per group at a time and at most one
// waiting; a newer run replaces the waiting one, and with cancel-in-progress
// it also stops the running one. This is what keeps two rolls of the same
// fleet from ever overlapping.
const groups = new Map<string, { running?: Run; pending?: Run }>();

function admit(run: Run) {
  if (!run.group) { void run.start(); return; }
  const g = groups.get(run.group) ?? {};
  groups.set(run.group, g);
  if (g.running) {
    if (g.pending) void g.pending.supersede();
    g.pending = run;
    if (run.cancelInProgress) g.running.abort.abort();
    return;
  }
  g.running = run;
  void run.start().finally(() => {
    g.running = undefined;
    const next = g.pending;
    g.pending = undefined;
    if (next) admit(next); else groups.delete(run.group!);
  });
}

function exprContext(ev: CiEvent, ref: string, wf: Workflow, payload: Record<string, unknown>) {
  const inputs = (payload.inputs ?? {}) as Record<string, unknown>;
  const refName = ref.replace(/^refs\/(heads|tags)\//, '');
  return { github: { ref, ref_name: refName, workflow: wf.doc.name ?? wf.path, event_name: ev.name, event: payload, repository: REPO }, inputs };
}

async function schedule(ev: CiEvent, sha: string, ref: string, payload: Record<string, unknown>, environment: string | null, onlyWorkflow?: string) {
  const [wfs, existing] = await Promise.all([workflowsAt(sha), gh.statuses(sha)]);
  // A pull request commit's per-job units, from every workflow it triggers,
  // share a few sandboxes instead of one each.
  const batching = ev.name === 'pull_request' && BATCH > 0;
  const batchRunId = randomBytes(16).toString('hex');
  const batchUrl = PUBLIC_URL ? `${PUBLIC_URL}/logs/${batchRunId}` : undefined;
  const batchItems: BatchItem[] = [];
  const latest = new Map<string, { state: string; created_at: string }>();
  for (const s of existing) if (!latest.has(s.context)) latest.set(s.context, s); // newest first
  for (const wf of wfs) {
    if (onlyWorkflow ? wf.path !== onlyWorkflow && !wf.path.endsWith(`/${onlyWorkflow}`) : !workflowTriggered(wf.doc.on, ev)) continue;
    const suffix = suffixFor(ev);
    // The key carries the suffix: the same commit running on main must not
    // hide its promotion to staging.
    const keyOf = (p: Planned) => `${sha}|${suffix}|${wf.path}|${p.unit.job ?? '*'}|${JSON.stringify(p.unit.matrix ?? {})}`;
    const abandoned: Planned[] = [];
    const planned = plan(wf, wfs, suffix).filter(p => {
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
      // Manual and scheduled runs always run; commit-driven ones run once per commit.
      return !done || ev.name === 'workflow_dispatch' || ev.name === 'schedule';
    });
    for (const p of abandoned) {
      for (const c of p.contexts) await gh.setStatus(sha, c.context, 'error', 'Abandoned: the CI controller restarted mid-run; dispatch to retry');
      log('abandoned', { sha: sha.slice(0, 8), workflow: wf.path, job: p.unit.job ?? '*' });
    }
    if (!planned.length) continue;

    const batched = batching && planned.every(p => p.unit.job);
    const runId = batched ? batchRunId : randomBytes(16).toString('hex');
    const url = PUBLIC_URL ? `${PUBLIC_URL}/logs/${runId}` : undefined;
    const keys = planned.map(keyOf);
    keys.forEach(k => inFlight.add(k));
    for (const p of planned) for (const c of p.contexts) await gh.setStatus(sha, c.context, 'pending', 'Queued on Platinum', url);
    if (batched) {
      batchItems.push(...planned.map(p => ({ p, wf, key: keyOf(p) })));
      continue;
    }

    const conc = wf.doc.concurrency as string | { group?: string; 'cancel-in-progress'?: unknown } | undefined;
    const groupSrc = typeof conc === 'string' ? conc : conc?.group;
    const ctx = exprContext(ev, ref, wf, payload);
    const cancelSrc = typeof conc === 'object' ? conc['cancel-in-progress'] : false;
    const run: Run = {
      group: groupSrc ? `${REPO}|${interpolate(groupSrc, ctx)}` : null,
      cancelInProgress: typeof cancelSrc === 'string' ? Boolean(evaluate(cancelSrc.replace(/^\$\{\{|\}\}$/g, ''), ctx)) : cancelSrc === true,
      abort: new AbortController(),
      start: () => Promise.all(planned.map(p => new Promise<void>(resolve => {
        queue.push(() => runPlanned(p, run.abort.signal, { ev, sha, ref, payload, environment, wf, runId, url }).finally(resolve));
        pump();
      }))).then(() => {}).finally(() => keys.forEach(k => inFlight.delete(k))),
      supersede: async () => {
        keys.forEach(k => inFlight.delete(k));
        for (const p of planned) for (const c of p.contexts) await gh.setStatus(sha, c.context, 'error', 'Cancelled: a newer run replaced it', url).catch(() => {});
        log('superseded', { sha: sha.slice(0, 8), workflow: wf.path });
      },
    };
    log('queued', { sha: sha.slice(0, 8), workflow: wf.path, units: planned.length, event: ev.name, group: run.group });
    admit(run);
  }
  if (batchItems.length) admit(batchRun(ev, sha, ref, payload, environment, batchItems, batchRunId, batchUrl));
}

type BatchItem = { p: Planned; wf: Workflow; key: string };

const durationKey = (i: BatchItem) => `${i.wf.path}|${i.p.unit.job}|${JSON.stringify(i.p.unit.matrix ?? {})}`;

// Longest job first onto the least loaded sandbox, by each job's last run
// time: the sandboxes then finish at about the same time.
function binsFor(items: BatchItem[]): BatchItem[][] {
  const bins = Array.from({ length: Math.min(BATCH, items.length) }, () => ({ load: 0, items: [] as BatchItem[] }));
  const est = (i: BatchItem) => state.durations[durationKey(i)] ?? 120;
  for (const item of [...items].sort((a, b) => est(b) - est(a))) {
    const bin = bins.reduce((m, b) => (b.load < m.load ? b : m));
    bin.items.push(item);
    bin.load += est(item);
  }
  return bins.map(b => b.items);
}

// All of a pull request commit's batched jobs as one run. A newer commit on
// the same pull request cancels it, like the workflows' own
// cancel-in-progress groups do.
function batchRun(ev: CiEvent, sha: string, ref: string, payload: Record<string, unknown>, environment: string | null, items: BatchItem[], runId: string, url?: string): Run {
  const run: Run = {
    group: `${REPO}|pull_request|${String(payload.number)}`,
    cancelInProgress: true,
    abort: new AbortController(),
    start: () => Promise.all(binsFor(items).map(bin => new Promise<void>(resolve => {
      queue.push(async () => {
        const { vars, secrets } = configFor(environment);
        await runBatch(pt, {
          repo: REPO, sha, ref, event: ev.name, payload, cloneToken: CLONE_TOKEN,
          secrets: { GITHUB_TOKEN: CLONE_TOKEN, ...secrets }, vars, size: BATCH_SIZE, signal: run.abort.signal,
        }, bin.map(i => i.p.unit), {
          start: async i => {
            for (const c of bin[i].p.contexts) await gh.setStatus(sha, c.context, 'pending', 'Running on Platinum', url).catch(() => {});
          },
          done: async (i, out, secs) => {
            if (!out.cancelled && secs > 0) {
              const k = durationKey(bin[i]);
              state.durations[k] = Math.round(state.durations[k] ? (state.durations[k] + secs) / 2 : secs);
              saveState();
            }
            await report(bin[i].p, bin[i].wf, sha, runId, url, out, secs);
          },
        }).finally(resolve);
      });
      pump();
    }))).then(() => {}).finally(() => items.forEach(i => inFlight.delete(i.key))),
    supersede: async () => {
      items.forEach(i => inFlight.delete(i.key));
      for (const i of items) for (const c of i.p.contexts) await gh.setStatus(sha, c.context, 'error', 'Cancelled: a newer run replaced it', url).catch(() => {});
      log('superseded', { sha: sha.slice(0, 8), batch: items.length });
    },
  };
  log('queued', { sha: sha.slice(0, 8), batch: items.length, sandboxes: Math.min(BATCH, items.length), event: ev.name, group: run.group });
  return run;
}

async function runPlanned(p: Planned, signal: AbortSignal, r: { ev: CiEvent; sha: string; ref: string; payload: Record<string, unknown>; environment: string | null; wf: Workflow; runId: string; url?: string }) {
  const { sha, wf, url } = r;
  const label = { sha: sha.slice(0, 8), workflow: wf.path, job: p.unit.job ?? '*', leg: p.unit.matrix };
  try {
    if (signal.aborted) {
      for (const c of p.contexts) await gh.setStatus(sha, c.context, 'error', 'Cancelled: a newer run replaced it', url);
      return;
    }
    for (const c of p.contexts) await gh.setStatus(sha, c.context, 'pending', 'Running on Platinum', url);
    const t0 = Date.now();
    const { vars, secrets } = configFor(r.environment);
    const res = await runUnit(pt, {
      repo: REPO, sha, ref: r.ref, event: r.ev.name, payload: r.payload, unit: p.unit, cloneToken: CLONE_TOKEN,
      secrets: { GITHUB_TOKEN: CLONE_TOKEN, ...secrets }, vars, size: SIZE, signal,
    });
    await report(p, wf, sha, r.runId, url, res, Math.round((Date.now() - t0) / 1000));
  } catch (e) {
    log('run failed', { ...label, err: String(e).slice(0, 300) });
    for (const c of p.contexts) await gh.setStatus(sha, c.context, 'error', 'CI controller error', url).catch(() => {});
  }
}

// Writes a unit's log and posts its final status for each of its checks.
async function report(p: Planned, wf: Workflow, sha: string, runId: string, url: string | undefined, res: RunOutput, secs: number) {
  const legName = p.unit.matrix ? ` ${JSON.stringify(p.unit.matrix)}` : '';
  writeFileSync(join(DATA_DIR, 'logs', `${runId}-${p.unit.job ?? 'all'}${p.unit.matrix ? '-' + Object.values(p.unit.matrix).join('-').replace(/[^\w.-]/g, '_') : ''}.txt`),
    `${wf.path} ${p.unit.job ?? '(all jobs)'}${legName} @ ${sha}\n${res.error ?? ''}\n\n${res.log}`);
  for (const c of p.contexts) {
    // A per-job unit is one job (one matrix leg); a coupled unit reports
    // the workflow as a whole.
    const mine = p.unit.job ? res.jobs.filter(j => j.job === c.job) : [];
    const result = !p.unit.job ? (res.ok ? 'success' : 'failure')
      : mine.some(j => j.result === 'failure') ? 'failure'
      : mine.some(j => j.result === 'success') ? 'success'
      : mine.length ? mine[0].result : null;
    const state = res.cancelled ? 'error' : result === 'success' || result === 'skipped' ? 'success' : result ? 'failure' : 'error';
    const desc = res.cancelled ? 'Cancelled: a newer run replaced it'
      : state === 'error' ? `Did not run: ${res.error ?? 'no result'}` : `${result} in ${secs}s on Platinum`;
    await gh.setStatus(sha, c.context, state, desc, url).catch(e => log('status failed', { context: c.context, err: String(e).slice(0, 200) }));
  }
  log('finished', { sha: sha.slice(0, 8), workflow: wf.path, job: p.unit.job ?? '*', leg: p.unit.matrix, ok: res.ok, secs, error: res.error });
}

// ─── event sources ─────────────────────────────────────────────────────────

const STATE_FILE = join(DATA_DIR, 'state.json');
const state: { branches: Record<string, string>; before: Record<string, string>; pulls: Record<string, string>; durations: Record<string, number>; lastCron?: string } =
  { branches: {}, before: {}, pulls: {}, durations: {}, ...(existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : {}) };
// The first poll after a start reschedules every head it already knows: the
// commit statuses decide what is done, and what a restart abandoned gets
// picked up instead of staying pending forever.
let firstBranchPass = true;
let firstPullPass = true;
const saveState = () => writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));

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
    const changed = await gh.changedFiles(before, sha).catch(() => null);
    await schedule({ name: 'push', branch, changed }, sha, `refs/heads/${branch}`,
      { ref: `refs/heads/${branch}`, before, after: sha, repository: { full_name: REPO } },
      BRANCH_ENV[branch] ?? null);
    state.branches[branch] = sha;
    state.before[branch] = before;
    saveState();
  }
  firstBranchPass = false;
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
    if (state.pulls[key] === pr.head.sha && !firstPullPass) continue;
    // Starting on a repository with a backlog of open pull requests must not
    // queue all of them at once: a stale one is recorded and runs on its next
    // push.
    if (!state.pulls[key] && Date.now() - Date.parse(pr.updated_at) > PR_BACKFILL_MS) {
      state.pulls[key] = pr.head.sha;
      saveState();
      continue;
    }
    const action = state.pulls[key] ? 'synchronize' : 'opened';
    const changed = await gh.changedFiles(pr.base.ref, pr.head.sha).catch(() => null);
    await schedule({ name: 'pull_request', action, base: pr.base.ref, changed }, pr.head.sha, `refs/pull/${pr.number}/head`, {
      action, number: pr.number,
      pull_request: { number: pr.number, head: { sha: pr.head.sha, ref: pr.head.ref }, base: { sha: pr.base.sha, ref: pr.base.ref }, title: pr.title, user: pr.user },
      repository: { full_name: REPO },
    }, null);
    state.pulls[key] = pr.head.sha;
    saveState();
  }
  for (const k of Object.keys(state.pulls)) if (!open.has(k)) delete state.pulls[k];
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
    await schedule({ name: 'schedule', at: now }, sha, `refs/heads/${branch}`, { schedule: minute, repository: { full_name: REPO } }, null, wf.path);
  }
}

// ─── HTTP: logs + manual dispatch ──────────────────────────────────────────

Bun.serve({
  port: Number(process.env.CI_PORT ?? 8787),
  async fetch(req) {
    const url = new URL(req.url);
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
      const token = process.env.CI_DISPATCH_TOKEN;
      if (!token || req.headers.get('authorization') !== `Bearer ${token}`) return new Response('unauthorized\n', { status: 401 });
      const body = await req.json() as { workflow: string; ref?: string; inputs?: Record<string, string> };
      const ref = body.ref ?? BRANCHES[0] ?? 'main';
      const sha = /^[0-9a-f]{40}$/.test(ref) ? ref : await gh.branchHead(ref);
      if (!sha) return new Response('unknown ref\n', { status: 404 });
      const environment = body.inputs?.environment ?? BRANCH_ENV[ref] ?? null;
      await schedule({ name: 'workflow_dispatch' }, sha, `refs/heads/${ref}`, { inputs: body.inputs ?? {}, ref: `refs/heads/${ref}`, repository: { full_name: REPO } }, environment, body.workflow);
      return Response.json({ queued: true, sha });
    }
    if (url.pathname === '/health') return Response.json({ running, queued: queue.length });
    return new Response('not found\n', { status: 404 });
  },
});

log('platinum-ci up', { repo: REPO, branches: BRANCHES, maxConcurrent: MAX_CONCURRENT, api: pt.apiUrl });
for (;;) {
  for (const [name, poll] of [['branches', pollBranches], ['pulls', pollPulls], ['schedule', pollSchedule]] as const) {
    try { await poll(); } catch (e) { log(`poll ${name} failed`, { err: String(e).slice(0, 300) }); }
  }
  await Bun.sleep(POLL_MS);
}
