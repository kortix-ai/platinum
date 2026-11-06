import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Platinum } from '../../packages/sdk-ts/src/index.ts';
import { SandboxJournal } from './lifecycle.ts';
import { planPhases } from './phases.ts';
import { runUnit, type RunInput } from './run.ts';

const W = (name: string) => `.github/workflows/${name}.yml`;
const tests = { name: 'Tests', on: { workflow_call: {} }, jobs: {
  'api-int': { services: { pg: { image: 'postgres:16' } }, steps: [{ run: 'true' }] },
  'api-unit': { steps: [{ run: 'true' }] },
  go: { strategy: { matrix: { module: ['hosts/host-agent', 'hosts/invm-agent'] } }, steps: [{ run: 'true' }] },
} };
const deployCp = { name: 'Deploy Control Plane', on: { push: {}, workflow_dispatch: {} }, jobs: {
  tests: { if: "${{ vars.PT_TESTS_RECEIPT == '' }}", uses: './.github/workflows/tests.yml' },
  deploy: { needs: 'tests', environment: 'Development', steps: [{ run: 'true' }] },
} };
const deployHosts = { name: 'Deploy Hosts', on: { push: {} }, jobs: {
  tests: { if: "${{ vars.PT_TESTS_RECEIPT == '' }}", uses: './.github/workflows/tests.yml' },
  roll: { needs: 'tests', environment: 'Development', steps: [{ run: 'true' }] },
} };
const quality = { name: 'Quality', on: { push: {} }, jobs: { typecheck: { steps: [{ run: 'true' }] } } };
const secretScan = { name: 'Secret Scan', on: { push: {} }, jobs: { gitleaks: { steps: [{ run: 'true' }] } } };
const releaseSdks = { name: 'Release SDKs', on: { push: {} }, jobs: { resolve: { steps: [] }, npm: { needs: 'resolve', steps: [] } } };

// ─── the plan ──────────────────────────────────────────────────────────────

test('a deploying push runs the suite and the checks first, then deploy-cp, deploy-hosts and the rest', () => {
  const p = planPhases([
    { path: W('deploy-hosts'), doc: deployHosts }, { path: W('quality'), doc: quality }, { path: W('release-sdks'), doc: releaseSdks },
    { path: W('deploy-cp'), doc: deployCp }, { path: W('secret-scan'), doc: secretScan },
  ]);
  expect(p).toEqual({
    tests: W('tests'),
    checks: [W('tests'), W('quality'), W('secret-scan')],
    deploys: [W('deploy-cp'), W('deploy-hosts'), W('release-sdks')],
  });
});

test('a promotion bundle is the suite plus its own checks, then the one deploy', () => {
  expect(planPhases([{ path: W('deploy-cp'), doc: deployCp }, { path: W('secret-scan'), doc: secretScan }]))
    .toEqual({ tests: W('tests'), checks: [W('tests'), W('secret-scan')], deploys: [W('deploy-cp')] });
});

test('bundles with nothing that honours a receipt keep the single executor', () => {
  expect(planPhases([{ path: W('quality'), doc: quality }, { path: W('secret-scan'), doc: secretScan }])).toBeNull();
  // A workflow that only shares the file name pattern but calls no suite is not gated.
  expect(planPhases([{ path: W('deploy-cp'), doc: { jobs: { deploy: { environment: 'x', steps: [] } } } }])).toBeNull();
});

test('a workflow that touches a GitHub Environment is never run as a lane check', () => {
  const diag = { name: 'Diag', on: { push: {} }, jobs: { inspect: { environment: 'Production', steps: [] } } };
  expect(planPhases([{ path: W('deploy-cp'), doc: deployCp }, { path: W('diag'), doc: diag }])!.deploys).toEqual([W('deploy-cp'), W('diag')]);
});

// ─── runUnit end to end against a fake control plane ───────────────────────

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const t = (s: number) => new Date(Date.UTC(2026, 9, 2, 16, 0, s)).toISOString();
const line = (jobID: string, job: string, s: number, extra: Record<string, unknown> = {}) => JSON.stringify({ jobID, job, time: t(s), msg: 'step', ...extra });
const result = (jobID: string, job: string, s: number, jobResult: string, matrix?: Record<string, unknown>) =>
  JSON.stringify({ jobID, job, time: t(s), jobResult, ...(matrix ? { matrix } : {}) });

function suiteLog(opts: { red?: boolean; partial?: boolean } = {}) {
  return [
    line('api-int', 'Tests/api-int', 0), result('api-int', 'Tests/api-int', 40, 'success'),
    line('api-unit', 'Tests/api-unit', 0), result('api-unit', 'Tests/api-unit', 12, opts.red ? 'failure' : 'success'),
    line('go', 'Tests/go (hosts/host-agent)', 0, { matrix: { module: 'hosts/host-agent' } }),
    result('go', 'Tests/go (hosts/host-agent)', 30, 'success', { module: 'hosts/host-agent' }),
    ...(opts.partial ? [] : [result('go', 'Tests/go (hosts/invm-agent)', 20, 'success', { module: 'hosts/invm-agent' })]),
    result('gitleaks', 'Secret Scan/gitleaks', 3, 'success'),
  ].join('\n');
}
const deployLog = [result('tests', 'Deploy Control Plane/tests', 0, 'skipped'), result('deploy', 'Deploy Control Plane/deploy', 9, 'success')].join('\n');

function phaseRig(opts: { red?: boolean; partial?: boolean; vars?: Record<string, string>; deployExit?: number; workflows?: string[] } = {}) {
  const j = new SandboxJournal(mkdtempSync(join(tmpdir(), 'ci-phases-')));
  dirs.push(j.dir);
  const files: Record<string, string> = {
    [`/work/repo/${W('deploy-cp')}`]: JSON.stringify(deployCp), [`/work/repo/${W('secret-scan')}`]: JSON.stringify(secretScan),
    [`/work/repo/${W('tests')}`]: JSON.stringify(tests), [`/work/repo/${W('deploy-hosts')}`]: JSON.stringify(deployHosts),
    '/work/ci/p1.log': suiteLog(opts), '/work/ci/p2.log': deployLog, '/work/ci/act.log': deployLog,
  };
  const writes: Array<{ path: string; body: string }> = [], starts: string[] = [], all: string[] = [];
  const pt = new Platinum({ apiUrl: 'https://api.invalid', token: 'fixture', fetch: (async (url, init) => {
    const u = new URL(String(url)), path = u.pathname, method = init?.method ?? 'GET';
    if (path === '/v1/sandboxes') return Response.json({ id: 'sbx_job' });
    if (method === 'DELETE') return Response.json({ state: 'stopping' });
    if (path.endsWith('/exec')) return Response.json({ result: { exit_code: 0, stdout: '', stderr: '' } });
    if (path.endsWith('/files') && method === 'GET') {
      const p = u.searchParams.get('path')!;
      return p in files ? new Response(files[p]) : Response.json({ code: 'not_found' }, { status: 404 });
    }
    if (path.endsWith('/files')) { writes.push({ path: u.searchParams.get('path')!, body: String(init!.body) }); return Response.json({ ok: true }); }
    if (path.endsWith('/processes') && method === 'POST') {
      const cmd = JSON.parse(String(init!.body)).cmd[2] as string;
      all.push(cmd);
      if (!cmd.includes('dockerd')) starts.push(cmd); // the docker daemon is not a phase
      return Response.json({ handle: `p_${all.length}` });
    }
    if (path.includes('/processes/')) {
      const cmd = all[Number(path.split('p_').at(-1)) - 1];
      const exit = cmd.includes('/work/ci/p1/') ? (opts.red ? 1 : 0) : cmd.includes('/work/ci/p2-') ? opts.deployExit ?? 0 : 0;
      return Response.json({ handle: 'p', running: false, exit_code: exit });
    }
    if (path.endsWith('/sbx_job')) return Response.json({ id: 'sbx_job', state: 'running', backupIntervalMin: 0 });
    throw new Error(`Unexpected ${method} ${path}`);
  }) as typeof fetch });
  const input: RunInput = { repo: 'owner/repo', sha: 'a'.repeat(40), ref: 'refs/heads/main', event: 'push', payload: {},
    unit: { workflow: 'event-checks', workflows: opts.workflows ?? [W('deploy-cp'), W('secret-scan')], services: [], timeoutMinutes: 30 },
    cloneToken: 'clone-fixture', secrets: {}, vars: { OTHER: 'kept', ...opts.vars }, journal: j, lanes: 3,
    testsFirst: { receiptId: 'f'.repeat(32) } };
  return { pt, input, writes, starts };
}

const varsWrites = (writes: Array<{ path: string; body: string }>) => writes.filter(w => w.path === '/work/ci/vars.env').map(w => w.body);

test('a green suite deploys in a second phase on the run\'s own receipt', async () => {
  const r = phaseRig();
  const out = await runUnit(r.pt, r.input);
  expect(out.error).toBeUndefined();
  expect(out.ok).toBe(true);
  expect(r.starts).toHaveLength(2);
  // Phase 1: suite + checks as lane units from their own directory, the service job alone on lane 0.
  expect(r.starts[0]).toContain("-W '/work/ci/p1/tests.yml' -j 'api-int'");
  expect(r.starts[0]).toContain("-W '/work/ci/p1/secret-scan.yml' -j 'gitleaks'");
  expect(r.starts[0]).not.toContain('deploy-cp.yml');
  expect(r.writes.some(w => w.path === '/work/ci/p1/tests.yml')).toBe(true);
  // Phase 2: the deployment only, with the receipt, on the account home.
  expect(r.starts[1]).toContain("-W '/work/ci/workflows/deploy-cp.yml' --concurrent-jobs 1");
  expect(r.starts[1]).toContain('getent passwd');
  expect(r.starts[1]).not.toContain('secret-scan');
  expect(varsWrites(r.writes)).toEqual(['OTHER="kept"\n', `OTHER="kept"\nPT_TESTS_RECEIPT="${'f'.repeat(32)}"\nPT_TESTS_RECEIPT_SHA="${'a'.repeat(40)}"\n`]);
  expect(out.jobs.map(j => j.job)).toEqual(['api-int', 'api-unit', 'go', 'go', 'gitleaks', 'tests', 'deploy']);
  // Durations measured from act's own timestamps feed the next plan.
  expect(out.seconds).toMatchObject({ 'Tests|api-int|{}': 40, 'Tests|api-unit|{}': 12, 'Tests|go|{"module":"hosts/host-agent"}': 30 });
});

test.each([
  ['red', { red: true }, 'suite or checks failed'],
  ['partial', { partial: true }, 'not proven in full'],
] as const)('a %s suite deploys nothing and never sets a receipt', async (_, opts, error) => {
  const r = phaseRig(opts);
  const out = await runUnit(r.pt, r.input);
  expect(out.ok).toBe(false);
  expect(out.error).toContain(error);
  expect(out.error).toContain('nothing deployed');
  expect(r.starts).toHaveLength(1);
  expect(varsWrites(r.writes).some(v => v.includes('PT_TESTS_RECEIPT'))).toBe(false);
});

test('a failed deploy phase is red and keeps the proven suite on the record', async () => {
  const r = phaseRig({ deployExit: 1 });
  const out = await runUnit(r.pt, r.input);
  expect(out.ok).toBe(false);
  expect(out.error).toContain('deploy phase');
  expect(out.jobs.filter(j => j.job === 'api-unit')).toHaveLength(1);
});

test('a promotion that already holds a receipt keeps the single executor', async () => {
  const r = phaseRig({ vars: { PT_TESTS_RECEIPT: '1'.repeat(32) } });
  const out = await runUnit(r.pt, r.input);
  expect(out.ok).toBe(true);
  expect(r.starts).toHaveLength(1);
  expect(r.starts[0]).toContain("-W '/work/ci/workflows' --concurrent-jobs 1");
  expect(r.writes.some(w => w.path.startsWith('/work/ci/p1/'))).toBe(false);
});

test('the deploy phase runs deploy-cp before deploy-hosts and stops at the first failure', async () => {
  const r = phaseRig({ workflows: [W('deploy-hosts'), W('deploy-cp')] });
  await runUnit(r.pt, r.input);
  const script = r.starts[1];
  expect(script.indexOf('deploy-cp.yml')).toBeLessThan(script.indexOf('deploy-hosts.yml'));
  // Execute the generated coordinator with an act that fails deploy-cp.
  const dir = mkdtempSync(join(tmpdir(), 'ci-phase2-'));
  dirs.push(dir);
  for (const sub of ['repo', 'ci', 'bin']) mkdirSync(join(dir, sub));
  for (const name of ['secrets', 'vars']) writeFileSync(join(dir, 'ci', name + '.env'), '');
  writeFileSync(join(dir, 'bin', 'act'), `#!/bin/sh
while [ "$#" -gt 0 ]; do [ "$1" = -W ] && wf="$2"; shift; done
echo "$wf" >>${dir}/ci/ran
case "$wf" in *deploy-cp*) exit 1;; esac
`, { mode: 0o755 });
  const proc = Bun.spawn(['bash', '-c', script.replaceAll('/work/', `${dir}/`)], { env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}` }, stdout: 'pipe', stderr: 'pipe' });
  expect(await proc.exited).toBe(1);
  expect(readFileSync(join(dir, 'ci', 'ran'), 'utf8').trim().split('\n')).toEqual([`${dir}/ci/workflows/deploy-cp.yml`]);
});

// ─── the `deploy` stage: from it on, a newer push no longer replaces the run ──

test('a deploying run reports `deploy` only after a green suite, before phase 2 starts', async () => {
  const r = phaseRig();
  const stages: string[] = [];
  let startsAtDeploy = -1;
  await runUnit(r.pt, { ...r.input, onProgress: p => { stages.push(p.stage); if (p.stage === 'deploy') startsAtDeploy = r.starts.length; } });
  expect(stages.indexOf('checks')).toBeGreaterThanOrEqual(0);
  expect(stages.indexOf('deploy')).toBeGreaterThan(stages.indexOf('checks'));
  expect(startsAtDeploy).toBe(1); // phase 1 ran, phase 2 had not started
  expect(r.starts).toHaveLength(2);
});

test('a red suite never reports `deploy`', async () => {
  const r = phaseRig({ red: true });
  const stages: string[] = [];
  await runUnit(r.pt, { ...r.input, onProgress: p => stages.push(p.stage) });
  expect(stages).not.toContain('deploy');
});

test('a promotion on a receipt reports `deploy` before its single executor starts', async () => {
  const r = phaseRig({ vars: { PT_TESTS_RECEIPT: '1'.repeat(32) } });
  let startsAtDeploy = -1;
  await runUnit(r.pt, { ...r.input, onProgress: p => { if (p.stage === 'deploy') startsAtDeploy = r.starts.length; } });
  expect(startsAtDeploy).toBe(0);
  expect(r.starts).toHaveLength(1);
});

test('a run stopped during checks never starts its deployment', async () => {
  const r = phaseRig();
  const stop = new AbortController();
  const out = await runUnit(r.pt, { ...r.input, signal: stop.signal, onProgress: p => { if (p.stage === 'checks') stop.abort(); } });
  expect(out.cancelled).toBe(true);
  expect(r.starts).toHaveLength(1);
  expect(r.starts[0]).not.toContain('/work/ci/p2-');
});

test('a push bundle that deploys nothing runs its checks in lanes and never reports `deploy`', async () => {
  const r = phaseRig({ workflows: [W('tests'), W('secret-scan')] });
  const stages: string[] = [];
  await runUnit(r.pt, { ...r.input, onProgress: p => stages.push(p.stage) });
  expect(r.starts).toHaveLength(1);
  expect(r.starts[0]).toContain('/work/ci/lanes/');
  expect(r.starts[0]).toContain("-j 'gitleaks'");
  expect(r.starts[0]).not.toContain('--concurrent-jobs 1');
  expect(stages).not.toContain('deploy');
});
