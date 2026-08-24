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
