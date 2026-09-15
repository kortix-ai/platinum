// The HTTP-boundary fixture uses Bun module mocks and a reduced body cap. Run
// it in a child process so neither the parent test runner nor sibling suites
// inherit those process/module mutations.

import { expect, test } from 'bun:test';

test('recovery absence completion HTTP boundary (isolated fixture)', async () => {
  const fixture = `${import.meta.dir}/hosts.juicefsRecoveryAbsence.route.fixture.ts`;
  const proc = Bun.spawn(['bun', 'test', fixture], {
    cwd: import.meta.dir,
    env: { ...process.env, PT_MAX_REQUEST_BODY_BYTES: String(4 * 1024 * 1024) },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  await proc.exited;
  const output = `${stdout}\n${stderr}`;
  expect(proc.exitCode, output).toBe(0);
  expect(output).toContain('10 pass');
});
