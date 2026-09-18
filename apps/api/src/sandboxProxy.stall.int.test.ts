import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { bunAtLeast } from './bunRuntime';

// Runs the fixture in a child process so its RSS and socket state are its own.
// Needs no database. Below the runtime floor the client-side bound does not
// hold (bunRuntime.ts), so the assertion is skipped rather than lied about.
test.skipIf(!bunAtLeast())('a proxied response pauses the upstream when the client stops reading, and settles once on disconnect', async () => {
  const proc = Bun.spawn([process.execPath, 'run', join(import.meta.dir, 'sandboxProxy.stall.fixture.ts')], { stdout: 'pipe', stderr: 'pipe' });
  const stdoutPromise = new Response(proc.stdout).text();
  const stderrPromise = new Response(proc.stderr).text();
  const watchdog = setTimeout(() => { try { proc.kill(); } catch {} }, 25_000);
  try {
    const code = await proc.exited;
    const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
    expect(code, stderr).toBe(0);
    const r = JSON.parse(stdout.trim().split('\n').at(-1)!);
    const MiB = 1024 * 1024;
    // Without the pause the upstream is read as fast as it writes: all 256 MiB.
    expect(r.stalled.producedBytes).toBeLessThanOrEqual(32 * MiB);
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
  } finally {
    clearTimeout(watchdog);
    try { proc.kill(); } catch {}
    await proc.exited.catch(() => {});
  }
}, 30_000);
