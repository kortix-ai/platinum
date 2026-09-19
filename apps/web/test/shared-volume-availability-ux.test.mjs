import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const dashboard = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');

test('degraded Shared storage stays visible but cannot start new mutations', () => {
  assert.match(dashboard, /api\.get\('\/v1\/volumes\/availability'/);
  assert.match(dashboard, /Shared storage is temporarily unavailable/);
  assert.match(dashboard, /Local Volumes remain available/);
  // The driver -> availability-probe mapping moved into volumeAvailabilityKey
  // when the experimental lix probe was added; local/object_fuse/juicefs keep
  // the exact same probes they had.
  assert.match(dashboard, /const driverAvailable = useCallback\(\(driver\) => driver === 'local' \|\| availability\?\.\[volumeAvailabilityKey\(driver\)\]\?\.available === true/);
  assert.match(dashboard, /const VOLUME_AVAIL_KEY = \{ local: 'local', object_fuse: 'shared', juicefs: 'juicefs', lix: 'lix' \}/);
  assert.match(dashboard, /disabled: !driverAvailable\(driver\)/);
  assert.match(dashboard, /disabled: attachments == null \|\| !mutationsAvailable/);
  assert.match(dashboard, /juicefs && mutationsAvailable && gitEnabled/);
  assert.match(dashboard, /detach remains available for cleanup/);
});

test('manual recovery details are replaced with customer-safe copy', () => {
  const volumes = dashboard.slice(dashboard.indexOf('function Volumes('), dashboard.indexOf('function VolumeCreateModal('));
  assert.match(volumes, /Shared storage needs attention\. Your data is preserved, and Local Volumes are unaffected\./);
  assert.doesNotMatch(volumes, /toast\.error\(`JuiceFS operation requires manual recovery/);
  assert.doesNotMatch(volumes, /manual_resolution \?/);
});
