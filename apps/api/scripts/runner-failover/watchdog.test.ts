// Runner failover watchdog against an in-memory GitHub and a fake readiness URL. No network.
import { describe, expect, test } from 'bun:test';
import { GitHub, type Job, type Run } from './github.ts';
import { DEFAULTS, freshState, isRunnerLabel, parseState, summary, tick, type Config, type State } from './watchdog.ts';

const REPO = 'acme/app';
const NOW = new Date('2026-10-22T12:00:00Z');
const minsAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();

interface FakeRun extends Run { jobs: Job[] }

/** Just enough of the GitHub REST API: variables, runs, jobs, cancel, rerun. */
class FakeGitHub {
  vars = new Map<string, string>(); // "repo:NAME" -> value
  runs = new Map<string, FakeRun[]>(); // repo -> runs
  writes: string[] = [];
  cancelLands = true; // false: the run stays in_progress after cancel (still cancelling)
  privateRepos = new Set<string>(); // GET /repos/:repo answers private: true

  run(repo: string, id: number, jobs: Array<Partial<Job>>, extra: Partial<Run> = {}): FakeRun {
    const r: FakeRun = {
      id, status: 'queued', run_attempt: 1, name: `wf-${id}`, created_at: minsAgo(30), ...extra,
      jobs: jobs.map((j, i) => ({ id: id * 100 + i, status: 'queued', conclusion: null, labels: ['platinum-4vcpu-ubuntu-2404'], created_at: minsAgo(10), runner_name: null, ...j })),
    };
    if (!extra.status) r.status = r.jobs.some((j) => j.status !== 'queued') ? 'in_progress' : 'queued';
    (this.runs.get(repo) ?? this.runs.set(repo, []).get(repo)!).push(r);
    return r;
  }

  fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const ok = (json: unknown, status = 200) => new Response(json === null ? '' : JSON.stringify(json), { status });
    const notFound = () => new Response('{"message":"Not Found"}', { status: 404 });
    let m: RegExpMatchArray | null;
    const p = url.pathname;
    if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)$/)) && method === 'GET') return ok({ full_name: m[1], private: this.privateRepos.has(m[1]!) });
    if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/actions\/variables\/(\w+)$/))) {
      const key = `${m[1]}:${m[2]}`;
      if (method === 'GET') return this.vars.has(key) ? ok({ name: m[2], value: this.vars.get(key) }) : notFound();
      if (method === 'PATCH') {
        if (!this.vars.has(key)) return notFound();
        this.vars.set(key, body.value); this.writes.push(`PATCH ${key}=${body.value}`); return ok(null, 204);
      }
    }
    if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/actions\/variables$/)) && method === 'POST') {
      this.vars.set(`${m[1]}:${body.name}`, body.value); this.writes.push(`POST ${m[1]}:${body.name}`); return ok(null, 201);
    }
    if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/actions\/runs$/))) {
      const status = url.searchParams.get('status');
      return ok({ workflow_runs: (this.runs.get(m[1]!) ?? []).filter((r) => r.status === status).map(({ jobs, ...r }) => r) });
    }
    if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)(?:\/(\w[\w-]*))?$/))) {
      const run = (this.runs.get(m[1]!) ?? []).find((r) => r.id === Number(m![2]));
      if (!run) return notFound();
      const action = m[3];
      if (!action && method === 'GET') { const { jobs, ...r } = run; return ok(r); }
      if (action === 'jobs') return ok({ jobs: run.jobs });
      if (action === 'cancel' && method === 'POST') {
        this.writes.push(`cancel ${m[1]}#${run.id}`);
        if (run.status === 'completed') return new Response('{}', { status: 409 });
        if (this.cancelLands) { run.status = 'completed'; run.jobs.forEach((j) => { if (j.status !== 'completed') { j.status = 'completed'; j.conclusion = 'cancelled'; } }); }
        return ok({}, 202);
      }
      if ((action === 'rerun' || action === 'rerun-failed-jobs') && method === 'POST') {
        this.writes.push(`${action} ${m[1]}#${run.id}`);
        // A re-run re-evaluates runs-on against the current variables.
        run.run_attempt++;
        run.status = 'queued';
        const label = this.vars.get(`${m[1]}:CI_RUNNER_M`) ?? 'platinum-4vcpu-ubuntu-2404';
        run.jobs = run.jobs.filter((j) => action === 'rerun' || j.conclusion !== 'success').map((j) => ({ ...j, status: 'queued', conclusion: null, labels: [label], created_at: NOW.toISOString() }));
        return ok({}, 201);
      }
    }
    return new Response(`unhandled ${method} ${p}`, { status: 500 });
  }) as unknown as typeof fetch;
}

/** Readiness URL that answers per a mutable switch. */
function health(initial: 'ok' | 'down' | 'error' = 'ok') {
  const h = { mode: initial, calls: 0 };
  const fetchImpl = (async () => {
    h.calls++;
    if (h.mode === 'error') throw new Error('connect ECONNREFUSED');
    if (h.mode === 'down') return new Response('{"ok":false,"checks":{"database":{"ok":false,"ms":5000},"github_app":{"ok":true},"webhook_secret":{"ok":true}}}', { status: 503 });
    return new Response('{"ok":true,"checks":{"database":{"ok":true,"ms":2},"github_app":{"ok":true},"webhook_secret":{"ok":true}}}', { status: 200 });
  }) as unknown as typeof fetch;
  return Object.assign(h, { fetchImpl });
}

function cfg(over: Partial<Config> = {}): Config {
  return {
    ...DEFAULTS,
    healthUrl: 'https://runners.test/v1/runners/readyz',
    cancelWaitSeconds: 0,
    repos: [REPO],
    variables: {
      CI_RUNNER_S: { runner: 'platinum-2vcpu-ubuntu-2404', github: 'ubuntu-24.04' },
      CI_RUNNER_M: { runner: 'platinum-4vcpu-ubuntu-2404', github: 'ubuntu-24.04' },
      CI_RUNNER_M_2204: { runner: 'platinum-4vcpu-ubuntu-2204', github: 'ubuntu-22.04' },
      CI_RUNNER_XL: { runner: 'platinum-16vcpu-ubuntu-2404', github: 'ubuntu-24.04' },
    },
    ...over,
  };
}

function setup(h = health()) {
  const fake = new FakeGitHub();
  fake.vars.set(`${REPO}:CI_RUNNER_S`, 'platinum-2vcpu-ubuntu-2404');
  fake.vars.set(`${REPO}:CI_RUNNER_M`, 'platinum-4vcpu-ubuntu-2404');
  fake.vars.set(`${REPO}:CI_RUNNER_M_2204`, 'platinum-4vcpu-ubuntu-2204');
  // CI_RUNNER_XL does not exist in this repo: must be skipped.
  const gh = new GitHub('test-token', fake.fetch, 'https://api.github.test');
  const deps = { gh, fetchImpl: h.fetchImpl, now: () => NOW, sleep: async () => {} };
  const real = { enabled: true, dryRun: false };
  return { fake, h, deps, real };
}

async function ticks(n: number, c: Config, s: State, opts: { enabled: boolean; dryRun: boolean }, deps: Parameters<typeof tick>[3]) {
  let out = { state: s, report: undefined as unknown as Awaited<ReturnType<typeof tick>>['report'] };
  for (let i = 0; i < n; i++) out = await tick(c, out.state, opts, deps);
  return out;
}

describe('runner failover watchdog', () => {
  test('healthy: nothing happens', async () => {
    const { fake, deps, real } = setup();
    fake.run(REPO, 1, [{ created_at: minsAgo(2) }]); // queued, but only 2 minutes
    const { state, report } = await ticks(3, cfg(), freshState(), real, deps);
    expect(report.healthy).toBe(true);
    expect(state.mode).toBe('normal');
    expect(state.goodStreak).toBe(3);
    expect(report.actions).toEqual([]);
    expect(fake.writes).toEqual([]);
  });

  test('readyz down for failAfter ticks: flip variables, cancel and re-run queued runs', async () => {
    const { fake, deps, real } = setup(health('down'));
    fake.run(REPO, 1, [{ created_at: minsAgo(3) }]); // not stuck yet; readyz drives it
    fake.run(REPO, 2, [{ created_at: minsAgo(1) }, { created_at: minsAgo(1) }]);

    const first = await tick(cfg(), freshState(), real, deps);
    expect(first.state.mode).toBe('normal'); // one bad tick is not enough
    expect(first.state.badStreak).toBe(1);
    expect(fake.writes).toEqual([]);

    const { state, report } = await tick(cfg(), first.state, real, deps);
    expect(report.transition).toBe('failover');
    expect(state.mode).toBe('fallback');
    expect(fake.vars.get(`${REPO}:CI_RUNNER_S`)).toBe('ubuntu-24.04');
    expect(fake.vars.get(`${REPO}:CI_RUNNER_M`)).toBe('ubuntu-24.04');
    expect(fake.vars.get(`${REPO}:CI_RUNNER_M_2204`)).toBe('ubuntu-22.04');
    expect(fake.vars.has(`${REPO}:CI_RUNNER_XL`)).toBe(false);
    expect(state.flipped[REPO]?.CI_RUNNER_M).toEqual({ from: 'platinum-4vcpu-ubuntu-2404', to: 'ubuntu-24.04' });
    // The queued runs were not stuck yet (readyz is what failed), but Platinum Runners
    // will not take them: they move too.
    expect(fake.writes.filter((w) => w.startsWith('cancel')).sort()).toEqual([`cancel ${REPO}#1`, `cancel ${REPO}#2`]);
    expect(fake.writes.filter((w) => w.startsWith('rerun')).sort()).toEqual([`rerun ${REPO}#1`, `rerun ${REPO}#2`]);
  });

  test('in fallback, stuck runs are cancelled and re-run onto the GitHub labels', async () => {
    const { fake, deps, real } = setup(health('error'));
    fake.run(REPO, 1, [{ created_at: minsAgo(20) }]);
    fake.run(REPO, 2, [{ status: 'completed', conclusion: 'success', labels: ['platinum-4vcpu-ubuntu-2404'] }, { created_at: minsAgo(12) }]);
    const { state, report } = await tick(cfg(), freshState(), real, deps); // stuck: stuckFailAfter=1
    expect(report.transition).toBe('failover');
    expect(fake.writes).toContain(`cancel ${REPO}#1`);
    expect(fake.writes).toContain(`rerun ${REPO}#1`);
    expect(fake.writes).toContain(`cancel ${REPO}#2`);
    expect(fake.writes).toContain(`rerun-failed-jobs ${REPO}#2`); // keeps the finished job
    expect(state.rerun[REPO]?.sort()).toEqual([1, 2]);
    expect(state.pending).toEqual({});
    const run1 = fake.runs.get(REPO)!.find((r) => r.id === 1)!;
    expect(run1.jobs[0]!.labels).toEqual(['ubuntu-24.04']);
    // Variables flipped before the re-runs, so the re-runs picked them up.
    const iFlip = fake.writes.findIndex((w) => w.startsWith('PATCH'));
    const iRerun = fake.writes.findIndex((w) => w.startsWith('rerun'));
    expect(iFlip).toBeLessThan(iRerun);
  });

  test('stuck queue with healthy readyz: still fails over', async () => {
    const { fake, deps, real } = setup(health('ok'));
    fake.run(REPO, 7, [{ created_at: minsAgo(9) }]);
    const { state, report } = await tick(cfg(), freshState(), real, deps);
    expect(report.readyz).toContain('ok');
    expect(report.healthy).toBe(false);
    expect(report.stuck.map((s) => s.run.id)).toEqual([7]);
    expect(state.mode).toBe('fallback');
    expect(fake.vars.get(`${REPO}:CI_RUNNER_M`)).toBe('ubuntu-24.04');
    expect(fake.writes).toContain(`rerun ${REPO}#7`);
  });

  test('flap prevention: alternating bad/good never fails over; fallback needs recoverAfter good in a row', async () => {
    const { fake, h, deps, real } = setup(health('down'));
    let s = freshState();
    for (let i = 0; i < 6; i++) {
      h.mode = i % 2 ? 'ok' : 'down';
      s = (await tick(cfg(), s, real, deps)).state;
      expect(s.mode).toBe('normal');
    }
    expect(fake.writes).toEqual([]);

    // Now fail over, then flap during recovery: no failback.
    h.mode = 'down';
    s = (await ticks(2, cfg(), s, real, deps)).state;
    expect(s.mode).toBe('fallback');
    for (let i = 0; i < 12; i++) {
      h.mode = i % 3 === 2 ? 'down' : 'ok'; // good, good, bad...
      s = (await tick(cfg(), s, real, deps)).state;
      expect(s.mode).toBe('fallback');
    }
    expect(fake.vars.get(`${REPO}:CI_RUNNER_M`)).toBe('ubuntu-24.04');
  });

  test('failback after recoverAfter good ticks restores the original labels', async () => {
    const { fake, h, deps, real } = setup(health('down'));
    let { state } = await ticks(2, cfg(), freshState(), real, deps);
    expect(state.mode).toBe('fallback');
    h.mode = 'ok';
    ({ state } = await ticks(5, cfg(), state, real, deps));
    expect(state.mode).toBe('fallback');
    const { state: after, report } = await tick(cfg(), state, real, deps);
    expect(report.transition).toBe('failback');
    expect(after.mode).toBe('normal');
    expect(after.flipped).toEqual({});
    expect(fake.vars.get(`${REPO}:CI_RUNNER_S`)).toBe('platinum-2vcpu-ubuntu-2404');
    expect(fake.vars.get(`${REPO}:CI_RUNNER_M`)).toBe('platinum-4vcpu-ubuntu-2404');
    expect(fake.vars.get(`${REPO}:CI_RUNNER_M_2204`)).toBe('platinum-4vcpu-ubuntu-2204');
  });

  test('a variable a human changed during fallback is not overwritten, and is reported', async () => {
    const { fake, h, deps, real } = setup(health('down'));
    let { state } = await ticks(2, cfg(), freshState(), real, deps);
    fake.vars.set(`${REPO}:CI_RUNNER_M`, 'ubuntu-24.04-8core'); // a human picked something else
    h.mode = 'ok';
    const { state: after, report } = await ticks(6, cfg(), state, real, deps);
    expect(after.mode).toBe('normal');
    expect(fake.vars.get(`${REPO}:CI_RUNNER_M`)).toBe('ubuntu-24.04-8core');
    expect(fake.vars.get(`${REPO}:CI_RUNNER_S`)).toBe('platinum-2vcpu-ubuntu-2404');
    expect(report.warnings.join('\n')).toContain('CI_RUNNER_M was changed by someone');
  });

  test('failover leaves variables that are not on a Platinum runner label', async () => {
    const { fake, deps, real } = setup(health('down'));
    fake.vars.set(`${REPO}:CI_RUNNER_S`, 'ubuntu-latest');
    const { state } = await ticks(2, cfg(), freshState(), real, deps);
    expect(fake.vars.get(`${REPO}:CI_RUNNER_S`)).toBe('ubuntu-latest');
    expect(state.flipped[REPO]?.CI_RUNNER_S).toBeUndefined();
  });

  test('dry run: changes nothing, reports what it would do, and real mode starts fresh', async () => {
    const { fake, h, deps } = setup(health('down'));
    fake.run(REPO, 3, [{ created_at: minsAgo(15) }]);
    const dry = { enabled: true, dryRun: true };
    const { state, report } = await ticks(2, cfg(), freshState(), dry, deps);
    expect(fake.writes).toEqual([]);
    expect(report.transition === 'failover' || state.mode === 'fallback').toBe(true);
    expect(state.simulated).toBe(true);
    const md = summary(report, state);
    expect(md).toContain('(dry run)');
    expect(md).toContain('would cancel');
    expect(md).toContain('would re-run');
    // First tick (the one that failed over) said it would flip the variables.
    const first = await tick(cfg(), freshState(), dry, deps);
    expect(first.report.actions.join('\n')).toContain(`would set ${REPO} CI_RUNNER_M: platinum-4vcpu-ubuntu-2404 -> ubuntu-24.04`);
    // Simulated failback also writes nothing.
    h.mode = 'ok';
    fake.runs.clear();
    const back = await ticks(6, cfg(), state, dry, deps);
    expect(back.state.mode).toBe('normal');
    expect(back.report.actions.join('\n')).toContain('would set');
    expect(fake.writes).toEqual([]);
    // Switching dry run off ignores the simulated state.
    const realTick = await tick(cfg(), state, { enabled: true, dryRun: false }, deps);
    expect(realTick.state.simulated).toBeUndefined();
    expect(realTick.state.badStreak).toBe(0);
  });

  test('disabled: observes only, no streaks, no writes', async () => {
    const { fake, deps } = setup(health('down'));
    fake.run(REPO, 4, [{ created_at: minsAgo(30) }]);
    const { state, report } = await ticks(3, cfg(), freshState(), { enabled: false, dryRun: false }, deps);
    expect(report.healthy).toBe(false);
    expect(state.badStreak).toBe(0);
    expect(state.mode).toBe('normal');
    expect(fake.writes).toEqual([]);
    expect(summary(report, state)).toContain('Disabled');
  });

  test('caps: at most maxRerunsPerTick runs per tick; the rest next tick', async () => {
    const { fake, deps, real } = setup(health('down'));
    for (let id = 1; id <= 5; id++) fake.run(REPO, id, [{ created_at: minsAgo(10 + id) }]);
    const c = cfg({ maxRerunsPerTick: 2 });
    const t1 = await tick(c, freshState(), real, deps);
    expect(fake.writes.filter((w) => w.startsWith('rerun '))).toEqual([`rerun ${REPO}#5`, `rerun ${REPO}#4`]); // oldest first
    expect(t1.report.warnings.filter((w) => w.includes('cap of 2'))).toHaveLength(3);
    const t2 = await tick(c, t1.state, real, deps);
    expect(fake.writes.filter((w) => w.startsWith('rerun '))).toHaveLength(4);
    await tick(c, t2.state, real, deps);
    expect(fake.writes.filter((w) => w.startsWith('rerun '))).toHaveLength(5);
  });

  test('never re-runs a run twice, skips high attempts and runs with a runner job in progress', async () => {
    const { fake, deps, real } = setup(health('down'));
    fake.run(REPO, 1, [{ created_at: minsAgo(20) }], { run_attempt: 3 });
    fake.run(REPO, 2, [{ status: 'in_progress', runner_name: 'platinum-runner-x' }, { created_at: minsAgo(20) }]);
    fake.run(REPO, 3, [{ created_at: minsAgo(20), labels: ['platinum-8vcpu-ubuntu-2404'] }]); // hardcoded label
    const t1 = await tick(cfg(), freshState(), real, deps);
    expect(fake.writes.filter((w) => w.startsWith('cancel'))).toEqual([`cancel ${REPO}#3`]);
    // Run 3's job label is hardcoded, so after the re-run it is queued on a runner label again.
    fake.runs.get(REPO)!.find((r) => r.id === 3)!.jobs[0]!.labels = ['platinum-8vcpu-ubuntu-2404'];
    fake.runs.get(REPO)!.find((r) => r.id === 3)!.jobs[0]!.created_at = minsAgo(9);
    const t2 = await tick(cfg(), t1.state, real, deps);
    expect(fake.writes.filter((w) => w.startsWith('cancel'))).toEqual([`cancel ${REPO}#3`]);
    expect(t2.report.warnings.join('\n')).toContain('not touching it again');
    expect(t1.report.warnings.join('\n')).toContain('attempt 3; skipped');
    expect(t1.report.warnings.join('\n')).toContain('job running on a Platinum runner; skipped');
  });

  test('a cancel that has not landed is re-run on the next tick', async () => {
    const { fake, deps, real } = setup(health('down'));
    fake.cancelLands = false;
    const run = fake.run(REPO, 9, [{ created_at: minsAgo(20) }]);
    const t1 = await tick(cfg(), freshState(), real, deps);
    expect(t1.state.pending[REPO]).toEqual([{ id: 9, failedOnly: false }]);
    expect(fake.writes).not.toContain(`rerun ${REPO}#9`);
    run.status = 'completed';
    const t2 = await tick(cfg(), t1.state, real, deps);
    expect(fake.writes).toContain(`rerun ${REPO}#9`);
    expect(t2.state.pending).toEqual({});
  });

  test('state round-trips and garbage falls back to a fresh state', () => {
    const s = { ...freshState(), mode: 'fallback' as const, badStreak: 3 };
    expect(parseState(JSON.stringify(s))).toEqual(s);
    expect(parseState('not json')).toEqual(freshState());
    expect(parseState(null)).toEqual(freshState());
  });
});

describe('private repositories', () => {
  const PRIV = 'acme/private-app';
  function twoRepos(over: Partial<Config> = {}) {
    const env = setup(health('down'));
    env.fake.privateRepos.add(PRIV);
    env.fake.vars.set(`${PRIV}:CI_RUNNER_M`, 'platinum-4vcpu-ubuntu-2404');
    env.fake.run(REPO, 1, [{ created_at: minsAgo(10) }]);
    env.fake.run(PRIV, 2, [{ created_at: minsAgo(10) }]);
    return { ...env, c: cfg({ repos: [REPO, PRIV], ...over }) };
  }

  test('failover moves only public repos; a private repo waits for Platinum Runners and is reported', async () => {
    const { fake, deps, real, c } = twoRepos();
    const { state, report } = await ticks(1, c, freshState(), real, deps);
    expect(report.transition).toBe('failover');
    expect(fake.vars.get(`${REPO}:CI_RUNNER_M`)).toBe('ubuntu-24.04');
    expect(fake.vars.get(`${PRIV}:CI_RUNNER_M`)).toBe('platinum-4vcpu-ubuntu-2404');
    expect(state.flipped[PRIV]).toBeUndefined();
    expect(fake.writes.some((w) => w.includes(PRIV))).toBe(false); // never cancelled or re-run
    expect(report.stuck.map((s) => s.repo).sort()).toEqual([PRIV, REPO].sort()); // still watched
    expect(report.warnings.some((w) => w.includes(PRIV) && w.includes('private'))).toBe(true);
  });

  test('allowPrivate: true moves private repos too', async () => {
    const { fake, deps, real, c } = twoRepos({ allowPrivate: true });
    await ticks(1, c, freshState(), real, deps);
    expect(fake.vars.get(`${PRIV}:CI_RUNNER_M`)).toBe('ubuntu-24.04');
  });

  test('a repo whose visibility cannot be read is not moved', async () => {
    const { fake, deps, real } = twoRepos();
    const orig = fake.fetch;
    fake.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
      new URL(String(input)).pathname === `/repos/${REPO}` ? new Response('boom', { status: 502 }) : orig(input, init)) as unknown as typeof fetch;
    const gh = new GitHub('test-token', fake.fetch, 'https://api.github.test');
    const { report } = await ticks(1, cfg({ repos: [REPO] }), freshState(), real, { ...deps, gh });
    expect(fake.vars.get(`${REPO}:CI_RUNNER_M`)).toBe('platinum-4vcpu-ubuntu-2404');
    expect(report.warnings.some((w) => w.includes(REPO) && w.includes('visibility'))).toBe(true);
  });
});

describe('runner labels', () => {
  test('only labels the controller routes count: odd sizes and other self-hosted labels are left alone', async () => {
    const { fake, deps, real } = setup(health('down'));
    fake.vars.set(`${REPO}:CI_RUNNER_S`, 'platinum-3vcpu-ubuntu-2404'); // no such size: parseLabel says not ours
    fake.run(REPO, 1, [{ created_at: minsAgo(20), labels: ['self-hosted', 'linux'] }]);
    fake.run(REPO, 2, [{ created_at: minsAgo(20), labels: ['self-hosted', 'platinum-8vcpu-ubuntu-2204'] }]);
    const { state, report } = await tick(cfg(), freshState(), real, deps);
    expect(report.stuck.map((s) => s.run.id)).toEqual([2]);
    expect(fake.vars.get(`${REPO}:CI_RUNNER_S`)).toBe('platinum-3vcpu-ubuntu-2404');
    expect(state.flipped[REPO]?.CI_RUNNER_S).toBeUndefined();
    expect(fake.writes).not.toContain(`cancel ${REPO}#1`);
    expect(fake.writes).toContain(`cancel ${REPO}#2`);
  });

  test('isRunnerLabel matches runners/labels.ts parseLabel', () => {
    expect(isRunnerLabel('platinum-4vcpu-ubuntu-2404')).toBe(true);
    expect(isRunnerLabel('platinum-32vcpu-ubuntu-2204')).toBe(true);
    expect(isRunnerLabel('ubuntu-24.04')).toBe(false);
    expect(isRunnerLabel('platinum-4vcpu-ubuntu-2004')).toBe(false);
  });
});

describe('config', () => {
  test('the default config path resolves to the committed file', async () => {
    const { loadConfig } = await import('./main.ts');
    expect(loadConfig({}).variables.CI_RUNNER_M).toEqual({ runner: 'platinum-4vcpu-ubuntu-2404', github: 'ubuntu-24.04' });
  });

  test('the committed config loads; repos come from RUNNERS_FAILOVER_REPOS', async () => {
    const { loadConfig } = await import('./main.ts');
    const c = loadConfig({ RUNNERS_FAILOVER_CONFIG: `${import.meta.dir}/../../../../.github/runner-failover.json`, RUNNERS_FAILOVER_REPOS: 'acme/app, acme/web acme/app' });
    expect(c.repos).toEqual(['acme/app', 'acme/web']);
    expect(c.healthUrl).toBe('https://api.platinum.dev/v1/runners/readyz');
    expect(c.failAfter).toBe(2);
    expect(Object.keys(c.variables)).toEqual(['CI_RUNNER_S', 'CI_RUNNER_M', 'CI_RUNNER_L', 'CI_RUNNER_XL', 'CI_RUNNER_M_2204', 'CI_RUNNER_L_2204', 'CI_RUNNER_DEPLOY']);
    const drill = loadConfig({ RUNNERS_FAILOVER_CONFIG: `${import.meta.dir}/../../../../.github/runner-failover.json`, RUNNERS_FAILOVER_HEALTH_URL: 'https://httpstat.us/503' });
    expect(drill.healthUrl).toBe('https://httpstat.us/503');
    expect(() => loadConfig({ RUNNERS_FAILOVER_CONFIG: `${import.meta.dir}/../../../../.github/runner-failover.json`, RUNNERS_FAILOVER_REPOS: 'bad repo;rm' })).toThrow();
  });
});

describe('preflight', () => {
  test('not configured is a skip, not a failure', async () => {
    const { preflight } = await import('./main.ts');
    const p = preflight({ GITHUB_REPOSITORY: 'acme/platinum', GH_TOKEN: '' });
    expect(p.run).toBe(false);
    if (!p.run) {
      expect(p.fatal).toBe(false);
      expect(p.why).toContain('not configured');
    }
  });
  test('enabled without a token fails loudly', async () => {
    const { preflight } = await import('./main.ts');
    const p = preflight({ GITHUB_REPOSITORY: 'acme/platinum', RUNNERS_FAILOVER_ENABLED: 'true' });
    expect(p.run).toBe(false);
    if (!p.run) expect(p.fatal).toBe(true);
  });
  test('no repository is fatal, a token runs', async () => {
    const { preflight } = await import('./main.ts');
    const none = preflight({ GH_TOKEN: 't' });
    expect(none.run === false && none.fatal).toBe(true);
    expect(preflight({ GITHUB_REPOSITORY: 'acme/platinum', GH_TOKEN: 't' })).toEqual({ run: true, token: 't', self: 'acme/platinum' });
  });
});
