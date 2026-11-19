import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { bunAtLeast } from './bunRuntime';

async function runFixture(greedy: boolean) {
  const proc = Bun.spawn([process.execPath, '--no-env-file', 'run', join(import.meta.dir, 'responseStream.stall.fixture.ts'), ...(greedy ? ['--greedy'] : [])], { stdout: 'pipe', stderr: 'pipe' });
  const stdoutPromise = new Response(proc.stdout).text();
  const stderrPromise = new Response(proc.stderr).text();
  const watchdog = setTimeout(() => { try { proc.kill(); } catch {} }, 12_000);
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
test.skipIf(!bunAtLeast())('a streamed response stops pulling when the TCP client stops reading, and releases on disconnect', async () => {
  const result = JSON.parse(await runFixture(false)) as {
    stalled: { producedBeforeStall: number; producedBytes: number; clientBytes: number; receiveBufferBytes: number; active: number; released: number };
    producedAtCancel: number; producedAfterCancel: number; sourceCancels: number; released: number;
    diagnostics: { active: number; closed: number; cancelled: number; errored: number; collected: number };
    checksumBytes: number; checksum: number; expectedChecksum: number;
  };
  const MiB = 1024 * 1024;
  // SO_RCVBUF is locked before the request: the OS cannot hide tens of MiB of
  // received data behind pause(). The production bound itself is unchanged.
  expect(result.stalled.producedBytes).toBeLessThanOrEqual(16 * MiB);
  expect(result.stalled.producedBytes).toBe(result.stalled.producedBeforeStall);
  expect(result.stalled.receiveBufferBytes).toBe(64 * 1024 * (process.platform === 'linux' ? 2 : 1));
  expect(result.stalled.clientBytes).toBeGreaterThan(0);
  expect(result.stalled.active).toBe(1);
  expect(result.stalled.released).toBe(0);
  // The disconnect reaches the source and the lease exactly once.
  expect(result.sourceCancels).toBe(1);
  expect(result.producedAfterCancel).toBe(result.producedAtCancel);
  expect(result.diagnostics).toMatchObject({ active: 0, cancelled: 1, closed: 1, errored: 0, collected: 0 });
  expect(result.released).toBe(2);
  expect(result.checksumBytes).toBe(2 * MiB + 19);
  expect(result.checksum).toBe(result.expectedChecksum);

  const greedy = JSON.parse(await runFixture(true)) as { stalled: { producedBytes: number } };
  // The same calibrated client must still expose an unbounded response sink.
  expect(greedy.stalled.producedBytes).toBe(256 * MiB);
  expect(greedy.stalled.producedBytes).toBeGreaterThan(16 * MiB);
}, 20_000);
