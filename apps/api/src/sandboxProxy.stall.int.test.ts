import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { bunAtLeast } from './bunRuntime';

async function runFixture(greedy: boolean) {
  const proc = Bun.spawn([process.execPath, '--no-env-file', 'run', join(import.meta.dir, 'sandboxProxy.stall.fixture.ts'), ...(greedy ? ['--greedy'] : [])], { stdout: 'pipe', stderr: 'pipe' });
  const stdoutPromise = new Response(proc.stdout).text();
  const stderrPromise = new Response(proc.stderr).text();
  const watchdog = setTimeout(() => { try { proc.kill(); } catch {} }, 25_000);
  try {
    const code = await proc.exited;
    const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
    expect(code, stderr).toBe(0);
    return stdout.trim().split('\n').at(-1)!;
  } finally {
    clearTimeout(watchdog);
    try { proc.kill(); } catch {}
    await proc.exited.catch(() => {});
  }
}

// Runs each transport in a child process so its RSS and socket state are its own.
// Needs no database. Below the runtime floor the native sink is unbounded.
test.skipIf(!bunAtLeast())('a proxied response pauses the upstream when the client stops reading, and settles once on disconnect', async () => {
  const r = JSON.parse(await runFixture(false));
  const MiB = 1024 * 1024;
  // The client receive queue is fixed before GET; neither OS autotuning nor a
  // JavaScript pause can inflate the unchanged upstream production bound.
  expect(r.stalled.producedBytes).toBeLessThanOrEqual(32 * MiB);
  expect(r.stalled.producedBytes).toBe(r.stalled.producedBeforeStall);
  expect(r.stalled.receiveBufferBytes).toBe(64 * 1024 * (process.platform === 'linux' ? 2 : 1));
  expect(r.stalled.clientBytes).toBeGreaterThan(0);
  expect(r.stalled.pausedTcpForwards).toBe(1);
  expect(r.stalled.settled).toBe(0);
  // The disconnect drops the upstream and releases admission exactly once.
  expect(r.upstreamClosed).toBe(1);
  expect(r.producedAfterCancel).toBe(r.producedAtCancel);
  expect(r.settled).toBe(2);
  expect(r.diagnostics).toMatchObject({ activeTcpForwards: 0, pausedTcpForwards: 0 });
  expect(r.checksumBytes).toBe(32 * MiB + 19);
  expect(r.checksum).toBe(r.expected);

  const greedy = JSON.parse(await runFixture(true));
  // Reading eagerly still violates the very same bound, on the same socket.
  expect(greedy.stalled.producedBytes).toBe(256 * MiB);
  expect(greedy.stalled.producedBytes).toBeGreaterThan(32 * MiB);
}, 30_000);
