// hostBinding.ts: a database route must name a sandbox on this host. The
// end-to-end proof through the real server.ts and its Postgres client is in
// server.direct.test.ts.
import { test, expect } from 'bun:test';
import { hostBindingOf, parseHostCheckMode, resolveEdgeHostId } from './hostBinding';

const A = 'host_64C819JXWMPWYE3FKG4AESPMMQ', B = 'host_12592VNS37J85Q1PYZ4SWQCDK1';

test('the edge knows its host from EDGE_HOST_ID, else the legacy HOST_ID', () => {
  expect(resolveEdgeHostId({ EDGE_HOST_ID: A, HOST_ID: B })).toBe(A);
  expect(resolveEdgeHostId({ HOST_ID: ` ${B}\n` })).toBe(B);
  expect(resolveEdgeHostId({})).toBeNull();
  // `self` is the directTcp alias for "the host my key names", not an id.
  expect(resolveEdgeHostId({ HOST_ID: 'self' })).toBeNull();
  expect(resolveEdgeHostId({ EDGE_HOST_ID: 'host x; rm' , HOST_ID: '' })).toBeNull();
  expect(resolveEdgeHostId({ EDGE_HOST_ID: '', HOST_ID: A })).toBe(A);
});

test('a route is here only when its host is this host', () => {
  expect(hostBindingOf(A, A)).toBe('here');
  expect(hostBindingOf(A.toLowerCase(), A)).toBe('here');
  expect(hostBindingOf(B, A)).toBe('elsewhere');
  // Not placed anywhere (archived without a host): not ours to dial either.
  expect(hostBindingOf(null, A)).toBe('elsewhere');
  expect(hostBindingOf(undefined, A)).toBe('elsewhere');
  // An edge that does not know its own id cannot judge.
  expect(hostBindingOf(B, null)).toBe('unknown');
});

test('EDGE_HOST_CHECK: unset is enforce, off/audit are the break-glass, a typo enforces (flagged)', () => {
  expect(parseHostCheckMode(undefined)).toEqual({ mode: 'enforce', ok: true });
  expect(parseHostCheckMode('Audit')).toEqual({ mode: 'audit', ok: true });
  expect(parseHostCheckMode('off')).toEqual({ mode: 'off', ok: true });
  expect(parseHostCheckMode('of')).toEqual({ mode: 'enforce', ok: false });
});
