import { expect, test } from 'bun:test';
import { checkLanes, laneCommand, planLanes, unitKey } from './lanes.ts';
import { serialWorkflow } from './run.ts';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('one service lane serializes DB jobs; independent checks and matrix legs use the other', () => {
  const workflows = [{ path: '.github/workflows/a.yml', doc: { jobs: {
    coverage: { services: { pg: { image: 'postgres:16' } }, 'timeout-minutes': 10 },
    lint: { 'timeout-minutes': 5 },
  } } }, { path: '.github/workflows/b.yml', doc: { jobs: {
    integration: { services: { pg: { image: 'postgres:16' } }, 'timeout-minutes': 10 },
    go: { strategy: { matrix: { module: ['a', 'b'] } }, 'timeout-minutes': 15 },
  } } }];
  const lanes = checkLanes(workflows)!;
  expect(lanes.map(l => l.map(u => u.job))).toEqual([['coverage', 'integration'], ['lint', 'go', 'go']]);
  const cmd = laneCommand(lanes, 'pull_request');
  expect(cmd).toContain('HOME=/work/ci/lanes/0/home');
  expect(cmd).toContain('HOME=/work/ci/lanes/1/home');
  expect(cmd).toContain('--artifact-server-port 34567');
  expect(cmd).toContain('--artifact-server-port 34568');
  expect(cmd).toContain("--matrix 'module:a'");
  expect(cmd).toContain('wait "$p0" || result=1');
  expect(cmd).toContain('wait "$p1" || result=1');
});

test('coupled and reusable workflows retain act dependency scheduling', () => {
  for (const job of [{ needs: 'build' }, { uses: './.github/workflows/tests.yml' }]) {
    expect(checkLanes([{ path: 'deploy.yml', doc: { jobs: { deploy: job } } }])).toBeNull();
  }
  expect(checkLanes([{ path: 'lint.yml', doc: { jobs: { lint: {} } } }])).toBeNull();
});

test('non-service lane never tears down the other lane database', () => {
  const doc = JSON.parse(serialWorkflow({ jobs: {
    lint: { steps: [{ run: 'true' }] },
    db: { services: { pg: { image: 'postgres:16' } }, steps: [{ run: 'true' }] },
  } }, true));
  expect(doc.jobs.lint.steps).toEqual([{ run: 'true' }]);
  expect(doc.jobs.db.steps[0].run).toContain('docker run');
  expect(doc.jobs.db.steps.at(-1).if).toBe('always()');
});

test('a failed job makes the two-lane shell red while both lanes finish their remaining checks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-lanes-'));
  try {
    for (const sub of ['repo', 'ci', 'bin']) mkdirSync(join(dir, sub));
    for (const name of ['secrets', 'vars']) writeFileSync(join(dir, 'ci', name + '.env'), '');
    // GNU timeout is supplied by the Linux guest; this fixture exercises the
    // generated coordinator on developer machines as well as Linux.
    writeFileSync(join(dir, 'bin', 'timeout'), '#!/bin/sh\nshift 3\nexec "$@"\n', { mode: 0o755 });
    writeFileSync(join(dir, 'bin', 'act'), `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = -j ]; then job="$2"; break; fi
  shift
done
echo "$job"
[ "$job" != fail ]
`, { mode: 0o755 });
    const unit = (job: string) => ({ workflow: '.github/workflows/fixture.yml', job, services: [], timeoutMinutes: 1 });
    const script = laneCommand([[unit('db'), unit('after-db')], [unit('fail'), unit('after-failure')]], 'pull_request').replaceAll('/work', dir);
    const proc = Bun.spawn(['bash', '-c', script], { env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}` }, stdout: 'pipe', stderr: 'pipe' });
    expect(await proc.exited).toBe(1);
    const log = await Bun.file(join(dir, 'ci', 'act.log')).text();
    expect(log.trim().split('\n').sort()).toEqual(['after-db', 'after-failure', 'db', 'fail']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ─── N lanes ───────────────────────────────────────────────────────────────

const u = (job: string, opts: { services?: boolean; workflow?: string; matrix?: Record<string, unknown> } = {}) => ({
  workflow: opts.workflow ?? '.github/workflows/tests.yml', job, ...(opts.matrix ? { matrix: opts.matrix } : {}),
  services: opts.services ? [{ image: 'postgres:16', env: {} }] : [], timeoutMinutes: 10,
});

test('service-backed jobs stay together on lane 0; the rest spread longest first over N-1 lanes', () => {
  const secs: Record<string, number> = { 'api-int': 286, go: 270, 'api-unit': 135, 'api-coverage': 459, edge: 31, cli: 22, sdk: 24, typecheck: 44 };
  const units = [u('api-int', { services: true }), u('api-coverage', { services: true }), u('edge'), u('go'), u('cli'), u('api-unit'), u('sdk'), u('typecheck')];
  const lanes = planLanes(units, 4, x => secs[x.job!]);
  expect(lanes[0].map(x => x.job)).toEqual(['api-int', 'api-coverage']);
  // Longest-processing-time first onto the least-loaded lane.
  expect(lanes.slice(1).map(l => l.map(x => x.job))).toEqual([['go'], ['api-unit'], ['typecheck', 'edge', 'sdk', 'cli']]);
  const load = (l: typeof units) => l.reduce((n, x) => n + secs[x.job!], 0);
  expect(Math.max(...lanes.slice(1).map(load))).toBe(270); // the longest single job bounds it
});

test('lane count is configurable; 2 keeps today\'s split and 1 runs everything in order', () => {
  const units = [u('db', { services: true }), u('a'), u('b')];
  expect(planLanes(units, 2).map(l => l.map(x => x.job))).toEqual([['db'], ['a', 'b']]);
  expect(planLanes(units, 1).map(l => l.map(x => x.job))).toEqual([['db', 'a', 'b']]);
  // Empty lanes are dropped; with no service job the first lane is a plain one.
  expect(planLanes([u('a'), u('b')], 6).map(l => l.map(x => x.job))).toEqual([['a'], ['b']]);
  expect(planLanes([], 4)).toEqual([]);
});

test('measured seconds decide placement; unmeasured units weigh the same', () => {
  const units = [u('short'), u('long'), u('mid'), u('new')];
  const secs: Record<string, number> = { short: 10, long: 300, mid: 120 };
  expect(planLanes(units, 3, x => secs[x.job!]).map(l => l.map(x => x.job))).toEqual([['long'], ['mid', 'new', 'short']]);
  expect(unitKey('Tests', 'go', { module: 'hosts/host-agent' })).toBe('Tests|go|{"module":"hosts/host-agent"}');
  expect(unitKey('Tests', 'go', { b: 2, a: 1 })).toBe(unitKey('Tests', 'go', { a: '1', b: '2' }));
});

test('checkLanes plans N lanes and keeps coupled workflows on act', () => {
  const wf = { path: '.github/workflows/q.yml', doc: { jobs: { a: {}, b: {}, c: {}, db: { services: { pg: { image: 'postgres:16' } } } } } };
  expect(checkLanes([wf], 3)!.map(l => l.map(x => x.job))).toEqual([['db'], ['a', 'c'], ['b']]);
  expect(checkLanes([{ path: 'd.yml', doc: { jobs: { t: { uses: './.github/workflows/tests.yml' } } } }], 8)).toBeNull();
});

test('the coordinator reads workflows from and logs to the directories it is given', () => {
  const cmd = laneCommand([[u('a')], [u('b')], [u('c')]], 'push', { dir: '/work/ci/p1', logs: '/work/ci/p1-lane', combined: '/work/ci/p1.log' });
  expect(cmd).toContain("-W '/work/ci/p1/tests.yml' -j 'a'");
  expect(cmd).toContain('>>/work/ci/p1-lane-2.log');
  expect(cmd).toContain('--artifact-server-port 34569');
  expect(cmd).toContain('wait "$p2" || result=1');
  expect(cmd).toContain('cat /work/ci/p1-lane-*.log >/work/ci/p1.log');
});
