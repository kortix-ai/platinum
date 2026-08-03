// Every sandbox reports the API origin its owning control plane serves.
//
// WHY THE SERVER TELLS THE CLIENT, instead of redirecting it
// api.platinum.dev is one anycast endpoint and ~18 sandbox routes are pure DB,
// correct from any CP. But 14 routes plus the terminal WebSocket, the preview
// gateway and the envd compat path DIAL THE HOST, and a host may only be
// dialled by its own region's CP. So the client has to know who owns its
// sandbox.
//
// The two obvious alternatives were killed by measurement:
//   - a cross-origin 307/308 STRIPS the Authorization header — every SDK and
//     the CLI would silently lose its bearer token
//   - WebSocket clients refuse redirects entirely (close 1002) — /terminal, the
//     preview tunnel and Tabs would all break
//
// So: the server publishes `api_url`, and clients pin their sandbox handle to
// it. Shipping the FIELD before the second region exists is the whole point —
// deployed SDKs already route correctly on the day it appears, rather than
// needing a coordinated upgrade at the worst possible moment.

import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import { apiOriginForRegion } from './regions';

const saved = { ...process.env };
beforeEach(() => {
  delete process.env.PT_REGIONAL_API;
  delete process.env.PT_API_HOST;
  delete process.env.PT_API_SCHEME;
});
afterEach(() => { process.env = { ...saved }; });

describe('inert until the regional DNS exists', () => {
  test('without PT_REGIONAL_API every region reports the apex', () => {
    // The safety property. Emitting eu-west.api.platinum.dev before that name
    // resolves would hand clients an origin that fails to connect — worse than
    // the hop it avoids.
    expect(apiOriginForRegion('eu-west')).toBe('https://api.platinum.dev');
    expect(apiOriginForRegion('us-east')).toBe('https://api.platinum.dev');
    expect(apiOriginForRegion(null)).toBe('https://api.platinum.dev');
  });

  test('today every sandbox reports the SAME origin — no client behaviour changes', () => {
    const a = apiOriginForRegion('eu-west');
    const b = apiOriginForRegion(null);
    expect(a).toBe(b);
  });
});

describe('once enabled', () => {
  beforeEach(() => { process.env.PT_REGIONAL_API = '1'; });

  test('a known region gets its own hostname', () => {
    expect(apiOriginForRegion('eu-west')).toBe('https://eu-west.api.platinum.dev');
  });

  test('an UNKNOWN region falls back to the apex rather than inventing a hostname', () => {
    // Same discipline as the preview URL label: a name with no DNS record and
    // no certificate is worse than the apex, which always resolves.
    expect(apiOriginForRegion('atlantis')).toBe('https://api.platinum.dev');
  });

  test('a null region falls back to the apex', () => {
    // An unplaced sandbox has no owning CP yet; the apex can serve every
    // pure-DB route, which is all such a sandbox has.
    expect(apiOriginForRegion(null)).toBe('https://api.platinum.dev');
    expect(apiOriginForRegion(undefined)).toBe('https://api.platinum.dev');
  });

  test('a DATACENTER is not a region and must not become a hostname', () => {
    // nl-ams is a DC inside eu-west. Labelling with it would pin a client to a
    // datacenter, so a sandbox moving between DCs inside one region would
    // change the origin its handle is pinned to.
    expect(apiOriginForRegion('nl-ams')).toBe('https://api.platinum.dev');
  });
});

describe('host configuration', () => {
  beforeEach(() => { process.env.PT_REGIONAL_API = '1'; });

  test('respects PT_API_HOST', () => {
    process.env.PT_API_HOST = 'api.example.test';
    expect(apiOriginForRegion('eu-west')).toBe('https://eu-west.api.example.test');
  });

  test('strips a scheme and trailing slashes from PT_API_HOST', () => {
    process.env.PT_API_HOST = 'https://api.example.test/';
    expect(apiOriginForRegion('eu-west')).toBe('https://eu-west.api.example.test');
  });

  test('respects PT_API_SCHEME for local development', () => {
    process.env.PT_API_SCHEME = 'http';
    process.env.PT_API_HOST = 'localhost:3000';
    expect(apiOriginForRegion('eu-west')).toBe('http://eu-west.localhost:3000');
  });
});
