// PTXP agent links (lib/ptxp-access.ts, lib/ptxp-gate.ts, app/ptxp/move.md,
// apps/api/src/ptxpAgentLink.ts): a link `?k=ptxpl_…` opens the move runbook,
// the installer and ptxp downloads for an org with PTXP, and nothing else.
// Anything without a valid link stays the site's 404.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { NextRequest } from 'next/server';
import { LINK_PATHS, linkAccess, linkToken } from '../lib/ptxp-access';
import { MISSING_PATH, ptxpGate } from '../lib/ptxp-gate';
import { GET, runbookFor } from '../app/ptxp/move.md/route';
import { agentSentence } from '../app/ptxp/app/agent-link';

const GOOD = 'ptxpl_eyJ2IjoxfQ.sig';
type Call = { url: string; body?: string; headers: Record<string, string> };
/** A control plane that accepts GOOD and answers /v1/auth/me with `me`. */
function api(me: { ptxpEnabled?: boolean } | null = null) {
  const calls: Call[] = [];
  const f = async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body as string | undefined, headers: { ...(init?.headers as Record<string, string>) } });
    if (url.endsWith('/v1/ptxp/agent-link/check')) {
      const ok = JSON.parse(String(init?.body ?? '{}')).token === GOOD;
      return new Response(JSON.stringify(ok ? { ok: true } : { error: 'not found' }), { status: ok ? 200 : 404 });
    }
    return new Response(JSON.stringify({ features: me ?? {} }), { status: me ? 200 : 401 });
  };
  return { f, calls };
}
const req = (path: string, headers: Record<string, string> = {}) => new NextRequest(new URL(path, 'https://platinum.dev'), { headers });
const rewritten = (r: Response) => r.headers.get('x-middleware-rewrite');

test('a link opens the runbook, the installer and downloads: private, unindexed, no referrer; the token goes in a body', async () => {
  for (const p of [`/ptxp/move.md?k=${GOOD}`, `/ptxp/install.sh?k=${GOOD}`, `/ptxp/releases/latest?k=${GOOD}`]) {
    const { f, calls } = api();
    const r = await ptxpGate(req(p), f);
    assert.equal(rewritten(r), null, p);
    assert.equal(r.headers.get('x-middleware-next'), '1');
    assert.equal(r.headers.get('cache-control'), 'private, no-store');
    assert.equal(r.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(calls[0].url, 'https://api.platinum.dev/v1/ptxp/agent-link/check');
    assert.ok(!calls[0].url.includes(GOOD), 'never in a URL to the control plane');
    assert.deepEqual(JSON.parse(calls[0].body!), { token: GOOD });
  }
  // The installer sends it as a bearer to the downloads.
  const { f } = api();
  assert.equal(rewritten(await ptxpGate(req('/ptxp/releases/ptxp-v0.2.1/SHA256SUMS', { authorization: `Bearer ${GOOD}` }), f)), null);
});

test('a link opens nothing else: the app, the docs, other paths are the same 404', async () => {
  for (const p of ['/ptxp', '/ptxp/app', '/ptxp/docs', '/ptxp/docs/move.md', '/ptxp/docs/move', '/ptxp/migrate.md', '/experience']) {
    const { f, calls } = api();
    const r = await ptxpGate(req(`${p}?k=${GOOD}`), f);
    assert.equal(new URL(rewritten(r)!).pathname, MISSING_PATH, p);
    assert.ok(!calls.some((c) => c.url.endsWith('/check')), `${p}: a link is not even checked here`);
  }
});

test('a bad, expired or foreign link, or none: the same 404 as an unknown path', async () => {
  for (const k of ['ptxpl_forged.sig', 'pt_live_realkey', '', 'x'.repeat(600)]) {
    const r = await ptxpGate(req(`/ptxp/move.md?k=${k}`), api().f);
    assert.equal(new URL(rewritten(r)!).pathname, MISSING_PATH, k);
    assert.equal(r.headers.get('x-robots-tag'), null);
  }
  assert.equal(new URL(rewritten(await ptxpGate(req('/ptxp/move.md'), api().f))!).pathname, MISSING_PATH);
  // An unreachable control plane fails closed.
  assert.equal(await linkAccess(GOOD, { fetch: async () => { throw new Error('down'); } }), false);
  assert.equal(await linkAccess(GOOD, { fetch: async () => new Response('<html>', { status: 200 }) }), false);
  // A signed-in member of an org with PTXP still reads the runbook without a link.
  const s = await ptxpGate(req('/ptxp/move.md', { cookie: 'pt.session_token=x' }), api({ ptxpEnabled: true }).f);
  assert.equal(s.headers.get('x-middleware-next'), '1');
});

test('only the three link paths; only ptxpl_ tokens', () => {
  for (const p of ['/ptxp/move.md', '/ptxp/install.sh', '/ptxp/releases/latest']) assert.ok(LINK_PATHS.test(p), p);
  for (const p of ['/ptxp/move.md/x', '/ptxp/docs/move.md', '/ptxp/app', '/ptxp/releases/', '/ptxp/migrate.md']) assert.ok(!LINK_PATHS.test(p), p);
  const u = (q: string) => new URL(`https://platinum.dev/ptxp/move.md${q}`);
  assert.equal(linkToken(u(`?k=${GOOD}`), new Headers()), GOOD);
  assert.equal(linkToken(u('?k=pt_live_x'), new Headers()), null);
  assert.equal(linkToken(u(''), new Headers({ authorization: 'Bearer pt_live_x' })), null);
  assert.equal(linkToken(u(''), new Headers({ authorization: `Bearer ${GOOD}` })), GOOD);
});

test('the runbook it serves: the repo file, with this link and this site filled in, private', async () => {
  const src = readFileSync(join(resolve(import.meta.dirname, '..', '..', '..'), 'ptxp', 'prompts', 'move-work.md'), 'utf8');
  assert.ok(src.includes('PTXP_AGENT_LINK') && src.includes('https://www.platinum.dev/ptxp/install.sh'));
  const res = GET(new Request(`https://dev.platinum.dev/ptxp/move.md?k=${GOOD}`));
  const body = await res.text();
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.ok(body.includes(`https://dev.platinum.dev/ptxp/install.sh?k=${GOOD}`) && !body.includes('PTXP_AGENT_LINK'));
  assert.equal(runbookFor(new URL('https://www.platinum.dev/ptxp/move.md'), new Headers()), src);
});

test('the copied sentence', () => {
  assert.equal(agentSentence('https://platinum.dev', GOOD), `Move this project to PTXP: https://platinum.dev/ptxp/move.md?k=${GOOD}`);
});

test('the downloads route takes a valid link as the caller, and refuses a stale one', async () => {
  const { GET: releases } = await import('../app/ptxp/releases/[...path]/route');
  const real = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    seen.push(url);
    if (url.endsWith('/v1/ptxp/agent-link/check')) return new Response(JSON.stringify({ ok: JSON.parse(String(init?.body)).token === GOOD }), { status: JSON.parse(String(init?.body)).token === GOOD ? 200 : 404 });
    if (url.includes('/releases?per_page')) return new Response(JSON.stringify([{ tag_name: 'ptxp-v0.2.9', prerelease: false, draft: false, assets: [] }]), { status: 200 });
    return new Response('nope', { status: 404 });
  }) as typeof fetch;
  const was = process.env.PTXP_RELEASES_GITHUB_TOKEN;
  process.env.PTXP_RELEASES_GITHUB_TOKEN = 'ghs_test';
  try {
    const ok = await releases(new Request('https://platinum.dev/ptxp/releases/latest', { headers: { authorization: `Bearer ${GOOD}` } }), { params: Promise.resolve({ path: ['latest'] }) } as never);
    assert.equal(ok.status, 200);
    assert.equal((await ok.text()).trim(), '0.2.9');
    assert.ok(!seen.some((u) => u.endsWith('/v1/auth/me')), 'a link is never sent to /v1/auth/me');
    const stale = await releases(new Request('https://platinum.dev/ptxp/releases/latest', { headers: { authorization: 'Bearer ptxpl_old.sig' } }), { params: Promise.resolve({ path: ['latest'] }) } as never);
    assert.equal(stale.status, 401);
  } finally {
    globalThis.fetch = real;
    if (was === undefined) delete process.env.PTXP_RELEASES_GITHUB_TOKEN; else process.env.PTXP_RELEASES_GITHUB_TOKEN = was;
  }
});
