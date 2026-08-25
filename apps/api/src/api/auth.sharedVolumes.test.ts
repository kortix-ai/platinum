import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

test('/v1/auth/me exposes the independent Shared Volumes feature gate', () => {
  const auth = readFileSync(join(import.meta.dir, 'auth.ts'), 'utf8');
  const features = auth.slice(
    auth.indexOf('const features = {'),
    auth.indexOf('// Org-creation allowance'),
  );

  expect(features).toContain('volumesEnabled: volumesEnabled(auth.orgId');
  expect(features).toContain('sharedVolumesEnabled: sharedVolumesEnabled(auth.orgId');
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
