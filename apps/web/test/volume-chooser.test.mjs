import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';

const dashboard = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');
const spawnModal = readFileSync(new URL('../components/spawn-sandbox-modal.tsx', import.meta.url), 'utf8');

test('the volume chooser offers only the Local and JuiceFS-backed Shared products', () => {
  expect(dashboard).toContain("role: 'group', 'aria-label': 'Volume type'");
  const catalogue = dashboard.slice(dashboard.indexOf('const VOLUME_TYPES = ['), dashboard.indexOf('// ── volume-type icon'));
  expect(catalogue).toContain("driver: 'local', label: 'Local Volume'");
  expect(catalogue).toContain("driver: 'juicefs', label: 'Shared Volume'");
  expect(catalogue).not.toContain("driver: 'object_fuse'");
  expect(catalogue).not.toContain('Portable Volume');
  expect(dashboard).toContain("const on = driver === v.driver");
  expect(dashboard).toContain("'aria-pressed': on");
  expect(dashboard).toContain("disabled: !ready");
  expect(dashboard).toContain("inode_quota");
  expect(dashboard).toContain("juicefsVolumesEnabled");
  expect(dashboard).toContain('h(VolumePeopleIcon, { shared: v.many, active: on && ready })');
});

test('Shared Volumes have no rollout-status label in the customer frontend', () => {
  expect(`${dashboard}\n${spawnModal}`).not.toMatch(/private[ -]beta/i);
  expect(dashboard).not.toContain('Portable Volume');
  expect(dashboard).not.toContain('portable · S3');
});
