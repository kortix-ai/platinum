import { describe, expect, test } from 'bun:test';
import {
  REPLICATION_DOWN_CRIT_RUNS, REPLICATION_DOWN_WARN_RUNS, globalReplicationCheck,
  replicationDownAlerts, replicationDownReason, type SubscriptionRow,
} from './replicationAlert';
import { decideDeliveries } from '../scripts/alert-cron';

// THE 2026-12-10 SHAPE: us-east's subscription enabled, pointing at slot
// pt_us_east, and the home database's pg_replication_slots holding only the two
// PlanetScale physical slots (filtered out: slot_type = 'logical'). The
// subscriber's own times were fresh (each worker restart stamps them), so the
// check must not depend on them.
const usEast: SubscriptionRow = { name: 'pt_us_east', enabled: true, slot: 'pt_us_east' };

describe('replicationDownReason', () => {
  test('the 12-10 outage: the slot is missing on the home database', () => {
    expect(replicationDownReason([usEast], [])).toContain('slot pt_us_east does not exist on the home database');
  });
  test('an attached consumer on the matching slot is up', () => {
    expect(replicationDownReason([usEast], [{ slot_name: 'pt_us_east', active: true }])).toBeNull();
  });
  test('another subscriber\'s healthy slot does not stand in for ours', () => {
    expect(replicationDownReason([usEast], [{ slot_name: 'pt_eu_move_seed', active: true }])).toContain('does not exist');
  });
  test('a slot with no consumer is down', () => {
    expect(replicationDownReason([usEast], [{ slot_name: 'pt_us_east', active: false }])).toContain('has no consumer');
  });
  test('a disabled subscription is down', () => {
    expect(replicationDownReason([{ ...usEast, enabled: false }], [{ slot_name: 'pt_us_east', active: true }])).toContain('disabled');
  });
  test('a subscription without a slot is down', () => {
    expect(replicationDownReason([{ ...usEast, slot: null }], [])).toContain('no slot');
  });
  test('a regional database with no or two pt_global subscriptions is down', () => {
    expect(replicationDownReason([], [])).toContain('no pt_global subscription');
    expect(replicationDownReason([usEast, { ...usEast, name: 'pt_us_east_2' }], [])).toContain('2 pt_global subscriptions');
  });
  test('an unanswered home database counts as down; an unanswered own database does not count', () => {
    expect(replicationDownReason([usEast], null)).toContain('did not answer');
    expect(replicationDownReason(null, [])).toBeNull();
  });
});

describe('replicationDownAlerts', () => {
  const reason = 'slot pt_us_east does not exist on the home database';
  test('one bad tick (a worker restart, a failover) stays quiet', () => {
    expect(replicationDownAlerts(reason, 1)).toEqual([]);
  });
  test('warns from the second tick, pages from the fifth', () => {
    expect(REPLICATION_DOWN_WARN_RUNS).toBe(2);
    expect(REPLICATION_DOWN_CRIT_RUNS).toBe(5);
    expect(replicationDownAlerts(reason, 2)[0].severity).toBe('warning');
    expect(replicationDownAlerts(reason, 4)[0].severity).toBe('warning');
    expect(replicationDownAlerts(reason, 5)[0].severity).toBe('critical');
    expect(replicationDownAlerts(reason, 360)[0].severity).toBe('critical');
    expect(replicationDownAlerts(reason, 5)[0].message).toContain(reason);
  });
  test('up never alerts, whatever the streak', () => {
    expect(replicationDownAlerts(null, 50)).toEqual([]);
  });
  test('through the re-notify gate: one warning, one page, not one per tick', () => {
    let state: Record<string, { at: number; count: number; severity?: string }> = {};
    const sent: string[] = [];
    for (let streak = 1; streak <= 12; streak++) {
      const { send, next } = decideDeliveries(replicationDownAlerts(reason, streak), state, streak * 120_000);
      state = { ...state, ...next };
      sent.push(...send.map((a) => `${streak}:${a.severity}`));
    }
    expect(sent).toEqual(['2:warning', '5:critical']);
  });
});

describe('globalReplicationCheck', () => {
  const untouchable = new Proxy(() => {}, { apply() { throw new Error('must not query'); }, get() { throw new Error('must not query'); } }) as any;
  test('the home region and single-region lanes are not checked', async () => {
    expect(await globalReplicationCheck(untouchable, { globalUrl: '', ownUrl: 'postgres://a/b' })).toEqual([]);
    expect(await globalReplicationCheck(untouchable, { globalUrl: 'postgres://a/b', ownUrl: 'postgres://a/b' })).toEqual([]);
  });
});
