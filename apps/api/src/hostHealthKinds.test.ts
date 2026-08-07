// One definition of "this host is sick", enforced across every consumer.
//
// 2026-08-07: host_error_spike ("a single host emitted N error events in 5m —
// host melting down") and recurring_failure counted raw severity='error' with
// no kind predicate. They therefore counted precisely the per-sandbox WORKLOAD
// kinds the reconciler's auto-drain excludes BY NAME, with a comment explaining
// that conflating them turns a bad template into a cluster-wide outage. A
// tenant retrying a broken Dockerfile eight times could page us claiming their
// host was melting down.
//
// These tests are what stop it coming back: a new consumer that forgets the
// filter, or a copy of the list that drifts, fails here.
import { describe, test, expect } from 'bun:test';
import { HOST_HEALTH_KINDS } from './hostHealthKinds';

const ALERT_CRON = await Bun.file('scripts/alert-cron.ts').text();
const RECONCILER = await Bun.file('src/reconciler.ts').text();

describe('host-health kinds', () => {
  test('the list is a positive allow-list of MACHINE failures only', () => {
    // A deny-list silently re-admits every new per-sandbox kind. ch_died and
    // invm_unreachable already slipped past one.
    expect([...HOST_HEALTH_KINDS].sort()).toEqual(['host_lost', 'proxy_unreachable', 'self_test_fail']);
    for (const workload of ['failed_start', 'cmd_failed', 'ch_died', 'invm_unreachable',
                            'warm_pool_fail', 'build_failed_terminal', 'vm_disk_pressure',
                            'template_build_stalled', 'start_replace_needed']) {
      expect(HOST_HEALTH_KINDS as readonly string[], `${workload} is a workload outcome, not host health`)
        .not.toContain(workload);
    }
  });

  test('BOTH fleet-health alerts filter by kind', () => {
    // Counting raw severity='error' is the bug. Each query must be scoped.
    for (const metric of ['hostErrorSpike', 'recurringFailure']) {
      const i = ALERT_CRON.indexOf(`['${metric}'`);
      expect(i, `${metric} must exist`).toBeGreaterThan(-1);
      const q = ALERT_CRON.slice(i, i + 700);
      expect(q, `${metric} must not count every error kind`).toContain('HOST_HEALTH_KINDS');
    }
  });

  test('the auto-drain and the alerts agree, exactly', () => {
    // The drain carries the list literally (drizzle template). If someone edits
    // one side, this fails rather than letting them silently disagree about
    // what "the host is sick" means.
    const i = RECONCILER.indexOf("AND kind IN ('");
    expect(i, 'the auto-drain must still filter by kind').toBeGreaterThan(-1);
    const literal = RECONCILER.slice(i, RECONCILER.indexOf(')', i) + 1);
    for (const k of HOST_HEALTH_KINDS) {
      expect(literal, `auto-drain is missing ${k}`).toContain(`'${k}'`);
    }
    // and nothing EXTRA that the alerts would not count
    const inDrain = [...literal.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(inDrain.sort()).toEqual([...HOST_HEALTH_KINDS].sort());
  });
});
