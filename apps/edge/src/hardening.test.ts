import { describe, expect, test } from 'bun:test';
import { decodeRouteHint, signRouteHint } from './routeHint';
import { MAX_SET_COOKIE_HEADERS } from './rawHttpForward';
import { ServerFrameReader } from './guestWebSocket';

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

  test('ServerFrameReader drops 0-byte fragments without memory growth and rejects >4096 non-empty fragments with 1009', () => {
    const events: any[] = [];
    let held = 0;
    const reader = new ServerFrameReader(16 * 1024 * 1024, (e) => { events.push(e); }, (d) => { held += d; return true; });
    // Start a fragmented binary message with 0-byte initial frame + 10,000 0-byte continuation frames + FIN=1 0-byte frame.
    const start = new Uint8Array([0x02, 0x00]);
    const cont0 = new Uint8Array([0x00, 0x00]);
    const end0 = new Uint8Array([0x80, 0x00]);
    reader.push(start);
    for (let i = 0; i < 10_000; i++) reader.push(cont0);
    reader.push(end0);
    expect(events.length).toBe(1);
    expect(events[0].kind).toBe('message');
    expect(events[0].data.byteLength).toBe(0);
    expect(held).toBe(0);

    // >4096 1-byte fragments must fail with 1009 and release all held bytes.
    const events2: any[] = [];
    let held2 = 0;
    const reader2 = new ServerFrameReader(16 * 1024 * 1024, (e) => { events2.push(e); }, (d) => { held2 += d; return true; });
    reader2.push(new Uint8Array([0x02, 0x01, 0x41]));
    for (let i = 0; i < 4096; i++) reader2.push(new Uint8Array([0x00, 0x01, 0x41]));
    expect(events2.some((e) => e.kind === 'error' && e.code === 1009)).toBe(true);
    expect(held2).toBe(0);
  });
});
