import { describe, expect, test } from 'bun:test';
import {
  FAILOVER_UNPROTECTED_KEY, REPLICATION_DOWN_CRIT_MS, REPLICATION_DOWN_WARN_MS, emptyReplicationState, failoverAlerts,
  failoverGaps, globalReplicationCheck, replicationDownReason, replicationTick, type ReplicationState, type SlotRow,
  type SubscriptionRow,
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

// 2026-12-11 on the home database (Postgres 18): the slot pt_us_east with failover = false,
// sync_replication_slots and hot_standby_feedback off. Any of the three loses the slot at
// the next PlanetScale failover or resize, which is what happened on 2026-12-10.
describe('failoverGaps', () => {
  const safe = { ...slot(true, '0/1', 0), failover: true };
  const on = { sync_replication_slots: 'on', hot_standby_feedback: 'on' };
  test('the 2026-12-11 home database: all three gaps, named', () => {
    expect(failoverGaps([usEast], [{ ...safe, failover: false }], { sync_replication_slots: 'off', hot_standby_feedback: 'off' }))
      .toEqual(['slot pt_us_east has failover = false', 'sync_replication_slots = off', 'hot_standby_feedback = off']);
  });
  test('a failover slot on a cluster that syncs it is safe', () => {
    expect(failoverGaps([usEast], [safe], on)).toEqual([]);
  });
  test('the slot marked failover but the parameters off is still not safe', () => {
    expect(failoverGaps([usEast], [safe], { ...on, sync_replication_slots: 'off' })).toEqual(['sync_replication_slots = off']);
  });
  test('Postgres 16 (no failover column, no sync_replication_slots) is not reported, whatever hot_standby_feedback says', () => {
    expect(failoverGaps([usEast], [slot(true, '0/1', 0)], { sync_replication_slots: null, hot_standby_feedback: 'off' })).toEqual([]);
    expect(failoverGaps([usEast], [{ ...slot(true, '0/1', 0), failover: null }], null)).toEqual([]);
  });
  test('a 17+ home whose settings read failed still reports a slot that is not a failover slot', () => {
    expect(failoverGaps([usEast], [{ ...safe, failover: false }], null)).toEqual(['slot pt_us_east has failover = false']);
  });
  test('a missing slot, an unread home database or no single subscription is left to the down check', () => {
    expect(failoverGaps([usEast], [], on)).toEqual([]);
    expect(failoverGaps([usEast], null, null)).toEqual([]);
    expect(failoverGaps([], [{ ...safe, failover: false }], on)).toEqual([]);
    expect(failoverGaps(null, [{ ...safe, failover: false }], on)).toEqual([]);
  });
  test('only our subscription\'s slot counts', () => {
    expect(failoverGaps([usEast], [safe, { ...safe, slot_name: 'someone_else', failover: false }], on)).toEqual([]);
  });
  test('the warning names the gaps and the exact fix for this subscription; none when safe', () => {
    const [a] = failoverAlerts(['slot pt_us_east has failover = false'], 'pt_us_east');
    expect(a.key).toBe(FAILOVER_UNPROTECTED_KEY);
    expect(a.severity).toBe('warning');
    expect(a.message).toContain('slot pt_us_east has failover = false');
    expect(a.message).toContain('ALTER SUBSCRIPTION pt_us_east SET (failover = true)');
    expect(a.message).toContain('sync_replication_slots = on, hot_standby_feedback = on');
    expect(failoverAlerts([], 'pt_us_east')).toEqual([]);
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

  test('a healthy stream on an unprotected slot warns once per tick, and the down alert stays quiet', async () => {
    const state: Record<string, unknown> = {};
    const sql = Object.assign(async (strings: TemplateStringsArray, ...v: unknown[]) => {
      const q = strings.join('?');
      if (q.includes('SELECT value FROM region_state')) return state.v ? [{ value: state.v }] : [];
      if (q.includes('INSERT INTO region_state')) { state.v = v[1]; return []; }
      throw new Error(`unexpected: ${q}`);
    }, { json: (x: unknown) => x }) as any;
    const g = Object.assign(async (strings: TemplateStringsArray) => {
      const q = strings.join('?');
      if (q.includes('FROM pg_replication_slots')) return [{ ...slot(true, '0/1', 0), failover: false }];
      if (q.includes('current_setting')) return [{ sync_replication_slots: 'off', hot_standby_feedback: 'on' }];
      throw new Error(`unexpected: ${q}`);
    }, { end: async () => {} }) as any;
    const log = console.log;
    console.log = () => {};
    try {
      const alerts = await globalReplicationCheck(sql, { globalUrl: 'postgres://home/x', ownUrl: 'postgres://here/y',
        readSubscriptions: async () => [usEast], openGlobal: () => g, now: () => 0 });
      expect(alerts.map((a) => `${a.key}:${a.severity}`)).toEqual([`${FAILOVER_UNPROTECTED_KEY}:warning`]);
      expect(alerts[0].message).toContain('slot pt_us_east has failover = false; sync_replication_slots = off');
    } finally { console.log = log; }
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
