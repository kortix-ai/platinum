import { describe, expect, test } from 'bun:test';
import { parseHostHeartbeatBody } from './api/hosts';
import {
  MAINTENANCE_MAX_MS, maintenanceUntil, metadStatsUrls, nextBaseline, parseMetadStats, sharedfsHealthCheck, sharedfsHostAlerts, sharedfsMetadAlerts,
  SHAREDFS_WINDOW_MS, type MetadSample,
} from './sharedfsHealth';

const GiB = 1024 ** 3;
const sample = (o: Partial<MetadSample> = {}): MetadSample => ({
  at: 0, s3Pending: 0, s3Stuck: 0, opsTotal: 0, eio: 0, renewErrors: 0, diskFree: 50 * GiB, diskTotal: 100 * GiB, diskLow: false, ...o,
});
const keys = (a: { key: string; severity: string }[]) => a.map((x) => `${x.key}/${x.severity}`).sort();

describe('sharedfs host alerts', () => {
  const ok = { restarts: 0, unmounted: 0, lost: 0, metadUp: true, at: 1000 };
  test('a healthy fleet raises nothing', () => {
    expect(sharedfsHostAlerts([{ id: 'h1', health: ok }, { id: 'h2', health: ok }], 1000)).toEqual([]);
  });
  test('lost ops, a restart loop and a down mount page per host', () => {
    const a = sharedfsHostAlerts([{ id: 'h1', health: { ...ok, lost: 3, restarts: 12, unmounted: 1 } }], 1000);
    expect(keys(a)).toEqual(['sharedfs_client_restart_loop:h1/critical', 'sharedfs_lost_ops:h1/critical', 'sharedfs_mount_down:h1/critical']);
    expect(a.find((x) => x.key.startsWith('sharedfs_lost_ops'))!.count).toBe(3);
  });
  test('a client that is mounted and does not answer pages; a host agent that does not say so does not', () => {
    const beat = (health: object) => parseHostHeartbeatBody({ sharedfsHealth: health }).sharedfsHealth!;
    const a = sharedfsHostAlerts([{ id: 'h1', health: beat({ ...ok, hung: 2 }) }, { id: 'h2', health: beat({ ...ok, hung: 0 }) }, { id: 'h3', health: beat(ok) }], 1000);
    expect(a.map((x) => [x.key, x.severity, x.count])).toEqual([['sharedfs_mount_hung:h1', 'critical', 2]]);
  });
  test('metad unreachable: critical from every host, a warning from some', () => {
    const down = { ...ok, metadUp: false };
    expect(keys(sharedfsHostAlerts([{ id: 'h1', health: down }, { id: 'h2', health: down }], 1000))).toEqual(['sharedfs_metad_unreachable/critical']);
    expect(keys(sharedfsHostAlerts([{ id: 'h1', health: down }, { id: 'h2', health: ok }], 1000))).toEqual(['sharedfs_metad_unreachable/warning']);
  });
  test('a stale or missing measurement is not read', () => {
    expect(sharedfsHostAlerts([{ id: 'h1', health: { ...ok, lost: 1, at: 1 } }, { id: 'h2', health: null }], 1000)).toEqual([]);
  });
});

describe('sharedfs metad alerts', () => {
  test('the chunk disk warns under 10% free and is critical once metad refuses chunks', () => {
    expect(keys(sharedfsMetadAlerts('m:7601', sample({ diskFree: 5 * GiB }), undefined))).toEqual(['sharedfs_chunk_disk_low:m:7601/warning']);
    expect(keys(sharedfsMetadAlerts('m:7601', sample({ diskFree: 1 * GiB, diskLow: true }), undefined))).toEqual(['sharedfs_chunk_disk_low:m:7601/critical']);
  });
  test('s3_pending pages when it grew over the window, not when it is high and falling', () => {
    const base = sample({ at: 0, s3Pending: 3000 });
    expect(keys(sharedfsMetadAlerts('m', sample({ at: 5 * 60_000, s3Pending: 9000 }), base))).toEqual(['sharedfs_s3_pending_growing:m/warning']);
    expect(sharedfsMetadAlerts('m', sample({ at: 5 * 60_000, s3Pending: 2500 }), base)).toEqual([]);
    expect(keys(sharedfsMetadAlerts('m', sample({ s3Stuck: 2 }), undefined))).toEqual(['sharedfs_s3_pending_growing:m/critical']);
  });
  test('the EIO rate and failed renewals page; a metad restart is no rate', () => {
    const base = sample({ at: 0, opsTotal: 10_000, eio: 0 });
    expect(keys(sharedfsMetadAlerts('m', sample({ at: 300_000, opsTotal: 11_000, eio: 20 }), base))).toEqual(['sharedfs_error_rate:m/warning']);
    expect(keys(sharedfsMetadAlerts('m', sample({ at: 300_000, opsTotal: 11_000, eio: 200 }), base))).toEqual(['sharedfs_error_rate:m/critical']);
    expect(keys(sharedfsMetadAlerts('m', sample({ at: 300_000, opsTotal: 10_010, renewErrors: 1 }), base))).toEqual(['sharedfs_error_rate:m/warning']);
    expect(sharedfsMetadAlerts('m', sample({ at: 300_000, opsTotal: 50, eio: 50 }), base)).toEqual([]);
  });
  test('a slow metadata store pages while transactions run, never on an idle metad', () => {
    const base = sample({ at: 0, kvUpdates: 1000 });
    const kv = { commitMs: 100, grvMs: 50 };
    expect(keys(sharedfsMetadAlerts('m', sample({ at: 300_000, kvUpdates: 2000, commitEwmaUs: 150_000 }), base, kv))).toEqual(['sharedfs_kv_slow:m/warning']);
    expect(keys(sharedfsMetadAlerts('m', sample({ at: 300_000, kvUpdates: 2000, grvP50Us: 300_000 }), base, kv))).toEqual(['sharedfs_kv_slow:m/critical']);
    expect(sharedfsMetadAlerts('m', sample({ at: 300_000, kvUpdates: 2000, commitEwmaUs: 5_000, grvP50Us: 1_000 }), base, kv)).toEqual([]);
    // idle (no transaction since the baseline), no baseline, or a baseline from a metad without the field
    expect(sharedfsMetadAlerts('m', sample({ at: 300_000, kvUpdates: 1000, commitEwmaUs: 900_000 }), base, kv)).toEqual([]);
    expect(sharedfsMetadAlerts('m', sample({ kvUpdates: 2000, commitEwmaUs: 900_000 }), undefined, kv)).toEqual([]);
    expect(keys(sharedfsMetadAlerts('m', sample({ at: 300_000, kvUpdates: 5, commitEwmaUs: 150_000 }), sample({ at: 0 }), kv))).toEqual(['sharedfs_kv_slow:m/warning']);
  });
  test('the baseline rolls once it is a window old, or after a restart', () => {
    const base = sample({ at: 0, opsTotal: 100 });
    expect(nextBaseline(sample({ at: 60_000, opsTotal: 200 }), base)).toBe(base);
    expect(nextBaseline(sample({ at: SHAREDFS_WINDOW_MS, opsTotal: 200 })!, base).at).toBe(SHAREDFS_WINDOW_MS);
    expect(nextBaseline(sample({ at: 60_000, opsTotal: 5 }), base).opsTotal).toBe(5);
  });
  test('parses a real /stats shape', () => {
    const s = parseMetadStats({ ops_total: 9, eio: 1, live: { renew_errors: 2 },
      chunks: { s3_pending: 4, s3_stuck: 0, disk_free: 10, disk_total: 100, disk_low: 1 } }, 7)!;
    expect(s).toEqual({ at: 7, s3Pending: 4, s3Stuck: 0, opsTotal: 9, eio: 1, renewErrors: 2, diskFree: 10, diskTotal: 100, diskLow: true,
      kvUpdates: 0, commitEwmaUs: 0, grvP50Us: 0 });
    const k = parseMetadStats({ chunks: {}, live: { commit_ewma_us: 4000 }, txn: { updates: 12, grv: { p50_us: 900, p99_us: 5000, n: 12 } } }, 1)!;
    expect([k.kvUpdates, k.commitEwmaUs, k.grvP50Us]).toEqual([12, 4000, 900]);
    expect(parseMetadStats({ ops: {} }, 0)).toBeNull();
  });
  test('only http(s) URLs are read from the env', () => {
    expect(metadStatsUrls({ PT_ALERT_SHAREDFS_METAD_STATS: 'http://a:7601/stats, ,ftp://x, https://b/stats' })).toEqual(['http://a:7601/stats', 'https://b/stats']);
  });
});

describe('sharedfsHealthCheck', () => {
  // A fake postgres.js tag: answers by the statement's first words.
  const fakeSql = (hosts: any[], state: any, saved: any[], maint: any = null) => {
    const tag: any = (strings: TemplateStringsArray, ...vals: any[]) => {
      const q = strings.join('?');
      if (q.includes('FROM hosts')) return Promise.resolve(hosts);
      if (q.includes('FROM region_state') && vals[0] === 'alert.sharedfs_maintenance') return Promise.resolve(maint ? [{ value: maint, updated_at: new Date(0) }] : []);
      if (q.includes('SELECT value FROM region_state')) return Promise.resolve(state ? [{ value: state }] : []);
      if (q.includes('INSERT INTO region_state')) { saved.push(vals[1]); return Promise.resolve([]); }
      return Promise.resolve([]);
    };
    tag.json = (v: any) => v;
    return tag;
  };
  test('a metad that does not answer pages down, and its baseline is kept', async () => {
    const saved: any[] = [];
    const base = { 'm:7601': sample({ at: 0 }) };
    const a = await sharedfsHealthCheck(fakeSql([], base, saved), {
      urls: ['http://m:7601/stats'], now: () => 60_000, fetchStats: async () => { throw new Error('connect ECONNREFUSED'); } });
    expect(keys(a)).toEqual(['sharedfs_metad_down:m:7601/critical']);
    expect(saved[0]).toEqual(base);
  });
  test('the hosts are read even with no metad configured', async () => {
    const a = await sharedfsHealthCheck(fakeSql([{ id: 'h1', health: { restarts: 0, unmounted: 2, lost: 0, metadUp: true, at: 60 } }], null, []),
      { urls: [], now: () => 60_000 });
    expect(keys(a)).toEqual(['sharedfs_mount_down:h1/critical']);
  });
  test('a planned metad restart holds the metad-is-away alerts until its window ends, and nothing else', async () => {
    const hosts = [{ id: 'h1', health: { restarts: 0, unmounted: 1, lost: 2, metadUp: false, at: 60 } }];
    const until = new Date(60_000 + 10 * 60_000).toISOString();
    const run = (now: number) => sharedfsHealthCheck(fakeSql(hosts.map((h) => ({ ...h, health: { ...h.health, at: now / 1000 } })), null, [], { until, reason: 'metad cutover' }),
      { urls: ['http://m:7601/stats'], now: () => now, fetchStats: async () => { throw new Error('connect ECONNREFUSED'); } });
    expect(keys(await run(60_000))).toEqual(['sharedfs_lost_ops:h1/critical']);
    expect(keys(await run(60_000 + 11 * 60_000))).toEqual(['sharedfs_lost_ops:h1/critical', 'sharedfs_metad_down:m:7601/critical', 'sharedfs_metad_unreachable/critical', 'sharedfs_mount_down:h1/critical']);
  });
  test('a window is bounded, and a bad or past one is none', () => {
    // Far in the future: ends MAINTENANCE_MAX_MS after the row was written, however often it is read.
    expect(maintenanceUntil({ until: '2099-01-01T00:00:00Z' }, 1000, 2000)).toBe(1000 + MAINTENANCE_MAX_MS);
    expect(maintenanceUntil({ until: '2099-01-01T00:00:00Z' }, 1000, 1000 + MAINTENANCE_MAX_MS)).toBeNull();
    expect(maintenanceUntil({ until: 'soon' }, 0, 0)).toBeNull();
    expect(maintenanceUntil({ until: new Date(5).toISOString() }, 0, 10)).toBeNull();
    expect(maintenanceUntil(null, 0, 0)).toBeNull();
    expect(maintenanceUntil({ until: '2099-01-01T00:00:00Z' }, NaN, 0)).toBeNull();
  });
});
