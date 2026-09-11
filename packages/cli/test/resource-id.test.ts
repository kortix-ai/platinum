import { describe, expect, test } from 'bun:test';
import { portSegment, resourceIdSegment, validatePorcelainResourceArgs } from '../src/util';

describe('porcelain resource ids', () => {
  const invalid = ['.', '..', '../volumes/vol_victim', '%2e%2e', '%252e%252e', 'a/b', 'a\\b', 'a?b', 'a#b', 'a\n', 'a\0', '', 'a'.repeat(129)];

  for (const id of invalid) {
    test(`rejects ${JSON.stringify(id)}`, () => {
      expect(() => resourceIdSegment(id)).toThrow();
    });
  }

  test('returns valid ids byte-for-byte', () => {
    for (const id of ['sbx_1', 'vol_valid-2', 'proj_3', 'jfgw_4', 'jfgcp_5']) {
      expect(resourceIdSegment(id)).toBe(id);
    }
  });

  test('validates ordinary id arguments without mistaking --volume descriptors for ids', () => {
    expect(() => validatePorcelainResourceArgs({ id: '..' })).toThrow();
    expect(() => validatePorcelainResourceArgs({ volume: 'vol_1:/mnt/data' })).not.toThrow();
  });

  test('accepts only numeric TCP ports as route segments', () => {
    expect(portSegment('8080')).toBe('8080');
    for (const port of ['..', '1/stop', '0', '65536', '1.5']) {
      expect(() => portSegment(port)).toThrow();
    }
  });
});
