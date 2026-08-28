import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';

const dashboard = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');
const spawnModal = readFileSync(new URL('../components/spawn-sandbox-modal.tsx', import.meta.url), 'utf8');

test('the volume chooser communicates Local versus Shared with people and selection semantics', () => {
  expect(dashboard).toContain("role: 'group', 'aria-label': 'Volume type'");
  expect(dashboard).toContain("'aria-pressed': type === 'local'");
  expect(dashboard).toContain("'aria-pressed': type === 'shared'");
  expect(dashboard).toContain('h(VolumePeopleIcon)');
  expect(dashboard).toContain('h(VolumePeopleIcon, { shared: true })');
});

test('Shared Volumes have no rollout-status label in the customer frontend', () => {
  expect(`${dashboard}\n${spawnModal}`).not.toMatch(/private[ -]beta/i);
});
