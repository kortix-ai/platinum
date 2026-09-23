import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const dashboard = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');
const volumes = dashboard.slice(dashboard.indexOf('function Volumes('), dashboard.indexOf('function VolumeCreateModal('));
const details = dashboard.slice(dashboard.indexOf('function VolumeDetails('), dashboard.indexOf('// ── cluster tab'));

test('unavailable storage stays visible but cannot start new work', () => {
  assert.match(volumes, /api\.get\('\/v1\/volumes\/availability'/);
  // A 503 from the list keeps the last rows on screen instead of an error.
  assert.match(volumes, /if \(e\?\.status === 503\) \{ setListUnavailable\(true\)/);
  assert.match(volumes, /Storage is temporarily unavailable/);
  assert.match(volumes, /const storageAvailable = !listUnavailable && availability\?\.juicefs\?\.available !== false/);
  assert.match(details, /takeSnapshot, className: 'btn-secondary text-\[11px\] ml-auto',\n\s+disabled: !ready \|\| !!busy \|\| !storageAvailable/);
  assert.match(details, /ready && storageAvailable && gitEnabled && compatibleHosts\?\.git_available === true/);
  assert.match(details, /unmount remains available for cleanup/);
});

test('manual recovery details are replaced with customer-safe copy', () => {
  assert.match(volumes, /Storage needs attention\. Your data is preserved\./);
  assert.doesNotMatch(volumes, /toast\.error\(`JuiceFS operation requires manual recovery/);
  assert.doesNotMatch(volumes, /manual_resolution \?/);
});
