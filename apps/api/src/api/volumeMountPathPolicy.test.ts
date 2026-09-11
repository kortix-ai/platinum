import { expect, test } from 'bun:test';
import { DEFAULT_LOCAL_MOUNT_PATH, MountPathPolicyConflictError, resolveLocalMountPath } from './volumes';

test('absent mount_path_policy preserves today\'s explicit mount_path behavior exactly', () => {
  expect(resolveLocalMountPath('vol_x', { mount_path: '/mnt/custom' })).toBe('/mnt/custom');
  expect(resolveLocalMountPath('vol_x', { mount_path: DEFAULT_LOCAL_MOUNT_PATH })).toBe(DEFAULT_LOCAL_MOUNT_PATH);
});

test('mount_path_policy: volume_id derives /mnt/<id> from the minted id, ignoring the default mount_path', () => {
  const id = 'vol_01K4M8C2Y7G3Q9N6X5T1B4R8PZ';
  expect(resolveLocalMountPath(id, { mount_path: DEFAULT_LOCAL_MOUNT_PATH, mount_path_policy: 'volume_id' }))
    .toBe(`/mnt/${id}`);
});

test('mount_path_policy: volume_id combined with an explicit non-default mount_path is rejected, not silently resolved', () => {
  expect(() => resolveLocalMountPath('vol_x', { mount_path: '/mnt/custom', mount_path_policy: 'volume_id' }))
    .toThrow(MountPathPolicyConflictError);
  try {
    resolveLocalMountPath('vol_x', { mount_path: '/mnt/custom', mount_path_policy: 'volume_id' });
    throw new Error('expected resolveLocalMountPath to throw');
  } catch (error) {
    expect(error).toBeInstanceOf(MountPathPolicyConflictError);
    expect((error as MountPathPolicyConflictError).code).toBe('mount_path_conflict');
  }
});

test('two different ids never derive to the same path, and renaming (not modeled here) cannot change it — the id is the only input', () => {
  const a = resolveLocalMountPath('vol_01AAAAAAAAAAAAAAAAAAAAAAAA', { mount_path: DEFAULT_LOCAL_MOUNT_PATH, mount_path_policy: 'volume_id' });
  const b = resolveLocalMountPath('vol_01BBBBBBBBBBBBBBBBBBBBBBBB', { mount_path: DEFAULT_LOCAL_MOUNT_PATH, mount_path_policy: 'volume_id' });
  expect(a).not.toBe(b);
  expect(a).toContain('vol_01AAAAAAAAAAAAAAAAAAAAAAAA');
  expect(b).toContain('vol_01BBBBBBBBBBBBBBBBBBBBBBBB');
});
