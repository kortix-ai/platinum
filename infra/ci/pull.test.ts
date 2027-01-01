// A transient registry error must not fail a CI run before any test executes.
// 2026-09-30: staging api-int died in "isolated job services" on one failed
// postgres:16 pull. These run the generated shell against a fake `docker`.
import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pullWithRetry, serialWorkflow } from './run.ts';

function fakeDocker(failPulls: number) {
  const dir = mkdtempSync(join(tmpdir(), 'pull-'));
  writeFileSync(join(dir, 'count'), '0');
  const bin = join(dir, 'docker');
  // `image inspect` misses until a pull succeeded; `pull` fails N times first.
  writeFileSync(bin, `#!/bin/bash
d=${dir}
if [ "$1" = image ]; then [ -f $d/pulled ] && exit 0 || exit 1; fi
if [ "$1" = pull ]; then n=$(cat $d/count); echo $((n+1)) > $d/count
  [ "$n" -lt ${failPulls} ] && exit 1; touch $d/pulled; exit 0; fi
exit 0
`);
  chmodSync(bin, 0o755);
  return dir;
}

function run(script: string, dir: string) {
  return Bun.spawnSync(['bash', '-c', script], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
}

test('a pull that fails twice then succeeds does not fail the step', () => {
  const dir = fakeDocker(2);
  const r = run(pullWithRetry('postgres:16', 5, 0), dir);
  expect(r.exitCode).toBe(0);
  expect(readFileSync(join(dir, 'count'), 'utf8').trim()).toBe('3');
});

test('a registry that never answers still fails, after the bounded attempts', () => {
  const dir = fakeDocker(99);
  const r = run(pullWithRetry('postgres:16', 3, 0), dir);
  expect(r.exitCode).toBe(1);
  expect(r.stderr.toString()).toContain('could not pull postgres:16 after 3 attempts');
  expect(readFileSync(join(dir, 'count'), 'utf8').trim()).toBe('3');
});

test('the injected job-services step pulls with retry BEFORE docker run', () => {
  const wf = JSON.parse(serialWorkflow({ jobs: { t: { services: { pg: { image: 'postgres:16' } }, steps: [{ run: 'x' }] } } }));
  const step = wf.jobs.t.steps.find((s: any) => s.name === 'Platinum: isolated job services');
  expect(step.run.indexOf('docker pull -q')).toBeGreaterThan(-1);
  expect(step.run.indexOf('docker pull -q')).toBeLessThan(step.run.indexOf('docker run -d'));
});
