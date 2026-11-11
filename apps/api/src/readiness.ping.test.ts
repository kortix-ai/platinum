// The guest's ping reply carries its runtime's readiness as runtime_ready /
// runtime_reason (invm-agent main.go resp, read the same way by the host's
// heartbeat probe). The control plane's on-demand probe read runtimeReady,
// which no agent sends, so it never reported a runtime ready (Dev 2026-11-10).
import { describe, expect, test } from 'bun:test';
import { readinessFromPing } from './invmAgent';

describe('readiness from a guest ping reply', () => {
  test("the agent's own field names", () => {
    expect(readinessFromPing({ ok: true, runtime_ready: true })).toEqual({ alive: true, runtimeReady: true, runtimeReason: null });
    expect(readinessFromPing({ ok: true, runtime_ready: false, runtime_reason: 'initial_opencode_session_failed' }))
      .toEqual({ alive: true, runtimeReady: false, runtimeReason: 'initial_opencode_session_failed' });
  });
  test('no runtime surface stays unknown, never false', () => {
    expect(readinessFromPing({ ok: true })).toEqual({ alive: true, runtimeReady: null, runtimeReason: null });
  });
  test('camelCase is still read', () => {
    expect(readinessFromPing({ ok: true, runtimeReady: true })).toMatchObject({ runtimeReady: true });
  });
  test('a failed ping is not alive', () => {
    expect(readinessFromPing({ ok: false, runtime_ready: true })).toEqual({ alive: false, runtimeReady: null, runtimeReason: null });
    expect(readinessFromPing(null).alive).toBe(false);
  });
});
