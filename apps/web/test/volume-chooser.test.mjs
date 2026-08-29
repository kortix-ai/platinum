import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';

const dashboard = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');
const spawnModal = readFileSync(new URL('../components/spawn-sandbox-modal.tsx', import.meta.url), 'utf8');

test('the volume chooser communicates explicit Local, object-FUSE and JuiceFS drivers', () => {
  expect(dashboard).toContain("role: 'group', 'aria-label': 'Volume type'");
  expect(dashboard).toContain("'aria-pressed': driver === 'local'");
  expect(dashboard).toContain("'aria-pressed': driver === 'object_fuse'");
  expect(dashboard).toContain("'aria-pressed': driver === 'juicefs'");
  expect(dashboard).toContain("inode_quota");
  expect(dashboard).toContain("juicefsVolumesEnabled");
  expect(dashboard).toContain('h(VolumePeopleIcon)');
  expect(dashboard).toContain('h(VolumePeopleIcon, { shared: true })');
});

test('Shared Volumes have no rollout-status label in the customer frontend', () => {
  expect(`${dashboard}\n${spawnModal}`).not.toMatch(/private[ -]beta/i);
});
