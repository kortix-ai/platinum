// Every HANDLED failure must reach Better Stack — and a storm must not flood it.
//
// Before this, the CP raised exactly five things to Better Stack (unhandled
// 500s, unhandledRejection, uncaughtException, two cordon cases). Handled
// failures — failed commands, failed starts, build/archive/transfer failures —
// landed in host_events and nowhere else, which is why 1686 failures over 14
// days were only ever found by a hand-written SQL query.
import { test, expect, describe, beforeEach } from 'bun:test';
import { shouldCapture, _resetCaptureWindows } from './hostEvents';

describe('host-event → Better Stack capture', () => {
  beforeEach(() => _resetCaptureWindows());

  test('an error event is raised', () => {
    expect(shouldCapture('cmd_failed', 'error', 1000).send).toBe(true);
  });

  test('warn/info are NOT raised — this is for operator-actionable failures', () => {
    expect(shouldCapture('vm_disk_pressure', 'warn', 1000).send).toBe(false);
    expect(shouldCapture('host_recovered', 'info', 1000).send).toBe(false);
  });

  test('a storm of the same kind raises ONCE per window, not 250 times', () => {
    const t0 = 1_000_000;
    expect(shouldCapture('cmd_failed', 'error', t0).send).toBe(true);
    let sent = 0;
    for (let i = 1; i <= 250; i++) if (shouldCapture('cmd_failed', 'error', t0 + i * 1000).send) sent++;
    expect(sent).toBe(0);              // all inside the 5-minute window
  });

  test('the next raise carries how many were suppressed — the rate is the signal', () => {
    const t0 = 2_000_000;
    shouldCapture('cmd_failed', 'error', t0);
    for (let i = 0; i < 42; i++) shouldCapture('cmd_failed', 'error', t0 + 1000);
    const after = shouldCapture('cmd_failed', 'error', t0 + 6 * 60_000);
    expect(after.send).toBe(true);
    expect(after.suppressed).toBe(42);
  });

  test('different kinds do not suppress each other — a second failure class still pages', () => {
    const t0 = 3_000_000;
    expect(shouldCapture('cmd_failed', 'error', t0).send).toBe(true);
    expect(shouldCapture('failed_start', 'error', t0).send).toBe(true);
    expect(shouldCapture('build_failed_terminal', 'error', t0).send).toBe(true);
  });
});
