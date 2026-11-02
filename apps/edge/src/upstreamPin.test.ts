// The edge dials guests only (upstreamPin.ts). Every upstream it connects to is
// a route's internalIp, and a forged route — one leaked EDGE_HINT_SECRET, or a
// write with the DB credential every host holds — must not point it at the host
// itself: loopback, the 10.42.0.1 bridge gateway (agent RPC, node exporter), or
// the cloud metadata service.
import { test, expect } from 'bun:test';
import { isGuestUpstream } from './upstreamPin';

test('every address the host-agent allocator hands out is a guest', () => {
  // allocIP(): 10.42.<hi>.<lo>, from 10.42.1.1, skipping .0/.255 low octets.
  for (const ip of ['10.42.1.1', '10.42.181.94', '10.42.0.9', '10.42.255.254', '10.42.12.0'])
    expect(isGuestUpstream(ip)).toBe(true);
});

test('the host itself and everything outside the guest bridge is refused', () => {
  for (const ip of [
    '10.42.0.1',                       // the bridge gateway = this host
    '127.0.0.1', '127.1.2.3', 'localhost', '::1', '0.0.0.0',
    '169.254.169.254',                 // cloud metadata
    '10.43.0.5', '10.0.0.1', '172.16.0.1', '192.168.1.1', '51.158.248.121',
    '10.42.256.1', '10.42.1.256', '10.42.1', '10.42.1.1.1', ' 10.42.1.1', '10.42.1.1 ',
    '10.42.0.01', '10.42.00.1', '010.42.1.1', // leading zeros: inet_aton reads them as OCTAL
    'fd00::1', '', null, undefined,
  ]) expect(isGuestUpstream(ip as string | null | undefined)).toBe(false);
});
