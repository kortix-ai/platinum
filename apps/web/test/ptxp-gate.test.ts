// PTXP is private (lib/ptxp-access.ts, lib/ptxp-gate.ts, proxy.ts): every
// /ptxp page and route is an unknown path (404) unless the caller's org has
// PTXP, by its session cookie or its API key. And nothing public links to it.
// node:test like the other web tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { NextRequest } from 'next/server';
import { credentials, ptxpAccess, PTXP_PATHS } from '../lib/ptxp-access';
import { MISSING_PATH, ptxpGate } from '../lib/ptxp-gate';
import { config } from '../proxy';

const here = import.meta.dirname;
const read = (p: string) => readFileSync(resolve(here, p), 'utf8');

type Call = { url: string; headers: Record<string, string> };
/** A control plane whose /v1/auth/me says `enabled` (or answers `status`). */
function api(enabled: boolean | undefined, status = 200) {
  const calls: Call[] = [];
  const f = async (url: string, init?: RequestInit) => {
    calls.push({ url, headers: { ...(init?.headers as Record<string, string>) } });
    return new Response(JSON.stringify({ orgId: 'org_x', features: enabled === undefined ? {} : { ptxpEnabled: enabled } }), { status });
  };
  return { f, calls };
}
const req = (path: string, headers: Record<string, string> = {}) => new NextRequest(new URL(path, 'https://platinum.dev'), { headers });
const SESSION = { cookie: 'theme=dark; __Secure-pt.session_token=abc.def' };
const KEY = { authorization: 'Bearer pt_live_test' };
const rewrittenTo = (r: Response) => r.headers.get('x-middleware-rewrite');

test('every PTXP path, and only those, is gated by the proxy', () => {
  for (const p of ['/ptxp', '/ptxp/', '/ptxp/app', '/ptxp/install.sh', '/ptxp/migrate.md', '/ptxp/releases/latest',
    '/ptxp/docs', '/ptxp/docs/daily', '/ptxp/docs/move.md',
    '/ptxp/releases/ptxp-v0.3.0/SHA256SUMS', '/ptxp/opengraph-image', '/experience', '/experience/boxes']) {
    assert.ok(PTXP_PATHS.test(p), p);
  }
  for (const p of ['/', '/ptxpx', '/docs', '/dashboard', '/docs/ptxp-like', '/pricing']) assert.ok(!PTXP_PATHS.test(p), p);
  const m = config.matcher as string[];
  for (const p of ['/ptxp', '/ptxp/:path*', '/experience', '/experience/:path*']) assert.ok(m.includes(p), p);
});

test('anonymous: 404 as an unknown path, and the control plane is never asked', async () => {
  const { f, calls } = api(true);
  for (const p of ['/ptxp', '/ptxp/app', '/ptxp/install.sh', '/ptxp/releases/latest', '/experience', '/ptxp/docs', '/ptxp/docs/moving-work', '/ptxp/docs/move.md']) {
    const r = await ptxpGate(req(p), f);
    assert.equal(new URL(rewrittenTo(r)!).pathname, MISSING_PATH, p);
    assert.equal(r.headers.get('location'), null, p);
  }
  // A cookie that is not a session, or a non-Bearer header, is still anonymous.
  await ptxpGate(req('/ptxp', { cookie: 'theme=dark', authorization: 'Basic eDp5' }), f);
  assert.equal(calls.length, 0);
});

test('an org without PTXP: 404, whether by session or by key', async () => {
  for (const enabled of [false, undefined]) {
    const { f, calls } = api(enabled);
    for (const h of [SESSION, KEY]) {
      const r = await ptxpGate(req('/ptxp/install.sh', h), f);
      assert.equal(new URL(rewrittenTo(r)!).pathname, MISSING_PATH);
    }
    assert.equal(calls.length, 2);
  }
});

test('the docs, for an org without PTXP: the same 404 as an unknown path, by session or key, page or Markdown', async () => {
  for (const enabled of [false, undefined]) {
    const { f } = api(enabled);
    for (const p of ['/ptxp/docs', '/ptxp/docs/daily', '/ptxp/docs/move', '/ptxp/docs/move.md', '/ptxp/docs/start.md', '/ptxp/docs/nope']) {
      for (const h of [SESSION, KEY]) {
        const r = await ptxpGate(req(p, h), f);
        // Rewritten to the path no page has: Next renders the site's own not-found, as for /anything-unknown.
        assert.equal(new URL(rewrittenTo(r)!).pathname, MISSING_PATH, `${p} ${enabled}`);
        assert.equal(r.headers.get('location'), null);
        assert.equal(r.headers.get('x-robots-tag'), null, 'a 404 says nothing about PTXP');
      }
    }
  }
  // For an org with PTXP the same paths render, private and unindexed.
  const r = await ptxpGate(req('/ptxp/docs/move.md', KEY), api(true).f);
  assert.equal(r.headers.get('x-middleware-next'), '1');
  assert.equal(r.headers.get('cache-control'), 'private, no-store');
  assert.equal(r.headers.get('x-robots-tag'), 'noindex, nofollow');
});

test('a rejected key or an unreachable control plane: 404 (fails closed)', async () => {
  assert.equal(await ptxpAccess(new Headers(KEY), { fetch: api(true, 401).f }), false);
  assert.equal(await ptxpAccess(new Headers(KEY), { fetch: async () => { throw new Error('down'); } }), false);
  assert.equal(await ptxpAccess(new Headers(KEY), { fetch: async () => new Response('<html>', { status: 200 }) }), false);
});

test('an org with PTXP: the page runs, private and unindexed; the credential reaches /v1/auth/me', async () => {
  const { f, calls } = api(true);
  const r = await ptxpGate(req('/ptxp/releases/latest', KEY), f);
  assert.equal(rewrittenTo(r), null);
  assert.equal(r.headers.get('x-middleware-next'), '1');
  assert.equal(r.headers.get('cache-control'), 'private, no-store');
  assert.equal(r.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.equal(calls[0].url, 'https://api.platinum.dev/v1/auth/me');
  assert.equal(calls[0].headers.authorization, KEY.authorization);
  const s = await ptxpGate(req('/ptxp/app', SESSION), f);
  assert.equal(s.headers.get('x-middleware-next'), '1');
  assert.equal(calls[1].headers.cookie, SESSION.cookie);
  // /experience was PTXP's old address: still a redirect, but only for them.
  const e = await ptxpGate(req('/experience', SESSION), f);
  assert.equal(e.status, 307);
  assert.equal(new URL(e.headers.get('location')!).pathname, '/ptxp/app');
});

test('credentials() keeps only what can sign a caller in', () => {
  assert.equal(credentials(new Headers()), null);
  assert.deepEqual(credentials(new Headers({ cookie: 'pt.session_token=x' })), { cookie: 'pt.session_token=x' });
  assert.deepEqual(credentials(new Headers({ cookie: 'a=1; pt_session=y' })), { cookie: 'a=1; pt_session=y' });
  assert.deepEqual(credentials(new Headers(KEY)), KEY);
});

test('nothing public links to PTXP: sitemap, landing, nav, redirects', () => {
  // (The sitemap's docs half comes from the docs tree and the API reference,
  // which lib/openapi.ts filters below; its fixed half is this source.)
  for (const f of ['../app/sitemap.ts', '../app/page.tsx', '../app/_landing/right-pane.tsx', '../app/layout.tsx', '../next.config.ts',
    '../app/robots.txt/route.ts', '../app/llms.txt/route.ts', '../app/llms-full.txt/route.ts', '../lib/agent-discovery.ts']) {
    assert.ok(!/\/ptxp|\bPTXP\b|\/experience\b/.test(read(f)), `${f} mentions PTXP`);
  }
  // The dashboard's link exists only for an org with PTXP.
  assert.match(read('../app/dashboard/page.tsx'), /me\?\.features\?\.ptxpEnabled && h\('a', \{\s*href: '\/ptxp\/app'/);
  // And the PTXP-only API operation stays out of the public reference.
  assert.match(read('../lib/openapi.ts'), /'\/v1\/sandboxes\/\{id\}\/layout'/);
});
