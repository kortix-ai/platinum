// C1 at the control plane: the platform session never leaves the CP's preview
// proxy, in either direction, on the HTTP and WebSocket paths, for sandbox and
// app hosts.
//
// Measured on Dev 2026-10-22 (sbx_01M5JMK94GRQPPDYJTVS7R78B2, header echo on
// :8080, https://8080-01m5jmk94grqppdyjtvs7r78b2.eu-west.sbx-dev.platinum.dev/):
// a request with `Cookie: __Secure-pt.session_token=FAKE-VICTIM-TOKEN.sig;
// __Secure-pt.session_data=FAKE; theirs=1` reached the guest verbatim, and the
// guest's `Set-Cookie: __Secure-pt.session_token=tossed; Domain=.platinum.dev`
// reached the client unchanged. The session cookie is Domain=.platinum.dev, so
// every signed-in browser sends it to every preview; the guest is whoever owns
// the sandbox.
//
// The fake edge below behaves like an edge that has NOT been rolled to the
// fixed apps/edge yet: it relays whatever it is sent and whatever the guest
// answers. The CP has to hold the line on its own, because CP and host edges
// deploy separately.
//
// Run on its own (CI does: one bun process per file): env and module mocks are process-global.
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';

process.env.PT_SBX_DOMAIN = 'sbx-dev.platinum.dev';

const enc = (s: string) => new TextEncoder().encode(s);
let lastHead = '';
const APP_COOKIES = 1500;
const edge = Bun.listen({
  hostname: '127.0.0.1', port: 0,
  socket: {
    data(s, data) {
      lastHead = new TextDecoder().decode(data).split('\r\n\r\n')[0] ?? '';
      const lines = [
        'HTTP/1.1 200 OK',
        'x-pt-edge-served: 1',
        'Set-Cookie: __Secure-pt.session_token=tossed; Domain=.platinum.dev; Path=/; Secure; HttpOnly',
        'Set-Cookie: __Secure-pt.session_data=forged; Domain=.platinum.dev; Path=/; Secure',
        'Set-Cookie: =pt.session_token=nameless; Domain=.platinum.dev',
        // The referral cookies: a narrower Path is sent first (referrals.ts).
        'Set-Cookie: pt_ref=attacker1; Domain=platinum.dev; Path=/api/auth; Max-Age=7776000',
        'Set-Cookie: pt_ref_hit=attacker1; Domain=.platinum.dev; Path=/',
        'Set-Cookie: app=1',
        ...Array.from({ length: APP_COOKIES }, (_, i) => `Set-Cookie: c${i}=v${i}`),
        'content-length: 2',
      ];
      s.write(enc(lines.join('\r\n') + '\r\n\r\nok'));
      s.end();
    },
    open() {}, close() {}, error() {},
  },
});
process.env.PT_EDGE_PORT = String(edge.port);
afterAll(() => edge.stop(true));

const SBX_ID = 'sbx_01M5JMK94GRQPPDYJTVS7R78B2';
const SHORT = SBX_ID.slice(4).toLowerCase();
const row = {
  sbx_id: SBX_ID, public_ip: '127.0.0.1', state: 'running', internal_ip: '10.42.1.16',
  org_id: 'org_cookie', user_id: null, exposed_ports: [8080], internal_org: false, deleted_at: null,
  metadata: { exposures: { '8080': { public: true, has_token: false, generation: 0 } } },
  auto_resume: true,
  // lookupAppRoute's extra columns: the app's fixed port and owning org.
  app_port: 8080, app_org_id: 'org_cookie',
};
const real = await import('./db/client');
mock.module('./db/client', () => ({
  ...real,
  sql: () => Promise.resolve([row]),
  db: { execute: () => Promise.resolve([]) },
}));

// App hosts route only while the apps feature is on (lookupAppRoute).
const realConfig = await import('./config');
mock.module('./config', () => ({
  ...realConfig,
  cfgBool: (key: string) => (key === realConfig.K.APPS_ENABLED ? true : realConfig.cfgBool(key)),
  appsEnabled: () => true,
}));
const { proxySandboxRequest, resolveSandboxWebSocketUpgrade } = await import('./sandboxProxy');

const SANDBOX_HOST = `8080-${SHORT}.eu-west.sbx-dev.platinum.dev`;
const APP_HOST = 'myapp.apps.sbx-dev.platinum.dev';
const SIGNED_IN = '__Secure-pt.session_token=FAKE-VICTIM-TOKEN.sig; __Secure-pt.session_data=FAKE; theirs=1';

const httpReq = (host: string, cookie: string) =>
  new Request(`http://${host}/`, { headers: { host, cookie, 'x-forwarded-proto': 'https' } });
const wsReq = (host: string, cookie: string) =>
  new Request(`http://${host}/ws`, {
    headers: {
      host, cookie, connection: 'Upgrade', upgrade: 'websocket',
      'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
    },
  });
const cookieLines = () => lastHead.split('\r\n').filter((l) => /^cookie:/i.test(l));

beforeEach(() => { lastHead = ''; });

for (const [label, host] of [['sandbox preview', SANDBOX_HOST], ['app', APP_HOST]] as const) {
  test(`HTTP (${label} host): the edge receives the app's cookie, never the platform session`, async () => {
    const res = await proxySandboxRequest(httpReq(host, '__Secure-pt.session_token=X; theirs=1'));
    await res.text();
    expect(cookieLines()).toEqual(['cookie: theirs=1']);

    await (await proxySandboxRequest(httpReq(host, SIGNED_IN))).text();
    expect(cookieLines()).toEqual(['cookie: theirs=1']);
    expect(lastHead).not.toContain('pt.session');
  });

  test(`HTTP (${label} host): only platform cookies → no Cookie header is forwarded`, async () => {
    await (await proxySandboxRequest(httpReq(host, '__Secure-pt.session_token=X; __Secure-pt.session_data=Y'))).text();
    expect(lastHead).toContain('\r\nhost: ');
    expect(cookieLines()).toEqual([]);
  });

  test(`WebSocket (${label} host): the upstream handshake carries the app's cookie only`, async () => {
    const r = await resolveSandboxWebSocketUpgrade(wsReq(host, '__Secure-pt.session_token=X; theirs=1'));
    expect(r.kind).toBe('upgrade');
    if (r.kind !== 'upgrade') return;
    expect(r.data.upstreamHeaders['cookie']).toBe('theirs=1');

    const only = await resolveSandboxWebSocketUpgrade(wsReq(host, '__Secure-pt.session_token=X'));
    expect(only.kind).toBe('upgrade');
    if (only.kind === 'upgrade') expect('cookie' in only.data.upstreamHeaders).toBe(false);
  });
}

test('a guest Set-Cookie naming a platform cookie is dropped; every app Set-Cookie arrives', async () => {
  const res = await proxySandboxRequest(httpReq(SANDBOX_HOST, 'theirs=1'));
  expect(res.status).toBe(200);
  expect(await res.text()).toBe('ok');
  const set = res.headers.getSetCookie();
  expect(set.some((c) => /pt\.session/i.test(c))).toBe(false);
  expect(set.some((c) => /^pt_ref/i.test(c))).toBe(false);
  expect(set).toContain('app=1');
  expect(set.length).toBe(1 + APP_COOKIES);
});

test('a request with no platform cookie is forwarded exactly as before', async () => {
  await (await proxySandboxRequest(httpReq(SANDBOX_HOST, 'a=1;b="x y"; jwt=eyJ.a=b.c=='))).text();
  expect(cookieLines()).toEqual(['cookie: a=1;b="x y"; jwt=eyJ.a=b.c==']);
});
