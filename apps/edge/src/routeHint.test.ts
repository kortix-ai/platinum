// The CP → host-edge route hint is a signed credential that names an internal
// IP. A valid signature alone is not enough: these pin the two extra checks the
// edge makes so a captured hint cannot be aimed at another Host or replayed
// indefinitely. Measured live on dev 2026-10-20: before the Host-binding check,
// a hint signed for sandbox A was accepted on a request for sandbox B's Host.

import { test, expect, describe } from 'bun:test';
import { decodeRouteHint, verifyHintSig, type HintPayload } from './routeHint';

const SECRET = 'route-hint-test-secret';
const SHORT = '01m5cj7thefw06b513q5sejpgq';
const toB64u = (u: Uint8Array) => {
  let s = ''; for (const b of u) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/** Sign a payload exactly as the CP's buildRouteHint does. */
async function sign(payload: Partial<HintPayload>, secret = SECRET): Promise<[string, string]> {
  const b64 = btoa(JSON.stringify(payload));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(b64)));
  return [b64, toB64u(sig)];
}

const base = (over: Partial<HintPayload> = {}): Partial<HintPayload> => ({
  id: `sbx_${SHORT.toUpperCase()}`, internalIp: '10.42.181.94', ports: [8080],
  orgId: 'org_x', state: 'running', deleted: false, exposures: {}, autoResume: true,
  iat: Math.floor(Date.now() / 1000), ...over,
});

const decode = (b64: string | null, sig: string | null, shortId: string, over: { nowMs?: number; maxAgeMs?: number; requireIat?: boolean } = {}) =>
  decodeRouteHint(b64, sig, shortId, { secret: SECRET, maxAgeMs: 5 * 60 * 1000, ...over });

describe('a well-formed, current hint for the right Host', () => {
  test('decodes', async () => {
    const [b, s] = await sign(base());
    const j = await decode(b, s, SHORT);
    expect(j?.internalIp).toBe('10.42.181.94');
  });
});

describe('the signature is required', () => {
  test('a wrong secret is rejected', async () => {
    const [b, s] = await sign(base(), 'not-the-secret');
    expect(await decode(b, s, SHORT)).toBeNull();
  });
  test('a tampered payload no longer matches its signature', async () => {
    const [b, s] = await sign(base());
    const forged = btoa(JSON.stringify(base({ internalIp: '10.42.0.1' })));
    expect(await decode(forged, s, SHORT)).toBeNull();
  });
  test('an empty secret never verifies', async () => {
    expect(await verifyHintSig('x', 'y', '')).toBe(false);
  });
  test('missing header or signature is null, not a throw', async () => {
    expect(await decode(null, 'x', SHORT)).toBeNull();
    expect(await decode('x', null, SHORT)).toBeNull();
  });
});

describe('the hint is bound to its Host', () => {
  test('a valid hint for sandbox A is refused on a request for sandbox B', async () => {
    const [b, s] = await sign(base()); // signed for A (SHORT)
    expect(await decode(b, s, 'bbbbbbbbbbbbbbbbbbbbbbbbbb')).toBeNull();
  });
  test('the id tail match is case-insensitive', async () => {
    const [b, s] = await sign(base({ id: `sbx_${SHORT.toUpperCase()}` }));
    expect((await decode(b, s, SHORT))?.id).toBeDefined();
  });
});

describe('the hint expires', () => {
  test('a hint older than maxAge is refused', async () => {
    const [b, s] = await sign(base({ iat: Math.floor(Date.now() / 1000) - 3600 }));
    expect(await decode(b, s, SHORT)).toBeNull();
  });
  test('a fresh hint is accepted', async () => {
    const [b, s] = await sign(base());
    expect(await decode(b, s, SHORT)).not.toBeNull();
  });
  test('ROLLOUT: a hint with no iat (older CP) is still accepted — only the signature and Host bind it', async () => {
    const p = base(); delete p.iat;
    const [b, s] = await sign(p);
    expect(await decode(b, s, SHORT)).not.toBeNull();
  });
});

describe('strict mode (EDGE_HINT_REQUIRE_IAT=1)', () => {
  // A hint issued before the CP stamped iat never expires, and host binding
  // does not stop a replay against its OWN Host once that sandbox's internal IP
  // is recycled. Strict mode is the switch that retires those hints without
  // rotating EDGE_HINT_SECRET.
  test('an unstamped hint is refused', async () => {
    const p = base(); delete p.iat;
    const [b, s] = await sign(p);
    expect(await decode(b, s, SHORT, { requireIat: true })).toBeNull();
  });
  test('a stamped, current hint is still accepted', async () => {
    const [b, s] = await sign(base());
    expect(await decode(b, s, SHORT, { requireIat: true })).not.toBeNull();
  });
  test('it is off by default, so an edge ahead of its CP keeps serving', async () => {
    const p = base(); delete p.iat;
    const [b, s] = await sign(p);
    expect(await decode(b, s, SHORT)).not.toBeNull();
  });
});

describe('garbage never throws', () => {
  test('a non-JSON payload that happens to be validly signed is null', async () => {
    const b64 = btoa('not json{');
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = toB64u(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(b64))));
    expect(await decode(b64, sig, SHORT)).toBeNull();
  });
  test('a payload missing internalIp is null', async () => {
    const p = base(); delete (p as any).internalIp;
    const [b, s] = await sign(p);
    expect(await decode(b, s, SHORT)).toBeNull();
  });
});
