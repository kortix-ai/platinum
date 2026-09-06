import { expect, test } from 'bun:test';

const source = await Bun.file(new URL('./api/volumes.ts', import.meta.url)).text();
const registry = await Bun.file(new URL('./openapi/registry.ts', import.meta.url)).text();

test('volume availability is tenant-safe and keeps storage products independent', () => {
  const start = source.indexOf(".get('/availability'");
  const end = source.indexOf(".post('/',", start);
  const route = source.slice(start, end);

  expect(start).toBeGreaterThan(-1);
  expect(route).toContain('localVolumesEnabled(auth.orgId');
  expect(route).toContain('sharedVolumesEnabled(auth.orgId');
  expect(route).toContain('juicefsVolumesEnabled(auth.orgId');
  expect(route).toContain('configuredSharedVolumeFingerprint()');
  expect(route).toContain('readyJuicefsConfigFingerprint()');
  expect(route).toContain("lastHeartbeat} > NOW() - INTERVAL '60 seconds'");
  expect(route).toContain('juicefsHostSqlGate(namespaceFingerprint)');
  expect(route).toContain('hostSupportsJuicefs(host, namespaceFingerprint)');
  expect(route).toContain('from(juicefsFilesystemRecoveryEpochs)');
  expect(route).toContain("(!recovery || recovery.state === 'completed')");
  const response = route.slice(route.indexOf('return c.json'));
  expect(response).not.toMatch(/host\.id|fingerprint/i);
  expect(registry).toContain('VolumeAvailability:');
  expect(registry).toContain("'GET /v1/volumes/availability': { '200': ref('VolumeAvailability') }");
});
