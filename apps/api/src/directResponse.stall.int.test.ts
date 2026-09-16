import { expect, test } from 'bun:test';
import { join } from 'node:path';

test('the pinned Bun runtime backpressures a direct response when the TCP client stops reading', async () => {
  const proc = Bun.spawn([
    process.execPath,
    'run',
    join(import.meta.dir, 'directResponse.stall.fixture.ts'),
  ], { stdout: 'pipe', stderr: 'pipe' });
  const stdoutPromise = new Response(proc.stdout).text();
  const stderrPromise = new Response(proc.stderr).text();
  const watchdog = setTimeout(() => { try { proc.kill(); } catch {} }, 7_000);
  try {
    const code = await proc.exited;
    const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
    expect(code, stderr).toBe(0);
    const line = stdout.trim().split('\n').at(-1)!;
    const result = JSON.parse(line) as {
      producedBytes: number; clientBytes: number; rssBytes: number;
      bridge: { queuedBytes: number; writingBytes: number; backpressured: boolean };
      afterDisconnect: { state: string; queuedBytes: number; writingBytes: number };
      sourceAborted: number; settled: number;
      diagnostics: { active: number; backpressured: number; queuedBytes: number; writingBytes: number };
      checksumBytes: number; checksum: number; expectedChecksum: number;
    };
    // Bun 1.3.14 produced the full 64 MiB here and retained it in the native HTTP
    // sink. Bun 1.4.2 stops after the socket tail plus this bridge's one-chunk
    // envelope. Leave headroom for kernel/socket variation across Linux and macOS.
    expect(result.producedBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(result.clientBytes).toBeGreaterThan(0);
    expect(result.bridge.queuedBytes + result.bridge.writingBytes).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(result.bridge.backpressured).toBe(true);
    expect(result.afterDisconnect.state).toBe('cancelled');
    expect(result.afterDisconnect.queuedBytes + result.afterDisconnect.writingBytes).toBe(0);
    expect(result.sourceAborted).toBe(1);
    expect(result.settled).toBe(1);
    expect(result.diagnostics).toEqual({ active: 0, backpressured: 0, queuedBytes: 0, writingBytes: 0 });
    expect(result.checksumBytes).toBe(2 * 1024 * 1024 + 19);
    expect(result.checksum).toBe(result.expectedChecksum);
  } finally {
    clearTimeout(watchdog);
    try { proc.kill(); } catch {}
    await proc.exited.catch(() => {});
  }
}, 12_000);
