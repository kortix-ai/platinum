import { expect, test } from 'bun:test';
import { parseSystemdDurationSec } from './watchdog';

test('parses systemd watchdog durations without assuming raw microseconds', () => {
  expect(parseSystemdDurationSec('30s')).toBe(30);
  expect(parseSystemdDurationSec('1500ms')).toBe(1.5);
  expect(parseSystemdDurationSec('30000000')).toBe(30);
  expect(parseSystemdDurationSec('infinity')).toBe(0);
});
