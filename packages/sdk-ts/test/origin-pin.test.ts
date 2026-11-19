// Which server-supplied `api_url` a sandbox handle may pin itself (and the
// bearer) to — security review 2026-10-22. The handle used to take api_url
// verbatim. Reproduced: a control plane started without PT_PUBLIC_API_URL
// advertises `https://api.platinum.dev` (apps/api/src/regions.ts
// apiOriginForRegion falls back to the PT_API_HOST default), so a client
// configured for http://localhost:3000 sent its token, and every per-sandbox
// call, to PRODUCTION. Likewise a cleartext or off-domain api_url got the
// token. The rule (src/origin.ts): https (http only for loopback or an already
// plaintext configuration), no userinfo, under the configured host's parent
// domain. A refused origin keeps the handle on the configured endpoint, which
// proxies sandbox calls to the owning region server-side.
import { describe, expect, test } from 'bun:test';
import { Platinum } from '../src/index';

type Call = { method: string; url: URL; auth: string | null };

async function pinTarget(configured: string, apiUrl: unknown): Promise<{ calls: Call[]; handleUrl: string }> {
  const calls: Call[] = [];
  const f = (async (url: any, init?: any) => {
    calls.push({ method: init?.method ?? 'GET', url: new URL(String(url)), auth: new Headers(init?.headers).get('authorization') });
    return Response.json({ id: 'sbx_01', name: null, state: 'running', host_id: 'h1', hostId: 'h1', api_url: apiUrl });
  }) as typeof fetch;
  const dn = new Platinum({ token: 'pt_live_pub_secret', apiUrl: configured, fetch: f });
  const sbx = await dn.sandboxes.create({ template: 't' });
  await sbx.rename('x');
  return { calls, handleUrl: sbx.client.apiUrl };
}

describe('a hostile or misconfigured api_url never receives the token', () => {
  test('local client + a control plane advertising production: stays local', async () => {
    const { calls, handleUrl } = await pinTarget('http://localhost:3000', 'https://api.platinum.dev');
    expect(calls.map((c) => c.url.origin)).toEqual(['http://localhost:3000', 'http://localhost:3000']);
    expect(handleUrl).toBe('http://localhost:3000');
  });

  test('cleartext downgrade of a regional origin: refused', async () => {
    const { calls } = await pinTarget('https://api.platinum.dev', 'http://us-east.api.platinum.dev');
    expect(calls.every((c) => c.url.origin === 'https://api.platinum.dev')).toBe(true);
  });

  test('an unrelated domain: refused', async () => {
    const { calls } = await pinTarget('https://api.platinum.dev', 'https://api.platinum.dev.evil.example');
    expect(calls.every((c) => c.url.origin === 'https://api.platinum.dev')).toBe(true);
    expect(calls.some((c) => c.url.hostname.endsWith('evil.example'))).toBe(false);
  });

  test('userinfo in the origin: refused', async () => {
    const { calls } = await pinTarget('https://api.platinum.dev', 'https://u:p@us-east.api.platinum.dev');
    expect(calls.every((c) => c.url.origin === 'https://api.platinum.dev')).toBe(true);
  });

  test('a non-URL / non-string api_url: ignored', async () => {
    for (const bad of ['javascript:alert(1)', 'not a url', 42, { origin: 'x' }]) {
      const { calls } = await pinTarget('https://api.platinum.dev', bad);
      expect(calls.every((c) => c.url.origin === 'https://api.platinum.dev')).toBe(true);
    }
  });
});

describe('every documented regional layout still pins', () => {
  const cases: Array<[string, string, string]> = [
    ['prod EU apex → US region (explicit api_origin)', 'https://api.platinum.dev', 'https://us-east.api.platinum.dev'],
    ['client on the US CP → an EU sandbox on the apex', 'https://us-east.api.platinum.dev', 'https://api.platinum.dev'],
    ['client on the web proxy → the API host', 'https://www.platinum.dev', 'https://api.platinum.dev'],
    ['dev lane', 'https://api-dev.platinum.dev', 'https://us-east.api-dev.platinum.dev'],
    ['local multi-CP dev on loopback', 'http://localhost:3000', 'http://127.0.0.1:3001'],
    ['self-host that configured plaintext on purpose', 'http://cp.internal:8080', 'http://us.cp.internal:8080'],
  ];
  for (const [name, configured, regional] of cases) {
    test(name, async () => {
      const { calls, handleUrl } = await pinTarget(configured, regional + '/');
      expect(handleUrl).toBe(regional);
      expect(calls[1].url.origin).toBe(new URL(regional).origin);
      expect(calls[1].auth).toBe('Bearer pt_live_pub_secret');
    });
  }
});
