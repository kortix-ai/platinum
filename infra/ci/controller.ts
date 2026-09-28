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
//   CI_CPU / CI_RAM_MB / CI_DISK_GB   sandbox size (template defaults otherwise)
import { Platinum } from '../../packages/sdk-ts/src/index.ts';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { GitHub } from './github.ts';
import { workflowTriggered, type CiEvent } from './triggers.ts';
import { matrixLegs, runUnit, unitsFor, type Unit } from './run.ts';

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
// A pending status older than this belongs to a run a restart abandoned.
const STALE_PENDING_MS = 2 * 60 * 60_000;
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

type Workflow = { path: string; doc: { name?: string; on?: unknown; jobs?: Record<string, Record<string, unknown>> } };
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

function plan(wf: Workflow, suffix: string): Planned[] {
  return unitsFor(wf.path, wf.doc).map(unit => {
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
const inFlight = new Set<string>(); // sha + workflow + job: no double-scheduling within a process

function pump() {
  while (running < MAX_CONCURRENT && queue.length) {
    running++;
    void queue.shift()!().finally(() => { running--; pump(); });
  }
}

async function schedule(ev: CiEvent, sha: string, ref: string, payload: Record<string, unknown>, environment: string | null, onlyWorkflow?: string) {
  const [wfs, existing] = await Promise.all([workflowsAt(sha), gh.statuses(sha)]);
  const latest = new Map<string, { state: string; created_at: string }>();
  for (const s of existing) if (!latest.has(s.context)) latest.set(s.context, s); // newest first
  for (const wf of wfs) {
    if (onlyWorkflow ? wf.path !== onlyWorkflow && !wf.path.endsWith(`/${onlyWorkflow}`) : !workflowTriggered(wf.doc.on, ev)) continue;
    for (const p of plan(wf, suffixFor(ev))) {
      const key = `${sha}|${wf.path}|${p.unit.job ?? '*'}|${JSON.stringify(p.unit.matrix ?? {})}`;
      if (inFlight.has(key)) continue;
      const done = p.contexts.every(c => {
        const s = latest.get(c.context);
        return s && !(s.state === 'pending' && Date.now() - Date.parse(s.created_at) > STALE_PENDING_MS);
      });
      // Manual and scheduled runs always run; commit-driven ones run once per commit.
      if (done && ev.name !== 'workflow_dispatch' && ev.name !== 'schedule') continue;
      inFlight.add(key);
      const runId = randomBytes(16).toString('hex');
      const url = PUBLIC_URL ? `${PUBLIC_URL}/logs/${runId}` : undefined;
      for (const c of p.contexts) await gh.setStatus(sha, c.context, 'pending', 'Queued on Platinum', url);
      log('queued', { sha: sha.slice(0, 8), workflow: wf.path, job: p.unit.job ?? '*', event: ev.name });
      queue.push(async () => {
        try {
          for (const c of p.contexts) await gh.setStatus(sha, c.context, 'pending', 'Running on Platinum', url);
          const t0 = Date.now();
          const { vars, secrets } = configFor(environment);
          const res = await runUnit(pt, {
            repo: REPO, sha, ref, event: ev.name, payload, unit: p.unit, cloneToken: CLONE_TOKEN,
            secrets: { GITHUB_TOKEN: CLONE_TOKEN, ...secrets }, vars, size: SIZE,
          });
          const secs = Math.round((Date.now() - t0) / 1000);
          writeFileSync(join(DATA_DIR, 'logs', `${runId}.txt`), `${wf.path} ${p.unit.job ?? '(all jobs)'} @ ${sha}\n${res.error ?? ''}\n\n${res.log}`);
          for (const c of p.contexts) {
            const r = p.unit.job
              ? res.jobs.find(j => j.job === c.job && Object.entries(c.matrix).every(([k, v]) => String(j.matrix[k]) === String(v)))
                ?? (Object.keys(c.matrix).length === 0 ? res.jobs.find(j => j.job === c.job) : undefined)
              : { result: res.ok ? 'success' : 'failure' };
            const state = r?.result === 'success' || r?.result === 'skipped' ? 'success' : r ? 'failure' : 'error';
            const desc = state === 'error' ? `Did not run: ${res.error ?? 'no result'}` : `${r!.result} in ${secs}s on Platinum`;
            await gh.setStatus(sha, c.context, state, desc, url);
          }
          log('finished', { sha: sha.slice(0, 8), workflow: wf.path, job: p.unit.job ?? '*', ok: res.ok, secs, error: res.error });
        } catch (e) {
          log('run failed', { sha: sha.slice(0, 8), workflow: wf.path, err: String(e).slice(0, 300) });
          for (const c of p.contexts) await gh.setStatus(sha, c.context, 'error', 'CI controller error', url).catch(() => {});
        } finally {
          inFlight.delete(key);
        }
      });
    }
  }
  pump();
}

// ─── event sources ─────────────────────────────────────────────────────────

const STATE_FILE = join(DATA_DIR, 'state.json');
const state: { branches: Record<string, string>; pulls: Record<string, string>; lastCron?: string } =
  existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : { branches: {}, pulls: {} };
const saveState = () => writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));

async function pollBranches() {
  for (const branch of BRANCHES) {
    const sha = await gh.branchHead(branch);
    if (!sha || state.branches[branch] === sha) continue;
    const before = state.branches[branch];
    // First sight of a branch records its head without running anything, so
    // starting the controller never redeploys what is already deployed.
    if (!before) { state.branches[branch] = sha; saveState(); continue; }
    const changed = await gh.changedFiles(before, sha).catch(() => null);
    await schedule({ name: 'push', branch, changed }, sha, `refs/heads/${branch}`,
      { ref: `refs/heads/${branch}`, before, after: sha, repository: { full_name: REPO } },
      BRANCH_ENV[branch] ?? null);
    state.branches[branch] = sha;
    saveState();
  }
}

async function pollPulls() {
  const pulls = await gh.openPulls();
  const open = new Set<string>();
  for (const pr of pulls) {
    const key = String(pr.number);
    open.add(key);
    if (ONLY_PULLS && !ONLY_PULLS.has(key)) continue;
    // Only this repository's branches: a fork's code never gets the secrets.
    if (pr.head.repo?.full_name !== REPO || state.pulls[key] === pr.head.sha) continue;
    const action = state.pulls[key] ? 'synchronize' : 'opened';
    const changed = (await gh.changedFiles(pr.base.ref, pr.head.sha).catch(() => null)) ?? [];
    await schedule({ name: 'pull_request', action, base: pr.base.ref, changed }, pr.head.sha, `refs/pull/${pr.number}/head`, {
      action, number: pr.number,
      pull_request: { number: pr.number, head: { sha: pr.head.sha, ref: pr.head.ref }, base: { sha: pr.base.sha, ref: pr.base.ref }, title: pr.title, user: pr.user },
      repository: { full_name: REPO },
    }, null);
    state.pulls[key] = pr.head.sha;
    saveState();
  }
  for (const k of Object.keys(state.pulls)) if (!open.has(k)) delete state.pulls[k];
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
    const m = url.pathname.match(/^\/logs\/([0-9a-f]{32})$/);
    if (m) {
      const p = join(DATA_DIR, 'logs', `${m[1]}.txt`);
      return existsSync(p) ? new Response(Bun.file(p), { headers: { 'content-type': 'text/plain; charset=utf-8' } })
        : new Response('Still running, or unknown run. Refresh when the status turns green or red.\n', { status: 404 });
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
