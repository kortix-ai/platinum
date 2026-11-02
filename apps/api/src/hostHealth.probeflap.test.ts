// One failed :18048 probe sample must not exclude a host that was reachable:
// a loaded host can miss one dial while it still polls and acks commands.
// The second consecutive failure excludes it; any success restores it.
import { test, expect } from 'bun:test';
import { proxyReachableWrite } from './hostHealth';

test('a single failed sample leaves a reachable host alone', () => {
  expect(proxyReachableWrite(false, true, false)).toBeNull();
});

test('the second consecutive failure excludes it', () => {
  expect(proxyReachableWrite(false, true, true)).toBe(false);
});

test('a host already excluded stays excluded, and a success restores any host', () => {
  expect(proxyReachableWrite(false, false, false)).toBe(false);
  expect(proxyReachableWrite(true, false, true)).toBe(true);
  expect(proxyReachableWrite(true, true, false)).toBe(true);
});
