import { describe, expect, test } from 'bun:test';
import { volumeAttachmentRefs } from '../src/commands/sandbox';

describe('sandbox create volume descriptors', () => {
  test('parses repeatable mixed Local and Shared attachment shapes', () => {
    expect(volumeAttachmentRefs([
      'vol_local:/mnt/db',
      'vol_shared:/mnt/project:users/alice:ro',
    ])).toEqual([
      { volume_id: 'vol_local', mount_path: '/mnt/db', subpath: '', mode: 'rw' },
      { volume_id: 'vol_shared', mount_path: '/mnt/project', subpath: 'users/alice', mode: 'ro' },
    ]);
  });

  test('accepts JSON when a legal path contains a colon', () => {
    expect(volumeAttachmentRefs('{"volume_id":"vol_shared","mount_path":"/mnt/project:data","subpath":"","mode":"rw"}'))
      .toEqual([{ volume_id: 'vol_shared', mount_path: '/mnt/project:data', subpath: '', mode: 'rw' }]);
  });

  test('rejects malformed descriptors and modes before sending a request', () => {
    expect(() => volumeAttachmentRefs('vol_shared:relative')).toThrow();
    expect(() => volumeAttachmentRefs('vol_shared:/mnt/data::write')).toThrow();
    expect(() => volumeAttachmentRefs('{bad json')).toThrow();
  });
});
