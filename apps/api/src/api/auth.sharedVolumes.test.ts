import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

test('/v1/auth/me exposes independent Shared Volume and JuiceFS feature gates', () => {
  const auth = readFileSync(join(import.meta.dir, 'auth.ts'), 'utf8');
  const features = auth.slice(
    auth.indexOf('const features = {'),
    auth.indexOf('// Org-creation allowance'),
  );

  expect(features).toContain('volumesEnabled: volumesEnabled(auth.orgId');
  expect(features).toContain('sharedVolumesEnabled: sharedVolumesEnabled(auth.orgId');
  expect(features).toContain('juicefsVolumesEnabled: juicefsVolumesEnabled(auth.orgId');
  expect(features).toContain('juicefsGitWorkspacesEnabled: juicefsGitWorkspacesEnabled(auth.orgId');
});

test('admin requests cannot bypass the durable per-organization Shared Volume grant', () => {
  const config = readFileSync(join(import.meta.dir, '../config.ts'), 'utf8');
  const gate = config.slice(
    config.indexOf('export function sharedVolumesEnabled'),
    config.indexOf('export function sharedVolumeEnabledOrgIds'),
  );
  expect(gate).toContain('void isAdmin');
  expect(gate).not.toContain('if (isAdmin) return true');
  expect(gate).toContain('sharedVolumes === true');
});

test('admin requests cannot bypass the durable per-organization JuiceFS grant', () => {
  const config = readFileSync(join(import.meta.dir, '../config.ts'), 'utf8');
  const gate = config.slice(
    config.indexOf('export function juicefsVolumesEnabled'),
    config.indexOf('export function juicefsVolumeEnabledOrgIds'),
  );
  expect(gate).toContain('void isAdmin');
  expect(gate).not.toContain('if (isAdmin) return true');
  // The organization half resolves through override > tier > default, so a
  // tier can grant it; it is no longer a strict per-org `=== true` lookup.
  expect(gate).toContain('return juicefsVolumesGranted(orgId);');
});

test('Git workspaces remain independently capability-gated after JuiceFS volume access', () => {
  const config = readFileSync(join(import.meta.dir, '../config.ts'), 'utf8');
  const start = config.indexOf('export function juicefsGitWorkspacesEnabled');
  const gate = config.slice(start, config.indexOf('\n}', start) + 2);
  expect(gate).toContain('juicefsVolumesEnabled(orgId, isAdmin)');
  expect(gate).toContain('juicefsVolumeLimits(orgId).allowGitWorkspaces');
  expect(gate).not.toContain('if (isAdmin) return true');
});
