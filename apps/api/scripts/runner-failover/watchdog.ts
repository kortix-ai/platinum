// Runner failover watchdog: one tick of the decision loop
// (docs/internal/runner-failover.md).
//
// Every tick: probe the Platinum Runners readiness URL, scan the managed repos
// for jobs queued on a Platinum runner label for too long, update the bad/good
// streaks, then
//   normal   -> fallback  after `failAfter` bad ticks in a row (or
//                         `stuckFailAfter` when jobs are stuck): point the
//                         runner variables at GitHub-hosted labels, cancel the
//                         stuck runs and re-run them;
//   fallback -> normal    after `recoverAfter` good ticks in a row: put back
//                         the labels it changed, unless a human changed them.
// The state (mode, streaks, what was flipped, which runs were re-run) is one
// JSON value the caller persists between ticks.
//
// "A Platinum runner label" is exactly what the controller routes:
// runners/labels.ts parseLabel (the canonical prefix and the legacy one).

import { parseLabel } from '../../src/runners/labels.ts';
import { GitHub, type Job, type Run } from './github.ts';

export interface VarMap { [name: string]: { runner?: string; github: string } }

export interface Config {
  healthUrl: string;
  failAfter: number;
  stuckFailAfter: number;
  recoverAfter: number;
  stuckMinutes: number;
  maxRerunsPerTick: number;
  maxRunAttempt: number;
  healthTimeoutMs: number;
  cancelWaitSeconds: number;
  repos: string[];
  /** Also move private repos. Off: they wait for Platinum Runners, since GitHub-hosted minutes are billed there. */
  allowPrivate: boolean;
  variables: VarMap;
  repoVariables?: Record<string, VarMap>;
}

export const DEFAULT_HEALTH_URL = 'https://api.platinum.dev/v1/runners/readyz';

export const DEFAULTS: Omit<Config, 'repos' | 'variables'> = {
  healthUrl: DEFAULT_HEALTH_URL,
  failAfter: 2,
  stuckFailAfter: 1,
  recoverAfter: 6,
  stuckMinutes: 8,
  maxRerunsPerTick: 20,
  maxRunAttempt: 3,
  healthTimeoutMs: 10_000,
  cancelWaitSeconds: 30,
  allowPrivate: false,
};

/** A label the Platinum Runners controller would pick up. */
export const isRunnerLabel = (label: string): boolean => parseLabel(label) !== null;

export interface PendingRerun { id: number; failedOnly: boolean }

export interface State {
  version: 1;
  mode: 'normal' | 'fallback';
  /** Set while the transitions are only simulated (dry run). */
  simulated?: boolean;
  badStreak: number;
  goodStreak: number;
  changedAt?: string;
  lastTickAt?: string;
  /** repo -> variable -> the value it had (restored on failback) and the one written. */
  flipped: Record<string, Record<string, { from: string; to: string }>>;
  /** Runs cancelled but not yet re-run (the cancel had not landed). */
  pending: Record<string, PendingRerun[]>;
  /** Runs the watchdog already re-ran: never twice. Bounded. */
  rerun: Record<string, number[]>;
  /** The warnings last sent to the webhook, so a lasting problem is sent once. */
  lastNotice?: string;
}

export const freshState = (): State => ({ version: 1, mode: 'normal', badStreak: 0, goodStreak: 0, flipped: {}, pending: {}, rerun: {} });

export function parseState(raw: string | null | undefined): State {
  if (!raw) return freshState();
  try {
    const s = JSON.parse(raw);
    if (s?.version !== 1) return freshState();
    return { ...freshState(), ...s };
  } catch {
    return freshState();
  }
}

export interface StuckRun {
  repo: string;
  run: Run;
  runnerQueued: Job[];
  oldestMinutes: number;
  /** Some job of the run is running or finished: re-run only failed/cancelled jobs. */
  partial: boolean;
  /** A job is running on a Platinum runner right now: leave the run alone. */
  runnerRunning: boolean;
}

export interface Report {
  dryRun: boolean;
  enabled: boolean;
  healthy: boolean;
  readyz: string;
  stuck: StuckRun[];
  scanErrors: string[];
  modeBefore: State['mode'];
  modeAfter: State['mode'];
  transition: 'failover' | 'failback' | null;
  /** What it did, or would do in a dry run. */
  actions: string[];
  /** Things a human should look at: edited variables, odd re-runs, errors. */
  warnings: string[];
}

export interface Deps {
  gh: GitHub;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

export interface TickOptions { dryRun: boolean; enabled: boolean }

const RERUN_MEMORY = 200;

export function varsFor(cfg: Config, repo: string): VarMap {
  return { ...cfg.variables, ...(cfg.repoVariables?.[repo] ?? {}) };
}

/**
 * The readiness URL must answer 2xx with {"ok":true} (GET /v1/runners/readyz,
 * runners/ops/status.ts readiness). Two tries so one dropped packet is not a bad tick.
 */
export async function probe(cfg: Config, fetchImpl: typeof fetch): Promise<{ ok: boolean; detail: string }> {
  let detail = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchImpl(cfg.healthUrl, { signal: AbortSignal.timeout(cfg.healthTimeoutMs) });
      const body = await res.text();
      let ok = false;
      try { ok = res.ok && JSON.parse(body)?.ok === true; } catch { /* not JSON */ }
      if (ok) return { ok: true, detail: `${res.status} ok` };
      detail = `${res.status} ${body.slice(0, 120)}`;
    } catch (e) {
      detail = (e as Error).message;
    }
  }
  return { ok: false, detail };
}

/** Runs in the managed repos that have a job queued on a Platinum runner label. */
export async function scan(cfg: Config, gh: GitHub, now: Date): Promise<{ runs: StuckRun[]; errors: string[] }> {
  const runs: StuckRun[] = [];
  const errors: string[] = [];
  const onRunner = (j: Job) => j.labels.some(isRunnerLabel);
  for (const repo of cfg.repos) {
    try {
      const candidates = [...(await gh.listRuns(repo, 'queued')), ...(await gh.listRuns(repo, 'in_progress'))];
      for (const run of candidates) {
        const jobs = await gh.listJobs(repo, run.id);
        const runnerQueued = jobs.filter((j) => j.status === 'queued' && onRunner(j));
        if (runnerQueued.length === 0) continue;
        const oldest = Math.min(...runnerQueued.map((j) => Date.parse(j.created_at)));
        runs.push({
          repo,
          run,
          runnerQueued,
          oldestMinutes: (now.getTime() - oldest) / 60_000,
          partial: jobs.some((j) => j.status === 'in_progress' || j.status === 'completed'),
          runnerRunning: jobs.some((j) => j.status === 'in_progress' && onRunner(j)),
        });
      }
    } catch (e) {
      errors.push(`${repo}: ${(e as Error).message}`);
    }
  }
  return { runs, errors };
}

export async function tick(cfg: Config, state: State, opts: TickOptions, deps: Deps): Promise<{ state: State; report: Report }> {
  const now = (deps.now ?? (() => new Date()))();
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const { gh } = deps;
  const dry = opts.dryRun;

  // A state left by dry runs must not drive real actions: start over.
  if (!dry && state.simulated) state = freshState();
  state = structuredClone(state);

  const health = await probe(cfg, deps.fetchImpl ?? fetch);
  const { runs: queued, errors: scanErrors } = await scan(cfg, gh, now);
  const stuck = queued.filter((s) => s.oldestMinutes >= cfg.stuckMinutes);
  const healthy = health.ok && stuck.length === 0;

  const report: Report = {
    dryRun: dry, enabled: opts.enabled, healthy, readyz: health.detail, stuck, scanErrors,
    modeBefore: state.mode, modeAfter: state.mode, transition: null, actions: [], warnings: [...scanErrors],
  };
  if (!opts.enabled) return { state, report }; // observe only; the caller does not persist

  if (healthy) { state.goodStreak++; state.badStreak = 0; } else { state.badStreak++; state.goodStreak = 0; }
  state.lastTickAt = now.toISOString();
  const act = (s: string) => report.actions.push(dry ? `[dry run] would ${s}` : s);

  // Only these repos are moved to GitHub-hosted runners; the rest are watched.
  const movable = state.mode === 'fallback' || !healthy ? await movableRepos(cfg, gh, report) : [];

  if (state.mode === 'normal') {
    const due = state.badStreak >= cfg.failAfter || (stuck.length > 0 && state.badStreak >= cfg.stuckFailAfter);
    if (!healthy && due) {
      report.transition = 'failover';
      state.mode = 'fallback';
      state.changedAt = now.toISOString();
      if (dry) state.simulated = true;
      await flipToGitHub(cfg, movable, state, gh, dry, act, report);
    }
  } else if (healthy && state.goodStreak >= cfg.recoverAfter) {
    report.transition = 'failback';
    await restoreRunnerLabels(state, gh, dry, act, report);
    // Only leave fallback once every recorded variable is settled; a failed
    // restore stays recorded and the next tick retries it.
    if (Object.keys(state.flipped).length === 0) {
      state.mode = 'normal';
      state.changedAt = now.toISOString();
      state.pending = {};
      if (dry) state.simulated = true;
    }
  }

  // In fallback (including the tick that entered it): every run waiting on a
  // Platinum runner label, stuck or not, is moved to the new labels; Platinum
  // Runners was judged unable to take it.
  if (state.mode === 'fallback') {
    await rerunPending(state, gh, dry, act, report);
    await moveStuckRuns(cfg, state, queued.filter((s) => movable.includes(s.repo)), gh, dry, act, report, sleep);
  }

  report.modeAfter = state.mode;
  return { state, report };
}

type Act = (s: string) => void;

/** Public repos, or every repo with allowPrivate. A repo whose visibility cannot be read is not moved. */
async function movableRepos(cfg: Config, gh: GitHub, report: Report): Promise<string[]> {
  if (cfg.allowPrivate) return cfg.repos;
  const out: string[] = [];
  for (const repo of cfg.repos) {
    let priv: boolean;
    try { priv = await gh.isPrivate(repo); } catch (e) { report.warnings.push(`${repo}: cannot read its visibility, not moving it: ${(e as Error).message}`); continue; }
    if (priv) report.warnings.push(`${repo} is private: GitHub-hosted minutes are billed there, so it waits for Platinum Runners`);
    else out.push(repo);
  }
  return out;
}

async function flipToGitHub(cfg: Config, repos: string[], state: State, gh: GitHub, dry: boolean, act: Act, report: Report) {
  for (const repo of repos) {
    for (const [name, map] of Object.entries(varsFor(cfg, repo))) {
      let current: string | null;
      try { current = await gh.getVariable(repo, name); } catch (e) { report.warnings.push(`${repo} ${name}: ${(e as Error).message}`); continue; }
      if (current === null) continue; // not used by this repo
      if (!isRunnerLabel(current)) {
        report.actions.push(`left ${repo} ${name}=${current} (not a Platinum runner label)`);
        continue;
      }
      if (map.runner && current !== map.runner) report.warnings.push(`${repo} ${name} is ${current}, config expects ${map.runner}; ${current} will be restored`);
      act(`set ${repo} ${name}: ${current} -> ${map.github}`);
      if (!dry) {
        try { await gh.updateVariable(repo, name, map.github); } catch (e) { report.warnings.push(`${repo} ${name}: ${(e as Error).message}`); continue; }
      }
      (state.flipped[repo] ??= {})[name] = { from: current, to: map.github };
    }
  }
}

async function restoreRunnerLabels(state: State, gh: GitHub, dry: boolean, act: Act, report: Report) {
  for (const [repo, vars] of Object.entries(state.flipped)) {
    for (const [name, { from, to }] of Object.entries(vars)) {
      let current: string | null = to; // a dry run never wrote it
      if (!dry) {
        try { current = await gh.getVariable(repo, name); } catch (e) { report.warnings.push(`${repo} ${name}: ${(e as Error).message}; will retry`); continue; }
      }
      if (current !== to) {
        report.warnings.push(`${repo} ${name} was changed by someone during the fallback (now ${current ?? 'deleted'}, watchdog set ${to}); left as is, not restoring ${from}`);
        delete vars[name];
        continue;
      }
      act(`set ${repo} ${name}: ${to} -> ${from}`);
      if (!dry) {
        try { await gh.updateVariable(repo, name, from); } catch (e) { report.warnings.push(`${repo} ${name}: ${(e as Error).message}; will retry`); continue; }
      }
      delete vars[name];
    }
    if (Object.keys(vars).length === 0) delete state.flipped[repo];
  }
  if (Object.keys(state.flipped).length > 0) report.warnings.push('some variables could not be restored; staying in fallback, the next tick retries');
}

function remember(state: State, repo: string, id: number) {
  const list = (state.rerun[repo] ??= []);
  list.push(id);
  if (list.length > RERUN_MEMORY) list.splice(0, list.length - RERUN_MEMORY);
}

async function rerunPending(state: State, gh: GitHub, dry: boolean, act: Act, report: Report) {
  for (const [repo, list] of Object.entries(state.pending)) {
    const left: PendingRerun[] = [];
    for (const p of list) {
      try {
        const run = await gh.getRun(repo, p.id);
        if (run.status !== 'completed') { left.push(p); continue; }
        act(`re-run ${repo} run ${p.id}${p.failedOnly ? ' (failed and cancelled jobs)' : ''}`);
        if (!dry) await gh.rerun(repo, p.id, p.failedOnly);
        remember(state, repo, p.id);
      } catch (e) {
        report.warnings.push(`${repo} run ${p.id}: ${(e as Error).message}`);
      }
    }
    if (left.length) state.pending[repo] = left; else delete state.pending[repo];
  }
}

async function moveStuckRuns(cfg: Config, state: State, stuck: StuckRun[], gh: GitHub, dry: boolean, act: Act, report: Report, sleep: (ms: number) => Promise<void>) {
  const cancelled: Array<{ repo: string; p: PendingRerun }> = [];
  let budget = cfg.maxRerunsPerTick;
  for (const s of [...stuck].sort((a, b) => b.oldestMinutes - a.oldestMinutes)) {
    const id = s.run.id;
    const label = `${s.repo} run ${id}${s.run.name ? ` (${s.run.name})` : ''}`;
    if (state.rerun[s.repo]?.includes(id)) {
      // Re-run once already and still queued on a Platinum runner label: the
      // job's label is not from a variable, or the re-run kept the old one.
      report.warnings.push(`${label} was re-run by the watchdog and is still queued on ${s.runnerQueued[0]!.labels.join(',')}; not touching it again`);
      continue;
    }
    if (state.pending[s.repo]?.some((p) => p.id === id)) continue;
    if (s.run.run_attempt >= cfg.maxRunAttempt) { report.warnings.push(`${label} is on attempt ${s.run.run_attempt}; skipped`); continue; }
    if (s.runnerRunning) { report.warnings.push(`${label} has a job running on a Platinum runner; skipped`); continue; }
    if (budget <= 0) { report.warnings.push(`${label} skipped: cap of ${cfg.maxRerunsPerTick} re-runs per tick reached (next tick continues)`); continue; }
    budget--;
    act(`cancel ${label}, queued ${Math.round(s.oldestMinutes)} min on ${s.runnerQueued[0]!.labels.join(',')}`);
    if (!dry) {
      try { await gh.cancelRun(s.repo, id); } catch (e) { report.warnings.push(`${label}: ${(e as Error).message}`); continue; }
    }
    cancelled.push({ repo: s.repo, p: { id, failedOnly: s.partial } });
  }
  if (cancelled.length === 0) return;
  if (dry) {
    for (const { repo, p } of cancelled) act(`re-run ${repo} run ${p.id}${p.failedOnly ? ' (failed and cancelled jobs)' : ''}`);
    return;
  }
  // A re-run needs the run to be completed; cancelling takes a few seconds.
  for (const c of cancelled) (state.pending[c.repo] ??= []).push(c.p);
  const deadline = Date.now() + cfg.cancelWaitSeconds * 1000;
  while (Object.keys(state.pending).length > 0) {
    await rerunPending(state, gh, dry, act, report);
    if (Object.keys(state.pending).length === 0 || Date.now() >= deadline) break;
    await sleep(3000);
  }
  for (const [repo, list] of Object.entries(state.pending)) {
    for (const p of list) report.actions.push(`${repo} run ${p.id} is still cancelling; the next tick re-runs it`);
  }
}

export function summary(r: Report, state: State): string {
  const lines: string[] = [];
  const flag = r.dryRun ? ' (dry run)' : '';
  lines.push(`## Platinum Runners failover watchdog${flag}`);
  if (!r.enabled) lines.push('', '> Disabled (`RUNNERS_FAILOVER_ENABLED` is not `true`): observing only, no state kept, nothing changed.');
  lines.push('', '| | |', '|---|---|');
  lines.push(`| readyz | ${r.readyz.replace(/\|/g, '\\|')} |`);
  lines.push(`| Stuck runs (runner job queued ≥ threshold) | ${r.stuck.length} |`);
  lines.push(`| Verdict | ${r.healthy ? 'healthy' : 'unhealthy'} |`);
  lines.push(`| Mode | ${r.modeBefore}${r.modeAfter !== r.modeBefore ? ` → **${r.modeAfter}**` : ''}${state.simulated ? ' (simulated)' : ''} |`);
  lines.push(`| Streaks | bad ${state.badStreak}, good ${state.goodStreak} |`);
  if (r.stuck.length) {
    lines.push('', '### Stuck runs', '');
    for (const s of r.stuck) lines.push(`- ${s.repo} [run ${s.run.id}](${s.run.html_url ?? ''}) attempt ${s.run.run_attempt}: ${s.runnerQueued.length} job(s) queued ${Math.round(s.oldestMinutes)} min on ${s.runnerQueued[0]!.labels.join(',')}`);
  }
  lines.push('', '### Actions', '', ...(r.actions.length ? r.actions.map((a) => `- ${a}`) : ['- none']));
  if (r.warnings.length) lines.push('', '### Needs attention', '', ...r.warnings.map((w) => `- ${w}`));
  const flipped = Object.entries(state.flipped).flatMap(([repo, v]) => Object.entries(v).map(([n, f]) => `- ${repo} ${n}: ${f.from} → ${f.to}`));
  if (flipped.length) lines.push('', '### Variables on GitHub-hosted labels (restored on failback)', '', ...flipped);
  return lines.join('\n') + '\n';
}
