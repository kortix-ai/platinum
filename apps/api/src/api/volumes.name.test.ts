import { expect, test } from 'bun:test';
import { resolveVolumeCreateName, validateGuestMountPath, validateVolumeName } from './volumes';

test('volume names accept normalized Unicode and trim outer whitespace', () => {
  expect(validateVolumeName('  project-data  ')).toBe('project-data');
  expect(validateVolumeName('モデル-📦')).toBe('モデル-📦');
});

test('volume names reject empty, oversized, malformed, non-normalized, and control input', () => {
  for (const value of [
    '   ',
    'a'.repeat(129),
    'cafe\u0301',
    'bad\u0000name',
    'bad\ud800name',
  ]) expect(() => validateVolumeName(value)).toThrow();
});

test('legacy Local create gets a deterministic name while Shared requires one', () => {
  expect(resolveVolumeCreateName('vol_01ABC', 'local')).toBe('local-vol_01ABC');
  expect(resolveVolumeCreateName('vol_01ABC', 'local', 'project-data')).toBe('project-data');
  expect(() => resolveVolumeCreateName('vol_01ABC', 'shared')).toThrow('name_required');
});

test('guest mount paths reject traversal, aliases, malformed Unicode and protected targets', () => {
  expect(() => validateGuestMountPath('/mnt/project')).not.toThrow();
  expect(() => validateGuestMountPath('/data/モデル')).not.toThrow();
  for (const value of [
    '/mnt/../etc',
    '/mnt/./project',
    '/mnt/project/',
    '/mnt//project',
    '/etc',
    '/usr/local/share',
    '/mnt/%2e%2e/etc',
    '/mnt\\project',
    '/mnt/line\nbreak',
    '/mnt/has space',
    '/mnt/has\uFFFDreplacement',
    `/${String.fromCharCode(0xd800)}`,
    'mnt/project',
    '/',
  ]) expect(() => validateGuestMountPath(value)).toThrow();
});
