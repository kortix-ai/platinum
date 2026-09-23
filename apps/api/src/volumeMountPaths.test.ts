import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findVolumeMountPathCollision, volumeMountPathsOverlap } from './volumeMountPaths';

test('mount-path collisions include equality and both hierarchy directions only at segment boundaries', () => {
  expect(volumeMountPathsOverlap('/mnt/project', '/mnt/project')).toBe(true);
  expect(volumeMountPathsOverlap('/mnt/project', '/mnt/project/cache')).toBe(true);
  expect(volumeMountPathsOverlap('/mnt/project/cache', '/mnt/project')).toBe(true);
  expect(volumeMountPathsOverlap('/mnt/project', '/mnt/project-two')).toBe(false);
  expect(volumeMountPathsOverlap('/mnt/project/a', '/mnt/project/b')).toBe(false);
  expect(findVolumeMountPathCollision(['/mnt/local', '/workspace/data'], '/mnt/local/cache')).toBe('/mnt/local');
});

test('Local and Shared hot attach use the same sandbox-locked hierarchy guard', () => {
  const route = readFileSync(join(import.meta.dir, 'api/volumes.ts'), 'utf8');
  expect(route.match(/sandboxVolumeMountPathCollision\(/g)?.length).toBeGreaterThanOrEqual(3);
  expect(route).toContain('WHERE id = ${sharedSbx.id}\n           FOR UPDATE');
  expect(route).toContain('WHERE id = ${sbx.id}\n         FOR UPDATE');
  expect(route).toContain('WHERE id = ${body.sandbox_id!}\n               FOR UPDATE');
});

test('sandbox creation and historical manifests reject nested mixed-volume paths', () => {
  const route = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');
  expect(route.match(/findVolumeMountPathCollision\(/g)?.length).toBeGreaterThanOrEqual(2);
  // Requested mounts are also refused when nested, before any row is read.
  expect(readFileSync(join(import.meta.dir, 'api/volumesApi/sandboxVolumes.ts'), 'utf8')).toContain('volume mount paths cannot be equal or nested');
  expect(route).toContain('sandboxVolumeMountPathCollision(tx, sandboxId, entry.mountPath)');
});
