import { describe, expect, test } from 'bun:test';
import {
  assessLocalRuntimeSafety,
  enforceLocalRuntimeSafety,
  LOCAL_EXTERNAL_OBSERVABILITY_OVERRIDE,
  LOCAL_LIVE_CONTROL_PLANE_OVERRIDE,
} from './localRuntimeSafety';

describe('local control-plane safety', () => {
  test('refuses the live-host port on macOS by default', () => {
    const safety = assessLocalRuntimeSafety('darwin', { PORT: '3002' });
    expect(safety.refusal).toContain('port 3002');
    expect(safety.bindHostname).toBe('127.0.0.1');
    expect(safety.backgroundWorkersEnabled).toBe(false);
  });

  test('binds other macOS development ports to loopback and disables control loops', () => {
    const safety = assessLocalRuntimeSafety('darwin', { PORT: '4300' });
    expect(safety.refusal).toBeUndefined();
    expect(safety.bindHostname).toBe('127.0.0.1');
    expect(safety.backgroundWorkersEnabled).toBe(false);
  });

  test('strips external reporting destinations but permits loopback test collectors', () => {
    const env: Record<string, string | undefined> = {
      PORT: '4300',
      PT_SENTRY_DSN: 'https://public@example.ingest.invalid/123',
      PT_HEARTBEAT_URL: 'http://127.0.0.1:9876/heartbeat',
      PT_ALERT_WEBHOOK_URL: 'not-a-url',
    };
    const safety = enforceLocalRuntimeSafety('darwin', env);
    expect(safety.blockedObservabilityVars).toEqual(['PT_SENTRY_DSN', 'PT_ALERT_WEBHOOK_URL']);
    expect(env.PT_SENTRY_DSN).toBeUndefined();
    expect(env.PT_ALERT_WEBHOOK_URL).toBeUndefined();
    expect(env.PT_HEARTBEAT_URL).toBe('http://127.0.0.1:9876/heartbeat');
  });

  test('requires separate explicit opt-ins for live control and external reporting', () => {
    const env = {
      PORT: '3002',
      PT_SENTRY_DSN: 'https://public@example.ingest.invalid/123',
      [LOCAL_LIVE_CONTROL_PLANE_OVERRIDE]: '1',
      [LOCAL_EXTERNAL_OBSERVABILITY_OVERRIDE]: '1',
    };
    const safety = assessLocalRuntimeSafety('darwin', env);
    expect(safety.refusal).toBeUndefined();
    expect(safety.bindHostname).toBeUndefined();
    expect(safety.backgroundWorkersEnabled).toBe(true);
    expect(safety.blockedObservabilityVars).toEqual([]);
  });

  test('does not alter Linux deployment behavior', () => {
    const safety = assessLocalRuntimeSafety('linux', {
      PORT: '3002',
      PT_SENTRY_DSN: 'https://public@example.ingest.invalid/123',
    });
    expect(safety).toEqual({
      bindHostname: undefined,
      backgroundWorkersEnabled: true,
      blockedObservabilityVars: [],
    });
  });
});
