import { describe, expect, test } from 'bun:test';
import { volumeMountPath, volumeMountPathsCollide, mountRootBlockedBy } from '../lib/volume-mount-path';

describe('dashboard volume mount-path derivation', () => {
  test('derives the guest path from the full, untruncated volume id', () => {
    const id = 'vol_01K4M8C2Y7G3Q9N6X5T1B4R8PZ';
    expect(volumeMountPath(id)).toBe(`/mnt/${id}`);
    expect(volumeMountPath(id)).toContain(id); // never truncated
  });

  test('two volumes with identical names still land at different paths', () => {
    const a = volumeMountPath('vol_01AAAAAAAAAAAAAAAAAAAAAAAA');
    const b = volumeMountPath('vol_01BBBBBBBBBBBBBBBBBBBBBBBB');
    expect(a).not.toBe(b);
  });

  test('a rename cannot move the path — it is a pure function of the id', () => {
    const id = 'vol_01K4M8C2Y7G3Q9N6X5T1B4R8PZ';
    // The function does not even take a name, so there is nothing for a
    // rename to feed it — calling it twice for the same id is the closest
    // proxy for "renaming did nothing to the path".
    expect(volumeMountPath(id)).toBe(volumeMountPath(id));
  });

  test('an empty or missing id throws rather than yielding a bare /mnt/', () => {
    expect(() => volumeMountPath('')).toThrow();
    expect(() => volumeMountPath('   ')).toThrow();
    expect(() => volumeMountPath(undefined)).toThrow();
    expect(() => volumeMountPath(null)).toThrow();
  });

  test('detects exact, parent, and child collisions', () => {
    expect(volumeMountPathsCollide('/mnt/vol_x', '/mnt/vol_x')).toBeTrue();
    expect(volumeMountPathsCollide('/mnt', '/mnt/vol_x')).toBeTrue();
    expect(volumeMountPathsCollide('/mnt/vol_x', '/mnt')).toBeTrue();
    expect(volumeMountPathsCollide('/mnt/vol_x', '/mnt/vol_x/cache')).toBeTrue();
    expect(volumeMountPathsCollide('/mnt/vol_x/cache', '/mnt/vol_x')).toBeTrue();
  });

  test('near-misses at a shared prefix do not collide', () => {
    expect(volumeMountPathsCollide('/mnt/vol_a', '/mnt/vol_ab')).toBeFalse();
    expect(volumeMountPathsCollide('/mnt/vol_ab', '/mnt/vol_a')).toBeFalse();
    expect(volumeMountPathsCollide('/mnternal', '/mnt')).toBeFalse();
    expect(volumeMountPathsCollide('/mnt', '/mnternal')).toBeFalse();
  });

  test('mountRootBlockedBy catches only a real ancestor of the mount root', () => {
    expect(mountRootBlockedBy([{ path: '/mnt' }])).toEqual({ path: '/mnt' });
    expect(mountRootBlockedBy([{ path: '/mnt', holder: 'legacy' }])).toEqual({ path: '/mnt', holder: 'legacy' });
    // A sibling directory that merely shares a prefix must not match.
    expect(mountRootBlockedBy([{ path: '/mnternal' }])).toBeNull();
    // A mount under /mnt cannot block the root — it is a descendant, not an
    // ancestor, and this check only ever runs before the volume's id (and
    // therefore its exact path) exists.
    expect(mountRootBlockedBy([{ path: '/mnt/vol_existing' }])).toBeNull();
    expect(mountRootBlockedBy([])).toBeNull();
    expect(mountRootBlockedBy(undefined)).toBeNull();
  });
});
