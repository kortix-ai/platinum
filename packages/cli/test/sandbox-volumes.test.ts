import { describe, expect, test } from 'bun:test';
import { volumeMountRefs } from '../src/commands/sandbox';

describe('sandbox create --volume', () => {
  test('parses ids and names, with an optional sub path and access', () => {
    expect(volumeMountRefs([
      'vol_01J0000000000000000000000:/mnt/db',
      'data:/mnt/project:users/alice:ro',
      'cache.v2:/mnt/cache:rw',
      'models:/mnt/models:ro',
    ])).toEqual([
      { volume: 'vol_01J0000000000000000000000', mount_path: '/mnt/db' },
      { volume: 'data', mount_path: '/mnt/project', read_only: true, sub_path: 'users/alice' },
      { volume: 'cache.v2', mount_path: '/mnt/cache' },
      { volume: 'models', mount_path: '/mnt/models', read_only: true },
    ]);
  });

  test('accepts JSON when a legal path contains a colon', () => {
    expect(volumeMountRefs('{"volume":"data","mount_path":"/mnt/project:data","read_only":true}'))
      .toEqual([{ volume: 'data', mount_path: '/mnt/project:data', read_only: true }]);
  });

  test('rejects malformed mounts before sending a request', () => {
    expect(() => volumeMountRefs('data:relative')).toThrow();
    expect(() => volumeMountRefs('data:/mnt/data:a:write')).toThrow();
    expect(() => volumeMountRefs('{bad json')).toThrow();
    expect(() => volumeMountRefs('{"volume":"data","mount_path":"/mnt/d","read_only":"yes"}')).toThrow();
  });
});
