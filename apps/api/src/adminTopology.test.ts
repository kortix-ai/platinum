import { expect, test } from 'bun:test';
import { topologyHostMetadata } from './api/admin';

// topology.json sends each host's metadata through topologyHostMetadata: only
// what the templates tab reads (admin-app.tsx templatePresenceByHost and
// TopologyView). Prod 2026-11-09: hosts.metadata was 804 kB of the 1.85 MB
// response, 771 kB of it presence entries without a rootfs.

const host = {
  templatePresence: {
    templates: [
      { name: 'org_a__web', hasRootfs: true, sizeBytes: 123 },
      { name: 'org_b__api', hasRootfs: false, sizeBytes: 0 },
      { name: 'org_c__db', hasRootfs: true, sizeBytes: 9 },
    ],
    kernelPresent: true,
    casChunksBytes: 4096,
    casChunksCount: 7,
  },
  warmedTemplates: ['tpl_1', 'tpl_2'],
  juicefsMetrics: { big: 'x'.repeat(1000) },
  diskUsage: { used: 1 },
};

test('keeps the presence entries that have a rootfs, with the names the panel matches on', () => {
  expect(topologyHostMetadata(host).templatePresence?.templates).toEqual([
    { name: 'org_a__web', hasRootfs: true },
    { name: 'org_c__db', hasRootfs: true },
  ]);
});

test('keeps the CAS totals, the kernel flag and the warmed list', () => {
  const m = topologyHostMetadata(host);
  expect(m.templatePresence).toMatchObject({ kernelPresent: true, casChunksBytes: 4096, casChunksCount: 7 });
  expect(m.warmedTemplates).toEqual(['tpl_1', 'tpl_2']);
});

test('drops every metadata key the templates tab does not read', () => {
  expect(Object.keys(topologyHostMetadata(host)).sort()).toEqual(['templatePresence', 'warmedTemplates']);
});

test('a host with no presence report or no metadata reads as empty, not as an error', () => {
  expect(topologyHostMetadata(null)).toEqual({ templatePresence: null, warmedTemplates: [] });
  expect(topologyHostMetadata({ diskUsage: {} })).toEqual({ templatePresence: null, warmedTemplates: [] });
  expect(topologyHostMetadata({ templatePresence: { templates: 'bad' } }).templatePresence?.templates).toEqual([]);
});
