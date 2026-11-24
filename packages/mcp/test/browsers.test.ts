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
  it('browser_create: no CDP URL in the result, an idempotency key, idle timeout 15 by default, billing said', async () => {
    const { m, c, call } = await server([
      { method: 'POST', path: '/v1/browsers', respond: () => ({ status: 201, json: { ...row(), cdp_url: SECRET_URL, cdp_url_expires_at: '2099-01-01T00:00:00Z' } }) },
    ]);
    const r = await call('browser_create', { name: 'b' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toEqual({ id: 'brw_1', name: 'b', status: 'running', region: 'fr-par', idle_timeout_minutes: 15, last_error: null, created_at: '2026-11-18T00:00:00Z' });
    expect(r.text).toMatch(/bills while running/);
    const post = m.calls[0];
    expect(post.headers['idempotency-key']).toMatch(/^mcp-[0-9a-f-]{36}$/);
    expect(post.body).toEqual({ name: 'b', idle_timeout_minutes: 15 });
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
