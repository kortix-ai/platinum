import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../app/admin/admin-app.tsx', import.meta.url), 'utf8');

// The point of these guards is not the tab strip itself — it is that making
// Settings navigable did not quietly drop a section or a config key on the way.

test('Settings still renders all storage sections plus runtime config', () => {
  for (const view of ['SharedVolumeLimitsView', 'LocalVolumeLimitsView', 'JuicefsAdminView', 'ConfigView', 'VolumeCapacityView']) {
    assert.match(source, new RegExp(`\\$\\{${view}\\}`), `${view} is no longer rendered by the settings page`);
  }
});

test('every Settings sub-tab has a branch that renders something', () => {
  const subs = ['shared-volumes', 'local-volumes', 'juicefs-volumes', 'runtime', 'volume-capacity'];
  for (const id of subs) {
    assert.match(source, new RegExp(`id: '${id}'`), `sub-tab ${id} is missing from SETTINGS_SUBS`);
    assert.match(source, new RegExp(`current === '${id}'`), `sub-tab ${id} renders nothing`);
  }
});

test('Settings sub-tabs are registered in NAV so the hash deep-links them', () => {
  const nav = source.slice(source.indexOf("id: 'settings'"), source.indexOf("id: 'settings'") + 400);
  for (const id of ['shared-volumes', 'local-volumes', 'runtime', 'volume-capacity']) {
    assert.match(nav, new RegExp(`id: '${id}'`), `${id} is not in NAV.settings.subs`);
  }
});

test('runtime config is the first tab, and the default matches it', () => {
  // Bound the slice at this declaration's close. `const current =` also
  // appears earlier in the file, while a fixed character window starts
  // matching the following NAV as settings descriptors grow.
  const start = source.indexOf('const SETTINGS_SUBS');
  const end = source.indexOf('\n];', start) + 3;
  const subs = source.slice(start, end);
  const order = [...subs.matchAll(/id: '([a-z-]+)'/g)].map((m) => m[1]);
  assert.deepEqual(order, ['runtime', 'volume-capacity', 'shared-volumes', 'local-volumes', 'juicefs-volumes']);
  // Landing on #settings must open the tab the strip marks active.
  assert.match(source, /\?\? SETTINGS_SUBS\[0\]\.id/);
  const nav = source.slice(source.indexOf("id: 'settings'"), source.indexOf("id: 'settings'") + 400);
  const navOrder = [...nav.matchAll(/id: '([a-z-]+)'/g)].map((m) => m[1]).filter((id) => id !== 'settings');
  assert.equal(navOrder[0], 'runtime', 'NAV must agree with the strip on which tab is first');
});

test('the tab strip navigates rather than holding private state', () => {
  // navigate() is what keeps the sidebar, the mobile strip and the URL hash in
  // agreement. A local useState here would silently desync all three.
  assert.match(source, /onClick=\$\{\(\) => navigate\('settings', s\.id\)\}/);
});

test('config categories are derived from the API, never hard-coded', () => {
  // A hard-coded category list is how a newly added config key becomes
  // unreachable in the panel. Keep the derivation.
  assert.match(source, /const cats = \[\.\.\.new Set\(cfg\.map\(c => c\.category\)\)\]/);
});

test('an "all" chip exists so no category can hide a key', () => {
  assert.match(source, /__all__/);
  assert.match(source, /cat === '__all__' \? cats : cats\.filter/);
});

test('search spans key AND description across every category', () => {
  assert.match(source, /item\.key\.toLowerCase\(\)\.includes\(needle\)/);
  assert.match(source, /String\(item\.description \|\| ''\)\.toLowerCase\(\)\.includes\(needle\)/);
  // When searching, categories are filtered by whether they contain a match —
  // not restricted to the selected chip, or search would only ever look in one.
  assert.match(source, /needle\s*\n?\s*\? cats\.filter/);
});

test('filtering is view-only: rows are filtered, never removed from cfg', () => {
  assert.match(source, /cfg\.filter\(c => c\.category === catName && matches\(c\)\)/);
  assert.doesNotMatch(source, /setCfg\(/, 'config list must not be mutated by the filter');
});

test('Local Volume limits section is still fully present', () => {
  for (const field of [
    'localVolumeMaxCount', 'localVolumeMaxTotalGiB', 'localVolumeMaxSizeGiB',
    'localVolumeMaxSnapshotsPerVolume', 'localVolumeMaxMountedPerSandbox',
    'localVolumeCreatePerMinute', 'localVolumeCreatePerHour',
    'localVolumeSnapshotPerTenMinutes', 'localVolumeSnapshotPerDay',
    'localVolumeAllowCreate',
  ]) assert.match(source, new RegExp(field), `${field} disappeared from the admin panel`);
  assert.match(source, /local_volume_host_min_free_gib/);
  assert.match(source, /local_volume_host_min_free_pct/);
  assert.match(source, /local-volume-host-capacity\.json/);
});
