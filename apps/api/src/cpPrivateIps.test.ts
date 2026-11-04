import { test, expect } from 'bun:test';
import type { NetworkInterfaceInfo } from 'node:os';
import { cpPrivateIpv4s } from './cpPrivateIps';

const nic = (address: string, family: 'IPv4' | 'IPv6' = 'IPv4', internal = false) =>
  ({ address, family, internal, netmask: '', mac: '', cidr: null }) as unknown as NetworkInterfaceInfo;

test('lists the private IPv4s of the host, not public, loopback or IPv6', () => {
  const ifaces = {
    lo: [nic('127.0.0.1', 'IPv4', true)],
    ens2: [nic('51.158.243.127'), nic('2001:db8::1', 'IPv6')],
    ens5: [nic('172.16.4.2')],
    tailscale0: [nic('100.64.0.7')],
  };
  expect(cpPrivateIpv4s('', ifaces)).toEqual(['172.16.4.2', '100.64.0.7']);
});

test('PT_CP_PRIVATE_IPS overrides detection and drops anything not a private IPv4', () => {
  expect(cpPrivateIpv4s('172.16.4.2, 10.0.0.5 8.8.8.8 not-an-ip;rm', { ens5: [nic('192.168.1.2')] }))
    .toEqual(['172.16.4.2', '10.0.0.5']);
});
