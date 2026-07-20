// P0 unit tests — pure routing + credential-extraction logic. No DB, no network.
import { describe, it, expect } from 'bun:test';

// host.ts reads PT_E2B_DOMAIN at module load (mirrors sandboxProxy's SBX_DOMAIN),
// so it must be set before the dynamic import inside the describe block runs.
// Module top-level code executes before any describe() callback, so set it here.
process.env.PT_E2B_DOMAIN = 'e2b.example.dev';

describe('e2b host matchers', async () => {
  const { matchE2bApiHost, matchEnvdHost, matchE2bServiceHost, ENVD_PORT, e2bDomainConfigured } = await import('./e2b/host');

  it('configured domain is normalized', () => {
    expect(e2bDomainConfigured()).toBe('e2b.example.dev');
  });

  it('matches the control-plane host', () => {
    expect(matchE2bApiHost('api.e2b.example.dev')).toBe(true);
    expect(matchE2bApiHost('api.e2b.example.dev:443')).toBe(true);
    expect(matchE2bApiHost('API.E2B.EXAMPLE.DEV')).toBe(true);
  });

  it('rejects non-control hosts', () => {
    expect(matchE2bApiHost('e2b.example.dev')).toBe(false);
    expect(matchE2bApiHost('api.other.dev')).toBe(false);
    expect(matchE2bApiHost('49983-abc.e2b.example.dev')).toBe(false);
  });

  it('matches the envd control port only', () => {
    expect(matchEnvdHost(`${ENVD_PORT}-abc123.e2b.example.dev`)).toEqual({ shortId: 'abc123' });
    // a user's own service port is NOT envd → null (falls through to preview proxy)
    expect(matchEnvdHost('3000-abc123.e2b.example.dev')).toBeNull();
    expect(matchEnvdHost('api.e2b.example.dev')).toBeNull();
    expect(matchEnvdHost(`${ENVD_PORT}-abc.other.dev`)).toBeNull();
  });

  it('matches an e2b service (non-envd) port host', () => {
    // a user's own service port → { port, shortId } (re-hosted onto preview proxy)
    expect(matchE2bServiceHost('3000-abc123.e2b.example.dev')).toEqual({ port: 3000, shortId: 'abc123' });
    expect(matchE2bServiceHost('8080-abc123.e2b.example.dev:443')).toEqual({ port: 8080, shortId: 'abc123' });
    // the reserved envd control port is NOT a service host (routes to RPC handler)
    expect(matchE2bServiceHost(`${ENVD_PORT}-abc123.e2b.example.dev`)).toBeNull();
    // the api control-plane host is not a service host
    expect(matchE2bServiceHost('api.e2b.example.dev')).toBeNull();
    // a foreign domain
    expect(matchE2bServiceHost('3000-abc123.other.dev')).toBeNull();
    // out-of-range ports
    expect(matchE2bServiceHost('0-abc123.e2b.example.dev')).toBeNull();
    expect(matchE2bServiceHost('70000-abc123.e2b.example.dev')).toBeNull();
  });
});

describe('compat token extraction', async () => {
  const { extractCompatToken } = await import('./core/auth');
  const mk = (h: Record<string, string>) => new Request('https://x/', { headers: h });

  it('e2b reads X-API-KEY first, falls back to Bearer', () => {
    expect(extractCompatToken(mk({ 'x-api-key': 'pt_live_a_b_c' }), 'e2b')).toBe('pt_live_a_b_c');
    expect(extractCompatToken(mk({ authorization: 'Bearer pt_live_a_b_c' }), 'e2b')).toBe('pt_live_a_b_c');
  });

  it('daytona reads Bearer first, falls back to X-API-KEY', () => {
    expect(extractCompatToken(mk({ authorization: 'Bearer pt_live_x_y_z' }), 'daytona')).toBe('pt_live_x_y_z');
    expect(extractCompatToken(mk({ 'x-api-key': 'pt_live_x_y_z' }), 'daytona')).toBe('pt_live_x_y_z');
  });

  it('returns undefined when no credential is present', () => {
    expect(extractCompatToken(mk({}), 'e2b')).toBeUndefined();
    expect(extractCompatToken(mk({}), 'daytona')).toBeUndefined();
  });
});
