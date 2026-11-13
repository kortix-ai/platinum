// Pins the public-URL helpers: unset, every reader produces the exact hosted
// strings it produced before; set, every reader uses the configured URL.
// (regions.ts and email/client.ts are mocked process-wide by other suites, so
// apiOriginForRegion is pinned in regions.apiorigin*.test.ts instead.)
import { test, expect, describe, afterEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  baseTrustedOrigins, configuredTrustedOrigins, discoveryApiUrl, publicApiUrl, publicApiUrlForHost, publicAppOrigin,
} from './publicUrl';
import { oauthIssuer, oauthResource } from './oauth';

const KEYS = ['PT_PUBLIC_API_URL', 'PT_PUBLIC_APP_ORIGIN', 'PT_AUTH_BASE_URL', 'PT_PRODUCTION', 'PT_REGIONAL_API', 'APP_BASE_URL'] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
function env(vals: Partial<Record<(typeof KEYS)[number], string>>) {
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, vals);
}
afterEach(() => { for (const k of KEYS) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]); });

describe('env unset: today\'s exact strings', () => {
  test('helpers fall back to the hosted literals', () => {
    env({});
    expect(publicApiUrl()).toBe('https://api.platinum.dev');
    expect(publicApiUrlForHost(undefined)).toBe('https://api.platinum.dev');
    expect(publicApiUrlForHost('cp.local:3002')).toBe('https://cp.local:3002');
    expect(publicAppOrigin()).toBe('https://platinum.dev');
    expect(publicAppOrigin('http://localhost:3011')).toBe('http://localhost:3011');
    expect(discoveryApiUrl()).toBe('https://api.platinum.dev');
    expect(configuredTrustedOrigins([])).toEqual([]);
  });

  test('readers produce the hosted URLs', () => {
    env({ PT_PRODUCTION: '1' });
    expect(oauthIssuer()).toBe('https://api.platinum.dev');
    expect(oauthResource()).toBe('https://api.platinum.dev');
  });
});

describe('baseTrustedOrigins', () => {
  test('no deployment\'s domain is built in', () => {
    expect(baseTrustedOrigins({})).toEqual(['http://localhost:3000', 'http://localhost:5173']);
  });

  test('PT_AUTH_TRUSTED_ORIGINS is split and trimmed, wildcards kept', () => {
    expect(baseTrustedOrigins({ PT_AUTH_TRUSTED_ORIGINS: 'https://a.example, https://*.b.example,' }))
      .toEqual(['http://localhost:3000', 'http://localhost:5173', 'https://a.example', 'https://*.b.example']);
  });
});

describe('hosted platinum.dev envs keep the canonical discovery apex', () => {
  for (const url of ['https://api.platinum.dev', 'https://api-dev.platinum.dev', 'https://api-staging.platinum.dev', 'https://us-east.api.platinum.dev']) {
    test(url, () => {
      env({ PT_PUBLIC_API_URL: url });
      expect(discoveryApiUrl()).toBe('https://api.platinum.dev');
      expect(oauthIssuer()).toBe('http://localhost:3000');
      env({ PT_PUBLIC_API_URL: url, PT_PRODUCTION: '1' });
      expect(oauthIssuer()).toBe('https://api.platinum.dev');
    });
  }

  test('origins already trusted are not added again', () => {
    env({ PT_PUBLIC_API_URL: 'https://api-dev.platinum.dev', PT_PUBLIC_APP_ORIGIN: 'https://dev.platinum.dev' });
    expect(configuredTrustedOrigins(['https://api-dev.platinum.dev', 'https://dev.platinum.dev'])).toEqual([]);
  });
});

describe('env set: the custom URL everywhere', () => {
  test('every reader uses it', () => {
    env({ PT_PRODUCTION: '1', PT_PUBLIC_API_URL: 'https://sbx-api.example.com', PT_PUBLIC_APP_ORIGIN: 'https://sbx.example.com' });
    expect(publicApiUrl()).toBe('https://sbx-api.example.com');
    expect(publicApiUrlForHost('other.host')).toBe('https://sbx-api.example.com');
    expect(discoveryApiUrl()).toBe('https://sbx-api.example.com');
    expect(oauthIssuer()).toBe('https://sbx-api.example.com');
    expect(oauthResource()).toBe('https://sbx-api.example.com');
    expect(publicAppOrigin()).toBe('https://sbx.example.com');
    expect(configuredTrustedOrigins(['https://platinum.dev', 'https://api.platinum.dev']))
      .toEqual(['https://sbx.example.com', 'https://sbx-api.example.com']);
  });

  test('PT_AUTH_BASE_URL still overrides the issuer', () => {
    env({ PT_PUBLIC_API_URL: 'https://sbx-api.example.com', PT_AUTH_BASE_URL: 'https://auth.example.com/' });
    expect(oauthIssuer()).toBe('https://auth.example.com');
  });
});

test('no API-server source names the hosted API URL outside publicUrl.ts', () => {
  // The places that used to hard-code it now call the helpers.
  const files = ['server.ts', 'mcpHttp.ts', 'oauth.ts', 'api/cluster.ts', 'api/providers.ts', 'api/cacheNodes.ts', 'api/workers.ts'];
  for (const f of files) {
    const code = readFileSync(join(import.meta.dir, f), 'utf8')
      .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
    expect({ f, hits: code.match(/['"`]https:\/\/api\.platinum\.dev[^'"`]*['"`]/g) ?? [] }).toEqual({ f, hits: [] });
  }
});
