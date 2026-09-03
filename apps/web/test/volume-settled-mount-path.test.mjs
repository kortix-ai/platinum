import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { settledVolumeMountPath } from '../lib/volume-mount-path.ts';

const dashboard = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');

test('a volume that is already mounted keeps that location', () => {
  // The second attachment of a volume belongs where the first one is, not at a
  // path re-derived from whatever the volume happens to be called right now.
  const settled = new Map([['vol_a', '/mnt/shared']]);
  assert.equal(settledVolumeMountPath('vol_a', 'Team Share', settled), '/mnt/shared');
});

test('renaming a mounted volume does not move it', () => {
  const settled = new Map([['vol_a', '/mnt/project-data']]);
  assert.equal(settledVolumeMountPath('vol_a', 'Project Data', settled), '/mnt/project-data');
  // Same volume, new name — the existing mount still decides.
  assert.equal(settledVolumeMountPath('vol_a', 'Customer Data', settled), '/mnt/project-data');
});

test('a volume with no live mount takes a name-derived path', () => {
  assert.equal(settledVolumeMountPath('vol_new', 'Project Data', new Map()), '/mnt/project-data');
  assert.equal(settledVolumeMountPath('vol_new', 'Project Data', null), '/mnt/project-data');
  assert.equal(settledVolumeMountPath('vol_new', 'Project Data', undefined), '/mnt/project-data');
});

test('an unrelated volume in the map does not leak its path', () => {
  const settled = new Map([['vol_other', '/mnt/shared']]);
  assert.equal(settledVolumeMountPath('vol_a', 'Project Data', settled), '/mnt/project-data');
});

test('an empty stored path falls back rather than mounting at nothing', () => {
  assert.equal(settledVolumeMountPath('vol_a', 'Project Data', new Map([['vol_a', '']])), '/mnt/project-data');
});

// ── the fail-closed wiring, in BOTH drawers ───────────────────────────────
// The hydration helper is shared, so a permissive default would be permissive
// twice over. These assert the wiring the shared helper alone cannot.

test('the shared mount lookup reports failure instead of returning an empty set', () => {
  assert.match(dashboard, /async function loadOccupiedVolumeMounts/);
  assert.match(dashboard, /failed = true;/);
  assert.match(dashboard, /return \{ bySandbox, byVolume, failed \};/);
});

test('the create drawer holds the action while mounts are unknown', () => {
  const create = dashboard.slice(
    dashboard.indexOf('function VolumeCreateModal('),
    dashboard.indexOf('function VolumeAttachModal('),
  );
  assert.match(create, /const mountsUnverified = targets\.length > 0 && \(mountsLoading \|\| mountsLoadFailed\)/);
  assert.match(create, /&& !mountsUnverified/);                       // disabled state
  assert.match(create, /if \(mountsUnverified\) \{/);                  // and the handler
  assert.match(create, /Couldn’t verify existing mounts\. Retry before attaching\./);
  assert.match(create, /setMountsLoadRevision\(n => n \+ 1\)/);
});

test('the attach drawer holds the action while mounts are unknown', () => {
  const attach = dashboard.slice(dashboard.indexOf('function VolumeAttachModal('));
  assert.match(attach, /setMountsLoadFailed\(failed\)/);
  assert.match(attach, /if \(mountsLoadFailed\) \{/);                  // handler guard
  assert.match(attach, /disabled: busy \|\| mountsLoading \|\| mountsLoadFailed/); // button
  assert.match(attach, /Couldn’t verify existing mounts\. Retry before attaching\./);
  assert.match(attach, /setMountsLoadRevision\(n => n \+ 1\)/);
});

test('the attach drawer takes its path from the settled mount, not the name', () => {
  const attach = dashboard.slice(dashboard.indexOf('function VolumeAttachModal('));
  assert.match(attach, /settledVolumeMountPath\(volume\.id, volume\.name \|\| volume\.id, settledMounts\)/);
  // The old behaviour — deriving straight from the current name at attach time
  // — is what moved a renamed volume's next attachment.
  assert.doesNotMatch(attach, /const mount = deriveVolumeMountPath\(/);
});
