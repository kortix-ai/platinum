import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const admin = readFileSync(new URL('../app/admin/admin-app.tsx', import.meta.url), 'utf8');
const view = admin.slice(admin.indexOf('const VolumeCapacityView'), admin.indexOf('const LOCAL_VOLUME_LIMIT_FIELDS'));

test('the capacity panel edits the two config keys the create form reads', () => {
  assert.match(admin, /const VOLUME_CAPACITY_MAX_KEY = 'limits\.volume_capacity_max_gib'/);
  assert.match(admin, /const VOLUME_CAPACITY_DEFAULT_KEY = 'limits\.volume_capacity_default_gib'/);
});

test('writes go through the existing audited config route, never a bespoke one', () => {
  assert.match(view, /apiFetch\('\/internal\/admin\/config\/' \+ encodeURIComponent\(key\), token, \{ method: 'PUT', body: JSON\.stringify\(\{ value \}\) \}\)/);
  // No second write path, and nothing that bypasses the shared fetch chokepoint.
  assert.doesNotMatch(view, /method: 'POST'/);
  assert.doesNotMatch(view, /\bfetch\(/);
});

test('the usage report is feature-detected and its absence degrades to the editor alone', () => {
  assert.match(view, /useFetch\('\/internal\/admin\/volume-capacity\.json', token, 0\)/);
  // Polling an endpoint that 404s would turn one missing feature into a 404 stream.
  assert.doesNotMatch(view, /volume-capacity\.json', token, [1-9]/);
  assert.match(view, /reportErr\s*$|reportErr/m);
  assert.match(view, /Capacity usage is unavailable on this control plane/);
  // The editor seeds from the report when present and from config.json otherwise.
  assert.match(view, /fromConfig\(VOLUME_CAPACITY_MAX_KEY\)/);
  assert.match(view, /fromConfig\(VOLUME_CAPACITY_DEFAULT_KEY\)/);
});

test('over-limit volumes are surfaced as a warning before the operator lowers the maximum', () => {
  assert.match(view, /readCapacityNumber\(usage, 'over_limit_count', 'overLimitCount'\)/);
  assert.match(view, /overLimit > 0/);
  assert.match(view, /already larger than this maximum/);
});

test('the panel states that lowering the maximum does not shrink existing volumes', () => {
  assert.match(view, /Lowering the maximum applies to new volumes and resize-ups only/);
  assert.match(view, /never shrinks a volume that already exists/);
  // And says it again where the decision is actually made.
  assert.match(view, /title: 'Lower the maximum volume size\?'/);
  assert.match(view, /Volumes that already exist keep their size/);
});

test('a default above the maximum is refused before it can be saved', () => {
  assert.match(view, /default cannot exceed the maximum/);
  assert.match(view, /hard safety ceiling/);
  assert.match(view, /const pending = validate\(\)/);
  assert.match(view, /disabled=\$\{busy === 'capacity' \|\| !!pending\}/);
});

test('the two keys are written in an order that never reads as default-above-maximum', () => {
  assert.match(view, /max >= \(currentMax \?\? max\)/);
  assert.match(view, /\[VOLUME_CAPACITY_MAX_KEY, max, 'maximum'\], \[VOLUME_CAPACITY_DEFAULT_KEY, dflt, 'default'\]/);
  assert.match(view, /\[VOLUME_CAPACITY_DEFAULT_KEY, dflt, 'default'\], \[VOLUME_CAPACITY_MAX_KEY, max, 'maximum'\]/);
});

test('the panel is registered in the nav, the settings strip and the body dispatch', () => {
  const nav = admin.slice(admin.indexOf('const NAV = ['), admin.indexOf('// ── URL hash'));
  assert.match(nav, /\{ id: 'volume-capacity', label: 'volume capacity' \}/);
  const subs = admin.slice(admin.indexOf('const SETTINGS_SUBS = ['), admin.indexOf('const NAV = ['));
  assert.match(subs, /\{ id: 'volume-capacity', label: 'volume capacity', hint: '[^']+' \}/);
  assert.match(admin, /current === 'volume-capacity' && html`<\$\{Card\} title="volume capacity · customer maximum"><\$\{VolumeCapacityView\} token=\$\{token\} \/><\/\/>`/);
});
