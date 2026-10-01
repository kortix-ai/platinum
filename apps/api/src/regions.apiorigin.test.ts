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

// Restore ONLY the keys this suite touches.
//
// `process.env = { ...saved }` looks equivalent and is not: it REPLACES the
// whole environment with a snapshot taken when this file was imported. Every
// suite sharing the process then loses anything it set after that moment — and
// module-level setup in another test file runs at import time while its tests
// run later, so the wipe lands in between. That is how this suite silently broke
// four assertions in preview-url-region.test.ts, which sets PT_SBX_DOMAIN at
// module scope: matchSandboxHost saw an empty domain and returned null for
// everything. Touch only what we own.
const OWNED = ['PT_REGIONAL_API', 'PT_API_HOST', 'PT_API_SCHEME', 'PT_PUBLIC_API_URL'] as const;
const saved: Record<string, string | undefined> = {};
for (const k of OWNED) saved[k] = process.env[k];

beforeEach(() => { for (const k of OWNED) delete process.env[k]; });
afterEach(() => {
  for (const k of OWNED) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('inert until the regional DNS exists', () => {
  test.each(['https://api-dev.platinum.dev', 'https://api-staging.platinum.dev', 'http://localhost:3000'])('pins single-region handles to their serving lane: %s', (origin) => {
    process.env.PT_PUBLIC_API_URL = origin + '/';
    for (const region of ['eu-west', 'us-east', 'unknown', null, undefined]) {
      expect(apiOriginForRegion(region)).toBe(origin);
    }
  });

  test('the published single-region URL wins over a legacy API host', () => {
    process.env.PT_PUBLIC_API_URL = 'https://api-dev.platinum.dev';
    process.env.PT_API_HOST = 'api.platinum.dev';
    expect(apiOriginForRegion('eu-west')).toBe('https://api-dev.platinum.dev');
  });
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

  test('a regional node URL does not become the apex for peer derivation', () => {
    process.env.PT_PUBLIC_API_URL = 'https://us-east.api.platinum.dev';
    expect(apiOriginForRegion('eu-west')).toBe('https://eu-west.api.platinum.dev');
    expect(apiOriginForRegion(null)).toBe('https://api.platinum.dev');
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
