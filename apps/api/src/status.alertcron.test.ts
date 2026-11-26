import { describe, test, expect, beforeEach } from 'bun:test';
import {
  alertCronVerdict, checkAlertCron, sampleOnce, __resetAlertCronWatchForTests, __resetStatusSamplerForTests,
  ALERT_CRON_STALE_SEC, ALERT_CRON_FIRST_RUN_GRACE_SEC, ALERT_CRON_REPORT_EVERY_MS,
} from './status';

// Alerting's dead-man's switch (prod us-east 2026-11-23: platinum-alert-cron failed about
// 1 run in 6 for days, and nothing said the region's alerting was going dark).

describe('alertCronVerdict', () => {
  test('a heartbeat inside the limit is fine', () => {
    expect(alertCronVerdict(0, 99_999, true).stale).toBe(false);
    expect(alertCronVerdict(ALERT_CRON_STALE_SEC, 99_999, true).stale).toBe(false);
  });
  test('a heartbeat past the limit is stale, whatever the uptime or reporting', () => {
    for (const [up, rep] of [[0, false], [99_999, true]] as const) {
      const v = alertCronVerdict(ALERT_CRON_STALE_SEC + 1, up, rep);
      expect(v.stale).toBe(true);
      if (v.stale) expect(v.line).toContain('this region has no alerting');
    }
  });
  test('no heartbeat at all: stale only on a reporting CP past the first-run grace', () => {
    expect(alertCronVerdict(null, ALERT_CRON_FIRST_RUN_GRACE_SEC - 1, true).stale).toBe(false);
    expect(alertCronVerdict(null, ALERT_CRON_FIRST_RUN_GRACE_SEC + 1, false).stale).toBe(false);
    const v = alertCronVerdict(null, ALERT_CRON_FIRST_RUN_GRACE_SEC + 1, true);
    expect(v.stale).toBe(true);
    if (v.stale) expect(v.line).toContain('never recorded a run');
  });
  test('the stale message is constant, so Better Stack groups it into one issue', () => {
    const a = alertCronVerdict(ALERT_CRON_STALE_SEC + 5, 0, true);
    const b = alertCronVerdict(ALERT_CRON_STALE_SEC * 9, 0, true);
    expect(a.stale && b.stale && a.line === b.line).toBe(true);
  });
});

describe('checkAlertCron', () => {
  beforeEach(() => __resetAlertCronWatchForTests());
  const stale = async () => ALERT_CRON_STALE_SEC + 120;
  const fresh = async () => 30;

  test('reports on the first stale sample, then at most every 10 minutes', async () => {
    const reports: unknown[] = [];
    let t = 1_000_000;
    const rep = (l: string, c: Record<string, unknown>) => { reports.push([l, c]); };
    await checkAlertCron(stale, rep, () => true, () => t);
    expect(reports).toHaveLength(1);
    t += 60_000; await checkAlertCron(stale, rep, () => true, () => t);
    expect(reports, 'a minute later: same episode, no repeat').toHaveLength(1);
    t += ALERT_CRON_REPORT_EVERY_MS; await checkAlertCron(stale, rep, () => true, () => t);
    expect(reports, 'ten minutes on, still dark: say so again').toHaveLength(2);
    expect((reports[0] as any)[1].ageSec).toBe(ALERT_CRON_STALE_SEC + 120);
  });

  test('recovery ends the episode; a new one reports at once', async () => {
    const reports: unknown[] = [];
    let t = 5_000_000;
    const rep = (l: string) => { reports.push(l); };
    await checkAlertCron(stale, rep, () => true, () => t);
    t += 60_000; await checkAlertCron(fresh, rep, () => true, () => t);
    t += 60_000; await checkAlertCron(stale, rep, () => true, () => t);
    expect(reports).toHaveLength(2);
  });

  test('a failing read never throws and never reports', async () => {
    const reports: unknown[] = [];
    const v = await checkAlertCron(async () => { throw new Error('pool closed'); }, () => { reports.push(1); }, () => true);
    expect(v.stale).toBe(false);
    expect(reports).toHaveLength(0);
  });
});

describe('the status sampler runs the switch', () => {
  test('after the public sample is stored, and a failing switch never fails the sample', async () => {
    __resetStatusSamplerForTests();
    const order: string[] = [];
    const r = await sampleOnce({
      compute: async () => [{ key: 'api', status: 'operational' } as any],
      store: async () => { order.push('store'); },
      alert: () => {},
      warn: () => {},
      alertCron: async () => { order.push('alertCron'); throw new Error('boom'); },
    });
    expect(r).toBe('stored');
    expect(order).toEqual(['store', 'alertCron']);
  });
});
