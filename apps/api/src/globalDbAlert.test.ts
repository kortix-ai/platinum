// alert-cron's global-database and outbox checks (globalDbAlert.ts). Prod us-east
// 2026-12-29: one process refused every global call for 2 h 46 min and ~1,650
// settlement rows waited up to 3.2 h, and nothing paged.
import { describe, expect, test } from 'bun:test';
import { globalDbAlerts, outboxAlerts, GLOBAL_DB_OPEN_ALERT_S } from './globalDbAlert';

describe('global database breaker alert', () => {
  test('nothing below two minutes, nothing closed, nothing where the database is not separate', () => {
    expect(globalDbAlerts(null, null, 'cp')).toEqual([]);
    expect(globalDbAlerts({ separate: false }, null, 'cp')).toEqual([]);
    expect(globalDbAlerts({ separate: true, circuit: 'closed', open_s: 0 }, null, 'cp')).toEqual([]);
    expect(globalDbAlerts({ separate: true, circuit: 'open', open_s: GLOBAL_DB_OPEN_ALERT_S - 1 }, null, 'cp')).toEqual([]);
  });

  test('open for two minutes pages, and names a wedged process when a fresh connection answers', () => {
    const [a] = globalDbAlerts({ separate: true, circuit: 'open', open_s: 9_950 }, { ok: true, ms: 92 }, 'pt-us-cp');
    expect(a.key).toBe('global_db_unreachable:pt-us-cp');   // per node: a region's re-notify state is shared
    expect(a.severity).toBe('critical');
    expect(a.message).toContain('165+ min');
    expect(a.message).toContain('THIS PROCESS is refusing it');
    expect(a.message).toContain('pt-us-cp');
  });

  test('says the home region is unreachable when the fresh connection fails too', () => {
    const [a] = globalDbAlerts({ separate: true, circuit: 'open', open_s: 130 }, { ok: false, ms: 5_000, error: 'CONNECT_TIMEOUT' }, 'cp');
    expect(a.message).toContain('unreachable from here');
    expect(a.message).not.toContain('THIS PROCESS');
  });
});

describe('outbox backlog alerts', () => {
  const healthy = { settlementPending: 3, settlementOldestS: 40, settlementQuarantined: 0, auditPending: 1, auditOldestS: 2, auditRefused: 0 };

  test('a healthy backlog (seconds old) raises nothing', () => {
    expect(outboxAlerts(healthy)).toEqual([]);
  });

  test('settlement: 10 min warns, 30 min pages; prod 2026-12-29 (1,652 rows, 3.2 h) pages', () => {
    expect(outboxAlerts({ ...healthy, settlementOldestS: 600 })[0]).toMatchObject({ key: 'settlement_outbox_stuck', severity: 'warning' });
    const [a] = outboxAlerts({ ...healthy, settlementPending: 1_652, settlementOldestS: 11_586 });
    expect(a).toMatchObject({ key: 'settlement_outbox_stuck', severity: 'critical', count: 7 });   // re-pages each 30 min it ages
    expect(a.message).toContain('1652 billing settlement row(s)');
    expect(a.message).toContain('3.2 h');
  });

  test('quarantined settlement rows page on their own', () => {
    expect(outboxAlerts({ ...healthy, settlementQuarantined: 4 })).toEqual([
      expect.objectContaining({ key: 'settlement_outbox_quarantined', severity: 'critical', count: 3 }),   // 4 rows: 1 + log2(4)
    ]);
  });

  test('audit: 10 min warns, 60 min pages', () => {
    expect(outboxAlerts({ ...healthy, auditPending: 9, auditOldestS: 700 })[0]).toMatchObject({ key: 'audit_outbox_stuck', severity: 'warning' });
    expect(outboxAlerts({ ...healthy, auditPending: 9, auditOldestS: 3_600 })[0]).toMatchObject({ key: 'audit_outbox_stuck', severity: 'critical' });
  });
  test('a refused audit row is reported on its own and does not hold the backlog age', () => {
    expect(outboxAlerts({ ...healthy, auditRefused: 2 })).toEqual([
      expect.objectContaining({ key: 'audit_outbox_refused', severity: 'warning', count: 2 }),   // 2 rows: 1 + log2(2)
    ]);
  });
});

test('the link-failure pattern here is the settlement shipper\'s', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('./billingSettlementShip.ts', import.meta.url), 'utf8');
  const { LINK } = await import('./globalDbAlert');
  expect(src).toContain(`export const LINK_FAILURE = '${LINK}';`);
});
