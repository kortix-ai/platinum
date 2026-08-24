import { expect, test } from 'bun:test';
import { validateVolumeName } from './volumes';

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
