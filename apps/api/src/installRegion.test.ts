// Runs the served installer's region block in bash: argument, then in-shell
// PT_REGION, then the bootstrap token's region, else a refusal.
import { test, expect } from 'bun:test';
import { installRegionBlock, NO_REGION_EXIT } from './installRegion';

function run(tokenRegion: string | null, args: string[], env: Record<string, string> = {}) {
  const script = `set -euo pipefail\n${installRegionBlock(tokenRegion)}\necho "$PT_REGION $PT_ZONE"`;
  const p = Bun.spawnSync(['bash', '-c', script, 'install.sh', ...args], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env },
  });
  return { code: p.exitCode, out: p.stdout.toString().trim(), err: p.stderr.toString() };
}

test('a region argument wins, unchanged', () => {
  expect(run('eu-west', ['htok_x', 'https://cp', 'us-east', 'us-east-2']).out).toBe('us-east us-east-2');
  expect(run(null, ['htok_x', 'https://cp', 'us-east']).out).toBe('us-east us-east-1');
});

test('an in-shell PT_REGION still works when no argument is given', () => {
  expect(run('eu-west', ['htok_x', 'https://cp'], { PT_REGION: 'us-east' }).out).toBe('us-east us-east-1');
});

test("without one, the bootstrap token's region is used", () => {
  expect(run('us-east', ['htok_x', 'https://cp']).out).toBe('us-east us-east-1');
});

test('with no region anywhere the installer refuses instead of defaulting', () => {
  const r = run(null, ['htok_x', 'https://cp']);
  expect(r.code).toBe(NO_REGION_EXIT);
  expect(r.out).toBe('');
  expect(r.err).toContain('no region');
});

test('a token region that is not a plain region name is never embedded', () => {
  expect(installRegionBlock("eu'; rm -rf / #")).toContain("PT_TOKEN_REGION=''");
  expect(run("eu'; touch /tmp/x #", ['htok_x', 'https://cp']).code).toBe(NO_REGION_EXIT);
});
