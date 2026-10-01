import { expect, test } from 'bun:test';
import { checkLanes, laneCommand } from './lanes.ts';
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
