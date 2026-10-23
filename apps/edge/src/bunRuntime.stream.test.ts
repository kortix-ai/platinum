import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { bunAtLeast } from './bunRuntime';

// A green forwarder test cannot qualify a runtime whose own HTTP writer emits
// malformed chunks under competing traffic. All waves must pass; no retries.
test.skipIf(!bunAtLeast())('native chunked downloads complete under competing process load', async () => {
  const children = Array.from({ length: 2 }, () => Bun.spawn([
    process.execPath, '--no-env-file', 'run', join(import.meta.dir, 'bunRuntime.stream.fixture.ts'),
  ], { stdout: 'pipe', stderr: 'pipe' }));
  const results = children.map(async (child) => {
    const [exit, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    return { exit, stdout, stderr };
  });
  // Fake timers cannot advance another process's native sockets. This only
  // bounds stuck workers; successful runs await their real exit, not a delay.
  const watchdog = setTimeout(() => { for (const child of children) { try { child.kill(); } catch {} } }, 45_000);
  try {
    for (const result of await Promise.all(results)) {
      expect(result.exit, `${result.stderr}\n${result.stdout}`).toBe(0);
      const record = JSON.parse(result.stdout.trim().split('\n').at(-1)!);
      expect(record.waves).toEqual(Array.from({ length: 4 }, () => Array(4).fill(64 * 1024 * 1024)));
      expect(record.completed).toBe(16);
      expect(record.pendingAfterStop).toBe(0);
    }
  } finally {
    clearTimeout(watchdog);
    for (const child of children) { try { child.kill(); } catch {} }
    await Promise.all(children.map((child) => child.exited.catch(() => {})));
  }
}, 50_000);
