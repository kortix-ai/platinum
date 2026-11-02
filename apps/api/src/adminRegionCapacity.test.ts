import { expect, test } from 'bun:test';
import { mergeRegionalCapacity, pickRegionalCapacity, type RegionalCapacity } from './adminRegionCapacity';

const capacity = (patch: Partial<RegionalCapacity> = {}): RegionalCapacity => ({
  now: '2026-09-28T09:00:00Z', sourceVersion: 'git:eu', hostSourceVersions: ['eu'],
  cluster: { hosts_total: 1, hosts_ready: 1, cpu_total: 100, cpu_allocated: 30,
    ram_total_mb: 102400, ram_allocated_mb: 51200, disk_total_gb: 1000, disk_allocated_gb: 100,
    running_sbx: 30, warm_pool_current: 2, headroom_std: 70, std_ram_mb: 256, std_cpu: 1, mem_refuse_pct: 90 },
  hosts: [{ id: 'eu1', state: 'ready', region: 'eu-west', publicRegion: 'eu-west',
    cpuTotal: 100, cpuAllocated: 30, ramTotalMb: 102400, ramAllocatedMb: 51200,
    diskTotalGb: 1000, diskAllocatedGb: 100, cpuUsedPct: 20, memUsedPct: 40 }],
  recent_no_capacity: [{ id: 'global-audit' }],
  hourly_created: [{ hour: new Date('2026-09-28T08:00:00Z'), n: 10 }],
  recommendation: { action: 'ok', reason: 'cluster has room' }, ...patch,
});
const reply = (data: RegionalCapacity) => ({ region: 'us-east', ok: true, rows: pickRegionalCapacity(data) });

test('capacity includes US with host-weighted metrics, regional gates, hourly totals and one global audit list', () => {
  const eu = capacity();
  eu.hosts.push({ ...eu.hosts[0], id: 'eu2', cpuUsedPct: null, memUsedPct: null });
  const us = capacity({ recommendation: { action: 'buy_now', reason: 'US is full' } });
  us.hosts = [{ ...us.hosts[0], id: 'us1', region: 'us-east', publicRegion: 'us-east', cpuUsedPct: 80, memUsedPct: 95 }];
  us.cluster.mem_refuse_pct = 85;
  us.hourly_created = [{ hour: '2026-09-28T08:00:00.000Z', n: 5 }, { hour: '2026-09-28T09:00:00Z', n: 3 }];
  const result = mergeRegionalCapacity(eu, [reply(us)], 'eu-west');
  expect(result.cluster).toMatchObject({ hosts_total: 3, hosts_ready: 3, cpu_total: 300, cpu_allocated: 90,
    ram_total_mb: 307200, ram_pct: 50, cpu_pct: 30, cpu_used_pct_avg: 50,
    mem_used_pct_avg: 68, mem_used_pct_max: 95, mem_refuse_pct: null,
    running_sbx: 60, warm_pool_current: 4, headroom_std: 140 });
  expect(result.hosts.find(h => h.id === 'us1')?.memRefusePct).toBe(85);
  expect(result.hosts.find(h => h.id === 'eu1')?.memRefusePct).toBe(90);
  expect(result.recommendation).toEqual({ action: 'buy_now', reason: 'us-east: US is full' });
  expect(result.hourly_created.map(p => p.n)).toEqual([15, 3]);
  expect(result.recent_no_capacity).toEqual([{ id: 'global-audit' }]);
  expect(eu.hosts[0].memRefusePct).toBeUndefined();
});

test('partial outage keeps local metrics and explicitly names unavailable capacity', () => {
  const result = mergeRegionalCapacity(capacity(), [{ region: 'us-east', ok: false, rows: [], error: '403' }], 'eu-west');
  expect(result.cluster.hosts_total).toBe(1);
  expect(result.cluster.running_sbx).toBe(30);
  expect(result.unavailableRegions).toEqual([{ region: 'us-east', error: '403' }]);
});

test('headroom cannot combine EU spare CPU with US spare RAM or incompatible regional sizes', () => {
  const eu = capacity(), us = capacity();
  eu.cluster.headroom_std = 0;
  us.cluster.headroom_std = 0;
  expect(mergeRegionalCapacity(eu, [reply(us)], 'eu-west').cluster.headroom_std).toBe(0);
  us.cluster.std_ram_mb = 1024;
  expect(mergeRegionalCapacity(eu, [reply(us)], 'eu-west').cluster.headroom_std).toBeNull();
});

test('duplicate inventory does not double-count physical capacity; unreported pressure stays unknown', () => {
  const local = capacity();
  local.hosts[0].cpuUsedPct = null;
  local.hosts[0].memUsedPct = null;
  const result = mergeRegionalCapacity(local, [reply(local)], 'eu-west');
  expect(result.cluster.cpu_total).toBe(100);
  expect(result.cluster.hosts_total).toBe(1);
  expect(result.cluster.cpu_used_pct_avg).toBeNull();
  expect(result.cluster.mem_used_pct_max).toBeNull();
});

test('malformed success responses cannot silently erase US or poison fleet totals', () => {
  for (const body of [null, {}, capacity({ hosts: [null as any] }), capacity({ cluster: {} }),
    capacity({ hosts: [{ id: 'us1', cpuTotal: '240' }] }), capacity({ hourly_created: [{ hour: 'bad', n: 2 }] }),
    capacity({ hourly_created: [{ hour: '2026-09-28', n: NaN }] })]) {
    expect(() => pickRegionalCapacity(body)).toThrow('invalid regional capacity');
  }
});


test('provisioning totals include every responding region and remain unknown for an old peer', () => {
  const local = capacity({ stats: { provisioning: 2, running: 30 } });
  const peer = capacity({ stats: { provisioning: 3, starting: 1 }, hosts: [] });
  expect(mergeRegionalCapacity(local, [{ region: 'us-east', ok: true, rows: pickRegionalCapacity(peer) }], 'eu-west').stats)
    .toEqual({ provisioning: 5, running: 30, starting: 1 });
  delete peer.stats;
  expect(mergeRegionalCapacity(local, [{ region: 'us-east', ok: true, rows: pickRegionalCapacity(peer) }], 'eu-west').stats)
    .toBeUndefined();
  expect(() => pickRegionalCapacity(capacity({ stats: { provisioning: -1 } }))).toThrow('invalid regional capacity');
});
