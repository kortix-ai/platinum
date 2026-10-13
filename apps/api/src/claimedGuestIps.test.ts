import { describe, expect, test } from 'bun:test';
import { encodeClaimedIps, guestIpIndex } from './claimedGuestIps';

// The host-agent decodes this bitmap in network.go (decodeClaimedIPs); the two
// sides share one layout: bit (i & 7) of byte (i >> 3), i = (third octet << 8) | fourth.
function bit(b64: string, i: number): boolean {
  return (Buffer.from(b64, 'base64')[i >> 3] & (1 << (i & 7))) !== 0;
}

describe('claimed guest IPs', () => {
  test('index matches the host pool encoding', () => {
    expect(guestIpIndex('10.42.2.1')).toBe((2 << 8) | 1);
    expect(guestIpIndex('10.42.218.254')).toBe((218 << 8) | 254);
    expect(guestIpIndex('10.43.2.1')).toBeNull();
    expect(guestIpIndex('10.42.256.1')).toBeNull();
    expect(guestIpIndex(null)).toBeNull();
  });

  test('the bitmap sets exactly the claimed addresses, once each', () => {
    const r = encodeClaimedIps(['10.42.2.1', '10.42.2.1', '10.42.9.9', null, '192.0.2.1']);
    expect(r.count).toBe(2);
    expect(bit(r.bitmap, (2 << 8) | 1)).toBe(true);
    expect(bit(r.bitmap, (9 << 8) | 9)).toBe(true);
    expect(bit(r.bitmap, (2 << 8) | 2)).toBe(false);
    expect(Buffer.from(r.bitmap, 'base64').length).toBe(8192);
  });

  test('the hash changes with the set and not with the order', () => {
    const a = encodeClaimedIps(['10.42.2.1', '10.42.3.1']);
    expect(encodeClaimedIps(['10.42.3.1', '10.42.2.1']).hash).toBe(a.hash);
    expect(encodeClaimedIps(['10.42.2.1']).hash).not.toBe(a.hash);
  });

  test('15k boxes on 5.7k distinct addresses stay at the fixed payload size', () => {
    const ips = Array.from({ length: 15000 }, (_, i) => `10.42.${1 + ((i % 5700) >> 8)}.${1 + ((i % 5700) & 0x7f)}`);
    expect(encodeClaimedIps(ips).bitmap.length).toBe(10924);
  });
});
