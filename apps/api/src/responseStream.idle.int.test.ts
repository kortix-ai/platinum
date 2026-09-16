import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { bunAtLeast } from './bunRuntime';

// Bun.serve's idleTimeout counts a response that is write-blocked on a slow
// but progressing reader as idle. Runs the fixture in a child process with a
// 4 s idleTimeout and real `curl --limit-rate` readers. Needs curl.
const hasCurl = Bun.which('curl') !== null;

test.skipIf(!bunAtLeast() || !hasCurl)('a slow download outlives the server idle timeout while its body is open, and a stalled one is closed after it settles', async () => {
  const proc = Bun.spawn([process.execPath, 'run', join(import.meta.dir, 'responseStream.idle.fixture.ts')], { stdout: 'pipe', stderr: 'pipe' });
  const stdoutPromise = new Response(proc.stdout).text();
  const stderrPromise = new Response(proc.stderr).text();
  const watchdog = setTimeout(() => { try { proc.kill(); } catch {} }, 60_000);
  try {
    const code = await proc.exited;
    const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
    expect(code, stderr).toBe(0);
    const r = JSON.parse(stdout.trim().split('\n').at(-1)!) as {
      total: number;
      plain: { exit: number; bytes: number };
      exempt: { exit: number; bytes: number };
      stall: { openAt10s: boolean; endedByDeadline: boolean };
      settled: Record<string, string>;
    };
    // Without the exemption the server cuts the reader mid-file (curl 18: partial).
    expect(r.plain.bytes).toBeLessThan(r.total);
    // With it, the same reader gets every byte.
    expect(r.exempt).toEqual({ exit: 0, bytes: r.total });
    expect(r.settled.exempt).toBe('all produced');
    // A client that never reads is not held forever: the restored timeout ends it.
    expect(r.stall).toEqual({ openAt10s: true, endedByDeadline: true });
  } finally {
    clearTimeout(watchdog);
    try { proc.kill(); } catch {}
    await proc.exited.catch(() => {});
  }
}, 70_000);
