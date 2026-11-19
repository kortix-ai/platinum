import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { bunAtLeast } from './bunRuntime';

// Actual loopback ingress, raw upstream, admission leases, and consumer sockets.
// Isolated because socket lifetime and process-wide diagnostics belong together.
// Native Bun socket timeout behavior cannot be advanced with JS fake timers;
// the watchdog bounds the child while its real timer/socket events are exercised.
test.skipIf(!bunAtLeast())('gateway failures close downstream transport without cutting healthy buffered drains', async () => {
  const proc = Bun.spawn([process.execPath, 'run', join(import.meta.dir, 'sandboxProxy.idle.fixture.ts')], { stdout: 'pipe', stderr: 'pipe' });
  const stdoutPromise = new Response(proc.stdout).text();
  const stderrPromise = new Response(proc.stderr).text();
  const watchdog = setTimeout(() => { try { proc.kill(); } catch {} }, 20_000);
  try {
    const code = await proc.exited;
    const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
    expect(code, stderr).toBe(0);
    const result = JSON.parse(stdout.trim().split('\n').at(-1)!);
    for (const name of ['truncated', 'chunked', 'silent']) {
      expect(result[name]).toEqual({ rejected: true, settled: 1, restored: 1 });
    }
    expect(result.stalled.beforeDeadline.settled).toBe(0);
    expect(result.stalled.beforeDeadline.bytes).toBeGreaterThan(0);
    expect(result.stalled).toMatchObject({ settled: 1, restored: 1, clientClosed: true });
    expect(result.aborted).toMatchObject({ settled: 1, restored: 1, clientClosed: true });
    expect(result.healthy, JSON.stringify(result.events)).toMatchObject({ exit: 0, bytes: result.slowBytes, settled: 1, restored: 1 });
    expect(result.events).toContainEqual(expect.objectContaining({ name: 'slow', event: 'restore', failed: false }));
    expect(result.events).toContainEqual(expect.objectContaining({ name: 'slow', event: 'upstream-end', bytes: result.slowBytes }));
    for (const name of ['truncated', 'chunked', 'silent', 'stalled', 'aborted', 'slow']) {
      expect(result.upstreamClosed[name]).toBe(1);
      if (name !== 'slow') {
        expect(result.events).toContainEqual(expect.objectContaining({ name, event: 'restore', failed: true }));
      }
    }
    expect(result.admission).toMatchObject({ active: 0, sandboxes: 0 });
    expect(result.diagnostics).toMatchObject({ activeTcpForwards: 0, pausedTcpForwards: 0 });
  } finally {
    clearTimeout(watchdog);
    try { proc.kill(); } catch {}
    await proc.exited.catch(() => {});
  }
}, 25_000);
