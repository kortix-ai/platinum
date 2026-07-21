import { test, expect, describe } from 'bun:test';
import { readConfig, evaluate, formatPayload, type Metrics, type Config } from './alert-cron';

const cfg: Config = {
  stuckProvisioningMin: 3, hostSilentMin: 3, queueBacklogMin: 2,
  failedWindowMin: 5, failedCountThreshold: 5, diskFullPct: 90, webhookUrl: '',
};
const zero: Metrics = { stuckProvisioning: 0, silentHosts: 0, queueBacklog: 0, failedCommands: 0, fullHosts: 0, hostErrorSpike: 0, cordonedOrDiskCrit: 0 };

describe('evaluate', () => {
  test('all-clear → no alerts', () => {
    expect(evaluate(zero, cfg)).toHaveLength(0);
  });

  test('stuck provisioning is critical', () => {
    const a = evaluate({ ...zero, stuckProvisioning: 2 }, cfg);
    expect(a).toHaveLength(1);
    expect(a[0].key).toBe('stuck_provisioning');
    expect(a[0].severity).toBe('critical');
    expect(a[0].message).toContain('2 sandbox');
  });

  test('silent host is critical', () => {
    const a = evaluate({ ...zero, silentHosts: 1 }, cfg);
    expect(a[0].key).toBe('host_silent');
    expect(a[0].severity).toBe('critical');
  });

  test('queue backlog & disk are warnings', () => {
    expect(evaluate({ ...zero, queueBacklog: 4 }, cfg)[0].severity).toBe('warning');
    expect(evaluate({ ...zero, fullHosts: 1 }, cfg)[0].severity).toBe('warning');
  });

  test('failed_commands only fires at/above the threshold', () => {
    expect(evaluate({ ...zero, failedCommands: 4 }, cfg)).toHaveLength(0); // below 5
    expect(evaluate({ ...zero, failedCommands: 5 }, cfg)).toHaveLength(1); // at 5
  });

  test('multiple breaches all surface', () => {
    const a = evaluate({ stuckProvisioning: 1, silentHosts: 2, queueBacklog: 3, failedCommands: 9, fullHosts: 1, hostErrorSpike: 0, cordonedOrDiskCrit: 0 }, cfg);
    expect(a.map(x => x.key).sort()).toEqual(
      ['failed_commands', 'host_disk', 'host_silent', 'queue_backlog', 'stuck_provisioning']);
  });

  // The 2026-07-21 archive storm: one host emitted 362 error events over 90 min
  // and was invisible. These two would have paged within a minute.
  test('per-host error spike fires critical at/above 8 (not below)', () => {
    expect(evaluate({ ...zero, hostErrorSpike: 7 }, cfg)).toHaveLength(0);
    const a = evaluate({ ...zero, hostErrorSpike: 8 }, cfg);
    expect(a).toHaveLength(1);
    expect(a[0].key).toBe('host_error_spike');
    expect(a[0].severity).toBe('critical');
  });

  test('cordoned / disk-critical host is critical', () => {
    const a = evaluate({ ...zero, cordonedOrDiskCrit: 1 }, cfg);
    expect(a[0].key).toBe('host_cordoned');
    expect(a[0].severity).toBe('critical');
  });
});

describe('formatPayload', () => {
  test('worst severity wins and text lists messages', () => {
    const alerts = evaluate({ ...zero, silentHosts: 1, queueBacklog: 2 }, cfg);
    const p = formatPayload(alerts, 'cp-1', '2026-07-11T00:00:00Z');
    expect(p.severity).toBe('critical'); // silent host outranks the warning
    expect(p.host).toBe('cp-1');
    expect(p.alerts).toHaveLength(2);
    expect(p.text).toContain('critical');
    expect(p.text).toContain('host(s) silent');
  });

  test('warning-only stays warning', () => {
    const p = formatPayload(evaluate({ ...zero, queueBacklog: 3 }, cfg), 'cp', 'now');
    expect(p.severity).toBe('warning');
  });
});

describe('readConfig', () => {
  test('defaults apply when env is empty/invalid', () => {
    const c = readConfig({});
    expect(c.stuckProvisioningMin).toBe(3);
    expect(c.failedCountThreshold).toBe(5);
    expect(c.webhookUrl).toBe('');
  });
  test('valid env overrides; junk falls back to default', () => {
    const c = readConfig({ PT_ALERT_STUCK_PROVISIONING_MIN: '10', PT_ALERT_HOST_SILENT_MIN: 'oops', PT_ALERT_WEBHOOK_URL: 'https://x' });
    expect(c.stuckProvisioningMin).toBe(10);
    expect(c.hostSilentMin).toBe(3); // 'oops' → default
    expect(c.webhookUrl).toBe('https://x');
  });
});
