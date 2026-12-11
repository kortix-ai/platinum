import { describe, expect, test } from 'bun:test';
import {
  REPLICATION_DOWN_CRIT_MS, REPLICATION_DOWN_WARN_MS, emptyReplicationState, globalReplicationCheck,
  replicationDownReason, replicationTick, type ReplicationState, type SlotRow, type SubscriptionRow,
} from './replicationAlert';
import { decideDeliveries } from '../scripts/alert-cron';

// THE 2026-12-10 SHAPE: us-east's subscription enabled, pointing at slot
// pt_us_east, and the home database's pg_replication_slots holding only the two
// PlanetScale physical slots (filtered out: slot_type = 'logical'). The
// subscriber's own times were fresh (each worker restart stamps them), so the
// check must not depend on them.
const usEast: SubscriptionRow = { name: 'pt_us_east', enabled: true, slot: 'pt_us_east' };
const MIN = 60_000, TICK = 2 * MIN;
const slot = (active: boolean, lsn: string, lag: number): SlotRow =>
  ({ slot_name: 'pt_us_east', active, confirmed_lsn: lsn, lag_bytes: String(lag) });

/** Ticks every 2 min from t=0 through the slot readings given; each tick's alert as "severity#count" or "-". */
function drive(readings: Array<SlotRow[] | null>, start: ReplicationState = emptyReplicationState(), subs: SubscriptionRow[] = [usEast]) {
  let state = start;
  return readings.map((slots, i) => {
    const t = replicationTick(state, subs, slots, i * TICK);
    state = t.state;
    return t.alerts.map((a) => `${a.severity}#${a.count}`).join(',') || '-';
  });
}

describe('replicationDownReason', () => {
  test('the 12-10 outage: the slot is missing on the home database', () => {
    expect(replicationDownReason([usEast], [])).toContain('slot pt_us_east does not exist on the home database');
  });
  test('an attached consumer on the matching slot is up', () => {
    expect(replicationDownReason([usEast], [slot(true, '0/1', 0)])).toBeNull();
  });
  test('another subscriber\'s healthy slot does not stand in for ours', () => {
    expect(replicationDownReason([usEast], [{ slot_name: 'pt_eu_move_seed', active: true }])).toContain('does not exist');
  });
  test('a slot with no consumer is down', () => {
    expect(replicationDownReason([usEast], [slot(false, '0/1', 0)])).toContain('has no consumer');
  });
  test('a disabled subscription is down', () => {
    expect(replicationDownReason([{ ...usEast, enabled: false }], [slot(true, '0/1', 0)])).toContain('disabled');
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

describe('replicationTick', () => {
  test('the 12-10 outage: quiet on the first tick, warns from 4 min, pages from 10 min', () => {
    expect(drive([[], [], [], [], [], [], []])).toEqual(['-', '-', 'warning#1', 'warning#1', 'warning#1', 'critical#1', 'critical#1']);
    expect(REPLICATION_DOWN_WARN_MS).toBe(3 * MIN);
    expect(REPLICATION_DOWN_CRIT_MS).toBe(9 * MIN);
  });
  test('one bad tick (a worker restart, a failover) stays quiet', () => {
    expect(drive([[], [slot(true, '0/2', 10)], [slot(true, '0/3', 0)], [slot(true, '0/4', 50)]])).toEqual(['-', '-', '-', '-']);
  });
  test('a healthy stream that is always a little behind never alerts: the position moves', () => {
    expect(drive(Array.from({ length: 10 }, (_, i) => [slot(true, `0/${i + 1}`, 4096)]))).toEqual(Array(10).fill('-'));
  });
  test('an idle, caught-up slot whose position has not moved for hours does not page on the first write', () => {
    const idle = Array.from({ length: 60 }, () => [slot(true, '0/9', 0)]);
    const out = drive([...idle, [slot(true, '0/9', 512)], [slot(true, '0/A', 0)]]);
    expect(out.every((x) => x === '-')).toBe(true);
  });
  test('an apply error loop with the slot intact pages, even though `active` flips with every restart', () => {
    // The reviewer's case: the slot exists, each worker attaches and dies; the confirmed position never moves.
    const readings = Array.from({ length: 7 }, (_, i) => [slot(i % 2 === 0, '0/5', 9000)]);
    expect(drive(readings)).toEqual(['-', '-', 'warning#1', 'warning#1', 'warning#1', 'critical#1', 'critical#1']);
  });
  test('a home-database read that times out mid-loop does not restart the no-progress clock', () => {
    const stuck = [slot(true, '0/5', 9000)];
    expect(drive([stuck, null, stuck, stuck, stuck, stuck])).toEqual(['-', '-', 'warning#1', 'warning#1', 'warning#1', 'critical#1']);
  });
  test('an unreadable own database neither advances nor clears the state', () => {
    const s = { ...emptyReplicationState(), downSince: 0 };
    expect(replicationTick(s, null, [], 10 * MIN).state).toEqual(s);
  });
  test('a second outage is a new episode, so it is not held as already announced', () => {
    const outage = [[], [], [], [], [], []];
    const up = [[slot(true, '0/7', 0)], [slot(true, '0/8', 0)]];
    expect(drive([...outage, ...up, ...outage])).toEqual([
      '-', '-', 'warning#1', 'warning#1', 'warning#1', 'critical#1', '-', '-', '-', '-', 'warning#2', 'warning#2', 'warning#2', 'critical#2']);
  });
});

describe('through the re-notify gate', () => {
  test('one warning and one page per outage, a new outage pages again inside the hour', () => {
    let state = emptyReplicationState();
    let gate: Record<string, { at: number; count: number; severity?: string }> = {};
    const sent: string[] = [];
    const readings: Array<SlotRow[] | null> = [...Array(8).fill([]), [slot(true, '0/1', 0)], ...Array(8).fill([])];
    readings.forEach((slots, i) => {
      const t = replicationTick(state, [usEast], slots, i * TICK);
      state = t.state;
      if (t.alerts.length === 0) return; // run() returns before the gate on a tick with no alerts
      const { send, next } = decideDeliveries(t.alerts, gate, i * TICK);
      gate = { ...gate, ...next };
      sent.push(...send.map((a) => `${i}:${a.severity}#${a.count}`));
    });
    expect(sent).toEqual(['2:warning#1', '5:critical#1', '11:warning#2', '14:critical#2']);
  });
});

describe('globalReplicationCheck', () => {
  test('a failed state read skips the tick instead of overwriting the episode with an empty state', async () => {
    let calls = 0;
    // Every statement fails; json() exists so a save would reach the statement and be counted.
    const sql = Object.assign(() => { calls++; throw new Error('region_state refused'); }, { json: (v: unknown) => v }) as any;
    const g = Object.assign(async () => [], { end: async () => {} }) as any;
    const err = console.error;
    console.error = () => {};
    try {
      const alerts = await globalReplicationCheck(sql, { globalUrl: 'postgres://home/x', ownUrl: 'postgres://here/y',
        readSubscriptions: async () => [usEast], openGlobal: () => g });
      expect(alerts).toEqual([]);
    } finally { console.error = err; }
    expect(calls).toBe(1); // the read; no save followed
  });

  test('the home region and single-region lanes are not checked', async () => {
    let touched = 0;
    const sql = new Proxy(() => {}, { apply() { touched++; throw new Error('queried'); }, get() { touched++; throw new Error('queried'); } }) as any;
    const readSubscriptions = async () => { touched++; return []; };
    expect(await globalReplicationCheck(sql, { globalUrl: '', ownUrl: 'postgres://a/b', readSubscriptions })).toEqual([]);
    expect(await globalReplicationCheck(sql, { globalUrl: 'postgres://a/b', ownUrl: 'postgres://a/b', readSubscriptions })).toEqual([]);
    expect(touched).toBe(0);
  });
});
