import { describe, expect, test } from 'bun:test';
import { decodeRouteHint, signRouteHint } from './routeHint';
import { MAX_SET_COOKIE_HEADERS } from './rawHttpForward';

describe('edge hardening', () => {
  test('signed route hint preserves optional hostId for host-binding enforcement', async () => {
    const key = 'x'.repeat(32);
    const signed = await signRouteHint({
      id: 'sbx_01arz3ndektsv4rrffq69g5fav',
      internalIp: '10.42.0.15',
      hostId: 'host_eu_1',
      ports: [8080],
      iat: Math.floor(Date.now() / 1000),
    }, key);
    const decoded = await decodeRouteHint(signed.payload, signed.sig, '01arz3ndektsv4rrffq69g5fav', { secret: key });
    expect(decoded).not.toBeNull();
    expect(decoded?.hostId).toBe('host_eu_1');
  });

  test('MAX_SET_COOKIE_HEADERS bounds Set-Cookie lines above the 1500+ legitimate ceiling', () => {
    expect(MAX_SET_COOKIE_HEADERS).toBeGreaterThanOrEqual(1500);
    expect(MAX_SET_COOKIE_HEADERS).toBeLessThanOrEqual(4096);
  });
});
