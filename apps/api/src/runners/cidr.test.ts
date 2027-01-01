import { expect, test } from 'bun:test';
import { cidrCoversIpv4 } from './cidr';

test('cidrCoversIpv4: containment of an address or range in an allow entry', () => {
  expect(cidrCoversIpv4('0.0.0.0/0', '192.0.2.10/32')).toBe(true);
  expect(cidrCoversIpv4('192.0.2.0/24', '192.0.2.10/32')).toBe(true);
  expect(cidrCoversIpv4('192.0.2.10', '192.0.2.10/32')).toBe(true);
  expect(cidrCoversIpv4('192.0.2.10/32', '192.0.2.10')).toBe(true);
  expect(cidrCoversIpv4('128.0.0.0/1', '200.1.2.3/32')).toBe(true);
  expect(cidrCoversIpv4('192.0.3.0/24', '192.0.2.10/32')).toBe(false);
  expect(cidrCoversIpv4('192.0.2.11', '192.0.2.10/32')).toBe(false);
  // A narrower entry does not cover a wider one.
  expect(cidrCoversIpv4('192.0.2.10/32', '192.0.2.0/24')).toBe(false);
  // Not IPv4 CIDRs: never a match.
  for (const bad of ['pool.example', '192.0.2.10/33', '300.0.0.1', '192.0.2.10/24/1', '', '::/0']) {
    expect([bad, cidrCoversIpv4(bad, '192.0.2.10/32')]).toEqual([bad, false]);
  }
});
