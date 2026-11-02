import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { bunAtLeast } from './bunRuntime';

// Bun.serve's idleTimeout counts a proxied response that is write-blocked on a
// slow but progressing reader as idle. Runs the fixture in a child process with
// a 4 s idleTimeout and real curl readers with fixture-paced stdout demand.
const hasCurl = Bun.which('curl') !== null;

test.skipIf(!bunAtLeast() || !hasCurl)('a slow guest download outlives the server idle timeout, a client that stops reading is cut at the stall limit, and a silent upstream at the idle limit', async () => {
  const proc = Bun.spawn([process.execPath, 'run', join(import.meta.dir, 'rawHttpForward.idle.fixture.ts')], { stdout: 'pipe', stderr: 'pipe' });
  const stdoutPromise = new Response(proc.stdout).text();
  const stderrPromise = new Response(proc.stderr).text();
  const watchdog = setTimeout(() => { try { proc.kill(); } catch {} }, 80_000);
  try {
    const code = await proc.exited;
    const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
    expect(code, stderr).toBe(0);
    const r = JSON.parse(stdout.trim().split('\n').at(-1)!);
    const curlDiagnostics = JSON.stringify(r.curl);
    // `plain` (no idle control) is informational only: whether it is cut depends
    // on how much the kernel send buffer absorbs (Linux autotunes it past the
    // whole body). With the idle control the reader gets every byte; the timer
    // is restored once.
    expect(r.exempt, curlDiagnostics).toEqual({ exit: 0, bytes: r.total });
    expect(r.exemptSettled).toBe(true);
    expect(r.exemptRestored).toBe(1);
    expect(r.exemptFailedRestore).toBe(false);
    // Check actual consumer bytes and both observed lifetimes. --limit-rate
    // alone is not a portable pacing guarantee (curl 8.5 can burst on loopback).
    expect(r.exemptConsumerBytes, curlDiagnostics).toBe(r.total);
    expect(r.exemptDownloadMs, curlDiagnostics).toBeGreaterThan(8_000);
    expect(r.exemptConsumerMs, curlDiagnostics).toBeGreaterThan(8_000);
    // A client that stops reading outlives the server timer...
    expect(r.stall.at6s.settled).toBe(false);
    // ...but not the 8 s stall limit, counted from its last pull (2 s tick).
    expect(r.stall.settledAtMs).toBeGreaterThanOrEqual(8_000);
    expect(r.stall.settledAtMs).toBeLessThan(20_000);
    expect(r.stall.restored).toBe(1);
    expect(r.stall.clientClosed).toBe(true);
    expect(r.stall.failedRestore).toBe(true);
    expect(r.stall.guestClosed).toBe(1);
    // Bun has closed the server-side connection before the paused observer
    // resumes; the resumed client's close is not just stream settlement.
    expect(r.stall.abortedBeforeResume).toBe(true);
    expect(r.stall.abortedAtMs).toBeGreaterThanOrEqual(r.stall.settledAtMs);
    expect(r.stall.abortedAtMs).toBeLessThan(20_000);
    // An upstream that goes silent mid-body keeps the server timer's bound (4 s, 2 s tick).
    expect(r.quiet.exit).not.toBe(0);
    expect(r.quiet.settledAfterMs).toBeGreaterThanOrEqual(4_000);
    expect(r.quiet.settledAfterMs).toBeLessThan(10_000);
    expect(r.quiet.restored).toBe(1);
    expect(r.quiet.failedRestore).toBe(true);
    expect(r.guestClosed.silent).toBe(1);
    expect(r.releases).toEqual({ plain: 1, exempt: 1, stalled: 1, silent: 1 });
    expect(r.admissions).toBe(0);
  } finally {
    clearTimeout(watchdog);
    try { proc.kill(); } catch {}
    await proc.exited.catch(() => {});
  }
}, 90_000);
