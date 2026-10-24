import { test, expect } from 'bun:test';
import { buildLineage, hostsToAvoid } from './buildScheduler';

test('a lineage is the name without its content hash', () => {
  expect(buildLineage('kortix-default-4031cc6b0af3')).toBe('kortix-default');
  expect(buildLineage('kortix-meta-dev-3d34b0c171620c3c')).toBe('kortix-meta-dev');
  expect(buildLineage('my-app')).toBe('my-app');
  expect(buildLineage('my-app-v2')).toBe('my-app-v2'); // not a hash
});

test('PROD 2026-10-24: a host that fails a lineage that builds elsewhere is avoided', () => {
  const outcomes = [
    ...Array.from({ length: 8 }, () => ({ hostId: 'bad', ok: false })),
    ...Array.from({ length: 6 }, () => ({ hostId: 'good', ok: true })),
  ];
  expect(hostsToAvoid(outcomes)).toEqual(['bad']);
});

test('failures with no success anywhere point at the build, not a host', () => {
  expect(hostsToAvoid([{ hostId: 'a', ok: false }, { hostId: 'b', ok: false }])).toEqual([]);
});

test('a host that also built the lineage successfully is not avoided', () => {
  expect(hostsToAvoid([
    { hostId: 'a', ok: false }, { hostId: 'a', ok: true }, { hostId: 'b', ok: true },
  ])).toEqual([]);
});
