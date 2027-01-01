// PTXP agent links (ptxpAgentLink.ts, api/ptxpAgentLink.ts): a link opens the
// move runbook for one org with PTXP, for a day, and nothing else.
import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { LINK_PREFIX, LINK_TTL_S, linkSecret, mintLink, verifyLink } from './ptxpAgentLink';
import { agentLinkRoutes, PTXP_CHECK_MAX_BYTES } from './api/ptxpAgentLink';

const S = 'x'.repeat(48);

describe('the token', () => {
  test('round-trips for its org until it expires', () => {
    const now = Date.UTC(2026, 9, 30, 12);
    const { token, expiresAt } = mintLink('org_a', S, now);
    expect(token.startsWith(LINK_PREFIX)).toBe(true);
    expect(expiresAt).toBe(new Date(now + LINK_TTL_S * 1000).toISOString());
    expect(verifyLink(token, S, now)?.orgId).toBe('org_a');
    expect(verifyLink(token, S, now + LINK_TTL_S * 1000 - 1)?.orgId).toBe('org_a');
    expect(verifyLink(token, S, now + LINK_TTL_S * 1000)).toBeNull();
  });

  test('another secret, a changed payload or signature, or junk: nothing', () => {
    const { token } = mintLink('org_a', S);
    expect(verifyLink(token, 'y'.repeat(48))).toBeNull();
    expect(verifyLink(token, null)).toBeNull();
    const [p, sig] = token.slice(LINK_PREFIX.length).split('.');
    const forged = Buffer.from(JSON.stringify({ v: 1, o: 'org_b', e: 9e9, n: 'x' })).toString('base64url');
    expect(verifyLink(`${LINK_PREFIX}${forged}.${sig}`, S)).toBeNull();
    expect(verifyLink(`${LINK_PREFIX}${p}.${sig.slice(1)}`, S)).toBeNull();
    expect(verifyLink(`${LINK_PREFIX}${p}.${sig}.x`, S)).toBeNull();
    for (const j of [undefined, 42, '', 'pt_live_abc', `${LINK_PREFIX}`, `${LINK_PREFIX}a.b`, `${token}x`.repeat(20)]) expect(verifyLink(j, S)).toBeNull();
  });

  test('two links are never the same; the token names no user and carries no key', () => {
    const a = mintLink('org_a', S).token, b = mintLink('org_a', S).token;
    expect(a).not.toBe(b);
    const payload = JSON.parse(Buffer.from(a.slice(LINK_PREFIX.length).split('.')[0], 'base64url').toString());
    expect(Object.keys(payload).sort()).toEqual(['e', 'n', 'o', 'v']);
  });

  test('a short or missing secret mints nothing', () => {
    expect(linkSecret({})).toBeNull();
    expect(linkSecret({ PT_PTXP_LINK_SECRET: 'short' })).toBeNull();
    expect(linkSecret({ PT_PTXP_LINK_SECRET: S })).toBe(S);
  });
});

describe('the routes', () => {
  const enabled = new Set(['org_on']);
  let secret: string | null = S;
  const { route, check } = agentLinkRoutes({ enabled: (o) => enabled.has(o), secret: () => secret, audit: async () => {} });
  const app = new Hono();
  app.use('*', async (c: any, next) => { const o = c.req.header('x-org'); if (o) c.set('auth', { orgId: o }); await next(); });
  app.post('/v1/ptxp/agent-link/check', check);
  app.route('/v1/ptxp/agent-link', route);
  const post = (path: string, org?: string, body?: unknown) =>
    app.request(path, { method: 'POST', headers: { 'content-type': 'application/json', ...(org ? { 'x-org': org } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });

  test('an org with PTXP mints a link the check accepts; without the secret nobody does', async () => {
    secret = S;
    const r = await post('/v1/ptxp/agent-link', 'org_on');
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    const { token } = (await r.json()) as { token: string };
    expect((await post('/v1/ptxp/agent-link/check', undefined, { token })).status).toBe(200);
    // The org loses PTXP: its links stop working at once.
    enabled.delete('org_on');
    expect((await post('/v1/ptxp/agent-link/check', undefined, { token })).status).toBe(404);
    enabled.add('org_on');
    secret = null;
    expect((await post('/v1/ptxp/agent-link', 'org_on')).status).toBe(404);
    expect((await post('/v1/ptxp/agent-link/check', undefined, { token })).status).toBe(404);
  });

  test('the public check reads at most 4 KiB: a bigger body is a 413 before any parse', async () => {
    secret = S;
    const token = mintLink('org_on', S).token;
    const big = (n: number, headers: Record<string, string> = {}) => app.request('/v1/ptxp/agent-link/check', {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ token, pad: 'p'.repeat(n) }),
    });
    const r = await big(PTXP_CHECK_MAX_BYTES);
    expect(r.status).toBe(413);
    expect(await r.json()).toMatchObject({ code: 'payload_too_large', max_bytes: PTXP_CHECK_MAX_BYTES });
    // Chunked (no Content-Length) is counted, not trusted.
    let sent = 0;
    const chunked = new ReadableStream<Uint8Array>({
      pull(c) { if (sent >= 1 << 20) return c.close(); sent += 1024; c.enqueue(new Uint8Array(1024).fill(32)); },
    });
    const rc = await app.request('/v1/ptxp/agent-link/check', { method: 'POST', headers: { 'content-type': 'application/json' }, body: chunked, duplex: 'half' } as RequestInit);
    expect(rc.status).toBe(413);
    // The real body still works.
    expect((await big(0)).status).toBe(200);
    // No secret on this lane: a 404 without reading the body at all.
    secret = null;
    expect((await big(PTXP_CHECK_MAX_BYTES)).status).toBe(404);
    secret = S;
  });

  test('an org without PTXP, or no caller: the same 404 as an unknown route', async () => {
    secret = S;
    expect((await post('/v1/ptxp/agent-link', 'org_off')).status).toBe(404);
    expect((await post('/v1/ptxp/agent-link')).status).toBe(404);
    const off = mintLink('org_off', S).token;
    expect((await post('/v1/ptxp/agent-link/check', undefined, { token: off })).status).toBe(404);
    expect((await post('/v1/ptxp/agent-link/check', undefined, {})).status).toBe(404);
    expect((await post('/v1/ptxp/agent-link/check')).status).toBe(404);
  });
});

describe('the public spec', () => {
  test('hiding /v1/ptxp removes both agent-link operations; server.ts hides it outside any flag', async () => {
    const { generateOpenApi } = await import('./openapi/generate');
    const { PTXP_LINK_PATH, ptxpAgentLinkCheck, ptxpAgentLinkRoute } = await import('./api/ptxpAgentLink');
    const app = new Hono();
    app.post(`${PTXP_LINK_PATH}/check`, ptxpAgentLinkCheck);
    app.route(PTXP_LINK_PATH, ptxpAgentLinkRoute);
    app.get('/v1/other', (c) => c.json({}));
    expect(JSON.stringify(generateOpenApi(app as any, []))).toContain('/v1/ptxp/agent-link');
    const hidden = JSON.stringify(generateOpenApi(app as any, ['/v1/ptxp']));
    expect(hidden).not.toMatch(/ptxp/i);
    const src = (await Bun.file(new URL('./server.ts', import.meta.url)).text());
    const start = src.indexOf('const hiddenApiPrefixes = ');
    expect(src.slice(start, src.indexOf('\n];', start))).toMatch(/^\s{2}'\/v1\/ptxp',$/m);
    // The check sits before the /v1 auth middleware; minting after it.
    expect(src.indexOf('app.post(`${PTXP_LINK_PATH}/check`')).toBeLessThan(src.indexOf("app.use('/v1/*', authMiddleware)"));
    expect(src.indexOf('app.route(PTXP_LINK_PATH, ptxpAgentLinkRoute)')).toBeGreaterThan(src.indexOf("app.use('/v1/*', authMiddleware)"));
  });
});
