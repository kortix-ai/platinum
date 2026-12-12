// Browser tools with the API mocked and no Chromium: what the lifecycle tools
// send and return, how API states and errors read to the agent, and that the
// CDP URL (a credential) never reaches a tool result. browsers.e2e.test.ts
// drives the page tools against a real Chromium.

import { describe, expect, it } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, callTool, routeMock, type Route } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';
import { BrowserPool, BrowserToolError } from '../src/browserPool.js';
import { redact } from '../src/browserTools.js';

const SECRET_URL = 'wss://9222-sbx-abc.preview.example/?t=SECRET-cdp-token-123';
const row = (over: Record<string, unknown> = {}) => ({
  id: 'brw_1', name: 'b', status: 'running', sandbox_id: 'sbx_1', region: 'fr-par', idle_timeout_minutes: 15,
  last_error: null, created_at: '2026-11-18T00:00:00Z', updated_at: '2026-11-18T00:00:00Z', ...over,
});

async function server(routes: Route[], opts: { permissions?: any; confinedSandboxId?: string; retries?: number } = {}) {
  const m = routeMock(routes);
  const c = await connectServer(new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: m.fetch, retries: opts.retries ?? 0 }),
    { permissions: opts.permissions ?? ALL_PERMISSIONS, confinedSandboxId: opts.confinedSandboxId, browserPool: new BrowserPool({ connectTimeoutMs: 2_000 }) });
  return { m, c, call: async (name: string, args: Record<string, unknown>) => {
    const r = await callTool(c.client, name, args);
    expect(JSON.stringify(r)).not.toContain('SECRET-cdp-token');
    return r as typeof r & { structuredContent: any };
  } };
}

describe('browser lifecycle tools', () => {
  it('browser_live_url: a link for a person, limited to origins when asked; the browser\'s CDP URL never in it', async () => {
    const LINK = 'https://platinum.dev/live#wss://9222-sbx-abc.preview.example/?t=lv1.link-token';
    const { m, c, call } = await server([
      { method: 'POST', path: '/v1/browsers/brw_1/live-url', respond: ({ body }) => ({ status: 200, json: {
        id: 'lvl_1', mode: (body as any).mode ?? 'view', url: LINK, cdp_url: 'wss://9222-sbx-abc.preview.example/?t=lv1.link-token', expires_at: '2099-01-01T00:00:00Z',
        ...((body as any).allowed_origins ? { allowed_origins: (body as any).allowed_origins, allow_subdomains: !!(body as any).allow_subdomains, origin_rules: ['https://*.linkedin.com'] } : {}),
      } }) },
    ]);
    const r = await call('browser_live_url', { browser_id: 'brw_1', mode: 'drive', allowed_origins: ['https://www.linkedin.com'], allow_subdomains: true });
    expect(r.isError).toBeFalsy();
    expect(m.calls[0].body).toEqual({ mode: 'drive', allowed_origins: ['https://www.linkedin.com'], allow_subdomains: true });
    expect(r.structuredContent).toEqual({ browser_id: 'brw_1', link_id: 'lvl_1', mode: 'drive', url: LINK, expires_at: '2099-01-01T00:00:00Z', origin_rules: ['https://*.linkedin.com'] });
    expect(r.text).toContain('limited to https://*.linkedin.com');
    expect(r.text).toContain('credential');
    const plain = await call('browser_live_url', { browser_id: 'brw_1' });
    expect(m.calls[1].body).toEqual({});
    expect(plain.structuredContent.origin_rules).toBeNull();
    expect((await call('browser_live_url', { browser_id: 'brw_1', allowed_origins: [] })).isError).toBe(true);
    await c.close();
  });

  it('browser_create: no CDP URL in the result, an idempotency key, idle timeout 15 by default, billing said', async () => {
    const { m, c, call } = await server([
      { method: 'POST', path: '/v1/browsers', respond: () => ({ status: 201, json: { ...row(), cdp_url: SECRET_URL, cdp_url_expires_at: '2099-01-01T00:00:00Z' } }) },
    ]);
    const r = await call('browser_create', { name: 'b' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toEqual({ id: 'brw_1', name: 'b', status: 'running', region: 'fr-par', headful: false, idle_timeout_minutes: 15, last_error: null, created_at: '2026-11-18T00:00:00Z', profile_id: null, persist: false, proxy: null });
    expect(r.text).toMatch(/bills while running/);
    const post = m.calls[0];
    expect(post.headers['idempotency-key']).toMatch(/^mcp-[0-9a-f-]{36}$/);
    expect(post.body).toEqual({ name: 'b', idle_timeout_minutes: 15 });
    await c.close();
  });

  it('browser_create offers solve_captchas only with the solve group, and sends it then', async () => {
    const created = () => ({ status: 201, json: { ...row(), cdp_url: SECRET_URL, cdp_url_expires_at: '2099-01-01T00:00:00Z' } });
    const withSolve = await server([{ method: 'POST', path: '/v1/browsers', respond: created }]);
    const r = await withSolve.call('browser_create', { solve_captchas: true });
    expect(r.isError).toBeFalsy();
    expect(withSolve.m.calls[0].body).toEqual({ idle_timeout_minutes: 15, solve_captchas: true });
    await withSolve.c.close();
    const plain = await server([{ method: 'POST', path: '/v1/browsers', respond: created }], { permissions: ['read', 'exec', 'write', 'manage'] });
    const tools = await plain.c.client.listTools();
    const create = tools.tools.find((t: any) => t.name === 'browser_create')!;
    expect(Object.keys((create.inputSchema as any).properties)).not.toContain('solve_captchas');
    await plain.call('browser_create', { solve_captchas: true });
    expect(plain.m.calls.at(-1)!.body.solve_captchas).toBeUndefined();
    await plain.c.close();
  });

  it('browser_create passes a proxy through and shows its exit, never its password', async () => {
    const view = { type: 'custom', server: 'socks5://p.example:1080', authenticated: true, exit_ip: '203.0.113.7', country: 'DE', timezone: 'Europe/Berlin', locale: 'de-DE' };
    const { m, c, call } = await server([
      { method: 'POST', path: '/v1/browsers', respond: () => ({ status: 201, json: { ...row(), proxy: view, cdp_url: SECRET_URL, cdp_url_expires_at: '2099-01-01T00:00:00Z' } }) },
    ]);
    const r = await call('browser_create', { proxy: { server: 'socks5://p.example:1080', username: 'u', password: 'PROXY-PASS' } });
    expect(r.isError).toBeFalsy();
    expect(m.calls[0].body.proxy).toEqual({ server: 'socks5://p.example:1080', username: 'u', password: 'PROXY-PASS' });
    expect(r.structuredContent.proxy).toEqual(view);
    expect(r.text).toContain('via socks5://p.example:1080 (exit 203.0.113.7, DE)');
    expect(JSON.stringify(r)).not.toContain('PROXY-PASS');
    const bad = await call('browser_create', { proxy: { type: 'managed', country: 'USA' } });
    expect(bad.isError).toBe(true);
    await c.close();
  });

  it('browser_create with profile_id and persist passes both through and says where the browser saves; a sealed profile is refused', async () => {
    const { m, c, call } = await server([
      { method: 'GET', path: '/v1/browsers/profiles/bpf_1', respond: () => ({ status: 200, json: { id: 'bpf_1', exportable: true } }) },
      { method: 'GET', path: '/v1/browsers/profiles/bpf_sealed', respond: () => ({ status: 200, json: { id: 'bpf_sealed', exportable: false } }) },
      { method: 'POST', path: '/v1/browsers', respond: () => ({ status: 201, json: { ...row(), profile_id: 'bpf_1', persist: true, cdp_url: SECRET_URL, cdp_url_expires_at: '2099-01-01T00:00:00Z' } }) },
    ]);
    const r = await call('browser_create', { profile_id: 'bpf_1', persist: true });
    expect(r.isError).toBeFalsy();
    expect(m.calls.map((x: any) => `${x.method} ${x.path}`)).toEqual(['GET /v1/browsers/profiles/bpf_1', 'POST /v1/browsers']);
    expect(m.calls[1].body).toEqual({ idle_timeout_minutes: 15, profile_id: 'bpf_1', persist: true });
    const sealed = await call('browser_create', { profile_id: 'bpf_sealed' });
    expect(sealed.isError).toBe(true);
    expect(sealed.text).toContain('is sealed');
    expect(m.calls.filter((x: any) => x.method === 'POST').length).toBe(1);
    expect(r.structuredContent).toMatchObject({ profile_id: 'bpf_1', persist: true });
    expect((await call('browser_create', { profile_id: '../x' })).isError).toBe(true);
    await c.close();
  });

  it('browser_load_profile loads a profile, says when Chromium restarted, refuses a sealed profile, and a refusal reads as the API code', async () => {
    let full = false;
    const { m, c, call } = await server([
      { method: 'GET', path: '/v1/browsers/profiles/bpf_1', respond: () => ({ status: 200, json: { id: 'bpf_1', exportable: true } }) },
      { method: 'GET', path: '/v1/browsers/profiles/bpf_sealed', respond: () => ({ status: 200, json: { id: 'bpf_sealed', exportable: false } }) },
      { method: 'POST', path: '/v1/browsers/brw_1/load-profile', respond: () => ({ status: 200, json: full
        ? { id: 'bpf_1', format: 'full', cookie_count: 0, origins: [], archive: { version: 3 }, chromium_restarted: true }
        : { id: 'bpf_1', format: 'state', cookie_count: 2, origins: ['https://a.example'], archive: null, chromium_restarted: true } }) },
      { method: 'POST', path: '/v1/browsers/brw_2/load-profile', respond: () => ({ status: 409, json: { error: 'this browser persists into profile bpf_9 (persist: true); it loads only that profile', code: 'persist_profile_mismatch' } }) },
    ]);
    const r = await call('browser_load_profile', { browser_id: 'brw_1', profile_id: 'bpf_1' });
    expect(r.isError).toBeFalsy();
    expect(m.calls.map((x: any) => `${x.method} ${x.path}`)).toEqual(['GET /v1/browsers/profiles/bpf_1', 'POST /v1/browsers/brw_1/load-profile']);
    expect(m.calls[1].body).toEqual({ profile_id: 'bpf_1' });
    expect(r.structuredContent).toEqual({ browser_id: 'brw_1', profile_id: 'bpf_1', format: 'state', chromium_restarted: true, cookie_count: 2, origins: ['https://a.example'], archive_version: null });
    expect(r.text).toContain('loaded profile bpf_1 into browser brw_1: 2 cookies, 1 origins');
    full = true;
    const f = await call('browser_load_profile', { browser_id: 'brw_1', profile_id: 'bpf_1' });
    expect(f.structuredContent).toMatchObject({ format: 'full', chromium_restarted: true, archive_version: 3 });
    expect(f.text).toContain('Chromium restarted');
    const refused = await call('browser_load_profile', { browser_id: 'brw_2', profile_id: 'bpf_1' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('persists into profile bpf_9');
    // A sealed profile is refused before anything is loaded.
    const before = m.calls.filter((x: any) => x.method === 'POST').length;
    const sealed = await call('browser_load_profile', { browser_id: 'brw_1', profile_id: 'bpf_sealed' });
    expect(sealed.isError).toBe(true);
    expect(sealed.text).toContain('is sealed');
    expect(m.calls.filter((x: any) => x.method === 'POST').length).toBe(before);
    await c.close();
  });

  it('browser_create headful: true asks for a headful browser and says it made one', async () => {
    const { m, c, call } = await server([
      { method: 'POST', path: '/v1/browsers', respond: () => ({ status: 201, json: { ...row(), headful: true, cdp_url: SECRET_URL, cdp_url_expires_at: '2099-01-01T00:00:00Z' } }) },
    ]);
    const r = await call('browser_create', { name: 'b', headful: true });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.headful).toBe(true);
    expect(r.text).toContain('created headful browser brw_1');
    expect(m.calls[0].body).toEqual({ name: 'b', idle_timeout_minutes: 15, headful: true });
    await c.close();
  });

  it('browser_create start_url: the browser comes back on the page, and a non-http URL is refused before any call', async () => {
    const { m, c, call } = await server([
      { method: 'POST', path: '/v1/browsers', respond: () => ({ status: 201, json: { ...row(), cdp_url: SECRET_URL, cdp_url_expires_at: '2099-01-01T00:00:00Z' } }) },
    ]);
    const r = await call('browser_create', { name: 'b', start_url: 'https://example.com/login' });
    expect(r.isError).toBeFalsy();
    expect(m.calls[0].body).toEqual({ name: 'b', idle_timeout_minutes: 15, start_url: 'https://example.com/login' });
    expect(r.text).toContain('on https://example.com/login');
    const bad = await call('browser_create', { start_url: 'file:///etc/passwd' });
    expect(bad.isError).toBe(true);
    expect(m.calls).toHaveLength(1);
    await c.close();
  });

  it('browser_create description warns about billing; delete is destructive and idempotent; page reads are read-only', async () => {
    const { c } = await server([]);
    const tools = Object.fromEntries((await c.client.listTools()).tools.map((t) => [t.name, t]));
    expect(tools.browser_create.description).toMatch(/BILLS/);
    expect(tools.browser_delete.annotations).toMatchObject({ destructiveHint: true, idempotentHint: true });
    expect(tools.browser_read_page.annotations?.readOnlyHint).toBe(true);
    expect(tools.browser_screenshot.annotations?.readOnlyHint).toBe(true);
    expect(tools.browser_click.annotations?.readOnlyHint).toBeFalsy();
    for (const t of Object.values(tools)) if (t.name.startsWith('browser_')) expect(JSON.stringify(t)).not.toMatch(/cdp_url/);
    await c.close();
  });

  it('browser_list pages with next_offset; browser_get shows unresponsive and says what it means', async () => {
    const { c, call } = await server([
      { method: 'GET', path: '/v1/browsers', respond: ({ query }) => ({ json: { rows: [row({ id: `brw_${query.offset}` })], total: 3, has_more: Number(query.offset) < 2 } }) },
      { method: 'GET', path: '/v1/browsers/brw_u', respond: () => ({ json: row({ id: 'brw_u', status: 'unresponsive' }) }) },
    ]);
    const l = await call('browser_list', { limit: 1 });
    expect(l.structuredContent).toMatchObject({ shown: 1, total: 3, has_more: true, next_offset: 1 });
    expect(l.text).toContain('offset=1');
    const g = await call('browser_get', { browser_id: 'brw_u' });
    expect(g.isError).toBeFalsy();
    expect(g.structuredContent.status).toBe('unresponsive');
    const tools = Object.fromEntries((await c.client.listTools()).tools.map((t) => [t.name, t]));
    expect(tools.browser_get.description).toMatch(/unresponsive/);
    await c.close();
  });

  it('browser_get carries the usage estimate and the maximum run time', async () => {
    const usage = { estimate: true, since: '2026-12-03T08:00:00Z', running_seconds: 5400, egress_bytes: 3 * 2 ** 20, residential_bytes: 2 ** 20,
      estimated_cost_usd: 0.1376, breakdown_usd: { compute: 0.1296, storage: 0, requests: 0, egress: 0, residential: 0.008 } };
    const { c, call } = await server([
      { method: 'GET', path: '/v1/browsers/brw_c', respond: () => ({ json: row({ id: 'brw_c', max_duration_minutes: 120, on_expire: 'delete', expires_at: '2026-12-03T12:00:00Z', usage }) }) },
      { method: 'GET', path: '/v1/browsers/brw_p', respond: () => ({ json: row({ id: 'brw_p' }) }) },
    ]);
    const g = await call('browser_get', { browser_id: 'brw_c' });
    expect(g.structuredContent).toMatchObject({
      id: 'brw_c', expires_at: '2026-12-03T12:00:00Z', max_duration_minutes: 120, on_expire: 'delete',
      usage: { running_seconds: 5400, egress_bytes: 3 * 2 ** 20, residential_bytes: 2 ** 20, estimated_cost_usd: 0.1376 },
    });
    expect(g.text).toContain('ran 90 min, sent 3.0 MiB (1.0 MiB residential), about $0.1376 so far (an estimate)');
    expect(g.text).toContain('deleted at 2026-12-03T12:00:00Z: it runs at most 120 min in one go');
    // An older API without these fields still reads as before.
    const p = await call('browser_get', { browser_id: 'brw_p' });
    expect(p.structuredContent).toMatchObject({ expires_at: null, max_duration_minutes: null, usage: null });
    await c.close();
  });

  it('browser_get says when a deleted browser\'s usage is final (browser profile accounts) and passes final through', async () => {
    const base = { estimate: true, since: '2026-12-03T08:00:00Z', running_seconds: 600, egress_bytes: 2 ** 20, residential_bytes: 2 ** 20,
      estimated_cost_usd: 0.02, breakdown_usd: { compute: 0.01, storage: 0, requests: 0, egress: 0, residential: 0.01 } };
    const { c, call } = await server([
      { method: 'GET', path: '/v1/browsers/brw_d', respond: () => ({ json: row({ id: 'brw_d', status: 'deleted', usage: { ...base, final: true } }) }) },
      { method: 'GET', path: '/v1/browsers/brw_n', respond: () => ({ json: row({ id: 'brw_n', status: 'deleted', usage: { ...base, final: false } }) }) },
    ]);
    const d = await call('browser_get', { browser_id: 'brw_d' });
    expect(d.structuredContent.usage).toMatchObject({ residential_bytes: 2 ** 20, final: true });
    expect(d.text).toContain('about $0.0200 in all (final: it no longer changes)');
    const n = await call('browser_get', { browser_id: 'brw_n' });
    expect(n.structuredContent.usage.final).toBe(false);
    expect(n.text).toContain('about $0.0200 so far (an estimate)');
    await c.close();
  });

  it('a page tool on a failed browser explains instead of connecting; on an unresponsive one it tries and says what it saw', async () => {
    const { m, c, call } = await server([
      { method: 'GET', path: '/v1/browsers/brw_f', respond: () => ({ json: row({ id: 'brw_f', status: 'failed', last_error: 'chromium crashed' }) }) },
      { method: 'GET', path: '/v1/browsers/brw_u', respond: () => ({ json: row({ id: 'brw_u', status: 'unresponsive' }) }) },
      { method: 'POST', path: '/v1/browsers/brw_u/cdp-url', respond: () => ({ json: { cdp_url: 'ws://127.0.0.1:9/?t=SECRET-cdp-token-123', expires_at: '2099-01-01T00:00:00Z' } }) },
    ]);
    const f = await call('browser_read_page', { browser_id: 'brw_f' });
    expect(f.isError).toBe(true);
    expect(f.text).toMatch(/has failed \(chromium crashed\).*browser_delete/);
    expect(m.countPath('POST', '/cdp-url')).toBe(0);
    const u = await call('browser_navigate', { browser_id: 'brw_u', url: 'https://example.com' });
    expect(u.isError).toBe(true);
    expect(u.text).toMatch(/Could not open a CDP connection to browser brw_u \(status unresponsive\).*pause and resume/);
    await c.close();
  });

  it('503 browser_not_ready from the URL mint tells the agent to wait and retry', async () => {
    const { c, call } = await server([
      { method: 'GET', path: '/v1/browsers/brw_1', respond: () => ({ json: row() }) },
      { method: 'POST', path: '/v1/browsers/brw_1/cdp-url', respond: () => ({ status: 503, json: { error: 'not ready', code: 'browser_not_ready' }, headers: { 'retry-after': '3' } }) },
    ]);
    const r = await call('browser_screenshot', { browser_id: 'brw_1' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/not ready to take a connection yet \(503\).*unresponsive/);
    await c.close();
  });

  it('an unresponsive browser: the 503 browser_not_ready mint is retried after its Retry-After, then connects', async () => {
    const { m, c, call } = await server([
      { method: 'GET', path: '/v1/browsers/brw_u', respond: () => ({ json: row({ id: 'brw_u', status: 'unresponsive', last_error: 'Chromium is not answering' }) }) },
      { method: 'POST', path: '/v1/browsers/brw_u/cdp-url', respond: ({ hit }) => hit === 0
        ? { status: 503, json: { error: 'Chromium is not answering', code: 'browser_not_ready' }, headers: { 'retry-after': '1' } }
        : { json: { cdp_url: 'ws://127.0.0.1:9/?t=SECRET-cdp-token-123', expires_at: '2099-01-01T00:00:00Z' } } },
    ], { retries: 2 });
    const t0 = Date.now();
    const r = await call('browser_read_page', { browser_id: 'brw_u' });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    expect(m.countPath('POST', '/cdp-url')).toBe(2);
    // The second mint got a URL; nothing listens on it here, so the connect fails with the status it saw.
    expect(r.text).toMatch(/Could not open a CDP connection to browser brw_u \(status unresponsive\)/);
    await c.close();
  });

  it('a starting browser (created, Chromium not answering yet) connects without saying it restarted', async () => {
    // The API mints for a browser a create handed out before its Chromium answered; the guest
    // holds the connection until Chromium does.
    const cdp = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response('no', { status: 400 }); },
      websocket: { message(ws, m) { const { id } = JSON.parse(String(m)); ws.send(JSON.stringify({ id, result: {} })); } },
    });
    const m = routeMock([
      { method: 'GET', path: '/v1/browsers/brw_s', respond: () => ({ json: row({ id: 'brw_s', status: 'starting' }) }) },
      { method: 'POST', path: '/v1/browsers/brw_s/cdp-url', respond: () => ({ json: { cdp_url: `ws://127.0.0.1:${cdp.port}/?t=SECRET-cdp-token-123`, expires_at: '2099-01-01T00:00:00Z' } }) },
    ]);
    const pool = new BrowserPool({ connectTimeoutMs: 2_000 });
    try {
      const notes: string[] = [];
      const link = await pool.link(new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: m.fetch, retries: 0 }), 'brw_s', notes);
      expect(link.conn.closed).toBe(false);
      expect(m.countPath('POST', '/cdp-url')).toBe(1);
      expect(notes).toEqual(['browser brw_s was still starting; connected once Chromium answered']);
      expect(notes.join(' ')).not.toMatch(/restart|tabs/);
    } finally { pool.closeAll(); cdp.stop(true); }
  });

  it('pause and resume answer "already" instead of a bare 409; delete of a missing browser is success', async () => {
    const { c, call } = await server([
      { method: 'POST', path: '/v1/browsers/brw_1/pause', respond: () => ({ status: 409, json: { error: 'browser is not running', code: 'browser_not_running' } }) },
      { method: 'POST', path: '/v1/browsers/brw_1/resume', respond: () => ({ status: 409, json: { error: 'browser is not paused', code: 'browser_not_paused' } }) },
      { method: 'GET', path: '/v1/browsers/brw_1', respond: ({ hit }) => ({ json: row({ status: hit === 0 ? 'paused' : 'running' }) }) },
      { method: 'GET', path: '/v1/browsers', respond: () => ({ json: { rows: [], total: 0, has_more: false } }) },
      { method: 'DELETE', path: '/v1/browsers/brw_gone', respond: () => ({ status: 404, json: { error: 'not found', code: 'not_found' } }) },
    ]);
    expect((await call('browser_pause', { browser_id: 'brw_1' })).text).toMatch(/already paused/);
    expect((await call('browser_resume', { browser_id: 'brw_1' })).text).toMatch(/already running/);
    const d = await call('browser_delete', { browser_id: 'brw_gone' });
    expect(d.isError).toBeFalsy();
    expect(d.structuredContent).toEqual({ browser_id: 'brw_gone', deleted: true });
    await c.close();
  });

  it('none of the browser tools register under --confine-sandbox', async () => {
    const { c } = await server([], { confinedSandboxId: 'sbx_c' });
    const names = (await c.client.listTools()).tools.map((t) => t.name);
    expect(names.filter((n) => n.startsWith('browser_'))).toEqual([]);
    await c.close();
  });

  it('redact strips CDP URLs and tokens from any text', () => {
    expect(redact(`failed to reach ${SECRET_URL} now`)).toBe('failed to reach [cdp-url] now');
    expect(redact('https://x.example/path?a=1&t=abc.def')).toBe('https://x.example/path?a=1&t=[redacted]');
  });
});

describe('BrowserPool nearRoute', () => {
  // A WebSocket server that records the Host of each upgrade it accepts.
  const wsServer = () => {
    const hosts: string[] = [];
    const s = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch(req, srv) { hosts.push(req.headers.get('host') ?? ''); return srv.upgrade(req) ? undefined : new Response('no', { status: 400 }); },
      websocket: { message(ws, m) { const { id } = JSON.parse(String(m)); ws.send(JSON.stringify({ id, result: {} })); } },
    });
    return { port: s.port, hosts, stop: () => s.stop(true) };
  };
  const client = { apiUrl: 'http://api', token: 'k' } as unknown as Platinum;
  const FAR = 'wss://3000-abc.preview.example/devtools/browser?t=tok';
  const later = new Date(Date.now() + 600_000).toISOString();

  it('dials the near route first, with the far URL\'s Host, path and token', async () => {
    const near = wsServer();
    const seen: string[] = [];
    const pool = new BrowserPool({ connectTimeoutMs: 2_000, nearRoute: (u) => {
      seen.push(u);
      const x = new URL(u);
      return { url: `ws://127.0.0.1:${near.port}${x.pathname}${x.search}`, headers: { Host: x.host } };
    } });
    try {
      pool.remember(client, 'brw_n', FAR, later);
      const link = await pool.link(client, 'brw_n', []);
      expect(link.conn.closed).toBe(false);
      expect(seen).toEqual([FAR]);
      expect(near.hosts).toEqual(['3000-abc.preview.example']);
    } finally { pool.closeAll(); near.stop(); }
  });

  it('falls back to the URL as given when the near route is refused', async () => {
    const far = wsServer();
    const closed = wsServer(); closed.stop();   // a port nothing listens on
    const pool = new BrowserPool({ connectTimeoutMs: 2_000,
      nearRoute: () => ({ url: `ws://127.0.0.1:${closed.port}/`, headers: { Host: 'x' } }) });
    try {
      pool.remember(client, 'brw_f', `ws://127.0.0.1:${far.port}/devtools/browser?t=tok`, later);
      const link = await pool.link(client, 'brw_f', []);
      expect(link.conn.closed).toBe(false);
      expect(far.hosts).toEqual([`127.0.0.1:${far.port}`]);
    } finally { pool.closeAll(); far.stop(); }
  });
});

// The hosted /mcp endpoint (apps/api/src/mcpHttp.ts) holds ONE pool for every
// key that calls it. Its LRU was process-wide and an entry joined it before the
// API had said the browser exists, so one key calling a page tool with 64
// made-up browser ids evicted every other key's entry and closed their live CDP
// sockets mid-command. And an entry evicted while its socket was still opening
// got that socket after it had left the pool, where nothing ever closed it.
describe('BrowserPool across callers', () => {
  // A CDP endpoint that answers every call and counts the sockets open on it.
  const cdpServer = (delayUpgradeMs = 0) => {
    let open = 0;
    const s = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req, srv) {
        if (delayUpgradeMs) await Bun.sleep(delayUpgradeMs);
        return srv.upgrade(req) ? undefined : new Response('no', { status: 400 });
      },
      websocket: {
        open() { open++; },
        close() { open--; },
        message(ws, m) { const { id } = JSON.parse(String(m)); ws.send(JSON.stringify({ id, result: {} })); },
      },
    });
    return { url: `ws://127.0.0.1:${s.port}/devtools/browser?t=tok`, get open() { return open; }, stop: () => s.stop(true) };
  };
  const later = () => new Date(Date.now() + 600_000).toISOString();
  // One API key whose org has exactly the browsers in `real` (running; a mint
  // hands out `cdpUrl`). Any other id is a 404, as the API answers.
  const caller = (token: string, real: string[], cdpUrl = 'ws://127.0.0.1:9/') => {
    const has = (path: string) => real.includes(path.split('/')[3]);
    const missing = { status: 404, json: { error: 'browser not found', code: 'not_found' } };
    const m = routeMock([
      { method: 'GET', path: /^\/v1\/browsers\/[^/]+$/, respond: ({ path }) => has(path) ? { json: row({ id: path.split('/')[3] }) } : missing },
      { method: 'POST', path: /^\/v1\/browsers\/[^/]+\/cdp-url$/, respond: ({ path }) => has(path) ? { json: { cdp_url: cdpUrl, expires_at: later() } } : missing },
    ]);
    return new Platinum({ token, apiUrl: 'http://mock', fetch: m.fetch, retries: 0 });
  };

  // A paused browser woken by the connect: the edge refuses the upgrades that beat its CDP server
  // (the resume is a cold boot). Dev 2026-12-03: browser_tab_list after a pause failed this way.
  const wakingCdp = (refuseFirst: number) => {
    let tries = 0;
    const s = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch(req, srv) {
        if (tries++ < refuseFirst) return new Response('bad gateway', { status: 502 });
        return srv.upgrade(req, { data: undefined }) ? undefined : new Response('no', { status: 400 });
      },
      websocket: { message(ws, m) { const { id } = JSON.parse(String(m)); ws.send(JSON.stringify({ id, result: {} })); } },
    });
    return { url: `ws://127.0.0.1:${s.port}/devtools/browser?t=tok`, get tries() { return tries; }, stop: () => s.stop(true) };
  };
  const statusCaller = (statuses: string[], cdpUrl: string) => {
    let n = 0;
    const m = routeMock([
      { method: 'GET', path: '/v1/browsers/brw_w', respond: () => ({ json: row({ id: 'brw_w', status: statuses[Math.min(n++, statuses.length - 1)] }) }) },
      { method: 'POST', path: '/v1/browsers/brw_w/cdp-url', respond: () => ({ json: { cdp_url: cdpUrl, expires_at: later() } }) },
    ]);
    return new Platinum({ token: 'key-W', apiUrl: 'http://mock', fetch: m.fetch, retries: 0 });
  };

  it('a connect that wakes a paused browser dials again while its CDP server starts', async () => {
    const cdp = wakingCdp(2);
    const pool = new BrowserPool({ connectTimeoutMs: 2_000, wokeRedialStepMs: 50 });
    try {
      const notes: string[] = [];
      const link = await pool.link(statusCaller(['paused', 'running'], cdp.url), 'brw_w', notes);
      expect(link.conn.closed).toBe(false);
      expect(cdp.tries).toBe(3);
      expect(notes.join(' ')).toMatch(/was paused; connecting woke it/);
    } finally { pool.closeAll(); cdp.stop(); }
  });

  it('a running browser whose upgrade is refused is not dialled again', async () => {
    const cdp = wakingCdp(1_000);
    const pool = new BrowserPool({ connectTimeoutMs: 2_000, wokeRedialStepMs: 50 });
    try {
      await expect(pool.link(statusCaller(['running'], cdp.url), 'brw_w', [])).rejects.toThrow(/refused or dropped while opening/);
      expect(cdp.tries).toBe(1);
    } finally { pool.closeAll(); cdp.stop(); }
  });

  it('a woken browser that never opens gives up after the redial window', async () => {
    const cdp = wakingCdp(1_000);
    const pool = new BrowserPool({ connectTimeoutMs: 2_000, wokeRedialMs: 300, wokeRedialStepMs: 50 });
    try {
      const t0 = Date.now();
      await expect(pool.link(statusCaller(['paused', 'running'], cdp.url), 'brw_w', [])).rejects.toThrow(/Could not open a CDP connection/);
      expect(Date.now() - t0).toBeLessThan(3_000);
      expect(cdp.tries).toBeGreaterThan(2);
    } finally { pool.closeAll(); cdp.stop(); }
  });

  it("one caller's made-up browser ids never displace another caller's live connection", async () => {
    const cdp = cdpServer();
    const pool = new BrowserPool({ connectTimeoutMs: 2_000, maxEntries: 4 });
    try {
      const a = caller('key-A', ['brw_a'], cdp.url);
      const linkA = await pool.link(a, 'brw_a', []);
      const b = caller('key-B', []);
      for (let i = 0; i < 64; i++) await expect(pool.link(b, `brw_bogus${i}`, [])).rejects.toThrow(/not found/);
      expect(linkA.conn.closed).toBe(false);
      expect(cdp.open).toBe(1);
      // A's next call reuses its socket: nothing was reconnected.
      expect((await pool.link(a, 'brw_a', [])).conn).toBe(linkA.conn);
      expect(pool.size).toBe(1);
    } finally { pool.closeAll(); cdp.stop(); }
  });

  it("a caller at its own cap, or at the pool's, closes its own oldest browser, never another caller's", async () => {
    const cdp = cdpServer();
    const ids = Array.from({ length: 6 }, (_, i) => `brw_b${i}`);
    for (const opts of [{ maxEntries: 4, maxEntriesPerCaller: 2 }, { maxEntries: 3 }]) {
      const pool = new BrowserPool({ connectTimeoutMs: 2_000, ...opts });
      try {
        const a = caller('key-A', ['brw_a'], cdp.url);
        const linkA = await pool.link(a, 'brw_a', []);
        const b = caller('key-B', ids, cdp.url);
        const linksB = [];
        for (const id of ids) linksB.push(await pool.link(b, id, []));
        expect(linkA.conn.closed).toBe(false);
        expect(linksB.map((l) => l.conn.closed)).toEqual([true, true, true, true, false, false]);
        expect(pool.size).toBe(3);
      } finally { pool.closeAll(); }
    }
    cdp.stop();
  });

  it("a full pool makes room from entries idle past idleMs before the caller's own live ones", async () => {
    const cdp = cdpServer();
    const pool = new BrowserPool({ connectTimeoutMs: 2_000, maxEntries: 2, idleMs: 100 });
    try {
      const gone = caller('key-gone', ['brw_g'], cdp.url);   // a key that stopped calling (rotated, say)
      await pool.link(gone, 'brw_g', []);
      await Bun.sleep(150);
      const b = caller('key-B', ['brw_b0', 'brw_b1'], cdp.url);
      const b0 = await pool.link(b, 'brw_b0', []);
      const b1 = await pool.link(b, 'brw_b1', []);
      expect(b0.conn.closed).toBe(false);
      expect(b1.conn.closed).toBe(false);
      expect(pool.size).toBe(2);
    } finally { pool.closeAll(); cdp.stop(); }
  });

  it('a socket that opens after its entry was evicted is closed, not leaked', async () => {
    const slow = cdpServer(300);
    const fast = cdpServer();
    const pool = new BrowserPool({ connectTimeoutMs: 2_000, maxEntries: 1 });
    try {
      const a = caller('key-A', ['brw_slow', 'brw_fast']);
      pool.remember(a, 'brw_slow', slow.url, later());
      const pending = pool.link(a, 'brw_slow', []).then((l) => l, (e: unknown) => e);
      await Bun.sleep(50);                                   // brw_slow's socket is opening
      pool.remember(a, 'brw_fast', fast.url, later());       // and its entry is evicted meanwhile
      const r = await pending;
      for (let i = 0; i < 50 && slow.open > 0; i++) await Bun.sleep(20);
      expect(slow.open).toBe(0);
      expect(r).toBeInstanceOf(BrowserToolError);
      expect(String((r as Error).message)).not.toMatch(/ws:|tok/);
      expect(pool.size).toBe(1);
    } finally { pool.closeAll(); slow.stop(); fast.stop(); }
  });
});

// Page-controlled strings were returned whole: browser_read_page's title and
// url (document.title / location.href, any size), element labels (id and class
// names), and browser_evaluate's fallback for pages that refuse eval or code
// with top-level await (Runtime.evaluate returnByValue on the raw value). Each
// crossed the CDP socket into the control plane at full size, and the title
// went on into the tool result twice (text and structured).
describe('page-controlled sizes', () => {
  const BIG_TITLE = 'T'.repeat(5_000_000);
  const BIG_URL = `https://example.com/${'u'.repeat(3_000_000)}`;
  const BIG_ID = 'i'.repeat(1_000_000);
  type Mode = 'page' | 'raw';
  // A fake browser behind a CDP socket. In 'page' mode it RUNS the scripts the
  // tools send against a stub page (document, location) whose strings are huge,
  // as Chromium would; in 'raw' mode it answers the huge strings whatever the
  // script asked for (a page that replaced String.prototype.slice). Every reply
  // is measured: that is what crosses into the control plane.
  function fakeBrowser(opts: { refuseEval?: boolean; mode?: Mode } = {}) {
    const replies: Array<{ method: string; bytes: number }> = [];
    const held = new Map<string, unknown>();
    const el = {
      tagName: 'BUTTON', id: BIG_ID, className: `${'c'.repeat(500_000)} b`, name: 'n'.repeat(500_000), innerText: 'Go', value: undefined,
      scrollIntoView() {}, focus() {}, getAttribute: () => null,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
      contains: () => true,
    };
    const stubs = {
      document: {
        title: BIG_TITLE, body: { innerText: 'hello' }, documentElement: { outerHTML: '<html></html>' },
        querySelector: () => el, elementFromPoint: () => el, get activeElement() { return el; },
      },
      location: { href: BIG_URL },
    };
    const inPage = async (src: string) => {
      const g = globalThis as Record<string, unknown>;
      const saved = { document: g.document, location: g.location };
      Object.assign(g, stubs);
      try { return await (0, eval)(src); } finally { Object.assign(g, saved); }
    };
    const thrown = (e: unknown) => ({ exceptionDetails: { text: 'Uncaught', exception: { description: String((e as Error)?.stack ?? e) } } });
    const answer = async (method: string, p: any): Promise<unknown> => {
      switch (method) {
        case 'Target.getTargets': return { targetInfos: [{ targetId: 'T1', type: 'page', url: BIG_URL, title: BIG_TITLE }] };
        case 'Target.getTargetInfo': return { targetInfo: { targetId: 'T1', type: 'page', url: BIG_URL, title: BIG_TITLE } };
        case 'Target.attachToTarget': return { sessionId: 'S1' };
        case 'Runtime.evaluate': {
          const x = String(p.expression);
          if (opts.refuseEval && x.includes('(0, eval)(')) {
            return thrown('EvalError: Refused to evaluate a string as JavaScript because \'unsafe-eval\' is not an allowed source of script');
          }
          if (opts.mode === 'raw' && x.includes('location.href')) return { result: { type: 'object', value: { url: BIG_URL, title: BIG_TITLE, total: 5, slice: 'hello' } } };
          let v: unknown;
          try { v = await inPage(x); } catch (e) { return thrown(e); }
          if (!p.returnByValue && v !== null && (typeof v === 'object' || typeof v === 'function')) {
            const objectId = `obj${held.size + 1}`;
            held.set(objectId, v);
            return { result: { type: typeof v, objectId } };
          }
          return { result: v === undefined ? { type: 'undefined' } : { type: v === null ? 'object' : typeof v, value: v } };
        }
        case 'Runtime.callFunctionOn': {
          try { return { result: { value: await (0, eval)(`(${p.functionDeclaration})`).call(held.get(p.objectId)) } }; } catch (e) { return thrown(e); }
        }
        default: return {};
      }
    };
    const s = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response('no', { status: 400 }); },
      websocket: {
        maxPayloadLength: 64 * 1024 * 1024,
        async message(ws, m) {
          const { id, method, params } = JSON.parse(String(m));
          const out = JSON.stringify({ id, result: await answer(method, params) });
          replies.push({ method, bytes: out.length });
          ws.send(out);
        },
      },
    });
    return {
      url: `ws://127.0.0.1:${s.port}/devtools/browser?t=SECRET-cdp-token-123`,
      replies,
      /** The largest reply to `method` since the last reset. */
      largest: (method: string) => Math.max(0, ...replies.filter((r) => r.method === method).map((r) => r.bytes)),
      reset: () => { replies.length = 0; },
      stop: () => s.stop(true),
    };
  }
  async function tools(fake: ReturnType<typeof fakeBrowser>) {
    const pool = new BrowserPool({ connectTimeoutMs: 2_000 });
    const platinum = new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: routeMock([]).fetch, retries: 0 });
    pool.remember(platinum, 'brw_1', fake.url, new Date(Date.now() + 600_000).toISOString());
    const c = await connectServer(platinum, { permissions: ALL_PERMISSIONS, browserPool: pool });
    return {
      call: async (name: string, args: Record<string, unknown>) => {
        const r = await callTool(c.client, name, { browser_id: 'brw_1', ...args });
        expect(JSON.stringify(r)).not.toContain('SECRET-cdp-token');
        return r as typeof r & { structuredContent: any };
      },
      close: async () => { await c.close(); pool.closeAll(); fake.stop(); },
    };
  }

  it('browser_read_page cuts the title and url inside the page, and again in the result', async () => {
    const fake = fakeBrowser();
    const t = await tools(fake);
    try {
      const r = await t.call('browser_read_page', {});
      expect(r.isError).toBeFalsy();
      expect(fake.largest('Runtime.evaluate')).toBeLessThan(64_000);      // the CDP reply itself is small
      expect(r.structuredContent.title.length).toBeLessThanOrEqual(4_096);
      expect(r.structuredContent.url.length).toBeLessThanOrEqual(8_192);
      expect(r.structuredContent.title.endsWith('…')).toBe(true);
      expect(r.structuredContent.content).toBe('hello');
      expect(r.text.length).toBeLessThan(16_000);
    } finally { await t.close(); }
  });

  it('a page that defeats the in-page cut still gets a capped result; browser-side titles and urls are capped too', async () => {
    const fake = fakeBrowser({ mode: 'raw' });
    const t = await tools(fake);
    try {
      const r = await t.call('browser_read_page', {});
      expect(r.structuredContent.title.length).toBeLessThanOrEqual(4_096);
      expect(r.structuredContent.url.length).toBeLessThanOrEqual(8_192);
      expect(JSON.stringify(r).length).toBeLessThan(64_000);
      // Target.getTargetInfo / getTargets (browser_wait_for, browser_tab_switch, browser_tab_list, …).
      const w = await t.call('browser_wait_for', { url_contains: 'example.com', timeout_ms: 100 });
      expect(JSON.stringify(w).length).toBeLessThan(64_000);
      const l = await t.call('browser_tab_list', {});
      expect(JSON.stringify(l).length).toBeLessThan(64_000);
    } finally { await t.close(); }
  });

  it('element labels (id, class names) are cut inside the page', async () => {
    const fake = fakeBrowser();
    const t = await tools(fake);
    try {
      const r = await t.call('browser_click', { selector: '#go', timeout_ms: 200 });
      expect(r.isError).toBeFalsy();
      expect(fake.largest('Runtime.evaluate')).toBeLessThan(64_000);
      expect(r.structuredContent.element.length).toBeLessThanOrEqual(300);
      const ty = await t.call('browser_type', { selector: '#go', text: 'a', timeout_ms: 200 });
      expect(fake.largest('Runtime.evaluate')).toBeLessThan(64_000);
      expect(ty.structuredContent.focused.length).toBeLessThanOrEqual(200);
    } finally { await t.close(); }
  });

  it('browser_evaluate on a page that refuses eval: the value is cut inside the page, as on any other page', async () => {
    const fake = fakeBrowser({ refuseEval: true });
    const t = await tools(fake);
    try {
      // An expression (top-level await or a CSP page): cut in the page.
      fake.reset();
      const s = await t.call('browser_evaluate', { expression: '"x".repeat(5000000)' });
      expect(s.isError).toBeFalsy();
      expect(fake.largest('Runtime.evaluate')).toBeLessThan(64_000);
      expect(s.structuredContent).toMatchObject({ type: 'string', total_chars: 5_000_002, truncated: true });
      expect(s.structuredContent.result.length).toBeLessThanOrEqual(20_000);
      // Statements ending in an object: it stays in the page and is cut there.
      fake.reset();
      const o = await t.call('browser_evaluate', { expression: 'const rows = Array.from({ length: 300000 }, (_, i) => "row" + i); rows' });
      expect(o.isError).toBeFalsy();
      expect(Math.max(fake.largest('Runtime.evaluate'), fake.largest('Runtime.callFunctionOn'))).toBeLessThan(64_000);
      expect(o.structuredContent.type).toBe('array');
      expect(o.structuredContent.truncated).toBe(true);
      expect(o.structuredContent.result.length).toBeLessThanOrEqual(20_000);
      // Statements ending in a string: CDP hands a primitive over whole (no
      // way to keep it in the page); the result is still cut.
      const p = await t.call('browser_evaluate', { expression: 'const big = "y".repeat(5000000); big' });
      expect(p.isError).toBeFalsy();
      expect(p.structuredContent.result.length).toBeLessThanOrEqual(20_000);
      expect(p.structuredContent.total_chars).toBe(5_000_002);
      // A plain throw is reported once, not re-run.
      const th = await t.call('browser_evaluate', { expression: 'globalThis.__runs = (globalThis.__runs || 0) + 1; throw new Error("boom")' });
      expect(th.isError).toBe(true);
      expect((globalThis as Record<string, unknown>).__runs).toBe(1);
    } finally { await t.close(); delete (globalThis as Record<string, unknown>).__runs; }
  });
});

describe('saved logins', () => {
  it('browser_credential_list shows names and sites, never a value; browser_login reports what was typed and says not to retry a refusal', async () => {
    const { m, c, call } = await server([
      { method: 'GET', path: '/v1/browsers/credentials', respond: () => ({ status: 200, json: { rows: [{ id: 'bcr_1', name: 'shop', origins: ['https://shop.example.com'], login_url: null, has_totp: true, last_used_at: null, last_outcome: null, created_at: 'x', updated_at: 'x' }], total: 1, has_more: false } }) },
      { method: 'POST', path: '/v1/browsers/brw_1/login', respond: () => ({ status: 200, json: { status: 'login_failed', credential_id: 'bcr_1', credential: 'shop', origin: 'https://shop.example.com', typed: { username: true, password: true, totp: false }, steps: 1, cookies: 0, duration_ms: 900 } }) },
      { method: 'POST', path: '/v1/browsers', respond: () => ({ status: 201, json: { ...row(), cdp_url: SECRET_URL, cdp_url_expires_at: '2099-01-01T00:00:00Z' } }) },
    ]);
    const list = await call('browser_credential_list', {});
    expect(list.structuredContent.credentials).toEqual([{ id: 'bcr_1', name: 'shop', origins: ['https://shop.example.com'], login_url: null, has_totp: true }]);
    expect(list.text).toContain('shop  https://shop.example.com  (TOTP)');
    const login = await call('browser_login', { browser_id: 'brw_1', credential: 'shop' });
    expect(login.structuredContent).toMatchObject({ status: 'login_failed', typed: { username: true, password: true, totp: false } });
    expect(login.text).toMatch(/do not retry/);
    expect(m.calls.find((x: any) => x.path === '/v1/browsers/brw_1/login').body).toEqual({ credential: 'shop' });
    await call('browser_create', { credentials: ['shop'] });
    expect(m.calls.find((x: any) => x.method === 'POST' && x.path === '/v1/browsers').body).toMatchObject({ credentials: ['shop'] });
    await c.close();
  });
});
