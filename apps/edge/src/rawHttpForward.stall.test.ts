import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { bunAtLeast } from './bunRuntime';

// Runs each fixture in a child process so its RSS and socket state are its own.
async function runFixture(args: string[] = []): Promise<string> {
  const proc = Bun.spawn([process.execPath, '--no-env-file', 'run', join(import.meta.dir, 'rawHttpForward.stall.fixture.ts'), ...args], { stdout: 'pipe', stderr: 'pipe' });
  const stdoutPromise = new Response(proc.stdout).text();
  const stderrPromise = new Response(proc.stderr).text();
  // A native socket deadlock needs a real subprocess watchdog, not fake time.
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

// Below the runtime floor the client-side bound does not hold (bunRuntime.ts),
// so the assertion is skipped rather than lied about.
test.skipIf(!bunAtLeast())('a guest response pauses the guest socket when the client stops reading, and releases admission on disconnect', async () => {
  const r = JSON.parse(await runFixture());
  const MiB = 1024 * 1024;
  // The kernel receive window is controlled, not just the JS read queue.
  expect(r.stalled.receiveBufferBytes).toBeGreaterThan(0);
  expect(r.stalled.receiveBufferBytes).toBeLessThanOrEqual(128 * 1024);
  // Without the pause the guest is read as fast as it writes: all 256 MiB.
  expect(r.stalled.producedBytes).toBeLessThanOrEqual(32 * MiB);
  expect(r.stalled.clientBytes).toBeGreaterThan(0);
  expect(r.stalled.pausedForwards).toBe(1);
  expect(r.stalled.active).toBe(1);
  // The disconnect drops the guest socket and returns the slot.
  expect(r.guestClosed).toBe(1);
  expect(r.activeAfterCancel).toBe(0);
  expect(r.producedAfterCancel).toBe(r.producedAtCancel);
  expect(r.final).toMatchObject({ active: 0, sandboxes: 0, pausedForwards: 0 });
  expect(r.checksumBytes).toBe(32 * MiB + 19);
  expect(r.checksum).toBe(r.expected);
}, 30_000);

test.skipIf(!bunAtLeast())('the stalled-producer bound rejects an eager whole-body consumer', async () => {
  const r = JSON.parse(await runFixture(['--greedy-negative-control']));
  expect(r.greedyNegativeControl).toBe(true);
  expect(r.stalled.receiveBufferBytes).toBeGreaterThan(0);
  expect(r.stalled.receiveBufferBytes).toBeLessThanOrEqual(128 * 1024);
  expect(r.stalled.clientBytes).toBeGreaterThan(0);
  expect(r.stalled.producedBytes).toBe(256 * 1024 * 1024);
  expect(r.stalled.producedBytes).toBeGreaterThan(32 * 1024 * 1024);
  expect(r.guestClosed).toBe(1);
  expect(r.activeAfterCancel).toBe(0);
  expect(r.producedAfterCancel).toBe(r.producedAtCancel);
  expect(r.final).toMatchObject({ active: 0, sandboxes: 0, pausedForwards: 0 });
}, 30_000);
