import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BuildkiteClient } from '../src/buildkite.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { run } from '../src/main.ts';
import { PlatinumClient } from '../src/platinum.ts';
import { Scaler, outcomeFor, processTimeoutMs, type Logger } from '../src/scaler.ts';
import { StateStore } from '../src/state.ts';
import { MockBuildkite, MockPlatinum } from './mock.ts';

const bk = new MockBuildkite();
let pt = new MockPlatinum();
const dir = mkdtempSync(join(tmpdir(), 'pt-bk-scaler-'));
afterAll(() => { bk.stop(); pt.stop(); rmSync(dir, { recursive: true, force: true }); });

const logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
const log: Logger = (level, msg, fields) => { logs.push({ level, msg, fields }); };

function cfg(extra: string[] = [], env: Record<string, string> = {}): Config {
  return loadConfig(['--platinum-url', pt.url, '--agent-endpoint', `${bk.url}/v3`, '--api-endpoint', `${bk.url}/v2`, ...extra], {
    PLATINUM_API_KEY: 'pt-key', BUILDKITE_AGENT_TOKEN: 'agent-tok', ...env,
  });
}
const acquireEnv = { BUILDKITE_API_TOKEN: 'api-tok', BUILDKITE_ORG: 'acme' };

function scaler(c: Config, state?: StateStore, now?: () => number): Scaler {
  return new Scaler(c, {
    platinum: new PlatinumClient({ baseUrl: c.platinumUrl, apiKey: c.platinumKey, sleep: async () => {} }),
    buildkite: new BuildkiteClient({ agentEndpoint: c.agentEndpoint, agentToken: c.agentToken, apiEndpoint: c.apiEndpoint, apiToken: c.apiToken, org: c.org }),
    log, state, now,
  });
}

/** Wait until `n` agent processes exist (VM creation runs in the background). */
async function procsStarted(n: number): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const c = [...pt.sandboxes.values()].reduce((a, sb) => a + sb.procs.size, 0);
    if (c >= n) return;
    await Bun.sleep(5);
  }
  throw new Error(`only some of ${n} processes started`);
}

function job(id: string, n: number, slug = 'api', queue = 'platinum', build: { branch?: string; pr?: boolean; defaultBranch?: string; source?: string } = {}) {
  return {
    number: n, created_at: `2026-12-03T10:0${n}:00Z`,
    branch: build.branch ?? 'main',
    source: build.source ?? 'webhook',
    pull_request: build.pr ? { id: String(100 + n), base: 'main', repository: 'https://github.com/someone/fork' } : null,
    pipeline: { slug, default_branch: build.defaultBranch ?? 'main' },
    jobs: [{ id, state: 'scheduled', agent_query_rules: [`queue=${queue}`] }],
  };
}

beforeEach(() => {
  pt.stop();
  pt = new MockPlatinum();
  bk.builds = [];
  bk.metrics = { scheduled: 0, running: 0, waiting: 0, idle: 0, busy: 0 };
  bk.failNext = 0;
  logs.length = 0;
});

describe('acquire mode', () => {
  test('one VM per scheduled job, with the runner shorthand, and finish(success) per outcome', async () => {
    bk.builds = [job('job-a', 1, 'api'), job('job-b', 2, 'web'), job('job-gpu', 3, 'api', 'gpu')];
    pt.exitCodeOf = { 'job-b': 1 };
    const c = cfg(['--size', '8vcpu', '--cache', '{pipeline}-deps:/cache/deps:10', '--ttl', '2h', '--ssh-key', 'ssh-ed25519 AAAA test'], acquireEnv);
    const s = scaler(c);
    expect(await s.tick()).toBe(2);
    await s.settle();

    // Both jobs run at once, so nothing here goes by which came first.
    const jobOf = (body: any): string => body.metadata.buildkite_job_id;
    const creates = pt.creates().sort((a, b) => jobOf(a).localeCompare(jobOf(b)));
    expect(creates.length).toBe(2);
    expect(creates[0]).toEqual({
      runner: { size: '8vcpu', image: 'ubuntu-2404', ttl_seconds: 7200, caches: [{ tag: 'api-deps', path: '/cache/deps', size_gb: 10 }] },
      metadata: { ci: 'buildkite', buildkite_queue: 'platinum', buildkite_scaler: c.scalerId, buildkite_job_id: 'job-a', buildkite_pipeline: 'api', buildkite_build: '1' },
      ssh_keys: ['ssh-ed25519 AAAA test'],
    });
    expect(creates[1].runner.caches[0].tag).toBe('web-deps');
    const createCall = pt.calls.find((x) => x.method === 'POST' && x.path === '/v1/sandboxes')!;
    expect(createCall.query).toContain('wait_for_state=running');

    // The agent process: bash script, job id + token in env, deadline inside the TTL.
    const sbA = [...pt.sandboxes.values()].find((sb) => jobOf(sb.body) === 'job-a')!;
    const proc = [...sbA.procs.values()][0]!;
    expect(proc.cmd.slice(0, 2)).toEqual(['bash', '-c']);
    expect(proc.env.BK_JOB_ID).toBe('job-a');
    expect(proc.env.BUILDKITE_AGENT_TOKEN).toBe('agent-tok');
    expect(proc.timeout_ms).toBe(processTimeoutMs(7200));

    const finishes = pt.calledFinish().map((f) => [jobOf(pt.sandboxes.get(f.id)!.body), f.success]).sort();
    expect(finishes).toEqual([['job-a', true], ['job-b', false]]);
    expect(s.stats).toMatchObject({ launched: 2, passed: 1, failed: 1 });
    expect(s.inflightCount).toBe(0);
  });

  test('respects max runners and never serves an in-flight job twice', async () => {
    bk.builds = [job('j1', 1), job('j2', 2), job('j3', 3)];
    pt.holdProcesses = true;
    const s = scaler(cfg(['--max-runners', '2'], acquireEnv));
    expect(await s.tick()).toBe(2);
    expect(await s.tick()).toBe(0); // full
    await procsStarted(2);
    expect(pt.creates().length).toBe(2);
    pt.release(undefined, 0);
    await s.settle();
    // j1, j2 now run in Buildkite; only j3 is still scheduled.
    bk.builds = [job('j3', 3)];
    pt.holdProcesses = false;
    expect(await s.tick()).toBe(1);
    await s.settle();
    expect(pt.creates().map((b) => b.metadata.buildkite_job_id)).toEqual(['j1', 'j2', 'j3']);
  });

  test('a refused create leaves the job for a later pass, after a cooldown', async () => {
    bk.builds = [job('j1', 1)];
    pt.createFailures = [503];
    let t = 1_000_000;
    const s = scaler(cfg(['--retry-cooldown', '60s'], acquireEnv), undefined, () => t);
    expect(await s.tick()).toBe(1);
    await s.settle();
    expect(s.stats.createFailures).toBe(1);
    expect(s.inflightCount).toBe(0);
    expect(await s.tick()).toBe(0); // cooling down
    t += 31_000;
    expect(await s.tick()).toBe(1);
    await s.settle();
    expect(pt.calledFinish()).toEqual([{ id: 'sbx_1', success: true }]);
  });

  test('a job another agent took (27) discards the caches and is not retried', async () => {
    bk.builds = [job('j1', 1)];
    pt.exitCodes = [27];
    const s = scaler(cfg(['--cache', 'x:/x'], acquireEnv));
    await s.tick();
    await s.settle();
    expect(pt.calledFinish()).toEqual([{ id: 'sbx_1', success: false }]);
    expect(s.stats.notTaken).toBe(1);
    expect(logs.some((l) => l.msg === 'runner output tail')).toBe(true);
  });

  test('a locked job (28) is retried after the cooldown', async () => {
    bk.builds = [job('j1', 1)];
    pt.exitCodes = [28];
    let t = 5_000_000;
    const s = scaler(cfg(['--retry-cooldown', '10s'], acquireEnv), undefined, () => t);
    await s.tick(); await s.settle();
    expect(await s.tick()).toBe(0);
    t += 11_000;
    expect(await s.tick()).toBe(1);
    await s.settle();
  });

  test('a failing finish falls back to DELETE', async () => {
    bk.builds = [job('j1', 1)];
    pt.finishStatus = 500;
    const s = scaler(cfg([], acquireEnv));
    await s.tick(); await s.settle();
    expect(pt.calls.some((x) => x.method === 'DELETE' && x.path === '/v1/sandboxes/sbx_1')).toBe(true);
    expect(pt.sandboxes.get('sbx_1')!.deleted).toBe(true);
  });

  test('a VM that is not yet running is polled before the agent starts', async () => {
    bk.builds = [job('j1', 1)];
    pt.createState = 'provisioning';
    const s = scaler(cfg([], acquireEnv));
    await s.tick(); await s.settle();
    const i = pt.calls.findIndex((x) => x.method === 'GET' && x.path === '/v1/sandboxes/sbx_1');
    const j = pt.calls.findIndex((x) => x.method === 'POST' && x.path === '/v1/sandboxes/sbx_1/processes');
    expect(i).toBeGreaterThan(-1);
    expect(j).toBeGreaterThan(i);
    expect(pt.calledFinish()).toEqual([{ id: 'sbx_1', success: true }]);
  });
});

describe('a job is served once', () => {
  // REVIEW #4024: the "outage" run-loop test once saw 2 finished VMs where it
  // expected 1. Both finishes are for different VMs of the same job: the mock
  // keeps the job `scheduled` after its VM finished, and the run loop (10 ms
  // poll) can start a second VM for it before the test (10 ms watch) aborts.
  test('a job still listed as scheduled after its VM finished is not started again', async () => {
    bk.builds = [job('j1', 1)];
    const s = scaler(cfg([], acquireEnv));
    expect(await s.tick()).toBe(1);
    await s.settle();
    // A listing that lags behind (or the mock, which never moves the job on).
    expect(await s.tick()).toBe(0);
    await s.settle();
    expect(pt.creates().length).toBe(1);
    expect(pt.calledFinish()).toEqual([{ id: 'sbx_1', success: true }]);
  });

  test('the run loop serves a job once even when the watcher is slow to stop it', async () => {
    bk.builds = [job('j1', 1)];
    const c = cfg(['--poll-interval', '1s'], acquireEnv);
    c.pollIntervalMs = 5;
    const s = scaler(c);
    const ctl = new AbortController();
    const done = run(c, s, log, ctl.signal);
    for (let i = 0; i < 400 && pt.calledFinish().length === 0; i++) await Bun.sleep(5);
    // Give the loop many more passes before stopping it: the review's race, made certain.
    await Bun.sleep(100);
    ctl.abort();
    await done;
    expect(pt.calledFinish()).toEqual([{ id: 'sbx_1', success: true }]);
    expect(pt.creates().length).toBe(1);
  });
});

describe('cache promotion needs a protected-ref decision', () => {
  const caches = ['--cache', 'deps-{pipeline}:/cache/deps'];

  test('acquire, default policy: only a non-PR build of the pipeline default branch promotes', async () => {
    bk.builds = [
      job('j-main', 1, 'api', 'platinum', { branch: 'main' }),
      job('j-feature', 2, 'api', 'platinum', { branch: 'feature/x' }),
      job('j-pr', 3, 'api', 'platinum', { branch: 'main', pr: true }),
      job('j-trunk', 4, 'web', 'platinum', { branch: 'trunk', defaultBranch: 'trunk' }),
    ];
    pt.exitCodes = [0, 0, 0, 0];
    const s = scaler(cfg([...caches, '--max-runners', '4'], acquireEnv));
    expect(await s.tick()).toBe(4);
    await s.settle();
    const byJob = Object.fromEntries(pt.calledFinish().map((f) => [pt.sandboxes.get(f.id)!.body.metadata.buildkite_job_id, f.success]));
    expect(byJob).toEqual({ 'j-main': true, 'j-feature': false, 'j-pr': false, 'j-trunk': true });
    const done = logs.filter((l) => l.msg === 'runner done').map((l) => l.fields!.caches);
    expect(done.filter((x) => x === 'promote').length).toBe(2);
    expect(done.some((x) => typeof x === 'string' && x.includes('not a protected branch'))).toBe(true);
    expect(done.some((x) => typeof x === 'string' && x.includes('pull request'))).toBe(true);
  });

  test('a build with no branch or no default branch in the listing does not promote', async () => {
    bk.builds = [job('j1', 1)];
    delete (bk.builds[0] as any).branch;
    bk.builds.push(job('j2', 2));
    delete (bk.builds[1]!.pipeline as any).default_branch;
    const s = scaler(cfg(caches, acquireEnv));
    await s.tick(); await s.settle();
    expect(pt.calledFinish().map((f) => f.success)).toEqual([false, false]);
  });

  test('--protected-branch globs replace the default branch', async () => {
    bk.builds = [
      job('j-rel', 1, 'api', 'platinum', { branch: 'release/2026.12' }),
      job('j-main', 2, 'api', 'platinum', { branch: 'main' }),
    ];
    const s = scaler(cfg([...caches, '--protected-branch', 'release/*'], acquireEnv));
    await s.tick(); await s.settle();
    const byJob = Object.fromEntries(pt.calledFinish().map((f) => [pt.sandboxes.get(f.id)!.body.metadata.buildkite_job_id, f.success]));
    expect(byJob).toEqual({ 'j-rel': true, 'j-main': false });
  });

  test('--cache-promote always and never', async () => {
    bk.builds = [job('j1', 1, 'api', 'platinum', { branch: 'feature/x', pr: true })];
    let s = scaler(cfg([...caches, '--cache-promote', 'always'], acquireEnv));
    await s.tick(); await s.settle();
    expect(pt.calledFinish()).toEqual([{ id: 'sbx_1', success: true }]);
    bk.builds = [job('j2', 2)];
    s = scaler(cfg([...caches, '--cache-promote', 'never'], acquireEnv));
    await s.tick(); await s.settle();
    expect(pt.calledFinish()).toEqual([{ id: 'sbx_1', success: true }, { id: 'sbx_2', success: false }]);
  });

  test('metrics mode cannot tell which build a VM ran, so the default policy never promotes', async () => {
    const s = scaler(cfg([...['--cache', 'deps-{queue}:/cache/deps']]));
    bk.metrics = { scheduled: 1, running: 0, waiting: 0, idle: 0, busy: 0 };
    expect(await s.tick()).toBe(1);
    await s.settle();
    expect(pt.calledFinish()).toEqual([{ id: 'sbx_1', success: false }]);
  });

  test('a resumed VM keeps the decision made at launch; a record without one does not promote', async () => {
    const statePath = join(dir, 'state-promote.json');
    for (const id of ['sbx_a', 'sbx_b']) {
      pt.sandboxes.set(id, { id, state: 'running', body: {}, procs: new Map([['p1', { cmd: [], env: {}, timeout_ms: 1, running: false, exit_code: 0, stdout: '' }]]) });
    }
    writeFileSync(statePath, JSON.stringify({ runners: [
      { key: 'ja', jobId: 'ja', sandboxId: 'sbx_a', apiUrl: pt.url, handle: 'p1', startedAt: 1, promote: true },
      { key: 'jb', jobId: 'jb', sandboxId: 'sbx_b', apiUrl: pt.url, handle: 'p1', startedAt: 1 },
    ] }));
    const s = scaler(cfg([...caches, '--state-file', statePath], acquireEnv), new StateStore(statePath));
    expect(await s.resume()).toBe(2);
    await s.settle();
    expect(pt.calledFinish().sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: 'sbx_a', success: true }, { id: 'sbx_b', success: false },
    ]);
  });
});

describe('a protected-looking build that a job could have made does not promote', () => {
  // A job can run `buildkite-agent pipeline upload` with a trigger step
  // (`build: { branch: main, commit: <any sha> }`): that build is not a pull
  // request build and is on the default branch, but a job, maybe a pull
  // request's, chose its branch and commit.
  const caches = ['--cache', 'deps-{pipeline}:/cache/deps'];
  const byJob = () => Object.fromEntries(pt.calledFinish().map((f) => [pt.sandboxes.get(f.id)!.body.metadata.buildkite_job_id, f.success]));

  test('default: only builds from a webhook, a schedule, the UI or the REST API promote', async () => {
    bk.builds = [
      job('j-push', 1, 'api', 'platinum', { source: 'webhook' }),
      job('j-trigger', 2, 'api', 'platinum', { source: 'trigger_job' }),
      job('j-sched', 3, 'api', 'platinum', { source: 'schedule' }),
      job('j-nosource', 4, 'api', 'platinum'),
    ];
    delete (bk.builds[3] as any).source;
    pt.exitCodes = [0, 0, 0, 0];
    const s = scaler(cfg([...caches, '--max-runners', '4'], acquireEnv));
    expect(await s.tick()).toBe(4);
    await s.settle();
    expect(byJob()).toEqual({ 'j-push': true, 'j-trigger': false, 'j-sched': true, 'j-nosource': false });
    const done = logs.filter((l) => l.msg === 'runner done').map((l) => String(l.fields!.caches));
    expect(done.some((x) => x.includes('trigger_job'))).toBe(true);
  });

  test('--protected-source replaces the list, so an operator can trust triggered builds', async () => {
    bk.builds = [
      job('j-trigger', 1, 'api', 'platinum', { source: 'trigger_job' }),
      job('j-ui', 2, 'api', 'platinum', { source: 'ui' }),
    ];
    const s = scaler(cfg([...caches, '--protected-source', 'trigger_job'], acquireEnv));
    await s.tick(); await s.settle();
    expect(byJob()).toEqual({ 'j-trigger': true, 'j-ui': false });
  });

  test('a job whose build has no pipeline slug does not promote a {pipeline} cache', async () => {
    // It would fill {pipeline} with a stand-in every such job shares.
    bk.builds = [job('j1', 1)];
    delete (bk.builds[0]!.pipeline as any).slug;
    bk.builds[0]!.pipeline.default_branch = 'main';
    const s = scaler(cfg(caches, acquireEnv));
    await s.tick(); await s.settle();
    expect(pt.calledFinish().map((f) => f.success)).toEqual([false]);
  });
});

describe('metrics mode', () => {
  test('covers scheduled jobs not already covered by idle or booting agents', async () => {
    let t = 10_000_000;
    pt.holdProcesses = true;
    const s = scaler(cfg(['--max-runners', '10', '--boot-grace', '60s']), undefined, () => t);
    bk.metrics = { scheduled: 3, running: 0, waiting: 0, idle: 1, busy: 0 };
    expect(await s.tick()).toBe(2);
    // Same counts a moment later: the two VMs are still booting.
    expect(await s.tick()).toBe(0);
    // After the grace their agents would be idle or busy; Buildkite counts them.
    t += 61_000;
    bk.metrics = { scheduled: 1, running: 2, waiting: 0, idle: 0, busy: 2 };
    expect(await s.tick()).toBe(1);
    expect(pt.creates().every((b) => !('buildkite_job_id' in b.metadata))).toBe(true);
    await procsStarted(1);
    const env = [...pt.sandboxes.get('sbx_1')!.procs.values()][0]!.env;
    expect(env.BK_MODE).toBe('metrics');
    expect(env.BK_JOB_ID).toBeUndefined();
    await procsStarted(3);
    pt.release('sbx_1', 0);
    pt.release('sbx_2', 80); // idled out: another agent got the job
    pt.release('sbx_3', 4);
    await s.settle();
    expect(pt.calledFinish().sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: 'sbx_1', success: true }, { id: 'sbx_2', success: false }, { id: 'sbx_3', success: false },
    ]);
  });

  test('never exceeds max runners', async () => {
    pt.holdProcesses = true;
    const s = scaler(cfg(['--max-runners', '2']));
    bk.metrics = { scheduled: 9, running: 0, waiting: 0, idle: 0, busy: 0 };
    expect(await s.tick()).toBe(2);
    expect(await s.tick()).toBe(0);
    await procsStarted(2);
    pt.release(undefined, 0);
    await s.settle();
  });
});

describe('create keys', () => {
  test('a create whose answer was lost is sent again with its key on the next pass: one VM, recovered', async () => {
    bk.builds = [job('j1', 1)];
    pt.createLost = 1;
    let t = 1_000_000;
    const s = scaler(cfg(['--retry-cooldown', '60s'], acquireEnv), undefined, () => t);
    expect(await s.tick()).toBe(1);
    await s.settle();
    expect(s.stats.createFailures).toBe(1);
    t += 31_000;
    expect(await s.tick()).toBe(1);
    await s.settle();
    expect(pt.createHeaders).toHaveLength(2);
    expect(pt.createHeaders[0]).toMatch(/^bk-/);
    expect(pt.createHeaders[1]).toBe(pt.createHeaders[0]);
    expect(pt.sandboxes.size).toBe(1);
    expect(pt.calledFinish()).toEqual([{ id: 'sbx_1', success: true }]);
  });

  test('a create refused for good gets a new key next time', async () => {
    bk.builds = [job('j1', 1)];
    pt.createFailures = [403];
    let t = 1_000_000;
    const s = scaler(cfg(['--retry-cooldown', '60s'], acquireEnv), undefined, () => t);
    await s.tick(); await s.settle();
    t += 31_000;
    await s.tick(); await s.settle();
    expect(pt.createHeaders).toHaveLength(2);
    expect(pt.createHeaders[1]).not.toBe(pt.createHeaders[0]);
  });

  test('a create whose VM the API deleted again (deleted: true) gets a new key next time', async () => {
    bk.builds = [job('j1', 1)];
    pt.createDeletedAgain = 1;
    let t = 1_000_000;
    const s = scaler(cfg(['--retry-cooldown', '60s'], acquireEnv), undefined, () => t);
    await s.tick(); await s.settle();
    t += 31_000;
    await s.tick(); await s.settle();
    expect(pt.createHeaders).toHaveLength(2);
    expect(pt.createHeaders[1]).not.toBe(pt.createHeaders[0]);
  });

  test('the key is in the state file before the create, so a restarted scaler recovers the VM', async () => {
    const statePath = join(dir, 'state-attempt.json');
    bk.builds = [job('j1', 1)];
    pt.createLost = 1;
    const c = cfg(['--state-file', statePath, '--retry-cooldown', '60s'], acquireEnv);
    const first = scaler(c, new StateStore(statePath));
    await first.tick(); await first.settle();
    first.stop();
    const saved = JSON.parse(readFileSync(statePath, 'utf8'));
    expect(saved.attempts).toEqual([expect.objectContaining({ key: 'j1', createKey: pt.createHeaders[0] })]);

    const second = scaler(c, new StateStore(statePath));
    await second.resume();
    expect(await second.tick()).toBe(1);
    await second.settle();
    expect(pt.createHeaders[1]).toBe(pt.createHeaders[0]);
    expect(pt.sandboxes.size).toBe(1);
    expect(JSON.parse(readFileSync(statePath, 'utf8')).attempts).toEqual([]);
  });
});

describe('restart', () => {
  test('resumes VMs from the state file and finishes them', async () => {
    const statePath = join(dir, 'state-resume.json');
    // A previous run: one VM with its agent started, one that never got that far.
    bk.builds = [job('j1', 1)];
    pt.holdProcesses = true;
    const c = cfg(['--state-file', statePath], acquireEnv);
    const first = scaler(c, new StateStore(statePath));
    await first.tick();
    // Wait until the agent process exists, then "crash" the scaler.
    for (let i = 0; i < 100 && !pt.sandboxes.get('sbx_1')?.procs.size; i++) await Bun.sleep(5);
    await Bun.sleep(20);
    first.stop();
    const saved = JSON.parse(readFileSync(statePath, 'utf8'));
    expect(saved.runners[0]).toMatchObject({ key: 'j1', jobId: 'j1', sandboxId: 'sbx_1', handle: 'p1' });
    // Add a half-made VM record by hand.
    pt.sandboxes.set('sbx_x', { id: 'sbx_x', state: 'running', body: {}, procs: new Map() });
    saved.runners.push({ key: 'j9', jobId: 'j9', sandboxId: 'sbx_x', apiUrl: pt.url, startedAt: 1 });
    writeFileSync(statePath, JSON.stringify(saved));

    const second = scaler(c, new StateStore(statePath));
    expect(await second.resume()).toBe(2);
    expect(second.inflightCount).toBe(2);
    bk.builds = []; // j1 is running in Buildkite now
    pt.release('sbx_1', 0);
    await second.settle();
    // The first scaler's watcher (still alive in this process) may also see
    // the exit; the duplicate finish is a 404 that falls back to a no-op DELETE.
    const fin = [...new Set(pt.calledFinish().map((f) => `${f.id}:${f.success}`))].sort();
    expect(fin).toEqual(['sbx_1:true', 'sbx_x:false']);
    expect(JSON.parse(readFileSync(statePath, 'utf8')).runners).toEqual([]);
    await first.settle();
  });
});

describe('run loop', () => {
  test('--once makes one pass, waits for its VMs, and exits', async () => {
    bk.builds = [job('j1', 1), job('j2', 2)];
    const c = cfg(['--once'], acquireEnv);
    const s = scaler(c);
    await run(c, s, log, new AbortController().signal);
    expect(pt.calledFinish().length).toBe(2);
    expect(logs.at(-1)!.msg).toBe('scaler stopped');
  });

  test('a Buildkite outage is logged and retried, not fatal', async () => {
    bk.failNext = 1;
    bk.builds = [job('j1', 1)];
    const c = cfg(['--poll-interval', '1s'], acquireEnv);
    c.pollIntervalMs = 10;
    const s = scaler(c);
    const ctl = new AbortController();
    const done = run(c, s, log, ctl.signal);
    for (let i = 0; i < 200 && pt.calledFinish().length === 0; i++) await Bun.sleep(10);
    ctl.abort();
    await done;
    expect(logs.some((l) => l.msg === 'scheduling pass failed')).toBe(true);
    expect(pt.calledFinish()).toEqual([{ id: 'sbx_1', success: true }]);
  });
});

describe('outcomeFor', () => {
  test('maps exit statuses', () => {
    expect(outcomeFor({ exit_code: 0 })).toEqual({ kind: 'passed' });
    expect(outcomeFor({ exit_code: 2 })).toEqual({ kind: 'failed', exitCode: 2 });
    expect(outcomeFor({ exit_code: 27 })).toEqual({ kind: 'not_taken', reason: 'taken' });
    expect(outcomeFor({ exit_code: 28 })).toEqual({ kind: 'not_taken', reason: 'locked' });
    expect(outcomeFor({ exit_code: 80 })).toEqual({ kind: 'not_taken', reason: 'idle' });
    expect(outcomeFor({ exit_code: 90 }).kind).toBe('error');
    expect(outcomeFor({ exit_code: 137, signal: 9 }).kind).toBe('error');
    expect(outcomeFor({ exit_code: 137, timed_out: true }).kind).toBe('error');
  });
  test('process deadline sits inside the TTL', () => {
    expect(processTimeoutMs(3600)).toBe(3540_000);
    expect(processTimeoutMs(60)).toBe(30_000);
  });
});
