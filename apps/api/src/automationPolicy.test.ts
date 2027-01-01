import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { automationIngress, automationRoute } from './automationPolicy';
import { KEEP_ALIVE_HINT_S, SERVER_IDLE_TIMEOUT_S } from './limits';
import { createUserAgentCollector, type UserAgentObservation } from './userAgents';

describe('automation ingress and public routes', () => {
  test('records denied, error, route-miss and proxy responses before dispatch, without awaiting a write', async () => {
    const rows: UserAgentObservation[] = [];
    const collector = createUserAgentCollector({ intervalMs: 0, async write(batch) { rows.push(...batch); } });
    const app = new Hono();
    app.onError((_error, c) => c.text('internal error', 500));
    app.use('/private/*', async (c) => c.text('unauthorized', 401));
    app.get('/error', () => { throw new Error('fixture'); });
    const handle = automationIngress(collector.observe, async (request: Request, _server: undefined) => {
      // Capture precedes ANY dispatcher, including short circuits outside Hono.
      expect(collector.stats().observed).toBeGreaterThan(0);
      if (new URL(request.url).pathname === '/proxy') return new Response('proxied', { status: 403 });
      return app.fetch(request);
    });
    for (const [path, status] of [['/private/x', 401], ['/error', 500], ['/missing', 404], ['/proxy', 403]] as const) {
      const response = await handle(new Request(`http://api.test${path}`, { headers: { 'user-agent': `Fixture ${path}` } }), undefined);
      expect(response?.status).toBe(status);
      expect(response?.headers.get('X-Automation-Policy')).toContain('/automation.md');
    }
    expect(rows).toHaveLength(0);
    await collector.flush();
    expect(rows.map((row) => row.rawUserAgent)).toEqual(['Fixture /private/x', 'Fixture /error', 'Fixture /missing', 'Fixture /proxy']);
  });

  test('public policy works without identity and telemetry records the whole header exactly once without reading the body', async () => {
    const rows: UserAgentObservation[] = [];
    const collector = createUserAgentCollector({ intervalMs: 0, async write(batch) { rows.push(...batch); } });
    const handle = automationIngress(collector.observe, (request: Request, _server: undefined) => automationRoute.fetch(request));
    const policy = await handle(new Request('http://api.test/automation.md'), undefined);
    expect(policy?.status).toBe(200);
    expect(policy?.headers.get('content-type')).toContain('text/markdown');
    const raw = `SyntheticAuthorizedBot/1.0 (${'x'.repeat(20_000)}; contact: operator@example.com)`;
    const request = new Request('http://api.test/telemetry/user-agent', {
      method: 'POST', headers: { 'user-agent': raw, 'content-type': 'application/json' }, body: 'not valid JSON and must not be read',
    });
    const response = await handle(request, undefined);
    expect(response?.status).toBe(204);
    expect(await response!.text()).toBe('');
    expect(request.bodyUsed).toBe(false);
    expect(response?.headers.get('X-Automation-Policy')).toContain('/automation.md');
    await collector.flush();
    expect(rows).toHaveLength(1);
    expect(rows[0].rawUserAgent).toBe(raw);
    expect(rows[0].observationCount).toBe(1);
  });

  test('omitting a contact never restricts telemetry or creates a fabricated header', async () => {
    const rows: UserAgentObservation[] = [];
    const collector = createUserAgentCollector({ intervalMs: 0, async write(batch) { rows.push(...batch); } });
    const handle = automationIngress(collector.observe, (request: Request, _server: undefined) => automationRoute.fetch(request));
    for (const headers of [new Headers(), new Headers({ 'user-agent': 'NoContact/1.0' })]) {
      const response = await handle(new Request('http://api.test/telemetry/user-agent', { method: 'POST', headers }), undefined);
      expect(response?.status).toBe(204);
    }
    await collector.flush();
    expect(rows).toHaveLength(1);
    expect(rows[0].rawUserAgent).toBe('NoContact/1.0');
  });

  // Node's fetch (undici) drops an idle keep-alive connection after 4 s unless the response says how
  // long the server keeps it; a client calling every 5 s or more reconnected on every call.
  test('every response tells the client how long its idle connection lives, below the server idle timeout', async () => {
    expect(KEEP_ALIVE_HINT_S).toBeGreaterThan(4);
    expect(KEEP_ALIVE_HINT_S).toBeLessThan(SERVER_IDLE_TIMEOUT_S);
    const app = new Hono();
    app.onError((_error, c) => c.text('internal error', 500));
    app.get('/ok', (c) => c.json({ ok: true }));
    app.get('/error', () => { throw new Error('fixture'); });
    const handle = automationIngress(() => {}, async (request: Request, _server: undefined) => {
      const path = new URL(request.url).pathname;
      // A proxied answer can carry its upstream's own hint; it describes that connection, not ours.
      if (path === '/proxy') return new Response('proxied', { headers: { 'keep-alive': 'timeout=600' } });
      if (path === '/immutable') return fetch('data:text/plain,upstream');
      return app.fetch(request);
    });
    for (const path of ['/ok', '/error', '/missing', '/proxy', '/immutable']) {
      const response = await handle(new Request(`http://api.test${path}`), undefined);
      expect([path, response?.headers.get('Keep-Alive')]).toEqual([path, `timeout=${KEEP_ALIVE_HINT_S}`]);
    }
  });

  test('preserves immutable response body/status and successful websocket upgrades', async () => {
    const collected: (string | null)[] = [];
    const upstream = await fetch('data:text/plain,upstream');
    const immutable = automationIngress((raw) => { collected.push(raw); }, (_request: Request, _server: undefined) => upstream);
    const response = await immutable(new Request('http://api.test/'), undefined);
    expect(response?.status).toBe(200);
    expect(response?.headers.get('X-Automation-Policy')).toContain('/automation.md');
    expect(await response!.text()).toBe('upstream');
    const upgrade = automationIngress((raw) => { collected.push(raw); }, (_request: Request, _server: undefined) => undefined);
    expect(await upgrade(new Request('http://api.test/socket', { headers: { 'user-agent': 'SocketBot/1' } }), undefined)).toBeUndefined();
    expect(collected).toEqual([null, 'SocketBot/1']);
  });
});
