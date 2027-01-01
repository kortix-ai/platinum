import { describe, expect, test } from 'bun:test';
import { createReplicationHealthReader, replicationHealthLines } from './replicationHealth';

function fixture() {
  let time = 0;
  const sub = { subid: 42, slot_name: 'pt_us_east', enabled: true, worker_up: true,
    received_lsn: '8A/100', reported_lsn: '8A/100', heard_age_s: 0,
    apply_errors: '62282', sync_errors: '398', stats_reset: null as string | null, tables_not_ready: 0 };
  const slot = { slot_name: 'pt_us_east', active: true, confirmed_lsn: '8A/100', lag_bytes: '1024' };
  let subs: unknown[] = [sub], slots: unknown[] = [slot];
  const read = createReplicationHealthReader({ regional: async () => subs, global: async () => slots,
    now: () => time, cacheMs: 0, timeoutMs: 20 });
  return { sub, slot, read, advance: (ms: number) => { time += ms; },
    subs: (rows: unknown[]) => { subs = rows; }, slots: (rows: unknown[]) => { slots = rows; } };
}

describe('logical replication progress, not worker existence', () => {
  test('historical error counts stay observable without declaring a repaired subscription unhealthy', async () => {
    const f = fixture(), h = await f.read();
    expect(h.replicationHealthy).toBe(1);
    expect(h.replicationLagBytes).toBe(1024);
    expect(h.replicationApplyErrorsTotal).toBe(62282);
    expect(h.replicationSyncErrorsTotal).toBe(398);
  });

  test('incident: live PID and fresh keepalive with null positions is unhealthy', async () => {
    const f = fixture();
    Object.assign(f.sub, { received_lsn: null, reported_lsn: null });
    const h = await f.read();
    expect(h.replicationWorkerUp).toBe(1);
    expect(h.replicationHeardAgeS).toBe(0);
    expect(h.replicationPositionKnown).toBe(0);
    expect(h.replicationHealthy).toBe(0);
  });

  test('advancing transport with stalled confirmed flush is unhealthy after 60 seconds', async () => {
    const f = fixture();
    await f.read();
    f.advance(60_000);
    Object.assign(f.sub, { received_lsn: '8A/FFFF', reported_lsn: '8A/FFFF', heard_age_s: 0 });
    f.slot.lag_bytes = '65535';
    const h = await f.read();
    expect(h.replicationProgressAgeS).toBe(60);
    expect(h.replicationHealthy).toBe(0);
    f.slot.confirmed_lsn = '8A/F000';
    f.advance(1_000);
    expect((await f.read()).replicationProgressAgeS).toBe(0);
    expect((await f.read()).replicationHealthy).toBe(1);
  });

  test('idle caught-up stream never falsely stalls; a new backlog starts its observation window', async () => {
    const f = fixture(); f.slot.lag_bytes = '0';
    await f.read(); f.advance(120_000);
    expect((await f.read()).replicationHealthy).toBe(1);
    f.slot.lag_bytes = '2048'; f.advance(120_000);
    expect((await f.read()).replicationProgressAgeS).toBe(0);
    expect((await f.read()).replicationHealthy).toBe(1);
  });

  test.each(['apply_errors', 'sync_errors'] as const)('new %s marks the sample unhealthy and exports the increase', async (field) => {
    const f = fixture(); await f.read();
    const before = Number(f.sub[field]); f.sub[field] = String(before + 1);
    const h = await f.read();
    expect(h.replicationHealthy).toBe(0);
    expect(h[field === 'apply_errors' ? 'replicationApplyErrorsTotal' : 'replicationSyncErrorsTotal']).toBe(before + 1);
    expect((await f.read()).replicationHealthy).toBe(1);
  });

  test('statistics reset and a replaced subscription establish a new baseline', async () => {
    const f = fixture(); await f.read(); f.advance(120_000);
    Object.assign(f.sub, { subid: 43, apply_errors: '0', sync_errors: '0', stats_reset: '2026-09-27' });
    const h = await f.read();
    expect(h.replicationProgressAgeS).toBe(0);
    expect(h.replicationHealthy).toBe(1);
  });

  test.each([
    { enabled: false }, { worker_up: false }, { heard_age_s: 60 }, { heard_age_s: -1 },
    { tables_not_ready: 1 }, { apply_errors: null }, { sync_errors: null },
  ])('disabled, stale, syncing or unreadable subscriber fails closed: %j', async (changes) => {
    const f = fixture(); Object.assign(f.sub, changes);
    expect((await f.read()).replicationHealthy).toBe(0);
  });

  test('missing or ambiguous subscriptions do not select an arbitrary healthy row', async () => {
    const f = fixture(); f.subs([]);
    expect((await f.read()).replicationSubscriptionCount).toBe(0);
    f.subs([f.sub, { ...f.sub, subid: 43 }]);
    const h = await f.read();
    expect(h.replicationSubscriptionCount).toBe(2);
    expect(h.replicationHealthy).toBe(0);
    expect(h.replicationLagBytes).toBe(-1);
  });

  test.each([
    { slot_name: 'another-region' }, { confirmed_lsn: null }, { lag_bytes: null }, { lag_bytes: 'NaN' },
  ])('missing/mismatched publisher position stays unknown: %j', async (changes) => {
    const f = fixture(); Object.assign(f.slot, changes);
    const h = await f.read();
    expect(h.replicationLagBytes).toBe(-1);
    expect(h.replicationPositionKnown).toBe(0);
    expect(h.replicationHealthy).toBe(0);
  });

  test('an inactive publisher slot fails even with a live subscriber PID', async () => {
    const f = fixture(); f.slot.active = false;
    expect((await f.read()).replicationHealthy).toBe(0);
  });

  test('publisher read failure preserves subscriber counters and keeps monitoring available', async () => {
    const f = fixture();
    const read = createReplicationHealthReader({ regional: async () => [f.sub], global: async () => { throw Error('home down'); } });
    const h = await read();
    expect(h.replicationHealthy).toBe(0);
    expect(h.replicationLagBytes).toBe(-1);
    expect(h.replicationApplyErrorsTotal).toBe(62282);
  });

  test('a hanging lazy publisher query is started, bounded, and concurrent scrapes coalesce', async () => {
    const f = fixture(); let calls = 0, started = false;
    const read = createReplicationHealthReader({ regional: async () => { calls++; return [f.sub]; },
      global: () => ({ then() { started = true; } }) as unknown as PromiseLike<unknown>, timeoutMs: 15 });
    const t = performance.now();
    const results = await Promise.all([read(), read(), read()]);
    expect(started).toBe(true);
    expect(calls).toBe(1);
    expect(performance.now() - t).toBeLessThan(500);
    expect(results.every((h) => h.replicationHealthy === 0 && h.replicationLagBytes === -1)).toBe(true);
  });

  test('a failed refresh cannot retain cached healthy observations', async () => {
    const f = fixture(); let time = 0, fail = false;
    const read = createReplicationHealthReader({ regional: async () => { if (fail) throw Error('permission denied'); return [f.sub]; },
      global: async () => [f.slot], now: () => time });
    expect((await read()).replicationHealthy).toBe(1);
    fail = true; time = 5_001;
    const h = await read();
    expect(h.replicationHealthy).toBe(0);
    expect(h.replicationSubscriptionCount).toBe(-1);
    const lines = replicationHealthLines(h);
    expect(lines).toContain('platinum_global_replication_lag_bytes -1');
    expect(lines.some((l) => l.startsWith('platinum_global_replication_apply_errors_total '))).toBe(false);
  });

  test('Prometheus exposes real counters separately from current health', async () => {
    const lines = replicationHealthLines(await fixture().read());
    expect(lines).toContain('# TYPE platinum_global_replication_apply_errors_total counter');
    expect(lines).toContain('platinum_global_replication_apply_errors_total 62282');
    expect(lines).toContain('platinum_global_replication_sync_errors_total 398');
    expect(lines).toContain('platinum_global_replication_healthy 1');
  });
});
