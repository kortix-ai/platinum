import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { bunAtLeast } from './bunRuntime';

// Runs the fixture in a child process so its RSS and socket state are its own.
// Needs no database. On a runtime below the floor the bound does not hold (that
// is why the floor exists), so the assertion is skipped rather than lied about.
test.skipIf(!bunAtLeast())('a streamed response stops pulling when the TCP client stops reading, and releases on disconnect', async () => {
  const proc = Bun.spawn([process.execPath, 'run', join(import.meta.dir, 'responseStream.stall.fixture.ts')], { stdout: 'pipe', stderr: 'pipe' });
  const stdoutPromise = new Response(proc.stdout).text();
  const stderrPromise = new Response(proc.stderr).text();
  const watchdog = setTimeout(() => { try { proc.kill(); } catch {} }, 12_000);
  try {
    const code = await proc.exited;
    const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
    expect(code, stderr).toBe(0);
    const result = JSON.parse(stdout.trim().split('\n').at(-1)!) as {
      stalled: { producedBytes: number; clientBytes: number; active: number; released: number };
      producedAtCancel: number; producedAfterCancel: number; sourceCancels: number; released: number;
      diagnostics: { active: number; closed: number; cancelled: number; errored: number; collected: number };
      checksumBytes: number; checksum: number; expectedChecksum: number;
    };
    const MiB = 1024 * 1024;
    // Bun 1.3.14 pulled all 256 MiB into native memory here. On the floor
    // runtime production stops at the socket's writable edge (~7.5 MiB).
    expect(result.stalled.producedBytes).toBeLessThanOrEqual(16 * MiB);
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
  } finally {
    clearTimeout(watchdog);
    try { proc.kill(); } catch {}
    await proc.exited.catch(() => {});
  }
}, 20_000);
