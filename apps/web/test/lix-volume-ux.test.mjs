// The EXPERIMENTAL Lix (Versioned) Volume UI is gated on the control plane
// advertising the backend, and an unproven durability result is rendered as a
// failure. Both are asserted against the dashboard source, the same way the
// other volume UX contracts in this directory are.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const dashboard = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');
const panel = dashboard.slice(dashboard.indexOf('function LixSyncPanel('), dashboard.indexOf('function SharedVolumeDetails('));

test('the lix driver is offered only when the availability probe advertises it', () => {
  assert.match(dashboard, /driver: 'lix', label: 'Versioned Volume'/);
  assert.match(dashboard, /enabled: \(_shared, _juicefs, availability\) => availability\?\.lix\?\.available === true/);
  // The picker must pass availability through, or the gate above can never fire.
  assert.match(dashboard, /VOLUME_TYPES\.filter\(v => v\.enabled\(sharedEnabled, juicefsEnabled, availability\)\)/);
});

test('the panel mounts for the lix driver only', () => {
  assert.match(dashboard, /driver === 'lix' && h\(LixSyncPanel, \{ api, volume \}\)/);
  assert.ok(panel.length > 0, 'LixSyncPanel must exist');
});

test('the experimental nature is stated in both the create form and the drawer', () => {
  assert.match(dashboard, /'EXPERIMENTAL'/);
  assert.match(dashboard, /not a replacement for the Shared Volume/);
  assert.match(panel, /This backend is under evaluation/);
});

test('an unproven barrier renders as a failure and never as a success', () => {
  assert.match(panel, /Durability UNPROVEN/);
  assert.match(panel, /role: 'alert'/);
  // Only a proven:true body with a commit id may set the success state.
  assert.match(panel, /if \(result\?\.proven === true && typeof result\?\.commit_id === 'string'\) \{ setProof\(result\)/);
  assert.match(panel, /setUnproven\(\{ \.\.\.\(result \|\| \{\}\)/);
  assert.match(panel, /do not treat these bytes as durable/);
  // The failure path must not be dressed up as a queued or pending success.
  assert.doesNotMatch(panel, /toast\.success\('durability could not be proven'\)/);
});

test('inbound cursors are labelled as inbound, not as an acknowledgement of local writes', () => {
  assert.match(panel, /'inbound, not your writes'/);
  assert.match(panel, /not yet proven, not lost/);
});

test('history is read through the documented route', () => {
  assert.match(panel, /\/v1\/volumes\/\$\{volume\.id\}\/history\?limit=25/);
  assert.match(panel, /\/v1\/volumes\/\$\{volume\.id\}\/sync\/barrier/);
});
