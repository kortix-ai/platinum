import { deepStrictEqual, strictEqual } from 'node:assert';
import { join } from 'node:path';
import { assertSupportedBunRuntime } from './bunRuntime';

// Explicit runtime/OS benchmark calibration, not a product-unit verdict.
// Every wave must pass. Unsupported runtimes and failed readers are not skipped.
assertSupportedBunRuntime(Bun.version, {});

const children = Array.from({ length: 2 }, () => Bun.spawn([
  process.execPath, '--no-env-file', 'run', join(import.meta.dir, 'bunRuntime.stream.fixture.ts'),
], { stdout: 'pipe', stderr: 'pipe' }));
const results = children.map(async (child) => {
  const [exit, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  return { exit, stdout, stderr };
});
// Fake timers cannot advance another process's native sockets. This bounds
// stuck workers; successful runs await real exits, not a guessed delay.
const watchdog = setTimeout(() => { for (const child of children) { try { child.kill(); } catch {} } }, 45_000);
const expected = Array.from({ length: 4 }, () => Array(4).fill(64 * 1024 * 1024));
const workers = [];
let failed = false;
try {
  for (const [worker, result] of (await Promise.all(results)).entries()) {
    let record;
    let error;
    try {
      record = JSON.parse(result.stdout.trim().split('\n').at(-1)!);
      strictEqual(result.exit, 0, `${result.stderr}\n${result.stdout}`);
      deepStrictEqual(record.waves, expected);
      strictEqual(record.completed, 16);
      strictEqual(record.pendingAfterStop, 0);
    } catch (cause) {
      failed = true;
      error = String(cause);
    }
    workers.push({ worker, exit: result.exit, record, error, stderr: result.stderr });
  }
} finally {
  clearTimeout(watchdog);
  for (const child of children) { try { child.kill(); } catch {} }
  await Promise.all(children.map((child) => child.exited.catch(() => {})));
}
console.log(JSON.stringify({
  kind: 'native-http-calibration', runtime: Bun.version,
  platform: process.platform, arch: process.arch,
  verdict: failed ? 'FAIL' : 'PASS',
  scope: 'Local runtime/OS control; not VM, fleet or complete benchmark qualification',
  workers,
}));
if (failed) process.exitCode = 1;
