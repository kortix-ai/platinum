import { expect, test } from 'bun:test';
import { mergeRegionalOverview, pickRegionalOverview, type RegionalOverview } from './adminRegionOverview';

const overview = (patch: Partial<RegionalOverview> = {}): RegionalOverview => ({
  hosts: [], sandboxes: [], templates: [], commands: [], stats: {},
  sourceVersion: 'git:eu', hostSourceVersions: ['eu'], now: '2026-09-28T00:00:00Z', ...patch,
});

test('fleet includes quarantined US hosts with stable EU order, regional totals and one global catalogue', () => {
  const local = overview({
    hosts: [{ id: 'eu2', region: 'eu-west', zone: 'b' }, { id: 'eu1', region: 'eu-west', zone: 'a' }],
    stats: { running: 103, stopped: 2 }, templates: [{ id: 'global', name: 'authoritative' }],
    sandboxes: [{ id: 's1', createdAt: '2026-01-01' }], commands: [{ id: 'c1', createdAt: '2026-01-01' }],
  });
  const peer = overview({
    hosts: [{ id: 'us1', region: 'us-east', state: 'quarantined', controlPlaneSourceVersion: 'git:us', hostSourceVersions: ['us'] }],
    stats: { running: 4, archived: 1 }, templates: [{ id: 'global', name: 'replicated' }],
    sandboxes: [{ id: 's2', createdAt: '2026-01-02' }], commands: [{ id: 'c2', createdAt: '2026-01-02' }],
  });
  const result = mergeRegionalOverview(local, [{ region: 'us-east', ok: true, rows: pickRegionalOverview(peer) }]);
  expect(result.hosts.map(h => h.id)).toEqual(['eu1', 'eu2', 'us1']);
  expect(result.hosts[2]).toMatchObject({ state: 'quarantined', controlPlaneSourceVersion: 'git:us', hostSourceVersions: ['us'] });
  expect(result.stats).toEqual({ running: 107, stopped: 2, archived: 1 });
  expect(result.templates).toEqual(local.templates);
  expect(result.sandboxes.map(s => s.id)).toEqual(['s2', 's1']);
  expect(result.commands.map(s => s.id)).toEqual(['c2', 'c1']);
  expect(result.unavailableRegions).toEqual([]);
  expect(local.stats.running).toBe(103);
});

test('peer outage keeps EU visible and explicitly marks incomplete inventory', () => {
  const local = overview({ hosts: [{ id: 'eu1' }], stats: { running: 17 } });
  const result = mergeRegionalOverview(local, [{ region: 'us-east', ok: false, rows: [], error: '503' }]);
  expect(result.hosts).toEqual(local.hosts);
  expect(result.stats).toEqual({ running: 17 });
  expect(result.unavailableRegions).toEqual([{ region: 'us-east', error: '503' }]);
});

test('limits and duplicate IDs survive aggregation, independently from full state totals', () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({ id: `s${i}`, createdAt: String(i).padStart(3, '0') }));
  const result = mergeRegionalOverview(overview({ sandboxes: rows }), [{ region: 'us-east', ok: true, rows: [overview({
    sandboxes: [...rows, { id: 'newest', createdAt: '999' }],
    commands: rows, stats: { running: 201 },
  })] }]);
  expect(result.sandboxes).toHaveLength(200);
  expect(result.sandboxes[0].id).toBe('newest');
  expect(new Set(result.sandboxes.map(s => s.id)).size).toBe(200);
  expect(result.commands).toHaveLength(50);
  expect(result.stats.running).toBe(201);
});

test('invalid peer payload cannot silently erase a region or poison totals', () => {
  for (const body of [null, {}, overview({ stats: { running: NaN } }), overview({ hosts: [null as any] }), overview({ stats: [] as any })]) {
    expect(() => pickRegionalOverview(body)).toThrow('invalid regional overview');
  }
});
