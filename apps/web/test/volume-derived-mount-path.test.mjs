import { describe, expect, test } from 'bun:test';
import { deriveVolumeMountPath, volumeMountPathsCollide } from '../lib/volume-mount-path';

describe('dashboard volume mount-path derivation', () => {
  test('uses a lowercase, separator-safe location beneath /mnt', () => {
    expect(deriveVolumeMountPath('project-data')).toBe('/mnt/project-data');
    expect(deriveVolumeMountPath('IPL 2026')).toBe('/mnt/ipl-2026');
    expect(deriveVolumeMountPath('  Client @ Files...2026  ')).toBe('/mnt/client-files-2026');
    expect(deriveVolumeMountPath('資料 共有')).toBe('/mnt/資料-共有');
    expect(deriveVolumeMountPath('हिंदी डेटा')).toBe('/mnt/हिंदी-डेटा');
    expect(deriveVolumeMountPath('Cafe\u0301')).toBe('/mnt/café');
  });

  test('handles empty, punctuation-only, malformed, and long input safely', () => {
    expect(deriveVolumeMountPath('')).toBe('/mnt/volume');
    expect(deriveVolumeMountPath('   ')).toBe('/mnt/volume');
    expect(deriveVolumeMountPath('!!!')).toMatch(/^\/mnt\/volume-[a-z0-9]{7}$/);
    expect(deriveVolumeMountPath('..//\\%%')).toMatch(/^\/mnt\/volume-[a-z0-9]{7}$/);
    const path = deriveVolumeMountPath('a'.repeat(500));
    expect(path.length).toBeLessThanOrEqual(255);
    expect(path).toMatch(/^\/mnt\/[\p{L}\p{N}-]+$/u);
  });

  test('is deterministic so create and later attach cannot disagree', () => {
    const name = 'Research & Development';
    expect(deriveVolumeMountPath(name)).toBe(deriveVolumeMountPath(name));
  });

  test('makes normalization collisions explicit for the sandbox collision guard', () => {
    const spaced = deriveVolumeMountPath('IPL 2026');
    const punctuated = deriveVolumeMountPath('IPL---2026');
    expect(spaced).toBe(punctuated);
    expect(volumeMountPathsCollide(spaced, punctuated)).toBeTrue();
  });

  test('detects exact and nested collisions but allows the same path in another sandbox', () => {
    expect(volumeMountPathsCollide('/mnt/project', '/mnt/project')).toBeTrue();
    expect(volumeMountPathsCollide('/mnt/project', '/mnt/project/cache')).toBeTrue();
    expect(volumeMountPathsCollide('/mnt/project/cache', '/mnt/project')).toBeTrue();
    expect(volumeMountPathsCollide('/mnt/project', '/mnt/project-two')).toBeFalse();

    const reservations = new Map([['sbx_a', ['/mnt/project']]]);
    expect(reservations.get('sbx_a')?.some(path => volumeMountPathsCollide(path, '/mnt/project'))).toBeTrue();
    expect(reservations.get('sbx_b')?.some(path => volumeMountPathsCollide(path, '/mnt/project')) ?? false).toBeFalse();
  });
});
