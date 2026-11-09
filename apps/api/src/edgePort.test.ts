import { test, expect } from 'bun:test';
import { edgeListenPort, edgeAuthority } from './edgePort';

test('PT_EDGE_PORT reads as a port, else 80', () => {
  // Explicit values only: other suites in the same process set PT_EDGE_PORT.
  expect(edgeListenPort('')).toBe(80);
  expect(edgeListenPort('80')).toBe(80);
  expect(edgeListenPort('8080')).toBe(8080);
  expect(edgeListenPort(' 8080 ')).toBe(8080);
  for (const bad of ['eighty', '0', '70000', '80x', '-1', '8.5']) expect(edgeListenPort(bad)).toBe(80);
});

// :80 renders the bare host, so the fleet dials and probes exactly the URL it did.
test('the edge authority is the bare host on :80 and host:port otherwise', () => {
  expect(edgeAuthority('203.0.113.5', 80)).toBe('203.0.113.5');
  expect(edgeAuthority('203.0.113.5', 8080)).toBe('203.0.113.5:8080');
});
